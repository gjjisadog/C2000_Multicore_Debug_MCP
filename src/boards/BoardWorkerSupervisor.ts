import { randomBytes, randomUUID } from "node:crypto";
import { CCS_VIEW_COMMAND_TIMEOUT_MS } from "../adapters/CcsScriptingBridge.js";
import type { C2000McpConfig } from "../config/config.schema.js";
import type { WorkerHeartbeat } from "../worker/WorkerHeartbeat.js";
import { DebugMcpError } from "../utils/errors.js";
import { EventRepository } from "../storage/repositories/EventRepository.js";
import { WorkerRepository } from "../storage/repositories/WorkerRepository.js";
import { BoardRegistry } from "./BoardRegistry.js";
import type { BoardWorkerClient, BoardWorkerFactory } from "./BoardWorkerClient.js";
import { BoardWorkerProcess } from "./BoardWorkerProcess.js";
import { assertCcxmlProbeBinding } from "../hardware/ccxmlBinding.js";
import type { BoardLeaseContext, BoardLeaseReconciliationResult } from "./types.js";
import { INTERNAL_CLOSE_STALE_RESIDENT_SESSION } from "../worker/internalTools.js";
import type { WorkerShutdownResult } from "../worker/WorkerShutdownResult.js";

interface ManagedWorker {
  client: BoardWorkerClient;
  workerGeneration: number;
  restartTimes: number[];
}

export interface BoardWorkerRoute {
  workerInstanceId: string;
  workerGeneration: number;
}

/** Supervises independently restarted workers; no board may restart another board's worker. */
export class BoardWorkerSupervisor {
  private readonly workers = new Map<string, ManagedWorker>();
  private readonly startPromises = new Map<string, Promise<BoardWorkerClient>>();
  private readonly factory: BoardWorkerFactory;
  private watchdog?: NodeJS.Timeout;
  private lowPriorityPreemptor?: (boardId: string, toolName: string) => Promise<void>;

  constructor(
    private readonly options: {
      config: C2000McpConfig;
      daemonInstanceId: string;
      registry: BoardRegistry;
      workers: WorkerRepository;
      events: EventRepository;
      factory?: BoardWorkerFactory;
      reconcileWorkerLease?: (boardId: string, workerInstanceId: string) => BoardLeaseReconciliationResult;
      onWorkerShutdown?: (boardId: string, workerInstanceId: string, cleanup: WorkerShutdownResult) => void;
    }
  ) {
    this.factory = options.factory ?? ((launch, config) => new BoardWorkerProcess(launch, config));
  }

  async startAll(): Promise<void> {
    // A daemon instance owns only the workers it starts. Retire persisted
    // healthy rows from an earlier daemon before publishing new routes, so
    // health counts cannot keep dead workers alive across restarts.
    this.options.workers.markStaleForDaemon(this.options.daemonInstanceId);
    for (const board of this.options.registry.list()) {
      try {
        await this.startBoard(board.boardId);
      } catch (error) {
        // A board-local startup failure must not hide the daemon and every
        // other board. Unexpected persistence failures still abort startup.
        const failedBoard = this.options.registry.get(board.boardId);
        const message = error instanceof Error ? error.message : String(error);
        const recordedError = failedBoard.lastError?.workerStartError ?? failedBoard.lastError?.message ?? failedBoard.lastError?.error;
        if ((failedBoard.status !== "FAILED" && failedBoard.status !== "QUARANTINED") || recordedError !== message) throw error;
      }
    }
    this.watchdog ??= setInterval(() => { void this.checkHeartbeats(); }, this.workerConfig.heartbeatIntervalMs);
    this.watchdog.unref();
  }

  async startBoard(boardId: string): Promise<BoardWorkerClient> {
    const existing = this.workers.get(boardId)?.client;
    if (existing) return existing;
    const pending = this.startPromises.get(boardId);
    if (pending) return pending;
    const starting = this.startBoardInternal(boardId);
    this.startPromises.set(boardId, starting);
    try {
      return await starting;
    } finally {
      if (this.startPromises.get(boardId) === starting) this.startPromises.delete(boardId);
    }
  }

  async ensureWorker(boardId: string): Promise<BoardWorkerRoute> {
    const client = await this.startBoard(boardId);
    const route = this.currentWorker(boardId);
    if (!route || route.workerInstanceId !== client.workerInstanceId) {
      throw new DebugMcpError("WorkerIdentityMismatch", "Board worker route changed during startup", {
        boardId,
        expectedWorkerInstanceId: client.workerInstanceId,
        receivedWorkerInstanceId: route?.workerInstanceId,
        expectedWorkerGeneration: route?.workerGeneration,
        stage: "worker-start",
        targetAccessAttempted: false
      });
    }
    return route;
  }

  private async startBoardInternal(boardId: string): Promise<BoardWorkerClient> {
    const board = this.options.registry.get(boardId);
    const powerCycleQuarantine = board.status === "QUARANTINED" && String(board.lastError?.code ?? "").startsWith("PowerCycle");
    if (this.requiresCcxmlProbeValidation) {
      try {
        await assertCcxmlProbeBinding(board.ccxmlPath, board.probeSerial);
      } catch (error) {
        this.options.registry.setWorker(boardId, undefined);
        const message = error instanceof Error ? error.message : String(error);
        this.options.registry.transition(boardId, powerCycleQuarantine ? "QUARANTINED" : "FAILED",
          powerCycleQuarantine
            ? { ...board.lastError, workerStartError: message }
            : { code: "CcxmlProbeBindingFailed", message, ccxmlPath: board.ccxmlPath });
        throw error;
      }
    }
    // Starting a worker is a control-plane transition. It does not read,
    // reset, run, or program the target, so preserve durable resident-image
    // evidence across a daemon/MCP frontend reconnect. Target-side uncertainty
    // is handled at the actual worker-restart and target-operation boundaries.
    if (!powerCycleQuarantine) this.options.registry.transition(boardId, "STARTING");
    const workerGeneration = this.options.workers.nextGeneration(boardId);
    const client = this.factory({
      boardId,
      device: board.device,
      probeSerial: board.probeSerial,
      ccxmlPath: board.ccxmlPath,
      workerInstanceId: `worker-${randomUUID()}`,
      daemonInstanceId: this.options.daemonInstanceId,
      authToken: randomBytes(32).toString("base64url")
    }, this.options.config);
    client.onHeartbeat = heartbeat => this.handleHeartbeat(heartbeat);
    const managed: ManagedWorker = { client, workerGeneration, restartTimes: [] };
    this.workers.set(boardId, managed);
    try {
      await client.start();
      this.options.workers.upsert({
        workerInstanceId: client.workerInstanceId,
        boardId,
        pid: client.pid ?? -1,
        processStartTime: client.processStartTime,
        daemonInstanceId: this.options.daemonInstanceId,
        workerGeneration,
        status: "READY",
        startedAt: client.processStartTime,
        ownedDssProcesses: []
      });
      const leaseReconciliation = this.options.reconcileWorkerLease?.(boardId, client.workerInstanceId);
      this.options.registry.setWorker(boardId, client.workerInstanceId);
      if (!powerCycleQuarantine) this.options.registry.transition(boardId, "READY");
      this.options.events.append({
        level: "info",
        sourceType: "worker",
        sourceId: client.workerInstanceId,
        boardId,
        workerInstanceId: client.workerInstanceId,
        workerGeneration,
        eventType: "WORKER_STARTED",
        payload: {
          pid: client.pid,
          probeSerial: board.probeSerial,
          ...(leaseReconciliation ? { leaseReconciliation } : {})
        }
      });
      return client;
    } catch (error) {
      this.workers.delete(boardId);
      this.options.registry.transition(boardId, powerCycleQuarantine ? "QUARANTINED" : "FAILED",
        powerCycleQuarantine
          ? { ...board.lastError, workerStartError: error instanceof Error ? error.message : String(error) }
          : { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  async invokeBoard(boardId: string, toolName: string, input: unknown, timeoutMs?: number): Promise<Record<string, unknown>> {
    // Opening the passive viewer must preserve the stream it will display.
    if (toolName !== "c2000_openWatchView") await this.lowPriorityPreemptor?.(boardId, toolName);
    return this.invokeBoardInternal(boardId, toolName, input, timeoutMs);
  }

  async invokeBoardLowPriority(boardId: string, toolName: string, input: unknown, timeoutMs?: number): Promise<Record<string, unknown>> {
    return this.invokeBoardInternal(boardId, toolName, input, timeoutMs);
  }

  /**
   * Close a resident session whose normal board lease has expired. The caller
   * must prove that the persisted session belongs to the current worker; the
   * supervisor also rechecks that no replacement board lease is active. The
   * worker-local command only disposes the adapter session and probe lease.
   */
  async closeStaleResidentSession(
    boardId: string,
    sessionId: string,
    workerInstanceId: string,
    timeoutMs = 15_000
  ): Promise<Record<string, unknown>> {
    const worker = await this.startBoard(boardId);
    if (worker.workerInstanceId !== workerInstanceId) {
      throw new DebugMcpError("WorkerIdentityMismatch", "Cannot recover a resident session from a different worker generation", {
        boardId,
        sessionId,
        expectedWorkerInstanceId: workerInstanceId,
        receivedWorkerInstanceId: worker.workerInstanceId,
        targetAccessAttempted: false
      });
    }
    const activeLease = this.options.registry.leases.active(boardId);
    if (activeLease) {
      throw new DebugMcpError("BoardLeased", "Refusing stale resident cleanup while a replacement board lease is active", {
        boardId,
        sessionId,
        leaseId: activeLease.leaseId,
        ownerJobId: activeLease.ownerJobId,
        targetAccessAttempted: false
      });
    }
    const boundedTimeoutMs = Math.max(1, Math.min(Math.floor(timeoutMs), 15_000));
    const result = await worker.invokeTool(INTERNAL_CLOSE_STALE_RESIDENT_SESSION, {
      boardId,
      sessionId,
      workerInstanceId
    }, boundedTimeoutMs);
    this.assertResponseIdentity(boardId, worker, result);
    return result;
  }

  setLowPriorityPreemptor(preemptor: (boardId: string, toolName: string) => Promise<void>): void {
    this.lowPriorityPreemptor = preemptor;
  }

  currentWorker(boardId: string): { workerInstanceId: string; workerGeneration: number } | undefined {
    const managed = this.workers.get(boardId);
    return managed
      ? { workerInstanceId: managed.client.workerInstanceId, workerGeneration: managed.workerGeneration }
      : undefined;
  }

  private async invokeBoardInternal(boardId: string, toolName: string, input: unknown, timeoutMs?: number): Promise<Record<string, unknown>> {
    const worker = await this.startBoard(boardId);
    const leaseContext = readLeaseContext(input);
    if (!leaseContext) throw new DebugMcpError("BoardLeaseRequired", "Board-bound worker command requires a lease fencing context", { boardId, toolName });
    this.options.registry.leases.validate(leaseContext);
    if (leaseContext.boardId !== boardId || leaseContext.workerInstanceId !== worker.workerInstanceId) {
      const route = this.currentWorker(boardId);
      throw new DebugMcpError("LeaseWorkerMismatch", "Lease context does not match the selected worker route", {
        boardId,
        expectedWorkerInstanceId: worker.workerInstanceId,
        receivedWorkerInstanceId: leaseContext.workerInstanceId,
        expectedWorkerGeneration: route?.workerGeneration,
        stage: "lease-fence",
        targetAccessAttempted: false
      });
    }
    // A fenced isolation/cleanup command is not recovery authorization.
    // Preserve a quarantine and its reason throughout that command.
    if (this.options.registry.get(boardId).status !== "QUARANTINED") {
      this.options.registry.transition(boardId, "RUNNING");
    }
    try {
      const result = await worker.invokeTool(toolName, input, timeoutMs ?? this.commandTimeoutMs(toolName, input));
      this.assertResponseIdentity(boardId, worker, result);
      return result;
    } catch (error) {
      if (error instanceof DebugMcpError && error.code === "WorkerCommandTimeout") {
        await this.restartBoard(boardId, "command-timeout", error.details);
      }
      throw error;
    } finally {
      if (this.workers.get(boardId)?.client === worker
          && this.options.registry.get(boardId).status !== "QUARANTINED") {
        this.options.registry.transition(boardId, "READY");
      }
    }
  }

  async restartBoard(boardId: string, reason: string, details: Record<string, unknown> = {}): Promise<void> {
    const managed = this.workers.get(boardId);
    const now = Date.now();
    const restartTimes = (managed?.restartTimes ?? []).filter(time => now - time <= this.workerConfig.restartWindowMs);
    if (restartTimes.length >= this.workerConfig.restartLimit) {
      this.options.registry.transition(boardId, "QUARANTINED", { code: "WorkerRestartLimitReached", reason, ...details });
      this.options.events.append({ level: "error", sourceType: "worker", sourceId: managed?.client.workerInstanceId ?? boardId, boardId, workerInstanceId: managed?.client.workerInstanceId, workerGeneration: managed?.workerGeneration, eventType: "WORKER_RESTART_LIMIT_REACHED", payload: { reason, ...details } });
      return;
    }
    restartTimes.push(now);
    if (managed) {
      this.workers.delete(boardId);
      this.options.registry.setWorker(boardId, undefined);
      // Fence and release the old lease before stopping the worker. Any new
      // command using the old context is rejected before target access.
      this.options.registry.leases.invalidateForWorkerRestart(
        boardId,
        managed.client.workerInstanceId,
        `worker-restart:${reason}`
      );
      // A worker restart also invalidates the debugger's view of the resident
      // image. The target may have been touched while the old DSS session was
      // dying, so a later observer must not reuse old symbols silently.
      this.options.registry.markTargetIdentityUnknown(boardId, `worker-restart:${reason}`);
      await this.stopManagedWorker(managed);
      this.options.workers.markStopped(managed.client.workerInstanceId, `worker-restart:${reason}`);
    }
    this.options.events.append({ level: "warn", sourceType: "worker", sourceId: managed?.client.workerInstanceId ?? boardId, boardId, workerInstanceId: managed?.client.workerInstanceId, workerGeneration: managed?.workerGeneration, eventType: "WORKER_RESTARTING", payload: { reason, ...details } });
    const client = await this.startBoard(boardId);
    const next = this.workers.get(boardId);
    if (next) next.restartTimes = restartTimes;
    this.options.events.append({ level: "info", sourceType: "worker", sourceId: client.workerInstanceId, boardId, workerInstanceId: client.workerInstanceId, workerGeneration: next?.workerGeneration, eventType: "WORKER_RESTARTED", payload: { reason } });
  }

  async stopAll(): Promise<void> {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = undefined;
    const managed = Array.from(this.workers.values());
    this.workers.clear();
    await Promise.allSettled(managed.map(async entry => {
      this.options.registry.setWorker(entry.client.boardId, undefined);
      await this.stopManagedWorker(entry);
      this.options.workers.markStopped(entry.client.workerInstanceId, "supervisor-stop-all");
    }));
  }

  private async stopManagedWorker(managed: ManagedWorker): Promise<void> {
    const { client, workerGeneration } = managed;
    try {
      const cleanup = await client.stop(this.workerConfig.shutdownTimeoutMs);
      if (!cleanup) return;
      this.options.onWorkerShutdown?.(client.boardId, client.workerInstanceId, cleanup);
      this.options.events.append({
        level: cleanup.failures.length ? "warn" : "info",
        sourceType: "worker", sourceId: client.workerInstanceId, boardId: client.boardId,
        workerInstanceId: client.workerInstanceId, workerGeneration,
        eventType: "WORKER_SESSION_CLEANUP_CONFIRMED", payload: { ...cleanup }
      });
    } catch (error) {
      this.options.events.append({
        level: "warn", sourceType: "worker", sourceId: client.workerInstanceId, boardId: client.boardId,
        workerInstanceId: client.workerInstanceId, workerGeneration,
        eventType: "WORKER_SESSION_CLEANUP_UNCONFIRMED",
        payload: { reason: error instanceof Error ? error.message : String(error) }
      });
    }
  }

  private handleHeartbeat(heartbeat: WorkerHeartbeat): void {
    const managed = this.workers.get(heartbeat.boardId);
    if (!managed || managed.client.workerInstanceId !== heartbeat.workerInstanceId) return;
    managed.client.lastHeartbeatAt = Date.parse(heartbeat.timestamp);
    this.options.workers.upsert({
      workerInstanceId: heartbeat.workerInstanceId,
      boardId: heartbeat.boardId,
      pid: managed.client.pid ?? -1,
      processStartTime: managed.client.processStartTime,
      daemonInstanceId: this.options.daemonInstanceId,
      workerGeneration: managed.workerGeneration,
      status: heartbeat.status,
      startedAt: managed.client.processStartTime,
      lastHeartbeatAt: heartbeat.timestamp,
      currentCommandId: heartbeat.currentCommandId,
      ownedDssProcesses: heartbeat.dssProcesses
    });
    this.options.registry.heartbeat(heartbeat.boardId, heartbeat.timestamp);
  }

  private async checkHeartbeats(): Promise<void> {
    const now = Date.now();
    for (const [boardId, managed] of this.workers) {
      const last = managed.client.lastHeartbeatAt ?? Date.parse(managed.client.processStartTime);
      if (now - last <= this.workerConfig.heartbeatTimeoutMs) continue;
      this.options.events.append({ level: "warn", sourceType: "worker", sourceId: managed.client.workerInstanceId, boardId, workerInstanceId: managed.client.workerInstanceId, workerGeneration: managed.workerGeneration, eventType: "WORKER_HEARTBEAT_TIMEOUT", payload: { timeoutMs: this.workerConfig.heartbeatTimeoutMs } });
      await this.restartBoard(boardId, "heartbeat-timeout", { code: "WorkerHeartbeatTimeout" });
    }
  }

  private get workerConfig() {
    return {
      heartbeatIntervalMs: this.options.config.workers?.heartbeatIntervalMs ?? 1000,
      heartbeatTimeoutMs: this.options.config.workers?.heartbeatTimeoutMs ?? 5000,
      defaultCommandTimeoutMs: this.options.config.workers?.defaultCommandTimeoutMs ?? 60000,
      restartLimit: this.options.config.workers?.restartLimit ?? 5,
      restartWindowMs: this.options.config.workers?.restartWindowMs ?? 60000,
      shutdownTimeoutMs: 10000
    };
  }

  /**
   * The worker timeout fences the whole MCP call, so it must be wider than the
   * CCS operation timeouts nested inside that call. Long load workflows receive
   * a budget per program instead of inheriting the short command default.
   */
  commandTimeoutMs(toolName: string, input: unknown): number {
    const config = this.options.config.ccs;
    const baseMs = this.workerConfig.defaultCommandTimeoutMs;
    const startupMs = config.timeouts?.startupMs ?? config.dssTimeoutMs ?? 60000;
    const connectMs = config.timeouts?.connectMs ?? 30000;
    const resetMs = config.timeouts?.resetMs ?? 30000;
    const programLoadMs = config.timeouts?.programLoadMs ?? 300000;
    const requestedMs = positiveNumber(record(input).timeoutMs) ?? 0;
    const marginMs = 30000;
    // Session creation performs host-side debug-probe enumeration/recovery before
    // DSS startup. Keep that outer envelope separate from the inner DSS
    // startup timeout so a slow probe cannot be reported as an unexplained
    // worker timeout while the nested stage is still collecting evidence.
    const startupPreparationMs = this.requiresCcxmlProbeValidation
      ? this.options.config.debugProbe?.startupPreparationMs ?? 90000
      : 0;
    const startupEnvelopeMs = startupMs + startupPreparationMs;

    if (toolName === "c2000_createDebugSession") {
      return Math.max(baseMs, startupEnvelopeMs + marginMs);
    }
    if (toolName === "c2000_openCcsView") {
      return Math.max(baseMs, CCS_VIEW_COMMAND_TIMEOUT_MS + marginMs);
    }
    if (toolName === "c2000_loadProgram" || toolName === "c2000_loadSymbols" || toolName === "c2000_reloadResetRunToMain") {
      return Math.max(baseMs, programLoadMs + resetMs + marginMs);
    }
    if (toolName === "c2000_loadPrograms") {
      const count = Math.max(1, arrayLength(record(input).programs));
      return Math.max(baseMs, count * programLoadMs + marginMs);
    }
    if (toolName.startsWith("c2000_launchMulticoreDebug")) {
      const cores = arrayRecords(record(input).cores);
      const loadCount = Math.max(1, cores.filter(core => core.load !== false).length);
      const connectCount = Math.max(1, cores.filter(core => core.connect !== false).length);
      return Math.max(baseMs, startupEnvelopeMs + connectCount * connectMs + loadCount * programLoadMs + requestedMs + marginMs);
    }
    if (toolName === "c2000_launchAndRunIpcAcceptance" || toolName === "c2000_launchResidentIpcDebug") {
      return Math.max(baseMs, startupEnvelopeMs + 2 * connectMs + 2 * resetMs + 2 * programLoadMs + requestedMs + marginMs);
    }
    if (toolName === "c2000_runResidentIpcDebug") {
      return Math.max(baseMs, 2 * connectMs + 2 * resetMs + 2 * programLoadMs + requestedMs + marginMs);
    }
    if (toolName === "c2000_runIpcAcceptance" || toolName === "c2000_runReloadAndDiagnose") {
      return Math.max(baseMs, 2 * resetMs + 2 * programLoadMs + requestedMs + marginMs);
    }
    if (requestedMs > 0) {
      return Math.max(baseMs, requestedMs + marginMs);
    }
    return baseMs;
  }

  private get requiresCcxmlProbeValidation(): boolean {
    return this.options.config.adapter !== "mock" && this.options.config.ccs.scriptingMode !== "mock";
  }

  private assertResponseIdentity(boardId: string, worker: BoardWorkerClient, result: Record<string, unknown>): void {
    const board = this.options.registry.get(boardId);
    const mismatch = result.boardId !== boardId ||
      result.probeSerial !== board.probeSerial ||
      result.workerInstanceId !== worker.workerInstanceId;
    if (mismatch) {
      throw new DebugMcpError("WorkerIdentityMismatch", "Worker response identity does not match its board route", {
        expected: { boardId, probeSerial: board.probeSerial, workerInstanceId: worker.workerInstanceId },
        received: { boardId: result.boardId, probeSerial: result.probeSerial, workerInstanceId: result.workerInstanceId }
      });
    }
  }
}

function readLeaseContext(input: unknown): BoardLeaseContext | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const value = (input as Record<string, unknown>).__leaseContext;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as BoardLeaseContext;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function arrayLength(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function arrayRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(record) : [];
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}
