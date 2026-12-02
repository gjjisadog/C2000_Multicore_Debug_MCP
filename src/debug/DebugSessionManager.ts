import path from "node:path";
import { debugControlRequestSchema, debugControlResultSchema, type DebugControlRequest } from "./DebugControlSchemas.js";
import { randomUUID } from "node:crypto";
import { access, readFile, stat } from "node:fs/promises";
import type { AdapterSession, DebugAdapter, MemoryReadRequest, MemoryReadResult } from "../adapters/types.js";
import type {
  BatchItemResult,
  CoreConfig,
  CoreId,
  CoreInfo,
  CoreSnapshot,
  Cpu2FaultEvidence,
  Cpu2FaultEvidenceOptions,
  DiagnosticExpressionEvidence,
  DiagnosticMemoryWindow,
  CreateDebugSessionOptions,
  EvaluateResult,
  ExpressionComparisonRequest,
  ExpressionComparisonResult,
  ExpressionAssignmentResult,
  ExpressionAssignmentBatchItemResult,
  ExpressionAssignmentRequest,
  ExpressionAssignmentValue,
  FaultInjectionBatchItemResult,
  FaultInjectionRequest,
  LoadedProgramInfo,
  LoadProgramRequest,
  RamOwnershipPolicy,
  RamOwnershipPreparation,
  ResetType,
  ResetTargetState,
  ResolveResult,
  SessionTopology,
  TargetRunState,
  TargetStateName
} from "./types.js";
import { defaultF28P65xCoreMap } from "./types.js";
import { DebugWatchView } from "../observability/DebugWatchView.js";
import { CoreSession } from "./CoreSession.js";
import { LoadedProgramRegistry } from "./LoadedProgramRegistry.js";
import { fileMetadata } from "../utils/fileHash.js";
import { DebugMcpError, toStructuredError } from "../utils/errors.js";
import type { Logger } from "../utils/logger.js";
import { noopLogger } from "../utils/logger.js";
import { normalizeProgramUri, normalizeWorkspacePath } from "../utils/pathUtils.js";
import { assertCoreIsolation, CHECKED_PEER_FIELDS, type MulticoreSnapshotLike } from "./isolationAssertions.js";
import { buildRunPauseAcceptanceSummary } from "./runPauseAcceptance.js";
import { flashOwnershipActionsForMap, mapPathForProgram, mergeOwnershipActions, ownershipActionsForMap, parseLinkerMap,
  normalizeF28P65xFlashBanks, F28P65X_FLASH_BANK_COUNT, F28P65X_FLASH_FIRST_WORD_ADDRESS,
  F28P65X_FLASH_BANK_WORDS, type RamOwnershipAction } from "../hardware/mapOwnership.js";
import { resolveCpu2FaultEvidenceOptions, resolveDiagnosticsDefaults, type DiagnosticsDefaults } from "./defaultDiagnostics.js";
import { valuesEqual } from "../utils/expressionMatch.js";
import { sleep } from "../utils/async.js";
import { SessionQueue } from "../utils/sessionQueue.js";
import { tripRegisters, decodeTripRegister, type EpwmTripRequest } from "../hardware/epwmTrip.js";
import { resolveOutAddress } from "../hardware/outSymbols.js";
import { resolveAddressFromMap } from "../hardware/mapSymbols.js";
import type { DebugProbeCoordinator, DebugProbeLease } from "../hardware/debugProbeCoordinator.js";
import {
  createStartupDiagnostics,
  createStartupStageRunner,
  type StartupDiagnostics,
  type StartupStageRunner
} from "./startupStageDiagnostics.js";

interface LogicalDebugSession {
  sessionId: string;
  sessionName: string;
  ccxmlPath?: string;
  adapterSession: AdapterSession;
  cores: Map<CoreId, CoreSession>;
  activity: {
    inFlightCalls: number;
    lastActivityAt: number;
    closing: boolean;
    autoClose?: {
      idleTimeoutMs: number;
      timer?: ReturnType<typeof setTimeout>;
    };
  };
  flashLoadQuarantine?: {
    coreId: CoreId;
    programUri: string;
    failedAt: string;
    failureClass: string;
    errorCode: string;
    message: string;
  };
  /**
   * Open F28P65x Flash programming boundary. While it is open no application
   * core may be started, because the CPU1 Flash Plugin owns the shared Flash
   * clock and bank mapping and the target must stay halted until both images
   * have been programmed.
   */
  flashProgrammingWindow?: {
    ownerCoreId: CoreId;
    targetCoreId: CoreId;
    flashBanks: number[];
    openedAt: string;
    prepared?: boolean;
  };
  watchView?: DebugWatchView;
  adapterDisposed?: boolean;
  probeLease?: DebugProbeLease;
}

export interface DebugSessionManagerOptions {
  ccsInstallPath?: string;
  defaultCcxmlPath?: string;
  defaultCoreMap?: CoreConfig[];
  /** Base directory for relative program/map paths (usually ccs.workspacePath). */
  defaultWorkspacePath?: string;
  diagnostics?: Partial<DiagnosticsDefaults>;
  probeCoordinator?: DebugProbeCoordinator;
  prepareProbe?: (lease?: DebugProbeLease, context?: { runStage: StartupStageRunner }) => Promise<unknown>;
}

const F28P65X_CPU1_CORE_ID = 0;
const F28P65X_CPU2_CORE_ID = 2;
const F28P65X_MEMCFG_GSXMSEL_ADDRESS = 0x0005F444;

export class DebugSessionManager {
  private readonly sessions = new Map<string, LogicalDebugSession>();
  private readonly queue = new SessionQueue();
  private readonly diagnostics: DiagnosticsDefaults;
  private readonly ccsInstallPath?: string;
  private readonly defaultCcxmlPath?: string;
  private readonly defaultCoreMap: CoreConfig[];
  private readonly defaultWorkspacePath?: string;
  private readonly probeCoordinator?: DebugProbeCoordinator;
  private readonly prepareProbe?: (lease?: DebugProbeLease, context?: { runStage: StartupStageRunner }) => Promise<unknown>;

  constructor(
    private readonly adapter: DebugAdapter,
    private readonly loadedPrograms: LoadedProgramRegistry,
    private readonly logger: Logger = noopLogger,
    options: DebugSessionManagerOptions = {}
  ) {
    this.ccsInstallPath = options.ccsInstallPath;
    this.defaultCcxmlPath = options.defaultCcxmlPath;
    this.defaultCoreMap = options.defaultCoreMap ?? defaultF28P65xCoreMap;
    this.defaultWorkspacePath = normalizeWorkspacePath(options.defaultWorkspacePath);
    this.diagnostics = resolveDiagnosticsDefaults(options.diagnostics);
    this.probeCoordinator = options.probeCoordinator;
    this.prepareProbe = options.prepareProbe;
  }

  /** Normalize program/map input consistently for manager and workflow checks. */
  normalizeArtifactUri(uri: string): string {
    return normalizeProgramUri(uri, this.defaultWorkspacePath);
  }

  private exclusive<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    return this.queue.run(sessionId, work);
  }

  async createDebugSession(options: Partial<CreateDebugSessionOptions>): Promise<{ sessionId: string; cores: CoreInfo[]; probeQueue?: Record<string, unknown>; probeRecovery?: unknown; startupDiagnostics: StartupDiagnostics }> {
    const sessionName = options.sessionName ?? "c2000-debug-session";
    const coreMap = validateCoreMap(options.coreMap ?? this.defaultCoreMap);
    const ccxmlPath = options.ccxmlPath ?? this.defaultCcxmlPath;
    const startupDiagnostics = createStartupDiagnostics();
    const runStartupStage = createStartupStageRunner(startupDiagnostics, this.logger);
    let probeLease: DebugProbeLease | undefined;
    let probeRecovery: unknown;
    let adapterSession: AdapterSession;
    try {
      if (this.probeCoordinator) {
        probeLease = await runStartupStage("probe-lease", () => this.probeCoordinator!.acquire(sessionName, {
          probeId: options.probeId,
          preferredProbeIds: options.preferredProbeIds,
          allowAutoProbeAllocation: options.allowAutoProbeAllocation,
          ...(options.probeQueueTimeoutMs !== undefined ? { queueTimeoutMs: options.probeQueueTimeoutMs } : {})
        }));
      }
      if (this.prepareProbe) {
        probeRecovery = await runStartupStage(
          "probe-preparation",
          () => this.prepareProbe!(probeLease, { runStage: runStartupStage })
        );
      }
      adapterSession = await runStartupStage("dss-startup", () => this.adapter.createSession({
        sessionName,
        ccxmlPath: probeLease?.probe?.ccxmlPath ?? ccxmlPath,
        coreMap
      }));
    } catch (error) {
      await probeLease?.release();
      throw error;
    }
    const sessionId = `dbg-${randomUUID()}`;
    const cores = new Map(coreMap.map(core => [core.coreId, new CoreSession(core)]));
    this.sessions.set(sessionId, {
      sessionId,
      sessionName,
      ccxmlPath,
      adapterSession,
      cores,
      activity: { inFlightCalls: 0, lastActivityAt: Date.now(), closing: false },
      probeLease
    });
    this.logger.info("debug session created", { sessionId, sessionName, ccxmlPath, coreMap });
    try {
      const listedCores = await runStartupStage(
        "core-state-discovery",
        () => this.listCores(sessionId),
        { targetAccessAttempted: true }
      );
      return {
        sessionId,
        cores: listedCores,
        ...(probeLease ? { probeQueue: { leaseId: probeLease.leaseId, queuePositionAtEntry: probeLease.queuePositionAtEntry, waitedMs: probeLease.waitedMs, ...(probeLease.probe ?? {}) } } : {}),
        ...(probeRecovery !== undefined ? { probeRecovery } : {}),
        startupDiagnostics
      };
    } catch (error) {
      try { await this.closeDebugSession(sessionId); } catch { /* Preserve the original creation error. */ }
      throw error;
    }
  }

  async listCores(sessionId: string): Promise<CoreInfo[]> {
    return this.exclusive(sessionId, async () => {
      const session = this.requireSession(sessionId);
      const cores: CoreInfo[] = [];
      for (const core of session.cores.values()) {
        try {
          const state = await this.adapter.getState(session.adapterSession, core.coreId);
          core.connected = state.connected;
          core.state = state.state;
          core.active = state.connected;
          cores.push({
            coreId: core.coreId,
            coreName: core.coreName,
            corePattern: core.corePattern,
            connected: state.connected,
            active: state.connected
          });
        } catch {
          cores.push({
            coreId: core.coreId,
            coreName: core.coreName,
            corePattern: core.corePattern,
            connected: core.connected,
            active: core.active
          });
        }
      }
      return cores;
    });
  }

  async getSessionTopology(sessionId: string): Promise<SessionTopology> {
    const session = this.requireSession(sessionId);
    return {
      sessionId,
      sessionName: session.sessionName,
      ccxmlPath: session.ccxmlPath,
      workspacePath: this.defaultWorkspacePath,
      adapterName: this.adapter.name,
      effectiveAdapterType: this.adapter.name === "mock" ? "mock" : "ccs",
      adapterSessionId: session.adapterSession.adapterSessionId,
      debugSessionRoute: "sessionId -> adapterSessionId -> coreId -> DebugSession",
      cores: Array.from(session.cores.values()).map(core => ({
        coreId: core.coreId,
        coreName: core.coreName,
        corePattern: core.corePattern,
        targetSelector: core.corePattern ?? core.coreName,
        debugSessionKey: `${session.adapterSession.adapterSessionId}:${core.coreId}`
      }))
    };
  }

  async openWatchView(sessionId: string, expressions?: string[]) {
    return this.exclusive(sessionId, async () => {
      const session = this.requireSession(sessionId);
      if (session.activity.closing || session.adapterDisposed) {
        throw new DebugMcpError("SessionClosing", "The debug session is closing", { sessionId });
      }
      const view = session.watchView ?? new DebugWatchView(sessionId, this.adapter.name, session.cores);
      const url = await view.open(expressions);
      session.watchView = view;
      return { sessionId, url };
    });
  }

  async openCcsView(sessionId: string) {
    return this.exclusive(sessionId, async () => {
      const session = this.requireSession(sessionId);
      if (session.activity.closing || session.adapterDisposed) {
        throw new DebugMcpError("SessionClosing", "The debug session is closing", { sessionId });
      }
      if (session.flashProgrammingWindow) {
        throw new DebugMcpError("FlashProgrammingWindowActive", "Open the CCS view after paired Flash programming finishes", { sessionId });
      }
      if (!this.adapter.openCcsView) {
        throw new DebugMcpError("AdapterNotAvailable", "Opening a shared CCS view requires the CCS Scripting adapter", { sessionId });
      }
      const view = await this.adapter.openCcsView(session.adapterSession);
      return { sessionId, ...view };
    });
  }

  async closeDebugSession(sessionId: string) {
    return this.exclusive(sessionId, async () => {
      const startedAtMs = Date.now();
      const session = this.requireSession(sessionId);
      session.activity.closing = true;
      session.watchView?.close();
      session.watchView = undefined;
      this.cancelIdleAutoClose(session);
      let adapterDisposeError: unknown;
      let probeLeaseReleaseError: unknown;
      if (!session.adapterDisposed) {
        try {
          await this.adapter.disposeSession?.(session.adapterSession);
          session.adapterDisposed = true;
        } catch (error) {
          adapterDisposeError = error;
        }
      }
      if (session.probeLease) {
        try {
          await session.probeLease.release();
          session.probeLease = undefined;
        } catch (error) {
          probeLeaseReleaseError = error;
        }
      }
      // A failed probe release is a live resource. Keep the session object so
      // a later normal close can retry the same owned lease; deleting it here
      // would strand the active probe directory until process exit.
      const logicalSessionRemoved = !probeLeaseReleaseError;
      if (logicalSessionRemoved) {
        this.sessions.delete(sessionId);
        this.loadedPrograms.deleteSession(sessionId);
        this.queue.clearWhenIdle(sessionId);
      }
      this.logger.info("debug session closed", {
        sessionId,
        adapterDisposed: !adapterDisposeError,
        probeLeaseReleased: !probeLeaseReleaseError
      });
      const finishedAtMs = Date.now();
      const cleanup = {
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: new Date(finishedAtMs).toISOString(),
        durationMs: finishedAtMs - startedAtMs,
        adapterDisposed: !adapterDisposeError,
        probeLeaseReleased: !probeLeaseReleaseError,
        logicalSessionRemoved
      };
      if (adapterDisposeError || probeLeaseReleaseError) {
        const failures = [
          ...(adapterDisposeError ? [{ component: "adapter", error: toStructuredError(adapterDisposeError) }] : []),
          ...(probeLeaseReleaseError ? [{ component: "probe-lease", error: toStructuredError(probeLeaseReleaseError) }] : [])
        ];
        const failureMessage = failures.length === 1
          ? failures[0]!.error.message
          : failures.map(item => `${item.component}: ${item.error.message}`).join("; ");
        throw new DebugMcpError(
          "WorkflowCleanupFailed",
          failureMessage,
          {
            sessionId,
            cleanup,
            logicalSessionRemoved,
            probeLeaseReleased: cleanup.probeLeaseReleased,
            failures
          }
        );
      }
      return {
        sessionId,
        closed: true as const,
        cleanup
      };
    });
  }

  async withSessionActivity<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const session = this.requireSession(sessionId);
    if (session.activity.closing) {
      throw new DebugMcpError("SessionNotFound", `Debug session ${sessionId} is closing`, { sessionId });
    }
    this.cancelIdleAutoClose(session);
    session.activity.inFlightCalls += 1;
    session.activity.lastActivityAt = Date.now();
    try {
      return await operation();
    } finally {
      const current = this.sessions.get(sessionId);
      if (current) {
        current.activity.inFlightCalls = Math.max(0, current.activity.inFlightCalls - 1);
        current.activity.lastActivityAt = Date.now();
        this.scheduleIdleAutoClose(current);
      }
    }
  }

  armIdleAutoClose(sessionId: string, idleTimeoutMs: number): {
    armed: true;
    idleTimeoutMs: number;
    lastActivityAt: string;
    scheduledCloseAt: string;
  } {
    const session = this.requireSession(sessionId);
    session.activity.autoClose = { idleTimeoutMs };
    session.activity.lastActivityAt = Date.now();
    this.scheduleIdleAutoClose(session);
    return {
      armed: true,
      idleTimeoutMs,
      lastActivityAt: new Date(session.activity.lastActivityAt).toISOString(),
      scheduledCloseAt: new Date(session.activity.lastActivityAt + idleTimeoutMs).toISOString()
    };
  }

  async disposeAllSessions(): Promise<{
    closedSessionIds: string[];
    failures: Array<{ sessionId: string; error: ReturnType<typeof toStructuredError> }>;
  }> {
    const sessionIds = Array.from(this.sessions.keys());
    const closedSessionIds: string[] = [];
    const failures: Array<{ sessionId: string; error: ReturnType<typeof toStructuredError> }> = [];
    for (const sessionId of sessionIds) {
      try {
        await this.closeDebugSession(sessionId);
        closedSessionIds.push(sessionId);
      } catch (error) {
        failures.push({ sessionId, error: toStructuredError(error) });
        this.logger.error("debug session cleanup failed", { sessionId, error: toStructuredError(error) });
      }
    }
    return { closedSessionIds, failures };
  }

  private cancelIdleAutoClose(session: LogicalDebugSession): void {
    const timer = session.activity.autoClose?.timer;
    if (timer) {
      clearTimeout(timer);
      session.activity.autoClose!.timer = undefined;
    }
  }

  private scheduleIdleAutoClose(session: LogicalDebugSession): void {
    this.cancelIdleAutoClose(session);
    const policy = session.activity.autoClose;
    if (!policy || session.activity.closing || session.activity.inFlightCalls > 0) {
      return;
    }
    const remainingMs = Math.max(1, session.activity.lastActivityAt + policy.idleTimeoutMs - Date.now());
    policy.timer = setTimeout(() => { void this.closeIdleSession(session.sessionId); }, remainingMs);
    policy.timer.unref?.();
  }

  private async closeIdleSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    const policy = session?.activity.autoClose;
    if (!session || !policy || session.activity.closing) {
      return;
    }
    const idleForMs = Date.now() - session.activity.lastActivityAt;
    if (session.activity.inFlightCalls > 0 || idleForMs < policy.idleTimeoutMs) {
      this.scheduleIdleAutoClose(session);
      return;
    }
    try {
      await this.closeDebugSession(sessionId);
      this.logger.info("idle debug session auto-closed", { sessionId, idleForMs, idleTimeoutMs: policy.idleTimeoutMs });
    } catch (error) {
      this.logger.error("idle debug session cleanup failed", { sessionId, error: toStructuredError(error) });
    }
  }

  async connectTarget(sessionId: string, coreId: CoreId): Promise<TargetRunState> {
    return this.exclusive(sessionId, async () => this.connectTargetUnlocked(sessionId, coreId));
  }

  private async connectTargetUnlocked(sessionId: string, coreId: CoreId): Promise<TargetRunState> {
    const { session, core } = this.requireCore(sessionId, coreId);
    await this.adapter.connect(session.adapterSession, coreId);
    core.connected = true;
    core.active = true;
    core.state = "Connected";
    this.logger.info("core connected", { sessionId, coreId, coreName: core.coreName });
    return this.getTargetStateUnlocked(sessionId, coreId);
  }

  async disconnectTarget(sessionId: string, coreId: CoreId): Promise<TargetRunState> {
    return this.exclusive(sessionId, async () => {
      const { session, core } = this.requireCore(sessionId, coreId);
      await this.adapter.disconnect(session.adapterSession, coreId);
      core.connected = false;
      core.active = false;
      core.state = "Disconnected";
      session.watchView?.clear(coreId);
      this.logger.info("core disconnected", { sessionId, coreId, coreName: core.coreName });
      // A firmware-owned CPU2 handoff can leave the core in reset/wait-boot;
      // querying DSS again after disconnect is unnecessary and may surface
      // DSS -1137. The local transition is authoritative until reconnect.
      return {
        coreId: core.coreId,
        coreName: core.coreName,
        connected: false,
        state: "Disconnected" as const
      };
    });
  }

  async debugControl(sessionId: string, coreId: CoreId, input: DebugControlRequest) {
    const request = debugControlRequestSchema.parse(input);
    if (request.operation === "addBreakpoint" && request.location.kind === "source") {
      // Match the filesystem policy's MCP cwd; DSS may use another workspace.
      request.location.sourceFile = path.resolve(request.location.sourceFile);
    }
    return this.exclusive(sessionId, async () => {
      const { session, core } = this.requireCore(sessionId, coreId);
      if (!this.adapter.debugControl) throw new DebugMcpError("DebugControlUnsupported", "Adapter does not support breakpoint/step operations");
      if (request.operation !== "listBreakpoints") {
        this.assertFlashProgrammingBoundaryComplete(session, sessionId, coreId);
        if (session.flashLoadQuarantine) throw new DebugMcpError("FlashLoadSessionQuarantined", "Breakpoint/step operations are blocked on a quarantined Flash session");
        const state = await this.getTargetStateUnlocked(sessionId, coreId);
        if (!state.connected) throw new DebugMcpError("CoreNotConnected", "Requested core must already be connected");
        if (state.state !== "Halted") throw new DebugMcpError("CoreNotHalted", "Requested core must already be halted; no implicit halt is performed");
      }
      const result = debugControlResultSchema.parse(await this.adapter.debugControl(session.adapterSession, coreId, request));
      if (result.operation !== request.operation ||
          (result.operation === "stepCore" && request.operation === "stepCore" && result.mode !== request.mode) ||
          (result.operation === "runToBreakpoint" && request.operation === "runToBreakpoint" && result.expectedBreakpointId !== request.breakpointId) ||
          (result.operation === "removeBreakpoint" && request.operation === "removeBreakpoint" && result.breakpointId !== request.breakpointId)) {
        throw new DebugMcpError("DebugControlIncomplete", "Adapter response did not match the requested debug operation");
      }
      if (result.operation === "addBreakpoint" && request.operation === "addBreakpoint" &&
          JSON.stringify(result.breakpoint.location) !== JSON.stringify(request.location)) {
        throw new DebugMcpError("DebugControlIncomplete", "Adapter returned a different breakpoint location");
      }
      if ("results" in result && "expressions" in request &&
          (JSON.stringify(result.results.map(item => item.expression)) !== JSON.stringify(request.expressions) ||
           result.captureComplete !== result.results.every(item => item.success))) {
        throw new DebugMcpError("DebugControlIncomplete", "Adapter capture does not match the requested variables");
      }
      if (result.operation === "runToBreakpoint" &&
          result.hitVerification !== (result.breakpointHit === null ? "unavailable" : result.breakpointHit ? "pc-match" : "pc-mismatch")) {
        throw new DebugMcpError("DebugControlIncomplete", "Adapter breakpoint verification is inconsistent");
      }
      if ("state" in result) {
        core.state = result.state;
        core.pc = result.pc;
        session.watchView?.capture(coreId, [...result.results, { expression: "PC", success: true, value: result.pc }]);
      }
      const sourceLocation = "pc" in result && this.loadedPrograms.get(sessionId, coreId)
        ? await this.resolveAddressUnlocked(sessionId, coreId, result.pc) : undefined;
      return { ...result, ...(sourceLocation && { sourceLocation }), sessionId, coreId, coreName: core.coreName, adapterSessionId: session.adapterSession.adapterSessionId };
    });
  }

  async runCore(sessionId: string, coreId: CoreId): Promise<TargetRunState> {
    return this.exclusive(sessionId, async () => this.runCoreUnlocked(sessionId, coreId));
  }

  private async runCoreUnlocked(sessionId: string, coreId: CoreId): Promise<TargetRunState> {
    const { session, core } = this.requireCore(sessionId, coreId);
    this.assertFlashProgrammingBoundaryComplete(session, sessionId, coreId);
    await this.adapter.run(session.adapterSession, coreId);
    core.state = "Running";
    core.active = true;
    this.logger.info("core run", { sessionId, coreId, coreName: core.coreName });
    return this.getTargetStateUnlocked(sessionId, coreId);
  }

  async haltCore(sessionId: string, coreId: CoreId): Promise<TargetRunState> {
    return this.exclusive(sessionId, async () => this.haltCoreUnlocked(sessionId, coreId));
  }

  private async haltCoreUnlocked(sessionId: string, coreId: CoreId): Promise<TargetRunState> {
    const { session, core } = this.requireCore(sessionId, coreId);
    await this.adapter.halt(session.adapterSession, coreId);
    core.state = "Halted";
    core.active = true;
    this.logger.info("core halted", { sessionId, coreId, coreName: core.coreName });
    return this.getTargetStateUnlocked(sessionId, coreId);
  }

  /**
   * Open the F28P65x paired Flash programming boundary. Flash programming
   * decides what is written before application execution begins, so starting
   * any core while this boundary is open fails closed.
   */
  async beginPairedFlashProgramming(
    sessionId: string,
    options: { ownerCoreId: CoreId; targetCoreId: CoreId; flashBanks: number[] }
  ): Promise<Record<string, unknown>> {
    return this.exclusive(sessionId, async () => {
      const { session } = this.requireCore(sessionId, options.ownerCoreId);
      if (session.flashProgrammingWindow) {
        throw new DebugMcpError(
          "FlashProgrammingWindowActive",
          "A paired Flash programming boundary is already open for this session",
          { sessionId, openFlashProgrammingWindow: session.flashProgrammingWindow, requested: options }
        );
      }
      session.flashProgrammingWindow = {
        ownerCoreId: options.ownerCoreId,
        targetCoreId: options.targetCoreId,
        flashBanks: [...options.flashBanks],
        openedAt: new Date().toISOString()
      };
      this.logger.info("paired flash programming boundary opened", {
        sessionId,
        ...session.flashProgrammingWindow
      });
      return { sessionId, stage: "paired-flash", state: "open", ...session.flashProgrammingWindow };
    });
  }

  /** Close the paired Flash programming boundary and report what it contained. */
  async endPairedFlashProgramming(
    sessionId: string,
    outcome: { success: boolean; reason?: string } = { success: true }
  ): Promise<Record<string, unknown>> {
    return this.exclusive(sessionId, async () => {
      const session = this.requireSession(sessionId);
      const window = session.flashProgrammingWindow;
      delete session.flashProgrammingWindow;
      this.logger.info("paired flash programming boundary closed", {
        sessionId,
        success: outcome.success,
        ownerCoreId: window?.ownerCoreId,
        targetCoreId: window?.targetCoreId,
        flashBanks: window?.flashBanks
      });
      return {
        sessionId,
        stage: "paired-flash",
        state: "closed",
        success: outcome.success,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        ...(window ? { window } : {})
      };
    });
  }

  private assertFlashProgrammingBoundaryComplete(session: LogicalDebugSession, sessionId: string, coreId: CoreId): void {
    const flashProgrammingWindow = session.flashProgrammingWindow;
    if (!flashProgrammingWindow) {
      return;
    }
    throw new DebugMcpError(
      "FlashProgrammingWindowActive",
      "No application core may be started while the paired Flash programming boundary is open",
      {
        sessionId,
        coreId,
        stage: "paired-flash",
        ownerCoreId: flashProgrammingWindow.ownerCoreId,
        targetCoreId: flashProgrammingWindow.targetCoreId,
        flashBanks: flashProgrammingWindow.flashBanks,
        openedAt: flashProgrammingWindow.openedAt,
        targetMemoryWritten: false,
        nextAction: "Program both Flash images before starting any core; the boundary closes automatically when the paired Flash stage ends."
      }
    );
  }

  async resetCore(sessionId: string, coreId: CoreId, resetType: ResetType = "default"): Promise<ResetTargetState> {
    return this.exclusive(sessionId, async () => this.resetCoreUnlocked(sessionId, coreId, resetType));
  }

  private async resetCoreUnlocked(sessionId: string, coreId: CoreId, resetType: ResetType = "default"): Promise<ResetTargetState> {
    const { session, core } = this.requireCore(sessionId, coreId);
    session.watchView?.clear(resetType === "system" || resetType === "default" ? undefined : coreId);
    // Even a failed asynchronous reset may have changed the target PC.
    if (resetType === "system" || resetType === "default") {
      // System/default reset can affect peers, including disconnected CPU2.
      for (const affectedCore of session.cores.values()) affectedCore.pc = undefined;
    } else {
      core.pc = undefined;
    }
    const reset = await this.adapter.reset(session.adapterSession, coreId, resetType);
    const state = await this.getTargetStateUnlocked(sessionId, coreId);
    this.logger.info("core reset", { sessionId, coreId, coreName: core.coreName, resetType, reset });
    return { ...state, ...(reset ? { reset } : {}) };
  }

  async prepareFirmwareHandoff(sessionId: string, coreId: CoreId) {
    return this.exclusive(sessionId, async () => {
      const { session, core } = this.requireCore(sessionId, coreId);
      if (!this.adapter.prepareFirmwareHandoff) {
        throw new DebugMcpError("AdapterNotAvailable", "Adapter cannot suppress connect-time initialization", { coreId });
      }
      await this.adapter.prepareFirmwareHandoff(session.adapterSession, coreId);
      return { sessionId, coreId, coreName: core.coreName, gelInitializationDisabled: true };
    });
  }

  async getTargetState(sessionId: string, coreId: CoreId): Promise<TargetRunState> {
    return this.exclusive(sessionId, async () => this.getTargetStateUnlocked(sessionId, coreId));
  }

  private async getTargetStateUnlocked(sessionId: string, coreId: CoreId): Promise<TargetRunState> {
    const { session, core } = this.requireCore(sessionId, coreId);
    const state = await this.adapter.getState(session.adapterSession, coreId);
    core.connected = state.connected;
    core.state = state.state;
    return {
      coreId: core.coreId,
      coreName: core.coreName,
      connected: state.connected,
      state: state.state
    };
  }

  /** Read PC only when a caller explicitly asks for PC evidence. */
  private async readPcUnlocked(sessionId: string, coreId: CoreId): Promise<string> {
    const { session, core } = this.requireCore(sessionId, coreId);
    try {
      const pc = await this.adapter.readPc(session.adapterSession, coreId);
      core.pc = pc;
      session.watchView?.capture(coreId, [{ expression: "PC", success: true, value: pc }]);
      return pc;
    } catch (error) {
      session.watchView?.capture(coreId, [{ expression: "PC", success: false, error: toStructuredError(error) }]);
      throw error;
    }
  }

  async loadProgram(sessionId: string, coreId: CoreId, programUri: string): Promise<LoadedProgramInfo> {
    return this.loadProgramWithMap(sessionId, coreId, programUri);
  }

  async loadSymbols(sessionId: string, coreId: CoreId, programUri: string, mapUri?: string) {
    return this.exclusive(sessionId, async () => {
      const normalizedUri = this.normalizeArtifactUri(programUri);
      const normalizedMapUri = mapUri === undefined ? undefined : this.normalizeArtifactUri(mapUri);
      const { session, core } = this.requireCore(sessionId, coreId);
      try {
        await access(normalizedUri);
      } catch {
        throw new DebugMcpError("ProgramFileNotFound", `Symbol file was not found: ${normalizedUri}`, { programUri: normalizedUri });
      }
      if (!this.adapter.loadSymbols) {
        throw new DebugMcpError("AdapterNotAvailable", "The active debug adapter does not support symbol-only loading", {
          adapter: this.adapter.name,
          sessionId,
          coreId
        });
      }
      try {
        session.watchView?.clear(coreId);
        await this.adapter.loadSymbols(session.adapterSession, coreId, normalizedUri);
      } catch (error) {
        throw new DebugMcpError("ProgramLoadFailed", `Symbol-only load failed for core ${coreId}`, {
          coreId,
          programUri: normalizedUri,
          targetMemoryWritten: false,
          cause: toStructuredError(error)
        });
      }
      const metadata = await fileMetadata(normalizedUri);
      const info: LoadedProgramInfo = {
        sessionId,
        coreId,
        coreName: core.coreName,
        programUri: normalizedUri,
        ...(normalizedMapUri ? { mapUri: normalizedMapUri } : {}),
        loadedAt: new Date().toISOString(),
        fileMTime: metadata.fileMTime,
        fileSize: metadata.fileSize,
        sha256: metadata.sha256,
        symbolsLoaded: true,
        targetMemoryWritten: false,
        warning: "Symbols were loaded through this MCP; target memory was not written."
      };
      this.loadedPrograms.set(info);
      this.logger.info("symbols loaded without target programming", { sessionId, coreId, programUri: normalizedUri, sha256: metadata.sha256 });
      return {
        ...info,
        targetMemoryWritten: false,
        targetFlashVerified: false
      };
    });
  }

  async loadProgramWithMap(
    sessionId: string,
    coreId: CoreId,
    programUri: string,
    mapUri?: string,
    ramOwnershipPolicy: RamOwnershipPolicy = "require-map",
    fallbackGsRegions?: number[],
    allowDestructiveFlashReload = false
  ): Promise<LoadedProgramInfo> {
    return this.exclusive(sessionId, async () => {
      const program = { coreId, programUri, mapUri, ramOwnershipPolicy, fallbackGsRegions, allowDestructiveFlashReload };
      await this.assertDisjointFlashBanks(sessionId, [program]);
      return this.loadProgramWithMapUnlocked(sessionId, program);
    });
  }

  private async loadProgramWithMapUnlocked(
    sessionId: string,
    program: LoadProgramRequest,
    { pairedPrepared = false, skipCpu2Ownership = false, singleImage = true } = {}
  ): Promise<LoadedProgramInfo> {
    const { coreId, programUri, mapUri, binaryLoadAddress, flashBanks,
      ramOwnershipPolicy = "require-map", fallbackGsRegions, allowDestructiveFlashReload = false } = program;
    const normalizedUri = this.normalizeArtifactUri(programUri);
    const normalizedMapUri = mapUri === undefined ? undefined : this.normalizeArtifactUri(mapUri);
    const { session, core } = this.requireCore(sessionId, coreId);
    this.assertFlashLoadSessionAvailable(sessionId, coreId);
    try {
      await access(normalizedUri);
    } catch {
      throw new DebugMcpError("ProgramFileNotFound", `Program file was not found: ${normalizedUri}`, { programUri: normalizedUri });
    }
    const binaryImage = /\.bin$/i.test(normalizedUri);
    const flashImageWithoutSymbols = binaryImage || /\.hex$/i.test(normalizedUri);
    if (binaryImage) {
      if (binaryLoadAddress === undefined || !Number.isInteger(binaryLoadAddress) ||
          binaryLoadAddress < 0 || binaryLoadAddress > 0x3fffff) {
        throw new DebugMcpError("ProgramLoadInputInvalid", "A .bin image requires binaryLoadAddress as a C28x program-memory word address", {
          coreId, programUri: normalizedUri, binaryLoadAddress, targetMemoryWritten: false
        });
      }
      const file = await stat(normalizedUri);
      if (!file.isFile() || file.size === 0 || file.size % 2 !== 0 || binaryLoadAddress + file.size / 2 > 0x400000) {
        throw new DebugMcpError("ProgramLoadInputInvalid", "A C28x .bin image must contain complete 16-bit words within program-memory address space", {
          coreId, programUri: normalizedUri, binaryLoadAddress, fileSize: file.size, targetMemoryWritten: false
        });
      }
    } else if (binaryLoadAddress !== undefined) {
      throw new DebugMcpError("ProgramLoadInputInvalid", "binaryLoadAddress is only used for a .bin image", {
        coreId, programUri: normalizedUri, targetMemoryWritten: false
      });
    }
    const cpu2FlashImage = coreId === F28P65X_CPU2_CORE_ID && flashImageWithoutSymbols;
    if (cpu2FlashImage && (!flashBanks?.length || !session.cores.has(F28P65X_CPU1_CORE_ID))) {
      throw new DebugMcpError("ProgramLoadInputInvalid", "A CPU2 .hex/.bin image requires flashBanks and a CPU1 Flash owner in the session", {
        coreId, programUri: normalizedUri, targetMemoryWritten: false
      });
    }
    if (!cpu2FlashImage && flashBanks !== undefined) {
      throw new DebugMcpError("ProgramLoadInputInvalid", "flashBanks is only used for an F28P65x CPU2 .hex/.bin image", {
        coreId, programUri: normalizedUri, targetMemoryWritten: false
      });
    }
    const cpu2Banks = flashBanks === undefined ? undefined : normalizeF28P65xFlashBanks(flashBanks);
    await this.assertSafeFlashReload(
      sessionId,
      { coreId, programUri: normalizedUri, mapUri: normalizedMapUri, loadPolicy: "always", allowDestructiveFlashReload },
      allowDestructiveFlashReload
    );
    let ownershipNote: string | undefined;
    let flashLoadEvidence: Record<string, unknown> | undefined;
    const preparationStartedAt = performance.now();
    let adapterLoadStartedAt: number | undefined;
    let adapterLoadMs: number;
    try {
      if (pairedPrepared) {
        if (!session.flashProgrammingWindow?.prepared) {
          throw new DebugMcpError("FlashProgrammingWindowActive", "Paired Flash load has no prepared transaction", { sessionId, coreId });
        }
      } else {
        await this.refreshSessionForProgramLoad(sessionId, session, coreId);
      }
      ownershipNote = skipCpu2Ownership ? undefined : await this.prepareCpu2RamOwnership(
        sessionId, session, coreId, normalizedUri, normalizedMapUri, ramOwnershipPolicy, fallbackGsRegions, pairedPrepared, cpu2Banks);
      const limitFlashErase = !pairedPrepared && (flashImageWithoutSymbols ||
        (singleImage && coreId === F28P65X_CPU1_CORE_ID && core.coreName === "C28xx_CPU1"));
      const loadOptions = limitFlashErase || binaryLoadAddress !== undefined ? { binaryLoadAddress, limitFlashErase } : undefined;
      // Once a write is attempted, only a new success can justify skipping a future write.
      this.loadedPrograms.invalidateLatest(sessionId, coreId);
      session.watchView?.clear(coreId);
      adapterLoadStartedAt = performance.now();
      const loaded = await this.adapter.loadProgram(session.adapterSession, coreId, normalizedUri, loadOptions);
      adapterLoadMs = performance.now() - adapterLoadStartedAt;
      flashLoadEvidence = loaded?.flashLoadEvidence;
    } catch (error) {
      const elapsedAdapterLoadMs = adapterLoadStartedAt === undefined ? undefined : performance.now() - adapterLoadStartedAt;
      this.quarantineFailedFlashSession(session, coreId, normalizedUri, error);
      if (error instanceof DebugMcpError && (
        error.code === "OwnerCoreNotConnected" ||
        error.code === "CoreNotConnected" ||
        error.code === "FlashLoadPreparationUnsupported" ||
        error.code === "FlashOwnerCoreNotHalted" ||
        error.code === "FlashPreparationTimeout" ||
        error.code === "ProgramLoadSessionRefreshFailed"
      )) {
        throw error;
      }
      throw new DebugMcpError("ProgramLoadFailed", `Program load failed for core ${coreId}`, {
        coreId,
        programUri: normalizedUri,
        ...(elapsedAdapterLoadMs === undefined ? {} : { adapterLoadMs: elapsedAdapterLoadMs }),
        cause: toStructuredError(error)
      });
    }
    const metadata = await fileMetadata(normalizedUri);
    const loadTimingMs = { preparation: adapterLoadStartedAt - preparationStartedAt, adapterLoad: adapterLoadMs };
    const warnings = ["This info is guaranteed only if program was loaded through this MCP."];
    if (ownershipNote) {
      warnings.push(ownershipNote);
    }
    const info: LoadedProgramInfo = {
      sessionId,
      coreId,
      coreName: core.coreName,
      programUri: normalizedUri,
      ...(normalizedMapUri ? { mapUri: normalizedMapUri } : {}),
      ...(binaryLoadAddress === undefined ? {} : { binaryLoadAddress }),
      ...(cpu2Banks === undefined ? {} : { flashBanks: cpu2Banks }),
      loadedAt: new Date().toISOString(),
      fileMTime: metadata.fileMTime,
      fileSize: metadata.fileSize,
      sha256: metadata.sha256,
      symbolsLoaded: !flashImageWithoutSymbols,
      targetMemoryWritten: true,
      loadTimingMs,
      ...(flashLoadEvidence ? { flashLoadEvidence } : {}),
      warning: warnings.join(" ")
    };
    this.loadedPrograms.set(info);
    this.logger.info("program loaded", { sessionId, coreId, programUri: normalizedUri, sha256: info.sha256, loadTimingMs,
      ...(flashLoadEvidence ? { flashLoadEvidence } : {}) });
    return info;
  }

  private async refreshSessionForProgramLoad(
    sessionId: string,
    session: LogicalDebugSession,
    coreId: CoreId
  ): Promise<void> {
    if (!this.adapter.refreshSessionForProgramLoad) {
      return;
    }
    const refreshStartedAt = performance.now();
    const previousAdapterSession = session.adapterSession;
    const connectedCoreIds = Array.from(session.cores.values())
      .filter(candidate => candidate.connected)
      .map(candidate => candidate.coreId);
    let refreshedAdapterSession: AdapterSession;
    try {
      refreshedAdapterSession = await this.adapter.refreshSessionForProgramLoad(previousAdapterSession, coreId);
    } catch (error) {
      throw new DebugMcpError("ProgramLoadSessionRefreshFailed", `Failed to refresh the debugger session before loading core ${coreId}`, {
        sessionId,
        coreId,
        previousAdapterSessionId: previousAdapterSession.adapterSessionId,
        cause: toStructuredError(error)
      });
    }
    if (refreshedAdapterSession.adapterSessionId === previousAdapterSession.adapterSessionId) {
      return;
    }
    session.watchView?.clear();
    session.adapterSession = refreshedAdapterSession;
    for (const candidate of session.cores.values()) {
      candidate.connected = false;
      candidate.active = false;
      candidate.state = "Disconnected";
    }
    try {
      for (const connectedCoreId of connectedCoreIds) {
        const candidate = session.cores.get(connectedCoreId)!;
        await this.adapter.connect(refreshedAdapterSession, connectedCoreId);
        candidate.connected = true;
        candidate.active = true;
        candidate.state = "Connected";
      }
    } catch (error) {
      throw new DebugMcpError("ProgramLoadSessionRefreshFailed", `Failed to reconnect cores after refreshing the debugger session for core ${coreId}`, {
        sessionId,
        coreId,
        previousAdapterSessionId: previousAdapterSession.adapterSessionId,
        refreshedAdapterSessionId: refreshedAdapterSession.adapterSessionId,
        connectedCoreIds,
        cause: toStructuredError(error)
      });
    }
    this.logger.info("debugger session refreshed before program load", {
      sessionId,
      coreId,
      previousAdapterSessionId: previousAdapterSession.adapterSessionId,
      refreshedAdapterSessionId: refreshedAdapterSession.adapterSessionId,
      reconnectedCoreIds: connectedCoreIds,
      durationMs: performance.now() - refreshStartedAt
    });
  }

  private async prepareCpu2RamOwnership(
    sessionId: string,
    session: LogicalDebugSession,
    coreId: CoreId,
    programUri: string,
    mapUri: string | undefined,
    policy: RamOwnershipPolicy,
    fallbackGsRegions?: number[],
    pairedPrepared = false,
    explicitFlashBanks?: number[]
  ): Promise<string | undefined> {
    if (coreId !== F28P65X_CPU2_CORE_ID || !session.cores.has(F28P65X_CPU1_CORE_ID)) {
      return undefined;
    }
    if (policy === "skip" && !explicitFlashBanks) {
      return "CPU2 RAM ownership preparation was explicitly skipped.";
    }
    const ownership = explicitFlashBanks
      ? { actions: [], flashBanks: explicitFlashBanks, fallbackWarning: undefined }
      : await this.cpu2RamOwnershipActions(coreId, programUri, mapUri, policy, fallbackGsRegions);
    const actions = mergeOwnershipActions(ownership.actions);
    const flashBanks = ownership.flashBanks;
    if (actions.length === 0 && flashBanks.length === 0) {
      return ownership.fallbackWarning;
    }
    if (ownership.fallbackWarning) {
      this.logger.warn("cpu2 gs ram ownership using map fallback", {
        sessionId,
        programUri,
        mapUri,
        reason: ownership.fallbackWarning
      });
    }
    const ownerState = await this.adapter.getState(session.adapterSession, F28P65X_CPU1_CORE_ID);
    if (!ownerState.connected) {
      throw new DebugMcpError(
        "OwnerCoreNotConnected",
        "CPU1 must be connected before CPU2 GS RAM ownership can be written",
        {
          sessionId,
          ownerCoreId: F28P65X_CPU1_CORE_ID,
          targetCoreId: F28P65X_CPU2_CORE_ID,
          programUri,
          targetMemoryWritten: false,
          nextAction: "c2000_connectCores",
          connectCoreIds: [F28P65X_CPU1_CORE_ID, F28P65X_CPU2_CORE_ID]
        }
      );
    }
    if (flashBanks.length > 0 && !pairedPrepared) {
      if (!this.adapter.prepareFlashLoad) {
        throw new DebugMcpError(
          "FlashLoadPreparationUnsupported",
          "CPU2 Flash image requires Flash bank preparation, but the debug adapter does not implement prepareFlashLoad",
          {
            sessionId,
            targetCoreId: coreId,
            ownerCoreId: F28P65X_CPU1_CORE_ID,
            flashBanks,
            programUri,
            mapUri
          }
        );
      }
      // F28P65x paired Flash contract: the CPU1 on-chip Flash Plugin prepares
      // the shared Flash clock and bank mapping while CPU1 holds the target.
      // A running CPU1 application owns that mapping, so this fails closed
      // instead of halting the owner behind the workflow's back.
      if (ownerState.state !== "Halted") {
        throw new DebugMcpError(
          "FlashOwnerCoreNotHalted",
          "CPU2 Flash programming requires the CPU1 Flash Plugin owner to be halted; no Flash preparation or target write was attempted",
          {
            sessionId,
            ownerCoreId: F28P65X_CPU1_CORE_ID,
            targetCoreId: F28P65X_CPU2_CORE_ID,
            ownerState,
            targetState: await this.tryReadCoreState(session, F28P65X_CPU2_CORE_ID),
            flashBanks,
            programUri,
            mapUri,
            targetMemoryWritten: false,
            nextAction: "Halt CPU1 before preparing CPU2 Flash (c2000_haltCores), or use the paired Flash startup preset f28p65x-paired-flash, which never starts an application core before both images are programmed."
          }
        );
      }
      const preparation = await this.adapter.prepareFlashLoad(
        session.adapterSession,
        F28P65X_CPU1_CORE_ID,
        coreId,
        flashBanks
      );
      this.logger.info("cpu2 flash banks prepared", {
        sessionId,
        coreStage: "prepare-flash",
        ownerCoreId: F28P65X_CPU1_CORE_ID,
        targetCoreId: coreId,
        ownerState,
        flashBanks,
        ...(preparation?.flashLoadEvidence ? { flashLoadEvidence: preparation.flashLoadEvidence } : {})
      });
    }
    const writes: Array<{ address: number; requestedValue: number; writtenValue: number; rmw: boolean; memoryRegion: string }> = [];
    for (const action of actions) {
      let writtenValue = action.value;
      let rmw = false;
      if (this.adapter.readMemory) {
        try {
          const current = await this.adapter.readMemory(
            session.adapterSession,
            action.ownerCoreId,
            action.page,
            action.address,
            action.typeSize
          );
          writtenValue = current | action.value;
          rmw = true;
        } catch (error) {
          this.logger.warn("cpu2 gs ownership RMW read failed; writing absolute mask", {
            sessionId,
            address: action.address,
            value: action.value,
            error: toStructuredError(error)
          });
        }
      }
      await this.adapter.writeMemory(
        session.adapterSession,
        action.ownerCoreId,
        action.page,
        action.address,
        writtenValue,
        action.typeSize
      );
      writes.push({
        address: action.address,
        requestedValue: action.value,
        writtenValue,
        rmw,
        memoryRegion: action.memoryRegion
      });
    }
    this.logger.info("cpu2 gs ram ownership prepared", {
      sessionId,
      ownerCoreId: F28P65X_CPU1_CORE_ID,
      targetCoreId: F28P65X_CPU2_CORE_ID,
      fallback: Boolean(ownership.fallbackWarning),
      writes
    });
    return ownership.fallbackWarning;
  }

  /**
   * Best-effort peer state for a failure report. A diagnostic read must never
   * replace the failure that is being explained, so a failed read is reported
   * as evidence-incomplete instead of throwing.
   */
  private async tryReadCoreState(session: LogicalDebugSession, coreId: CoreId): Promise<Record<string, unknown>> {
    const core = session.cores.get(coreId);
    try {
      const state = await this.adapter.getState(session.adapterSession, coreId);
      return { coreId, coreName: state.coreName, connected: state.connected, state: state.state };
    } catch (error) {
      return { coreId, coreName: core?.coreName, state: core?.state, error: toStructuredError(error) };
    }
  }

  /**
   * A CCS CPU2 Flash load can erase the selected bank before the image is
   * accepted.  Once a session already has a resident CPU2 image, repeating a
   * load without an explicit confirmation is therefore not a safe retry.  The
   * check is host-only and runs before any target operation; a readable linker
   * map proves a RAM-only image is safe to reload, while missing/invalid map
   * evidence remains fail-closed.
   */
  private async findUnsafeFlashReloads(sessionId: string, programs: LoadProgramRequest[]): Promise<Record<string, unknown>[]> {
    const blocked: Record<string, unknown>[] = [];
    for (const program of programs) {
      if (program.coreId !== F28P65X_CPU2_CORE_ID || program.allowDestructiveFlashReload === true) {
        continue;
      }
      if (program.loadPolicy === "verify-mcp-registry" || program.loadPolicy === "verify-only") {
        continue;
      }
      const normalizedProgramUri = this.normalizeArtifactUri(program.programUri);
      try {
        await access(normalizedProgramUri);
      } catch {
        // Preserve the normal ProgramFileNotFound result for missing images.
        continue;
      }
      const latest = this.loadedPrograms.get(sessionId, program.coreId);
      const existing = latest ?? this.loadedPrograms.getProgrammed(sessionId, program.coreId);
      if (!existing) {
        continue;
      }
      if (program.loadPolicy === "if-changed" && existing.programUri === normalizedProgramUri) {
        try {
          const metadata = await fileMetadata(normalizedProgramUri);
          if (matchesLoadedProgram(program, normalizedProgramUri, metadata, latest)) {
            continue;
          }
        } catch {
          // Let the normal load path report a missing/unreadable program file.
        }
      }

      const mapUris = [...new Set([
        program.mapUri ? this.normalizeArtifactUri(program.mapUri) : undefined,
        existing.mapUri,
        mapPathForProgram(normalizedProgramUri)
      ].filter((value): value is string => typeof value === "string" && value.length > 0))];
      let parsedMapCount = 0;
      const flashBanks = new Set<number>();
      for (const mapUri of mapUris) {
        try {
          await access(mapUri);
          const parsed = parseLinkerMap(await readFile(mapUri, "utf8"), { coreId: F28P65X_CPU2_CORE_ID, coreName: "C28xx_CPU2", mapPath: mapUri });
          parsedMapCount += 1;
          for (const bank of flashOwnershipActionsForMap(parsed).flatMap(action => action.flashBanks)) {
            flashBanks.add(bank);
          }
        } catch {
          // An unreadable map is intentionally treated as unknown evidence.
        }
      }
      const rawFlashImage = /\.(hex|bin)$/i.test(normalizedProgramUri) || /\.(hex|bin)$/i.test(existing.programUri);
      if (!rawFlashImage && parsedMapCount > 0 && flashBanks.size === 0) {
        continue;
      }
      blocked.push({
        coreId: program.coreId,
        programUri: normalizedProgramUri,
        existingProgramUri: existing.programUri,
        mapUris,
        mapEvidence: rawFlashImage || parsedMapCount > 0 ? "flash" : "unavailable",
        flashBanks: [...flashBanks].sort((left, right) => left - right),
        targetMemoryWritten: false
      });
    }
    return blocked;
  }

  private async assertSafeFlashReload(
    sessionId: string,
    program: LoadProgramRequest,
    allowDestructiveFlashReload: boolean
  ): Promise<void> {
    if (allowDestructiveFlashReload) {
      return;
    }
    const blocked = await this.findUnsafeFlashReloads(sessionId, [program]);
    if (blocked.length === 0) {
      return;
    }
    throw new DebugMcpError(
      "DestructiveFlashReloadBlocked",
      "Repeated CPU2 Flash programming was blocked before CCS could erase a resident image",
      {
        sessionId,
        targetMemoryWritten: false,
        blocked: blocked[0],
        nextAction: "Use c2000_loadSymbols for resident Flash, or set allowDestructiveFlashReload=true only after confirming target ownership and an intentional erase/reprogram operation."
      }
    );
  }

  private assertFlashLoadSessionAvailable(sessionId: string, coreId: CoreId): void {
    if (coreId !== F28P65X_CPU2_CORE_ID) return;
    const session = this.requireSession(sessionId);
    const quarantine = session.flashLoadQuarantine;
    if (!quarantine) return;
    throw new DebugMcpError(
      "FlashLoadSessionQuarantined",
      "The debug session is quarantined after a CPU2 F28P65x Flash load failure; no further CPU2 program load was attempted",
      {
        sessionId,
        targetMemoryWritten: false,
        quarantine,
        nextAction: "Close this debug session, create a fresh session, and capture the first failure evidence before any intentional destructive reload."
      }
    );
  }

  private quarantineFailedFlashSession(
    session: LogicalDebugSession,
    coreId: CoreId,
    programUri: string,
    error: unknown
  ): void {
    if (coreId !== F28P65X_CPU2_CORE_ID || !isF28P65xFlashProgrammingFailure(error)) return;
    const structured = toStructuredError(error);
    const evidence = findF28P65xFlashEvidence(error);
    session.flashLoadQuarantine = {
      coreId,
      programUri,
      failedAt: new Date().toISOString(),
      failureClass: typeof evidence?.failureClass === "string"
        ? evidence.failureClass
        : structured.code === "FlashPreparationTimeout" ? "flash_operation_timeout" : "flash_load_failure",
      errorCode: structured.code,
      message: structured.message.slice(0, 512)
    };
    this.logger.warn("debug session quarantined after CPU2 Flash load failure", {
      sessionId: session.sessionId,
      ...session.flashLoadQuarantine
    });
  }

  async readEpwmTrip(input: EpwmTripRequest) {
    const { sessionId, coreId, epwm } = input;
    return this.exclusive(sessionId, async () => {
      const { session, core } = this.requireCore(sessionId, coreId);
      if (!(await this.getTargetStateUnlocked(sessionId, coreId)).connected) {
        throw new DebugMcpError("CoreNotConnected", "Trip capture requires a connected core");
      }
      if (!this.adapter.readMemory && !this.adapter.readMemoryBatch) {
        throw new DebugMcpError("MemoryReadFailed", "Adapter does not support trip status reads");
      }
      const definitions = tripRegisters(input);
      const readings = await this.readMemoryRequests(session.adapterSession, coreId, "DATA",
        definitions.map(({ address }) => ({ address, typeSize: 16 })));
      const registers = definitions.map((register, i) => decodeTripRegister(register, readings[i]!));
      const routes = input.routes.map(route => {
        const status = registers.find(register => register.name === `CMPSS${route.cmpss}.COMPSTS`);
        return { ...route, ostFlagSet: registers[1].fields?.[route.source] ?? null,
          cbcFlagSet: registers[2].fields?.[route.source] ?? null, latchSet: status?.fields?.[route.comparator === "high" ? "COMPHLATCH" : "COMPLLATCH"] ?? null };
      });
      const complete = registers.every(register => register.raw !== null);
      return { sessionId, coreId, coreName: core.coreName, epwm, success: complete, partial: !complete,
        registers, routes, routeSource: "caller-project-routing", atomic: false, firstSource: null,
        ...(!complete ? { error: { code: "TripCaptureIncomplete", message: "Some status words could not be read" } } : {}) };
    });
  }

  async readMemory(sessionId: string, coreId: CoreId, page: string, address: number, typeSize: number): Promise<number> {
    return this.exclusive(sessionId, async () => {
      const { session } = this.requireCore(sessionId, coreId);
      if (!this.adapter.readMemory) {
        throw new DebugMcpError("MemoryReadFailed", "Debug adapter does not implement readMemory", {
          adapter: this.adapter.name,
          coreId
        });
      }
      return this.adapter.readMemory(session.adapterSession, coreId, page, address, typeSize);
    });
  }

  /**
   * Narrow manager-level primitive for worker-owned, capability-gated register
   * backends (for example ERAD). It is intentionally not exposed as an
   * arbitrary-address MCP tool.
   */
  async writeMemory(
    sessionId: string,
    coreId: CoreId,
    page: string,
    address: number,
    value: number,
    typeSize: number
  ): Promise<void> {
    return this.exclusive(sessionId, async () => {
      const { session } = this.requireCore(sessionId, coreId);
      await this.adapter.writeMemory(session.adapterSession, coreId, page, address, value, typeSize);
    });
  }

  async verifyRuntimeRamOwnership(
    sessionId: string,
    actions: RamOwnershipAction[]
  ): Promise<{
    requested: true;
    applicable: boolean;
    supported: boolean;
    skipped: boolean;
    matched?: boolean;
    source?: "MEMCFG_GSXMSEL";
    register?: "MEMCFG_GSXMSEL";
    ownerCoreId?: number;
    targetCoreId?: number;
    page?: string;
    typeSize?: number;
    address?: number;
    expectedMask?: number;
    actualValue?: number;
    reason?: string;
    reads?: Array<{ address: number; value: number; expectedBits: number }>;
  }> {
    return this.exclusive(sessionId, async () => {
      if (actions.length === 0) {
        return {
          requested: true as const,
          applicable: false,
          supported: true,
          skipped: true,
          source: "MEMCFG_GSXMSEL" as const,
          register: "MEMCFG_GSXMSEL" as const,
          reason: "No ownership actions to verify."
        };
      }
      if (!this.adapter.readMemory) {
        return {
          requested: true as const,
          applicable: true,
          supported: false,
          skipped: true,
          source: "MEMCFG_GSXMSEL" as const,
          register: "MEMCFG_GSXMSEL" as const,
          reason: "Debug adapter does not implement readMemory for MEMCFG verification."
        };
      }
      const expectedMask = actions.reduce((mask, action) => mask | action.value, 0);
      const address = actions[0]!.address;
      const ownerCoreId = actions[0]!.ownerCoreId;
      const page = actions[0]!.page;
      const typeSize = actions[0]!.typeSize;
      const { session } = this.requireCore(sessionId, ownerCoreId);
      const actualValue = await this.adapter.readMemory!(session.adapterSession, ownerCoreId, page, address, typeSize);
      const matched = (actualValue & expectedMask) === expectedMask;
      if (!matched) {
        throw new DebugMcpError("RamOwnershipVerifyFailed", "Runtime MEMCFG GS ownership bits did not match expected mask", {
          sessionId,
          source: "MEMCFG_GSXMSEL",
          register: "MEMCFG_GSXMSEL",
          ownerCoreId,
          targetCoreId: actions[0]!.targetCoreId,
          page,
          typeSize,
          address,
          expectedMask,
          actualValue
        });
      }
      return {
        requested: true as const,
        applicable: true,
        supported: true,
        skipped: false,
        matched: true,
        source: "MEMCFG_GSXMSEL" as const,
        register: "MEMCFG_GSXMSEL" as const,
        ownerCoreId,
        targetCoreId: actions[0]!.targetCoreId,
        page,
        typeSize,
        address,
        expectedMask,
        actualValue,
        reads: [{ address, value: actualValue, expectedBits: expectedMask }]
      };
    });
  }

  private async cpu2RamOwnershipActions(
    coreId: CoreId,
    programUri: string,
    mapUri: string | undefined,
    policy: RamOwnershipPolicy,
    fallbackGsRegions?: number[]
  ): Promise<{ actions: RamOwnershipAction[]; flashBanks: number[]; fallbackUsed: boolean; fallbackWarning?: string }> {
    const candidateMap = mapUri ?? mapPathForProgram(programUri);
    if (candidateMap) {
      try {
        await access(candidateMap);
        const parsed = parseLinkerMap(await readFile(candidateMap, "utf8"), { coreId, coreName: "C28xx_CPU2", mapPath: candidateMap });
        const actions = ownershipActionsForMap(parsed);
        const flashBanks = [...new Set(
          flashOwnershipActionsForMap(parsed).flatMap(action => action.flashBanks)
        )].sort((left, right) => left - right);
        return { actions, flashBanks, fallbackUsed: false };
      } catch (error) {
        if (policy === "require-map") {
          throw new DebugMcpError(mapUri ? "RamOwnershipMapParseFailed" : "RamOwnershipMapUnavailable", `CPU2 RAM ownership requires a readable linker map: ${candidateMap}`, { mapUri: candidateMap, cause: toStructuredError(error) });
        }
      }
    }
    if (policy !== "explicit-fallback" || !fallbackGsRegions?.length) {
      throw new DebugMcpError("RamOwnershipEvidenceRequired", "CPU2 program load requires linker-map evidence or an explicit fallback GS RAM policy", { programUri, mapUri: candidateMap });
    }
    const reason =
      "CPU2 RAM ownership used caller-authorized fallback GS regions because linker-map evidence was unavailable.";
    return {
      actions: fallbackGsRegions.map(gsIndex => ({
        ownerCoreId: F28P65X_CPU1_CORE_ID,
        targetCoreId: F28P65X_CPU2_CORE_ID,
        targetCoreName: "C28xx_CPU2",
        memoryRegion: `RAMGS${gsIndex}`,
        gsIndex,
        page: "DATA",
        address: F28P65X_MEMCFG_GSXMSEL_ADDRESS,
        value: 1 << gsIndex,
        typeSize: 32,
        reason
      })),
      flashBanks: [],
      fallbackUsed: true,
      fallbackWarning: reason
    };
  }

  /** One queue-held F28P65x transaction: a fresh DSS context, both cores halted,
   * one shared Flash configuration, then two loads without any intervening
   * debug command or session refresh. */
  async loadPairedFlashPrograms(sessionId: string, input: {
    cpu1: LoadProgramRequest; cpu2: LoadProgramRequest; resetType: ResetType;
  }) {
    return this.exclusive(sessionId, async () => {
      const { cpu1, cpu2 } = input;
      if (cpu1.coreId !== F28P65X_CPU1_CORE_ID || cpu2.coreId !== F28P65X_CPU2_CORE_ID ||
          !cpu1.mapUri || !cpu2.mapUri ||
          [cpu1, cpu2].some(program => /\.(hex|bin)$/i.test(this.normalizeArtifactUri(program.programUri))) ||
          input.resetType !== "cpu" ||
          [cpu1.loadPolicy, cpu2.loadPolicy].some(policy => policy && policy !== "always")) {
        throw new DebugMcpError("PairedFlashContractInvalid", "Paired Flash requires CPU1/CPU2 programs, both linker maps, CPU reset, and real program loads", {
          sessionId, resetType: input.resetType, targetMemoryWritten: false
        });
      }
      const session = this.requireSession(sessionId);
      if (session.flashProgrammingWindow || session.flashLoadQuarantine) {
        throw new DebugMcpError("FlashProgrammingWindowActive", "Paired Flash session is already active or quarantined", {
          sessionId, flashLoadQuarantine: session.flashLoadQuarantine
        });
      }
      if (this.adapter.supportsPairedFlash === false || !this.adapter.preparePairedFlash || !this.adapter.verifyPairedFlash) {
        throw new DebugMcpError("FlashLoadPreparationUnsupported", "Adapter lacks atomic paired Flash preparation and verification", {
          sessionId, targetMemoryWritten: false
        });
      }
      const cpu1Map = this.normalizeArtifactUri(cpu1.mapUri);
      const cpu2Map = this.normalizeArtifactUri(cpu2.mapUri);
      let cpu1Banks: number[];
      let cpu2Banks: number[];
      try {
        const [cpu1Text, cpu2Text] = await Promise.all([readFile(cpu1Map, "utf8"), readFile(cpu2Map, "utf8")]);
        cpu1Banks = normalizeF28P65xFlashBanks(parseLinkerMap(cpu1Text, {
          coreId: 0, mapPath: cpu1Map
        }).usedFlashBanks.map(region => region.bankIndex));
        cpu2Banks = normalizeF28P65xFlashBanks(parseLinkerMap(cpu2Text, {
          coreId: 2, mapPath: cpu2Map
        }).usedFlashBanks.map(region => region.bankIndex));
      } catch (error) {
        throw new DebugMcpError("PairedFlashMapInvalid", "Both paired Flash linker maps must be readable and parseable", {
          sessionId, cpu1Map, cpu2Map, targetMemoryWritten: false, cause: toStructuredError(error)
        });
      }
      const overlap = cpu1Banks.filter(bank => cpu2Banks.includes(bank));
      if (!cpu1Banks.length || !cpu2Banks.length || overlap.length) {
        throw new DebugMcpError("PairedFlashMapInvalid", "Paired Flash maps need disjoint, nonempty bank sets", {
          sessionId, cpu1Banks, cpu2Banks, overlap, targetMemoryWritten: false,
          ...(overlap.length ? { nextAction: "For a single CPU1 Flash image, use c2000_loadProgram on CPU1 only." } : {})
        });
      }
      await Promise.all([access(this.normalizeArtifactUri(cpu1.programUri)), access(this.normalizeArtifactUri(cpu2.programUri))]);
      this.assertFlashLoadSessionAvailable(sessionId, 2);
      await this.assertSafeFlashReload(sessionId, cpu2, cpu2.allowDestructiveFlashReload === true);
      await this.assertProgramLoadConnectivity(sessionId, [cpu1, cpu2]);

      session.flashProgrammingWindow = { ownerCoreId: 0, targetCoreId: 2, flashBanks: cpu2Banks,
        openedAt: new Date().toISOString() };
      let flashTouched = false;
      try {
        // CCS replaces its DSS session on CPU1 load. Do that once, before
        // halt/reset and all Flash Plugin configuration.
        await this.refreshSessionForProgramLoad(sessionId, session, 0);
        const haltResults: BatchItemResult[] = [];
        for (const coreId of [0, 2]) {
          const state = await this.haltCoreUnlocked(sessionId, coreId);
          if (!state.connected || state.state !== "Halted") throw new DebugMcpError("FlashCoreNotHalted", "Core did not halt before paired Flash", { coreId, state });
          haltResults.push({ ...state, success: true });
        }
        const resetResults: BatchItemResult[] = [];
        for (const coreId of [0, 2]) {
          const state = await this.resetCoreUnlocked(sessionId, coreId, input.resetType);
          if (!state.connected || state.state !== "Halted") throw new DebugMcpError("FlashCoreNotHalted", "Core did not halt after paired Flash reset", { coreId, state });
          resetResults.push({ ...state, success: true });
        }
        for (const coreId of [0, 2]) {
          const state = await this.getTargetStateUnlocked(sessionId, coreId);
          if (!state.connected || state.state !== "Halted") throw new DebugMcpError("FlashCoreNotHalted", "Core was not halted at Flash preparation", { coreId, state });
        }
        flashTouched = true;
        const preparationStartedAt = performance.now();
        const preparation = await this.adapter.preparePairedFlash(session.adapterSession, 0, 2, cpu1Banks, cpu2Banks);
        session.flashProgrammingWindow.prepared = true;
        await this.adapter.verifyPairedFlash(session.adapterSession, 0, 2, cpu1Banks, cpu2Banks);
        // CPU2 GS ownership must be set before the first Flash load as well.
        await this.prepareCpu2RamOwnership(sessionId, session, 2, this.normalizeArtifactUri(cpu2.programUri), cpu2Map,
          cpu2.ramOwnershipPolicy ?? "require-map", cpu2.fallbackGsRegions, true);
        const cpu1LoadStartedAt = performance.now();
        const cpu1Info = await this.loadProgramWithMapUnlocked(sessionId, { ...cpu1, mapUri: cpu1Map }, { pairedPrepared: true });
        const cpu1LoadMs = performance.now() - cpu1LoadStartedAt;
        const ownerStateAfterCpu1Load = await this.getTargetStateUnlocked(sessionId, 0);
        const cpu2StateAfterCpu1Load = await this.getTargetStateUnlocked(sessionId, 2);
        if (ownerStateAfterCpu1Load.state !== "Halted" || cpu2StateAfterCpu1Load.state !== "Halted" ||
            !ownerStateAfterCpu1Load.connected || !cpu2StateAfterCpu1Load.connected) {
          throw new DebugMcpError("FlashCoreNotHalted", "Both cores must remain halted between paired Flash loads", {
            ownerStateAfterCpu1Load, cpu2StateAfterCpu1Load
          });
        }
        const beforeCpu2 = await this.adapter.verifyPairedFlash(session.adapterSession, 0, 2, cpu1Banks, cpu2Banks);
        const cpu2LoadStartedAt = performance.now();
        const cpu2Info = await this.loadProgramWithMapUnlocked(sessionId, { ...cpu2, mapUri: cpu2Map },
          { pairedPrepared: true, skipCpu2Ownership: true });
        return {
          initialHalt: { sessionId, sequential: true, results: haltResults },
          reset: { sessionId, sequential: true, results: resetResults },
          load: { sessionId, results: [
            { ...cpu1Info, success: true, loaded: true, skipped: false },
            { ...cpu2Info, success: true, loaded: true, skipped: false }
          ] },
          preparation: preparation?.flashLoadEvidence,
          beforeCpu2: beforeCpu2?.flashLoadEvidence,
          performance: { flashPreparationMs: cpu1LoadStartedAt - preparationStartedAt, cpu1LoadMs, cpu2LoadMs: performance.now() - cpu2LoadStartedAt },
          ownerStateAfterCpu1Load,
          cpu1Banks, cpu2Banks,
          bankOwners: Array.from({ length: 5 }, (_, bank) => ({
            bank, owner: cpu2Banks.includes(bank) ? "CPU2" : "CPU1",
            programmed: cpu1Banks.includes(bank) || cpu2Banks.includes(bank)
          }))
        };
      } catch (error) {
        if (flashTouched && !session.flashLoadQuarantine) {
          const structured = toStructuredError(error);
          session.flashLoadQuarantine = {
            coreId: 2, programUri: this.normalizeArtifactUri(cpu2.programUri),
            failedAt: new Date().toISOString(), failureClass: "paired_flash_failure",
            errorCode: structured.code, message: structured.message
          };
        }
        if (flashTouched) {
          try {
            await this.adapter.disposeSession?.(session.adapterSession);
            session.adapterDisposed = true;
          } catch (disposeError) {
            this.logger.warn("failed to close quarantined paired Flash DSS session", toStructuredError(disposeError));
          }
        }
        throw error;
      } finally {
        delete session.flashProgrammingWindow;
      }
    });
  }

  async loadPrograms(sessionId: string, programs: LoadProgramRequest[]) {
    return this.exclusive(sessionId, async () => {
      if (programs.some(program => program.coreId === F28P65X_CPU2_CORE_ID && program.loadPolicy !== "verify-mcp-registry" && program.loadPolicy !== "verify-only")) {
        this.assertFlashLoadSessionAvailable(sessionId, F28P65X_CPU2_CORE_ID);
      }
      const targetLoads = await this.programsForTargetLoad(sessionId, programs);
      const unsafeFlashReloads = await this.findUnsafeFlashReloads(sessionId, targetLoads);
      if (unsafeFlashReloads.length > 0) {
        throw new DebugMcpError(
          "DestructiveFlashReloadBlocked",
          "Repeated CPU2 Flash programming was blocked before any target load; use c2000_loadSymbols for a resident image or explicitly authorize the destructive reload",
          {
            sessionId,
            targetMemoryWritten: false,
            blocked: unsafeFlashReloads,
            nextAction: "Use c2000_loadSymbols for resident Flash, or set allowDestructiveFlashReload=true only after confirming target ownership and an intentional erase/reprogram operation."
          }
        );
      }
      await this.assertDisjointFlashBanks(sessionId, targetLoads);
      await this.assertProgramLoadConnectivity(sessionId, targetLoads);
      const results: BatchItemResult[] = [];
      const checkedForTargetLoad = new Set(targetLoads);
      for (const program of programs) {
        try {
          const normalizedUri = this.normalizeArtifactUri(program.programUri);
          const registryVerification = program.loadPolicy === "verify-mcp-registry" || program.loadPolicy === "verify-only";
          // Reuse a preflight skip. A host file change must never turn that skip
          // into a write on a core omitted from the target preflight.
          let unchanged = !checkedForTargetLoad.has(program);
          if (registryVerification || !unchanged) {
            const existing = this.loadedPrograms.get(sessionId, program.coreId);
            const metadata = await fileMetadata(normalizedUri);
            unchanged = matchesLoadedProgram(program, normalizedUri, metadata, existing);
          }
          if (registryVerification || (program.loadPolicy === "if-changed" && unchanged)) {
            results.push({
              coreId: program.coreId,
              coreName: this.requireCore(sessionId, program.coreId).core.coreName,
              success: !registryVerification || unchanged,
              programUri: normalizedUri,
              loaded: false,
              skipped: true,
              skipReason: unchanged ? "program-unchanged" : "mcp-registry-verification-failed",
              ...(registryVerification ? {
                verificationScope: "mcp-session-loaded-program-registry",
                targetFlashVerified: false,
                deprecatedPolicyAliasUsed: program.loadPolicy === "verify-only"
              } : {})
            });
            continue;
          }
          const info = await this.loadProgramWithMapUnlocked(sessionId, program, { singleImage: programs.length === 1 });
          results.push({ ...info, success: true, loaded: true, skipped: false });
        } catch (error) {
          results.push({ coreId: program.coreId, success: false, programUri: program.programUri, error: toStructuredError(error) });
          this.logger.error("program load failed", toStructuredError(error));
        }
      }
      return { sessionId, results };
    });
  }

  private async assertDisjointFlashBanks(sessionId: string, programs: LoadProgramRequest[]): Promise<void> {
    const cpu1 = programs.filter(program => program.coreId === F28P65X_CPU1_CORE_ID);
    const cpu2 = programs.filter(program => program.coreId === F28P65X_CPU2_CORE_ID);
    if (cpu1.length === 0 && cpu2.length === 0) return;
    for (const [coreId, requests] of [[F28P65X_CPU1_CORE_ID, cpu1], [F28P65X_CPU2_CORE_ID, cpu2]] as const) {
      if (requests.length > 0) continue;
      const resident = this.loadedPrograms.getProgrammed(sessionId, coreId);
      if (resident) requests.push(resident);
    }
    if (cpu1.length === 0 || cpu2.length === 0) return;

    const readBanks = async (program: LoadProgramRequest) => {
      if (program.flashBanks?.length) return program.flashBanks;
      const mapPath = program.mapUri === undefined
        ? mapPathForProgram(this.normalizeArtifactUri(program.programUri))
        : this.normalizeArtifactUri(program.mapUri);
      if (!mapPath) return [];
      try {
        const map = parseLinkerMap(await readFile(mapPath, "utf8"), { coreId: program.coreId, mapPath });
        const banks = map.usedFlashBanks.map(region => region.bankIndex);
        // Custom linker regions such as APP_FLASH can span more than one bank.
        for (const region of map.memoryRegions) {
          if (region.used === 0 || !/(?:^|_)FLASH(?:_|$)/i.test(region.name) ||
              map.usedFlashBanks.some(bank => bank.name === region.name)) continue;
          const sections = map.sections.filter(section => section.memoryRegion === region.name && section.length > 0);
          for (let bank = 0; bank < F28P65X_FLASH_BANK_COUNT; bank++) {
            const start = F28P65X_FLASH_FIRST_WORD_ADDRESS + bank * F28P65X_FLASH_BANK_WORDS;
            if ((sections.length > 0 ? sections : [region]).some(range =>
              range.origin < start + F28P65X_FLASH_BANK_WORDS && range.origin + range.length > start)) {
              banks.push(bank);
            }
          }
        }
        return banks;
      } catch {
        // Missing evidence stays with the existing per-image load validation.
        return [];
      }
    };
    const [cpu1Banks, cpu2Banks] = await Promise.all([
      Promise.all(cpu1.map(readBanks)), Promise.all(cpu2.map(readBanks))
    ]);
    const overlap = [...new Set(cpu1Banks.flat())].filter(bank => cpu2Banks.some(banks => banks.includes(bank)));
    if (overlap.length > 0) {
      throw new DebugMcpError("PairedFlashMapInvalid", "CPU1 and CPU2 Flash images use the same bank", {
        sessionId, overlap, targetMemoryWritten: false,
        nextAction: "For a single CPU1 Flash image, use c2000_loadProgram on CPU1 only. For two Flash images, use disjoint banks."
      });
    }
  }

  /**
   * Read connectivity for the whole target-load batch before the first load.
   * This prevents a connected CPU1 image from being programmed when CPU2 is
   * still held by the debugger (or vice versa), and gives callers a direct
   * connect-next action instead of a late per-item failure.
   */
  private async assertProgramLoadConnectivity(sessionId: string, programs: LoadProgramRequest[]): Promise<void> {
    const targetCoreIds = [...new Set(programs.map(program => program.coreId))];
    if (targetCoreIds.length === 0) return;

    const failedCores: Array<Record<string, unknown>> = [];
    for (const coreId of targetCoreIds) {
      // Keep CoreNotFound as a per-item result in the existing batch path.
      if (!this.sessions.get(sessionId)?.cores.has(coreId)) continue;
      try {
        const state = await this.getTargetStateUnlocked(sessionId, coreId);
        if (!state.connected) {
          failedCores.push({
            coreId,
            coreName: state.coreName,
            state: state.state,
            connected: false
          });
        }
      } catch (error) {
        failedCores.push({
          coreId,
          error: toStructuredError(error)
        });
      }
    }
    if (failedCores.length === 0) return;

    throw new DebugMcpError(
      "CoreNotConnected",
      "All target cores must be connected before a batch program load; no program load was attempted",
      {
        sessionId,
        targetMemoryWritten: false,
        failedCores,
        checkedCoreIds: targetCoreIds,
        nextAction: "c2000_connectCores",
        connectCoreIds: targetCoreIds
      }
    );
  }

  /**
   * An unchanged `if-changed` item is a host-side registry decision and does
   * not need a live target. Every other item remains in the preflight set so
   * a batch cannot partially program before a disconnected peer is found.
   */
  private async programsForTargetLoad(sessionId: string, programs: LoadProgramRequest[]): Promise<LoadProgramRequest[]> {
    const targetLoads: LoadProgramRequest[] = [];
    const potentialWriteCores = new Set<CoreId>();
    for (const program of programs) {
      if (program.loadPolicy === "verify-mcp-registry" || program.loadPolicy === "verify-only") {
        continue;
      }
      if (program.loadPolicy === "if-changed" && !potentialWriteCores.has(program.coreId)) {
        try {
          const normalizedUri = this.normalizeArtifactUri(program.programUri);
          const existing = this.loadedPrograms.get(sessionId, program.coreId);
          if (existing?.programUri === normalizedUri &&
              matchesLoadedProgram(program, normalizedUri, await fileMetadata(normalizedUri), existing)) {
            continue;
          }
        } catch {
          // Let the per-item path report the host artifact error.
        }
      }
      targetLoads.push(program);
      potentialWriteCores.add(program.coreId);
    }
    return targetLoads;
  }

  async connectCores(sessionId: string, coreIds: CoreId[]) {
    return this.batchCoreOperation(sessionId, coreIds, coreId => this.connectTargetUnlocked(sessionId, coreId), "connected");
  }

  async haltCores(sessionId: string, coreIds: CoreId[]) {
    return this.batchCoreOperation(sessionId, coreIds, coreId => this.haltCoreUnlocked(sessionId, coreId), "Halted");
  }

  async resetCores(sessionId: string, coreIds: CoreId[], resetType: ResetType = "default") {
    return this.batchCoreOperation(sessionId, coreIds, coreId => this.resetCoreUnlocked(sessionId, coreId, resetType), "Halted");
  }

  async runCores(sessionId: string, coreIds: CoreId[]) {
    return this.batchCoreOperation(sessionId, coreIds, coreId => this.runCoreUnlocked(sessionId, coreId), "Running");
  }

  async getMulticoreSnapshot(sessionId: string, coreIds?: CoreId[]): Promise<{ sessionId: string; cores: CoreSnapshot[] }> {
    return this.exclusive(sessionId, async () => this.getMulticoreSnapshotUnlocked(sessionId, coreIds));
  }

  private async getMulticoreSnapshotUnlocked(sessionId: string, coreIds?: CoreId[]): Promise<{ sessionId: string; cores: CoreSnapshot[] }> {
    const session = this.requireSession(sessionId);
    const cores: CoreSnapshot[] = [];
    const selectedCores = coreIds === undefined
      ? Array.from(session.cores.values())
      : coreIds.map(coreId => this.requireCore(sessionId, coreId).core);
    for (const core of selectedCores) {
      const state = await this.getTargetStateUnlocked(sessionId, core.coreId);
      const pc = state.connected
        ? await this.readPcUnlocked(sessionId, core.coreId)
        : core.pc;
      const loadedProgramInfo = this.loadedPrograms.get(sessionId, core.coreId);
      cores.push({
        coreId: core.coreId,
        coreName: core.coreName,
        name: core.coreName,
        connected: state.connected,
        state: state.state,
        pc,
        loadedProgram: loadedProgramInfo?.programUri,
        loadedProgramInfo
      });
    }
    return { sessionId, cores };
  }

  async evaluateMany(sessionId: string, coreId: CoreId, expressions: string[]): Promise<EvaluateResult[]> {
    return this.exclusive(sessionId, async () => this.evaluateManyUnlocked(sessionId, coreId, expressions));
  }

  async evaluateManyWithTimeout(
    sessionId: string,
    coreId: CoreId,
    expressions: string[],
    timeoutMs: number,
    options?: { diagnostics?: "full" | "errors-only" }
  ): Promise<EvaluateResult[]> {
    return this.exclusive(
      sessionId,
      async () => this.evaluateManyUnlocked(sessionId, coreId, expressions, timeoutMs, options)
    );
  }

  private async readMemoryRequests(
    session: AdapterSession,
    coreId: CoreId,
    page: string,
    reads: MemoryReadRequest[],
    timeoutMs?: number,
    options?: { diagnostics?: "full" | "errors-only" }
  ): Promise<MemoryReadResult[]> {
    const readBatch = this.adapter.readMemoryBatch?.bind(this.adapter);
    const batchSize = readBatch ? 32 : 1;
    const results: MemoryReadResult[] = [];
    for (let offset = 0; offset < reads.length; offset += batchSize) {
      const batch = reads.slice(offset, offset + batchSize);
      try {
        if (readBatch && batch.length > 1) {
          const readings = await readBatch(session, coreId, page, batch, timeoutMs, options);
          for (let i = 0; i < batch.length; i++) {
            results.push(readings[i] ?? { error: { code: "MemoryReadFailed", message: "Memory batch omitted this read" } });
          }
        } else {
          const { address, typeSize } = batch[0]!;
          results.push({ value: await this.adapter.readMemory!(session, coreId, page, address, typeSize) });
        }
      } catch (error) {
        // A register may change on read, so never replay a failed batch.
        const failure = toStructuredError(error);
        results.push(...batch.map(() => ({ error: failure })));
      }
    }
    return results;
  }

  private async evaluateManyUnlocked(
    sessionId: string,
    coreId: CoreId,
    expressions: string[],
    timeoutMs?: number,
    options?: { diagnostics?: "full" | "errors-only" }
  ): Promise<EvaluateResult[]> {
    const { session } = this.requireCore(sessionId, coreId);
    const uniqueExpressions = [...new Set(expressions)];
    const results = new Map<string, EvaluateResult>();
    const evaluatorExpressions: string[] = [];
    const memoryExpressions: Array<{ expression: string; request: RawMemoryExpression }> = [];
    for (const expression of uniqueExpressions) {
      const rawMemory = parseRawMemoryExpression(expression);
      if (rawMemory && this.adapter.readMemory) {
        memoryExpressions.push({ expression, request: rawMemory });
      } else {
        evaluatorExpressions.push(expression);
      }
    }
    if (memoryExpressions.length > 0) {
      const reads = memoryExpressions.map(({ request: { address, typeSize } }) => ({ address, typeSize }));
      const readings = await this.readMemoryRequests(session.adapterSession, coreId, "DATA", reads, timeoutMs, options);
      for (const [index, { expression, request }] of memoryExpressions.entries()) {
        const reading = readings[index]!;
        if ("error" in reading) {
          results.set(expression, { expression, success: false, error: reading.error });
          this.logger.warn("raw memory expression read failed", { sessionId, coreId, expression, error: reading.error });
          continue;
        }
        results.set(expression, {
          expression, success: true, value: String(normalizeRawMemoryValue(reading.value, request.typeSize)),
          type: request.typeName, address: request.addressText
        });
      }
    }

    if (evaluatorExpressions.length > 0 && this.adapter.evaluateExpressions) {
      try {
        const evaluated = await this.adapter.evaluateExpressions(
          session.adapterSession,
          coreId,
          evaluatorExpressions,
          timeoutMs,
          options
        );
        for (const result of evaluated) {
          if (typeof result.expression === "string") results.set(result.expression, result);
        }
      } catch (error) {
        this.logger.warn("batch expression evaluation failed", { sessionId, coreId, error: toStructuredError(error) });
      }
    }

    for (const expression of evaluatorExpressions) {
      if (results.has(expression)) continue;
      try {
        const result = await this.adapter.evaluateExpression(session.adapterSession, coreId, expression);
        results.set(expression, result);
        this.logger.debug("expression evaluated", { sessionId, coreId, expression, result });
      } catch (error) {
        const structured = toStructuredError(error);
        results.set(expression, { expression, success: false, error: structured });
        this.logger.warn("expression evaluation failed", { sessionId, coreId, expression, error: structured });
      }
    }
    const ordered = uniqueExpressions.map(expression => results.get(expression) ?? {
      expression,
      success: false,
      error: {
        code: "ExpressionEvaluateFailed",
        message: "Expression evaluator returned no result",
        details: { sessionId, coreId, expression }
      }
    });
    session.watchView?.capture(coreId, ordered);
    return ordered;
  }

  async assignExpression(
    sessionId: string,
    coreId: CoreId,
    expression: string,
    value: ExpressionAssignmentValue,
    verify = true
  ): Promise<ExpressionAssignmentResult> {
    return this.exclusive(sessionId, async () => this.assignExpressionUnlocked(sessionId, coreId, expression, value, verify));
  }

  private async assignExpressionUnlocked(
    sessionId: string,
    coreId: CoreId,
    expression: string,
    value: ExpressionAssignmentValue,
    verify = true
  ): Promise<ExpressionAssignmentResult> {
    const { session, core } = this.requireCore(sessionId, coreId);
    const assignedValue = formatAssignmentValue(value);
    const write = await this.adapter.assignExpression(session.adapterSession, coreId, expression, assignedValue);
    if (write.success === false) {
      throw new DebugMcpError("ExpressionAssignFailed", `Expression assignment failed for ${expression}`, {
        sessionId,
        coreId,
        expression,
        assignedValue,
        write
      });
    }
    let readback: EvaluateResult | undefined;
    if (verify) {
      readback = await this.adapter.evaluateExpression(session.adapterSession, coreId, expression);
      if (readback.success !== true || !assignmentValuesEqual(readback.value, assignedValue)) {
        throw new DebugMcpError("ExpressionVerifyFailed", `Expression readback did not match assigned value for ${expression}`, {
          sessionId,
          coreId,
          expression,
          assignedValue,
          write,
          readback
        });
      }
    }
    this.logger.info("expression assigned", { sessionId, coreId, expression, assignedValue, verify });
    return {
      sessionId,
      coreId,
      coreName: core.coreName,
      expression,
      assignedValue,
      write,
      readback
    };
  }

  async assignExpressions(
    sessionId: string,
    assignments: ExpressionAssignmentRequest[]
  ): Promise<{ sessionId: string; results: ExpressionAssignmentBatchItemResult[] }> {
    return this.exclusive(sessionId, async () => {
      const results: ExpressionAssignmentBatchItemResult[] = [];
      for (const assignment of assignments) {
        try {
          const result = await this.assignExpressionUnlocked(
            sessionId,
            assignment.coreId,
            assignment.expression,
            assignment.value,
            assignment.verify ?? true
          );
          results.push({ ...result, success: true });
        } catch (error) {
          results.push({
            coreId: assignment.coreId,
            expression: assignment.expression,
            success: false,
            error: toStructuredError(error)
          });
          this.logger.error("expression assignment failed", error);
        }
      }
      return { sessionId, results };
    });
  }

  async injectFaults(
    sessionId: string,
    faults: FaultInjectionRequest[]
  ): Promise<{ sessionId: string; summary: { total: number; succeeded: number; failed: number }; results: FaultInjectionBatchItemResult[] }> {
    return this.exclusive(sessionId, async () => {
      const results: FaultInjectionBatchItemResult[] = [];
      for (const fault of faults) {
        try {
          const result = await this.assignExpressionUnlocked(
            sessionId,
            fault.coreId,
            fault.expression,
            fault.value,
            fault.verify ?? true
          );
          results.push({ ...result, label: fault.label, success: true });
        } catch (error) {
          results.push({
            label: fault.label,
            coreId: fault.coreId,
            expression: fault.expression,
            success: false,
            error: toStructuredError(error)
          });
          this.logger.error("fault injection failed", error);
        }
      }
      const failed = results.filter(result => result.success === false).length;
      return {
        sessionId,
        summary: {
          total: faults.length,
          succeeded: faults.length - failed,
          failed
        },
        results
      };
    });
  }

  async compareExpressions(
    sessionId: string,
    comparisons: ExpressionComparisonRequest[]
  ): Promise<{ sessionId: string; matched: boolean; comparisons: ExpressionComparisonResult[] }> {
    return this.exclusive(sessionId, async () => {
      const results: ExpressionComparisonResult[] = [];
      for (const comparison of comparisons) {
        const left = await this.evaluateEndpointUnlocked(sessionId, comparison.left);
        const right = await this.evaluateEndpointUnlocked(sessionId, comparison.right);
        const matched = Boolean(left.success && right.success && valuesEqual(left.value, right.value));
        results.push({
          label: comparison.label,
          matched,
          left,
          right
        });
      }
      return {
        sessionId,
        matched: results.every(result => result.matched),
        comparisons: results
      };
    });
  }

  async getLoadedProgramInfo(sessionId: string, coreId: CoreId): Promise<LoadedProgramInfo | undefined> {
    this.requireCore(sessionId, coreId);
    return this.loadedPrograms.get(sessionId, coreId);
  }

  /**
   * Return the most recent image that this session actually programmed into
   * target memory. Symbol-only loads intentionally do not replace this record.
   */
  async getProgrammedProgramInfo(sessionId: string, coreId: CoreId): Promise<LoadedProgramInfo | undefined> {
    this.requireCore(sessionId, coreId);
    return this.loadedPrograms.getProgrammed(sessionId, coreId);
  }

  async resolvePc(sessionId: string, coreId: CoreId): Promise<ResolveResult> {
    return this.exclusive(sessionId, async () => this.resolvePcUnlocked(sessionId, coreId));
  }

  private async resolvePcUnlocked(sessionId: string, coreId: CoreId): Promise<ResolveResult> {
    const pc = await this.readPcUnlocked(sessionId, coreId);
    const resolved = await this.resolveAddressUnlocked(sessionId, coreId, pc);
    return { ...resolved, success: true, pc, partial: resolved.partial ?? !resolved.success };
  }

  async resolveAddress(sessionId: string, coreId: CoreId, address: string): Promise<ResolveResult> {
    return this.exclusive(sessionId, async () => this.resolveAddressUnlocked(sessionId, coreId, address));
  }

  private async resolveAddressUnlocked(sessionId: string, coreId: CoreId, address: string): Promise<ResolveResult> {
    const { session } = this.requireCore(sessionId, coreId);
    const info = this.loadedPrograms.get(sessionId, coreId);
    const programmed = this.loadedPrograms.getProgrammed(sessionId, coreId);
    if (info?.symbolsLoaded && programmed?.symbolsLoaded && info.sha256 !== programmed.sha256) {
      return { success: false, address, partial: true, error: { code: "TargetImageMismatch",
        message: "Loaded symbols differ from the last program written to this core" } };
    }
    if (this.ccsInstallPath && info) {
      try {
        const resolved = await resolveOutAddress(this.ccsInstallPath, info, address);
        if (resolved) return resolved;
      } catch (error) {
        if (error instanceof DebugMcpError && error.code === "TargetImageMismatch") {
          return { success: false, address, partial: true, error: toStructuredError(error) };
        }
        this.logger.debug("OFD source lookup unavailable", { coreId, error: toStructuredError(error) });
      }
    }
    let resolved: ResolveResult;
    try {
      resolved = await this.adapter.resolveAddress(session.adapterSession, coreId, address);
      if (resolved.success) return { ...resolved, resolutionSource: resolved.resolutionSource ?? "ccs" };
    } catch (error) {
      resolved = { success: false, address, partial: true, error: toStructuredError(error) };
    }
    const mapUri = info?.mapUri;
    if (!mapUri) return resolved;
    try {
      return await resolveAddressFromMap(mapUri, address);
    } catch (error) {
      return {
        success: false,
        address,
        partial: true,
        resolutionSource: "linker-map" as const,
        error: toStructuredError(error)
      };
    }
  }

  /**
   * Collect a bounded CPU2 fault context without issuing run, halt, reset, or
   * memory-write commands.  This is intentionally a manager primitive rather
   * than an arbitrary-address MCP tool so the session/core lease fencing stays
   * in one place.
   */
  async collectCpu2FaultEvidence(options: {
    sessionId: string;
    cpu1CoreId: CoreId;
    cpu2CoreId: CoreId;
    cpu2Pc?: ResolveResult;
    cpu2FaultEvidence?: Cpu2FaultEvidenceOptions;
  }): Promise<Cpu2FaultEvidence> {
    return this.exclusive(options.sessionId, async () => this.collectCpu2FaultEvidenceUnlocked(options));
  }

  private async collectCpu2FaultEvidenceUnlocked(options: {
    sessionId: string;
    cpu1CoreId: CoreId;
    cpu2CoreId: CoreId;
    cpu2Pc?: ResolveResult;
    cpu2FaultEvidence?: Cpu2FaultEvidenceOptions;
  }): Promise<Cpu2FaultEvidence> {
    const { core: cpu1 } = this.requireCore(options.sessionId, options.cpu1CoreId);
    const { core: cpu2 } = this.requireCore(options.sessionId, options.cpu2CoreId);
    const configuration = resolveCpu2FaultEvidenceOptions(options.cpu2FaultEvidence, options.cpu1CoreId);
    const pc = options.cpu2Pc ?? await this.resolvePcUnlocked(options.sessionId, options.cpu2CoreId);
    const failures: Array<Record<string, unknown>> = [];

    const registerExpressions = [
      { label: "sp", expression: configuration.cpu2SpExpression },
      { label: "ier", expression: configuration.cpu2IerExpression },
      { label: "ifr", expression: configuration.cpu2IfrExpression }
    ] as const;
    const registerResults = await this.evaluateDiagnosticExpressionsUnlocked(
      options.sessionId,
      options.cpu2CoreId,
      registerExpressions.map(item => item.expression)
    );
    const resetResults = await this.evaluateDiagnosticExpressionsUnlocked(
      options.sessionId,
      configuration.resetReasonCoreId,
      [configuration.cpu2ResetReasonExpression, configuration.systemResetCauseExpression]
    );
    const registerEvidence = (item: typeof registerExpressions[number]): DiagnosticExpressionEvidence => {
      const result = resultForExpression(registerResults, item.expression);
      if (!result.success) {
        failures.push({ scope: "register", label: item.label, coreId: options.cpu2CoreId, expression: item.expression, error: result.error });
      }
      return { label: item.label, coreId: options.cpu2CoreId, coreName: cpu2.coreName, expression: item.expression, result };
    };
    const resetEvidence = (
      label: "cpu2" | "system",
      expression: string
    ): DiagnosticExpressionEvidence => {
      const result = resultForExpression(resetResults, expression);
      if (!result.success) {
        failures.push({ scope: "reset-reason", label, coreId: configuration.resetReasonCoreId, expression, error: result.error });
      }
      let coreName = `core-${configuration.resetReasonCoreId}`;
      if (configuration.resetReasonCoreId === options.cpu1CoreId) {
        coreName = cpu1.coreName;
      } else {
        // The reset-status expression is operator-overridable.  Keep a bad
        // optional core override inside the best-effort evidence record
        // instead of allowing core-name formatting to abort the whole read.
        try {
          coreName = this.requireCore(options.sessionId, configuration.resetReasonCoreId).core.coreName;
        } catch {
          // evaluateDiagnosticExpressionsUnlocked already records the failed
          // expression result; the fallback name preserves that evidence.
        }
      }
      return { label, coreId: configuration.resetReasonCoreId, coreName, expression, result };
    };

    const registers = {
      sp: registerEvidence(registerExpressions[0]),
      ier: registerEvidence(registerExpressions[1]),
      ifr: registerEvidence(registerExpressions[2])
    };
    const resetReason = {
      cpu2: resetEvidence("cpu2", configuration.cpu2ResetReasonExpression),
      system: resetEvidence("system", configuration.systemResetCauseExpression)
    };
    const stackAddress = numericDiagnosticAddress(registers.sp.result.value);
    const pcAddress = numericDiagnosticAddress(pc.pc ?? pc.address);
    const stack = await this.readDiagnosticMemoryWindowUnlocked({
      sessionId: options.sessionId,
      coreId: options.cpu2CoreId,
      page: configuration.stackPage,
      typeSize: configuration.memoryTypeSize,
      purpose: "stack-neighborhood",
      centerAddress: stackAddress,
      beforeWords: configuration.stackWindowWords,
      afterWords: configuration.stackWindowWords,
      missingAddressReason: "SP did not evaluate to a non-negative numeric target address."
    });
    const illegalInstructionRegion = await this.readDiagnosticMemoryWindowUnlocked({
      sessionId: options.sessionId,
      coreId: options.cpu2CoreId,
      page: configuration.codePage,
      typeSize: configuration.memoryTypeSize,
      purpose: "illegal-instruction-neighborhood",
      centerAddress: pcAddress,
      beforeWords: configuration.illegalInstructionWindowWords,
      afterWords: configuration.illegalInstructionWindowWords,
      missingAddressReason: "CPU2 PC did not evaluate to a non-negative numeric target address."
    });
    if (!stack.complete) failures.push({ scope: "memory", label: "stack", coreId: options.cpu2CoreId, reason: stack.reason });
    if (!illegalInstructionRegion.complete) {
      failures.push({ scope: "memory", label: "illegal-instruction-region", coreId: options.cpu2CoreId, reason: illegalInstructionRegion.reason });
    }

    return {
      coreId: options.cpu2CoreId,
      coreName: cpu2.coreName,
      pc,
      registers,
      resetReason,
      stack,
      illegalInstructionRegion,
      collection: {
        readOnly: true,
        bestEffort: true,
        targetMemoryWritten: false,
        executionControlIssued: false,
        complete: failures.length === 0,
        failures
      }
    };
  }

  private async evaluateDiagnosticExpressionsUnlocked(
    sessionId: string,
    coreId: CoreId,
    expressions: string[]
  ): Promise<EvaluateResult[]> {
    try {
      return await this.evaluateManyUnlocked(sessionId, coreId, expressions);
    } catch (error) {
      const structured = toStructuredError(error);
      return expressions.map(expression => ({ expression, success: false, error: structured }));
    }
  }

  private async readDiagnosticMemoryWindowUnlocked(options: {
    sessionId: string;
    coreId: CoreId;
    page: string;
    typeSize: 8 | 16 | 32;
    purpose: DiagnosticMemoryWindow["purpose"];
    centerAddress?: number;
    beforeWords: number;
    afterWords: number;
    missingAddressReason: string;
  }): Promise<DiagnosticMemoryWindow> {
    const { session, core } = this.requireCore(options.sessionId, options.coreId);
    const base: DiagnosticMemoryWindow = {
      coreId: options.coreId,
      coreName: core.coreName,
      page: options.page,
      typeSize: options.typeSize,
      purpose: options.purpose,
      ...(options.centerAddress !== undefined ? {
        centerAddress: options.centerAddress,
        centerAddressHex: formatDiagnosticAddress(options.centerAddress)
      } : {}),
      beforeWords: options.beforeWords,
      afterWords: options.afterWords,
      words: [],
      complete: false
    };
    if (options.centerAddress === undefined) {
      return { ...base, reason: options.missingAddressReason };
    }
    if (!this.adapter.readMemory) {
      return { ...base, reason: "The active debug adapter does not implement readMemory." };
    }
    const startAddress = Math.max(0, options.centerAddress - options.beforeWords);
    const endAddress = Math.min(Number.MAX_SAFE_INTEGER, options.centerAddress + options.afterWords);
    const reads = Array.from({ length: endAddress - startAddress + 1 }, (_, index) => ({
      address: startAddress + index, typeSize: options.typeSize
    }));
    const readings = await this.readMemoryRequests(session.adapterSession, options.coreId, options.page, reads);
    const words = readings.map((reading, index) => {
      const { address, typeSize } = reads[index]!;
      const addressHex = formatDiagnosticAddress(address);
      if ("error" in reading) return { address, addressHex, success: false, error: reading.error };
      if (!Number.isFinite(reading.value)) {
        return { address, addressHex, success: false, error: {
          code: "MemoryReadFailed", message: "Diagnostic memory read returned a non-numeric value",
          details: { coreId: options.coreId, page: options.page, address, typeSize, value: reading.value }
        } };
      }
      return { address, addressHex, success: true, value: reading.value };
    });
    const complete = words.length > 0 && words.every(word => word.success);
    return {
      ...base,
      startAddress,
      endAddress,
      words,
      complete,
      ...(complete ? {} : { reason: "One or more bounded diagnostic memory reads failed." })
    };
  }

  async diagnoseCpu2Boot(options: {
    sessionId: string;
    cpu1CoreId: CoreId;
    cpu2CoreId: CoreId;
    cpu1Expressions?: string[];
    cpu2Expressions?: string[];
    cpu2FaultEvidence?: Cpu2FaultEvidenceOptions;
    collectCpu2FaultEvidence?: boolean;
    /**
     * Internal workflow optimization: reuse expression results collected by
     * the immediately preceding readiness poll. Snapshot and PC reads still
     * run so the diagnosis retains fresh target-state evidence.
     */
    precomputedExpressionResults?: Array<{ coreId: CoreId; results: EvaluateResult[] }>;
  }) {
    return this.exclusive(options.sessionId, async () => {
      const cpu1CoreId = options.cpu1CoreId;
      const cpu2CoreId = options.cpu2CoreId;
      const cpu1Expressions = options.cpu1Expressions ?? this.diagnostics.cpu1BootExpressions;
      const cpu2Expressions = options.cpu2Expressions ?? this.diagnostics.cpu2BootExpressions;
      const precomputedExpressionResults = new Map(
        options.precomputedExpressionResults?.map(item => [item.coreId, item.results])
      );
      const snapshot = await this.getMulticoreSnapshotUnlocked(options.sessionId);
      const cpu1Pc = await this.resolvePcUnlocked(options.sessionId, cpu1CoreId);
      const cpu2Pc = await this.resolvePcUnlocked(options.sessionId, cpu2CoreId);
      const cpu1Results = precomputedExpressionResults.get(cpu1CoreId)
        ?? await this.evaluateManyUnlocked(options.sessionId, cpu1CoreId, cpu1Expressions);
      const cpu2Results = precomputedExpressionResults.get(cpu2CoreId)
        ?? await this.evaluateManyUnlocked(options.sessionId, cpu2CoreId, cpu2Expressions);
      const cpu2FaultEvidence = options.collectCpu2FaultEvidence === false
        ? undefined
        : await this.collectCpu2FaultEvidenceUnlocked({
          sessionId: options.sessionId,
          cpu1CoreId,
          cpu2CoreId,
          cpu2Pc,
          cpu2FaultEvidence: options.cpu2FaultEvidence
        });

      return {
        sessionId: options.sessionId,
        snapshot,
        cpu1: {
          coreId: cpu1CoreId,
          pc: cpu1Pc,
          expressions: cpu1Results
        },
        cpu2: {
          coreId: cpu2CoreId,
          pc: cpu2Pc,
          expressions: cpu2Results,
          ...(cpu2FaultEvidence ? { faultEvidence: cpu2FaultEvidence } : {})
        }
      };
    });
  }

  async verifyRunPauseIsolation(options: {
    sessionId: string;
    cpu1CoreId?: CoreId;
    cpu2CoreId?: CoreId;
    settleMs?: number;
  }) {
    return this.exclusive(options.sessionId, async () => {
      const cpu1CoreId = options.cpu1CoreId ?? 0;
      const cpu2CoreId = options.cpu2CoreId ?? 2;
      const cpu1CoreName = this.requireCore(options.sessionId, cpu1CoreId).core.coreName;
      const cpu2CoreName = this.requireCore(options.sessionId, cpu2CoreId).core.coreName;
      const settleMs = options.settleMs ?? 250;
      const steps = [];

      // Start from a known halted baseline so peer PC drift cannot false-fail isolation.
      await this.haltCoreUnlocked(options.sessionId, cpu1CoreId);
      await this.haltCoreUnlocked(options.sessionId, cpu2CoreId);
      const initialSnapshot = await this.getMulticoreSnapshotUnlocked(options.sessionId);
      let currentSnapshot: MulticoreSnapshotLike = initialSnapshot;

      const cpu1Run = await this.runIsolatedOperation({
        label: "c2000_continue(cpu1)",
        sessionId: options.sessionId,
        beforeSnapshot: currentSnapshot,
        targetCoreId: cpu1CoreId,
        expectedTargetState: "Running",
        settleMs,
        command: () => this.runCoreUnlocked(options.sessionId, cpu1CoreId)
      });
      steps.push(cpu1Run);
      currentSnapshot = cpu1Run.afterSnapshot;

      const cpu1Pause = await this.runIsolatedOperation({
        label: "c2000_pause(cpu1)",
        sessionId: options.sessionId,
        beforeSnapshot: currentSnapshot,
        targetCoreId: cpu1CoreId,
        expectedTargetState: "Halted",
        command: () => this.haltCoreUnlocked(options.sessionId, cpu1CoreId)
      });
      steps.push(cpu1Pause);
      currentSnapshot = cpu1Pause.afterSnapshot;

      const cpu2Run = await this.runIsolatedOperation({
        label: "c2000_continue(cpu2)",
        sessionId: options.sessionId,
        beforeSnapshot: currentSnapshot,
        targetCoreId: cpu2CoreId,
        expectedTargetState: "Running",
        settleMs,
        command: () => this.runCoreUnlocked(options.sessionId, cpu2CoreId)
      });
      steps.push(cpu2Run);
      currentSnapshot = cpu2Run.afterSnapshot;

      const cpu2Pause = await this.runIsolatedOperation({
        label: "c2000_pause(cpu2)",
        sessionId: options.sessionId,
        beforeSnapshot: currentSnapshot,
        targetCoreId: cpu2CoreId,
        expectedTargetState: "Halted",
        command: () => this.haltCoreUnlocked(options.sessionId, cpu2CoreId)
      });
      steps.push(cpu2Pause);
      currentSnapshot = cpu2Pause.afterSnapshot;

      return {
        sessionId: options.sessionId,
        initialSnapshot,
        steps,
        acceptanceSummary: buildRunPauseAcceptanceSummary(steps, { cpu1CoreId, cpu2CoreId, cpu1CoreName, cpu2CoreName }),
        finalSnapshot: currentSnapshot
      };
    });
  }

  private async batchCoreOperation(
    sessionId: string,
    coreIds: CoreId[],
    operation: (coreId: CoreId) => Promise<TargetRunState>,
    expectedState?: TargetStateName | "connected"
  ): Promise<{ sessionId: string; sequential: boolean; results: BatchItemResult[] }> {
    return this.exclusive(sessionId, async () => {
      const results: BatchItemResult[] = [];
      for (const coreId of coreIds) {
        try {
          const state = await operation(coreId);
          const stateMatchesExpected = expectedState === undefined
            || (state.connected && (expectedState === "connected" || state.state === expectedState));
          results.push({
            coreId,
            coreName: state.coreName,
            connected: state.connected,
            state: state.state,
            success: stateMatchesExpected,
            ...(stateMatchesExpected || expectedState === undefined ? {} : {
              error: {
                code: "TargetStateMismatch",
                message: `Core ${coreId} did not reach expected state ${expectedState}; observed ${state.state}`,
                details: { expectedState, actualState: state.state, connected: state.connected }
              }
            })
          });
        } catch (error) {
          results.push({ coreId, success: false, error: toStructuredError(error) });
          this.logger.error("batch core operation failed", error);
        }
      }
      return { sessionId, sequential: !this.adapter.supportsSimultaneousOperations, results };
    });
  }

  private async runIsolatedOperation(input: {
    label: string;
    sessionId: string;
    beforeSnapshot: MulticoreSnapshotLike;
    targetCoreId: CoreId;
    expectedTargetState: "Running" | "Halted";
    command: () => Promise<TargetRunState>;
    settleMs?: number;
  }) {
    let commandResult: TargetRunState | { success: false; error: ReturnType<typeof toStructuredError> };
    const commandFailures: string[] = [];
    try {
      commandResult = await input.command();
    } catch (error) {
      const structuredError = toStructuredError(error);
      commandResult = { success: false, error: structuredError };
      commandFailures.push(`command failed: ${structuredError.message}`);
    }
    if (input.settleMs && input.settleMs > 0) {
      await sleep(input.settleMs);
    }
    const afterSnapshot = await this.getMulticoreSnapshotUnlocked(input.sessionId);
    let assertion;
    try {
      assertion = assertCoreIsolation({
        label: input.label,
        before: input.beforeSnapshot,
        after: afterSnapshot,
        targetCoreId: input.targetCoreId,
        expectedTargetState: input.expectedTargetState
      });
      if (commandFailures.length > 0) {
        assertion = {
          ...assertion,
          success: false,
          failures: commandFailures
        };
      }
    } catch (error) {
      assertion = {
        label: input.label,
        targetCoreId: input.targetCoreId,
        expectedTargetState: input.expectedTargetState,
        peerCoreIds: input.beforeSnapshot.cores
          .filter(core => core.coreId !== input.targetCoreId)
          .map(core => core.coreId),
        checkedPeerFields: [...CHECKED_PEER_FIELDS],
        success: false,
        failures: [...commandFailures, error instanceof Error ? error.message : String(error)]
      };
    }

    return {
      label: input.label,
      commandResult,
      beforeSnapshot: input.beforeSnapshot,
      afterSnapshot,
      assertion
    };
  }

  private async evaluateEndpointUnlocked(sessionId: string, endpoint: { coreId: CoreId; expression: string }) {
    this.requireCore(sessionId, endpoint.coreId);
    const [result] = await this.evaluateManyUnlocked(sessionId, endpoint.coreId, [endpoint.expression]);
    return {
      coreId: endpoint.coreId,
      expression: endpoint.expression,
      success: result?.success === true,
      value: result?.value,
      type: result?.type,
      address: result?.address,
      error: result?.error
    };
  }

  private requireSession(sessionId: string): LogicalDebugSession {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new DebugMcpError("SessionNotFound", `Debug session ${sessionId} was not found`, { sessionId });
    }
    return session;
  }

  private requireCore(sessionId: string, coreId: CoreId): { session: LogicalDebugSession; core: CoreSession } {
    const session = this.requireSession(sessionId);
    const core = session.cores.get(coreId);
    if (!core) {
      throw new DebugMcpError("CoreNotFound", `Core ${coreId} was not found in session ${sessionId}`, { sessionId, coreId });
    }
    return { session, core };
  }
}

function findF28P65xFlashEvidence(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 8 || value === null || value === undefined) return undefined;
  const root = depth === 0 && value instanceof Error ? toStructuredError(value) : value;
  if (!root || typeof root !== "object") return undefined;
  if (Array.isArray(root)) {
    for (const item of root) {
      const found = findF28P65xFlashEvidence(item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  const record = root as Record<string, unknown>;
  const candidate = record.flashLoadEvidence;
  if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
    const evidence = candidate as Record<string, unknown>;
    if (evidence.device === "F28P65x") return evidence;
  }
  for (const child of Object.values(record)) {
    const found = findF28P65xFlashEvidence(child, depth + 1);
    if (found) return found;
  }
  return undefined;
}

function containsF28P65xFlashEvidence(value: unknown): boolean {
  return findF28P65xFlashEvidence(value) !== undefined;
}

/**
 * A preparation deadline is a Flash programming failure even though the
 * aborted preparation produced no DSS-side evidence: ConfigureClock or
 * ConfigureBanks may have been interrupted mid-flight, leaving the Flash
 * controller and bank mapping in an unknown state.
 */
function isF28P65xFlashProgrammingFailure(value: unknown): boolean {
  return containsF28P65xFlashEvidence(value) || toStructuredError(value).code === "FlashPreparationTimeout";
}

function matchesLoadedProgram(
  program: LoadProgramRequest,
  normalizedUri: string,
  metadata: Awaited<ReturnType<typeof fileMetadata>>,
  existing: LoadedProgramInfo | undefined
): boolean {
  return existing !== undefined && existing.programUri === normalizedUri &&
    (program.loadPolicy === "if-changed" ? existing.targetMemoryWritten === true : existing.fileMTime === metadata.fileMTime) &&
    existing.fileSize === metadata.fileSize &&
    existing.sha256 === metadata.sha256 && existing.binaryLoadAddress === program.binaryLoadAddress &&
    existing.flashBanks?.join() === (program.flashBanks && normalizeF28P65xFlashBanks(program.flashBanks).join());
}

function validateCoreMap(coreMap: CoreConfig[]): CoreConfig[] {
  if (coreMap.length === 0) {
    throw new DebugMcpError("CoreNotFound", "coreMap must include at least one core");
  }
  const seenCoreIds = new Set<CoreId>();
  const seenCoreTargets = new Map<string, CoreConfig>();
  for (const core of coreMap) {
    if (seenCoreIds.has(core.coreId)) {
      throw new DebugMcpError("DuplicateCoreId", `coreMap contains duplicate coreId ${core.coreId}`, {
        coreId: core.coreId,
        coreName: core.coreName
      });
    }
    seenCoreIds.add(core.coreId);
    const coreTarget = core.corePattern ?? core.coreName;
    const existing = seenCoreTargets.get(coreTarget);
    if (existing) {
      throw new DebugMcpError("DuplicateCoreTarget", `coreMap maps multiple coreIds to target ${coreTarget}`, {
        coreTarget,
        coreId: core.coreId,
        existingCoreId: existing.coreId
      });
    }
    seenCoreTargets.set(coreTarget, core);
  }
  return coreMap;
}

function formatAssignmentValue(value: ExpressionAssignmentValue): string {
  if (typeof value === "boolean") {
    return value ? "1" : "0";
  }
  return String(value);
}

function resultForExpression(results: EvaluateResult[], expression: string): EvaluateResult {
  return results.find(result => result.expression === expression) ?? {
    expression,
    success: false,
    error: { code: "DiagnosticExpressionMissing", message: "The adapter returned no result for this diagnostic expression." }
  };
}

function numericDiagnosticAddress(value: string | undefined): number | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function formatDiagnosticAddress(address: number): string {
  return `0x${address.toString(16).toUpperCase().padStart(6, "0")}`;
}

function assignmentValuesEqual(actual: unknown, expected: string): boolean {
  return valuesEqual(actual, expected);
}

interface RawMemoryExpression {
  typeName: "uint8_t" | "uint16_t" | "uint32_t";
  typeSize: 8 | 16 | 32;
  address: number;
  addressText: string;
}

const rawMemoryExpressionPattern = /^\s*\*\s*\(\s*(uint8_t|uint16_t|uint32_t)\s*\*\s*\)\s*(0[xX][0-9a-fA-F]+|[0-9]+)\s*$/;

function parseRawMemoryExpression(expression: string): RawMemoryExpression | undefined {
  const match = rawMemoryExpressionPattern.exec(expression);
  if (!match) return undefined;
  const typeName = match[1] as RawMemoryExpression["typeName"];
  const typeSize = typeName === "uint8_t" ? 8 : typeName === "uint16_t" ? 16 : 32;
  const address = Number(match[2]);
  if (!Number.isSafeInteger(address) || address < 0) return undefined;
  return { typeName, typeSize, address, addressText: match[2]! };
}

function normalizeRawMemoryValue(value: number, typeSize: RawMemoryExpression["typeSize"]): number {
  if (!Number.isFinite(value)) return value;
  if (typeSize === 8) return value & 0xff;
  if (typeSize === 16) return value & 0xffff;
  return value >>> 0;
}
