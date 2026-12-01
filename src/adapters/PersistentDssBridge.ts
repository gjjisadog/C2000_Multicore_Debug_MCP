import { dssDebugControlSource } from "./DssDebugControlSource.js";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import type { CcsBridgeCreateSessionOptions, CcsScriptingBridge, CcsScriptingCommand } from "./CcsScriptingBridge.js";
import { dssLaunchArguments, dssProgramLoadHelperSource, dssScriptLiteral, resolveCcsRoot, resolveDssJson2Path, resolveDssLaunch, resolveDssScriptPath } from "./CcsScriptingBridge.js";
import { DebugMcpError } from "../utils/errors.js";
import { dssResetHelperSource } from "./DssResetSource.js";
import { PersistentCoreChannel } from "./PersistentCoreChannel.js";
import {
  F28P65X_CPU1_FLASH_BANK_SELECTOR,
  F28P65X_CPU2_FLASH_BANK_SELECTOR,
  F28P65X_DEVCFG_BANKMUXSEL_ADDRESS,
  F28P65X_DEVCFGLOCK2_ADDRESS,
  F28P65X_DEVCFGLOCK2_BANKMUXSEL_MASK,
  F28P65X_FLASH_BANK_COUNT
} from "../hardware/mapOwnership.js";

const execFileAsync = promisify(execFile);

export interface DssServerHandle {
  host: string;
  portsByCoreId: Map<number, number>;
  /** Random per-session credential shared only with the generated DSS server. */
  authToken: string;
  diagnostics?(): Record<string, unknown>;
  dispose(): Promise<void>;
}

export interface DssServerLauncher {
  launch(options: CcsBridgeCreateSessionOptions): Promise<DssServerHandle>;
}

export interface PersistentDssBridgeOptions {
  launcher?: DssServerLauncher;
  ccsInstallPath?: string;
  workspacePath?: string;
  dssScriptPath?: string;
  basePort?: number;
  host?: string;
  timeoutMs?: number;
  probeRetryAttempts?: number;
  probeRetryBaseDelayMs?: number;
  shutdownRequestMs?: number;
  startupMs?: number;
  processExitMs?: number;
  ownership?: { boardId?: string; probeSerial?: string; workerInstanceId?: string; daemonInstanceId?: string };
}

interface PersistentBridgeSession {
  handle: DssServerHandle;
  channels: Map<number, PersistentCoreChannel>;
}

const processCleanupBridges = new Set<PersistentDssBridge>();
let processCleanupHooksInstalled = false;

export class PersistentDssBridge implements CcsScriptingBridge {
  readonly supportsCcsView = true;
  readonly supportsFirmwareHandoff = true;
  readonly supportsDebugControl = true;
  readonly supportsPairedFlash = true;
  readonly supportsMemoryReadBatch = true;
  private readonly launcher: DssServerLauncher;
  private readonly sessions = new Map<string, PersistentBridgeSession>();

  constructor(private readonly options: PersistentDssBridgeOptions = {}) {
    this.launcher = options.launcher ?? new DefaultDssServerLauncher(options);
    processCleanupBridges.add(this);
    installProcessCleanupHooks();
  }

  async createSession(options: CcsBridgeCreateSessionOptions): Promise<void> {
    if (this.sessions.has(options.adapterSessionId)) {
      return;
    }
    const handle = await this.launcher.launch(options);
    const channels = new Map(options.coreMap.flatMap(core => {
      const port = handle.portsByCoreId.get(core.coreId);
      if (!port) return [];
      return [[core.coreId, new PersistentCoreChannel({
        host: handle.host, port, coreId: core.coreId, coreName: core.coreName,
        context: () => {
          // A diagnostic callback must not break socket error/close handling.
          try {
            return { adapterSessionId: options.adapterSessionId, diagnostics: handle.diagnostics?.() };
          } catch {
            return { adapterSessionId: options.adapterSessionId, diagnostics: { captureFailed: true } };
          }
        }
      })] as const];
    }));
    this.sessions.set(options.adapterSessionId, { handle, channels });
  }

  async disposeSession(adapterSessionId: string): Promise<void> {
    const session = this.sessions.get(adapterSessionId);
    if (!session) {
      return;
    }
    this.sessions.delete(adapterSessionId);
    await this.shutdownSession(session);
    await session.handle.dispose();
  }

  async disposeAllSessions(): Promise<void> {
    const ids = Array.from(this.sessions.keys());
    for (const id of ids) {
      try {
        await this.disposeSession(id);
      } catch {
        // Best-effort process teardown.
      }
    }
  }

  async execute(command: CcsScriptingCommand): Promise<Record<string, unknown>> {
    const session = this.sessions.get(command.adapterSessionId);
    if (!session) {
      throw new DebugMcpError("SessionNotFound", `Persistent DSS session was not found: ${command.adapterSessionId}`, {
        adapterSessionId: command.adapterSessionId
      });
    }
    const channel = session.channels.get(command.coreId);
    if (!channel) {
      throw new DebugMcpError("CoreNotFound", `Persistent DSS session has no port for core ${command.coreId}`, {
        adapterSessionId: command.adapterSessionId,
        coreId: command.coreId
      });
    }
    const dssCommand = toDssCommand(command);
    const response = await channel.execute({ ...dssCommand, authToken: session.handle.authToken }, command.timeoutMs ?? this.options.timeoutMs ?? 15000);
    if (response.status === "FAIL") {
      // Freeze bounded output before session cleanup disposes the DSS process.
      // Whitelist tails only; never serialize the handle or its authentication.
      const redact = (value: string) => session.handle.authToken
        ? value.split(session.handle.authToken).join("[REDACTED]") : value;
      let diagnostics: Record<string, unknown> = {};
      try {
        const captured = session.handle.diagnostics?.() ?? {};
        for (const key of ["stdoutTail", "stderrTail"] as const) {
          if (typeof captured[key] === "string") {
            const text = redact(captured[key]);
            diagnostics[key] = text.slice(-12000);
            if (text.length > 12000) diagnostics[`${key}Truncated`] = true;
          }
        }
      } catch {
        diagnostics = { captureFailed: true };
      }
      const safeResponse = JSON.parse(JSON.stringify(response, (_key, value) =>
        typeof value === "string" ? redact(value) : value)) as Record<string, unknown>;
      throw new DebugMcpError(
        ["CoreNotConnected", "CoreNotHalted", "BreakpointNotFound", "DebugControlUnsupported", "DebugControlIncomplete"].includes(String(safeResponse.debugControlCode))
          ? safeResponse.debugControlCode as import("../utils/errors.js").DebugErrorCode : "DssCommandFailed", String(safeResponse.message ?? "DSS command failed"), {
        command: command.operation,
        coreId: command.coreId,
        coreName: command.coreName,
        adapterSessionId: command.adapterSessionId,
        response: safeResponse,
        diagnostics
      });
    }
    const result = typeof response.value === "object" && response.value !== null
      ? response.value as Record<string, unknown>
      : response as Record<string, unknown>;
    validateResponseCoreIdentity(command, result);
    return result;
  }

  ownedProcesses(): Record<string, unknown>[] {
    return [...this.sessions.entries()].map(([adapterSessionId, session]) => {
      const diagnostics = session.handle.diagnostics?.() ?? {};
      return {
        pid: diagnostics.pid,
        processGroupId: diagnostics.processGroupId,
        ppid: diagnostics.ppid,
        processStartTime: diagnostics.processStartTime,
        executable: diagnostics.executable,
        commandLineHash: diagnostics.commandLineHash,
        adapterSessionId,
        sessionId: diagnostics.sessionId ?? adapterSessionId,
        boardId: this.options.ownership?.boardId,
        probeSerial: this.options.ownership?.probeSerial,
        workerInstanceId: this.options.ownership?.workerInstanceId,
        daemonInstanceId: this.options.ownership?.daemonInstanceId,
        createdAt: diagnostics.createdAt ?? diagnostics.processStartTime,
        status: diagnostics.exitCode === null || diagnostics.exitCode === undefined ? "RUNNING" : "EXITED"
      };
    });
  }

  private async shutdownSession(session: PersistentBridgeSession): Promise<void> {
    const firstChannel = session.channels.values().next().value as PersistentCoreChannel | undefined;
    try {
      if (firstChannel) await firstChannel.execute({ name: "shutdown", authToken: session.handle.authToken }, this.options.shutdownRequestMs ?? 3000);
    } catch {
      // Disposal still has a fallback kill path in the default launcher.
    } finally {
      await Promise.all([...session.channels.values()].map(channel => channel.close()));
    }
  }
}

export function dssWorkspaceArguments(ccsRoot: string, tempDir: string, platform = process.platform): string[] {
  // Match dss.bat/dss.sh: only the Eclipse executable selects the workspace-aware launcher.
  const executable = platform === "win32" ? "eclipsec.exe" : "ccstudio";
  return existsSync(path.join(ccsRoot, "eclipse", executable))
    ? ["-dss.workspace", path.join(tempDir, "eclipse-workspace")]
    : [];
}

class DefaultDssServerLauncher implements DssServerLauncher {
  constructor(private readonly options: PersistentDssBridgeOptions) {}

  async launch(options: CcsBridgeCreateSessionOptions): Promise<DssServerHandle> {
    const host = this.options.host ?? "127.0.0.1";
    const coreCount = Math.max(1, options.coreMap.length);
    const attempts = this.options.basePort === undefined
      ? 12
      : Math.max(1, this.options.probeRetryAttempts ?? 3);
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const basePort = this.options.basePort
        ?? await allocateEphemeralBasePort(host, coreCount);
      try {
        return await this.launchOnPort(options, host, basePort);
      } catch (error) {
        lastError = error;
        const retryableProbeError = isRetryableXdsLaunchError(error);
        if (!retryableProbeError) {
          throw error;
        }
        if (retryableProbeError && attempt < attempts - 1) {
          await retryDelay(attempt, this.options.probeRetryBaseDelayMs ?? 250);
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new DebugMcpError("DssLaunchFailed", "Failed to launch persistent DSS server after port retries");
  }

  private async launchOnPort(
    options: CcsBridgeCreateSessionOptions,
    host: string,
    basePort: number
  ): Promise<DssServerHandle> {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-dss-server-"));
    const scriptPath = path.join(tempDir, "c2000-persistent-server.js");
    const ccsRoot = resolveCcsRoot(this.options.ccsInstallPath);
    const dssScriptPath = this.options.dssScriptPath ?? resolveDssScriptPath(ccsRoot);
    const json2Path = resolveDssJson2Path(ccsRoot);
    const launch = resolveDssLaunch(dssScriptPath, ccsRoot, this.options.workspacePath);
    // Eclipse locks its workspace even when DSS starts headless.
    const workspaceArgs = dssWorkspaceArguments(ccsRoot, tempDir);
    const launchArgs = dssLaunchArguments(launch, [...workspaceArgs, scriptPath]);
    const processStartTime = new Date().toISOString();
    const commandLineHash = createHash("sha256").update(JSON.stringify([launch.command, ...launchArgs])).digest("hex");
    const authToken = randomBytes(32).toString("base64url");
    const source = persistentServerScriptSource(json2Path, {
      ccxmlPath: options.ccxmlPath, coreMap: options.coreMap, host, basePort,
      timeoutMs: this.options.timeoutMs ?? 15000
    });
    await writeFile(scriptPath, source, { encoding: "utf8", mode: 0o600 });
    const child = spawn(launch.command, launchArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...launch.env, C2000_DSS_AUTH_TOKEN: authToken },
      cwd: launch.cwd,
      windowsHide: true,
      // On POSIX, keep the complete DSS launcher tree in a session-owned
      // process group.  dss.sh normally starts Java/DSLite descendants; a
      // direct child.kill() would leave those descendants attached to the
      // probe after the logical session closes.
      detached: process.platform !== "win32"
    });
    const killChildOnParentExit = () => {
      if (child.pid !== undefined) {
        void terminateProcessTree(child, true);
      }
    };
    process.once("exit", killChildOnParentExit);
    const output = createProcessOutputBuffer();
    try {
      await waitForReady(child, this.options.startupMs ?? this.options.timeoutMs ?? 60000, output);
    } catch (error) {
      process.removeListener("exit", killChildOnParentExit);
      if (child.pid !== undefined) await terminateProcessTree(child, true);
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      if (error instanceof DebugMcpError) {
        throw new DebugMcpError(error.code, error.message, { ...error.details, ccsInstallPath: ccsRoot, dssScriptPath, json2Path });
      }
      throw error;
    }
    return {
      host,
      portsByCoreId: new Map(options.coreMap.map((core, index) => [core.coreId, basePort + index])),
      authToken,
      diagnostics: () => ({
        pid: child.pid,
        processGroupId: processGroupId(child),
        ppid: process.pid,
        processStartTime,
        createdAt: processStartTime,
        executable: launch.command,
        commandLineHash,
        sessionId: options.sessionName,
        exitCode: child.exitCode,
        signalCode: child.signalCode,
        basePort,
        stdoutTail: output.stdoutTail(),
        stderrTail: output.stderrTail()
      }),
      dispose: async () => {
        try {
          await waitForExit(child, this.options.processExitMs ?? 5000);
        } catch {
          if (!hasExited(child)) {
            await terminateProcessTree(child);
          }
          try {
            await waitForExit(child, 5000);
          } catch {
            if (!hasExited(child)) {
              await terminateProcessTree(child, true);
            }
          }
        } finally {
          process.removeListener("exit", killChildOnParentExit);
          // The launcher wrapper can exit before a DSS/Java descendant does.
          // A final group-scoped force cleanup closes that gap without using a
          // global process-name kill.
          await terminateProcessTree(child, true).catch(() => undefined);
          await rm(tempDir, { recursive: true, force: true });
        }
      }
    };
  }
}

async function terminateProcessTree(child: ChildProcess, force = false): Promise<void> {
  if (process.platform === "win32" && child.pid !== undefined) {
    if (hasExited(child)) {
      return;
    }
    try {
      await execFileAsync("taskkill.exe", ["/PID", String(child.pid), "/T", ...(force ? ["/F"] : [])], {
        timeout: 5000,
        windowsHide: true
      });
      return;
    } catch {
      // Fall through to Node's direct child termination if taskkill cannot run.
    }
    child.kill(force ? "SIGKILL" : "SIGTERM");
    return;
  }

  // detached:true makes the direct child the process-group leader.  Use a
  // negative PID so descendants are terminated as one session-owned unit,
  // even when the launcher wrapper has already exited.  If the group is
  // already gone, there is nothing left to clean; otherwise fall back to the
  // direct child for unusual runtimes that do not expose process groups.
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM");
      return;
    } catch (error) {
      if (isMissingProcessError(error)) {
        return;
      }
    }
  }
  if (!hasExited(child)) {
    child.kill(force ? "SIGKILL" : "SIGTERM");
  }
}

function processGroupId(child: ChildProcess): number | undefined {
  return process.platform === "win32" ? undefined : child.pid;
}

function isMissingProcessError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ESRCH";
}

export function isRetryableXdsLaunchError(error: unknown): boolean {
  const text = error instanceof DebugMcpError
    ? `${error.message} ${JSON.stringify(error.details ?? {})}`
    : error instanceof Error ? error.message : String(error);
  return /Error\s*-260|attempt to connect to the XDS110 failed|IcePick_C_0/i.test(text);
}

export function xdsRetryDelayMs(attempt: number, baseDelayMs = 250): number {
  return Math.min(2000, Math.max(0, baseDelayMs) * (2 ** Math.max(0, attempt)));
}

function retryDelay(attempt: number, baseDelayMs: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, xdsRetryDelayMs(attempt, baseDelayMs)));
}

function installProcessCleanupHooks() {
  if (processCleanupHooksInstalled) {
    return;
  }
  processCleanupHooksInstalled = true;
  const disposeAll = async () => {
    await Promise.allSettled(
      Array.from(processCleanupBridges, bridge => bridge.disposeAllSessions())
    );
  };
  const exitAfterCleanup = (exitCode: number) => {
    void disposeAll().finally(() => process.exit(exitCode));
  };
  process.once("SIGINT", () => exitAfterCleanup(130));
  process.once("SIGTERM", () => exitAfterCleanup(143));
  process.once("beforeExit", () => {
    void disposeAll();
  });
}

async function allocateEphemeralBasePort(host: string, coreCount: number): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = 45600 + Math.floor(Math.random() * 10000);
    const free = await portsAvailable(host, candidate, coreCount);
    if (free) {
      return candidate;
    }
  }
  return 45600 + Math.floor(Math.random() * 10000);
}

async function portsAvailable(host: string, basePort: number, count: number): Promise<boolean> {
  for (let offset = 0; offset < count; offset++) {
    const ok = await canBindPort(host, basePort + offset);
    if (!ok) {
      return false;
    }
  }
  return true;
}

async function canBindPort(host: string, port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(port, host);
  });
}

function validateResponseCoreIdentity(command: CcsScriptingCommand, result: Record<string, unknown>): void {
  if (!("coreId" in result) || !("coreName" in result)) {
    throw new DebugMcpError("CoreIdentityMissing", "DSS response did not include requested core identity", {
      requestedCoreId: command.coreId,
      requestedCoreName: command.coreName,
      responseCoreId: result.coreId,
      responseCoreName: result.coreName
    });
  }
  if (typeof result.coreId !== "number" || result.coreId !== command.coreId) {
    throw new DebugMcpError("CoreIdentityMismatch", "DSS response coreId did not match requested coreId", {
      requestedCoreId: command.coreId,
      responseCoreId: result.coreId,
      requestedCoreName: command.coreName,
      responseCoreName: result.coreName
    });
  }
  if (typeof result.coreName !== "string" || result.coreName !== command.coreName) {
    throw new DebugMcpError("CoreIdentityMismatch", "DSS response coreName did not match requested coreName", {
      requestedCoreId: command.coreId,
      responseCoreId: result.coreId,
      requestedCoreName: command.coreName,
      responseCoreName: result.coreName
    });
  }
}

function toDssCommand(command: CcsScriptingCommand): Record<string, unknown> {
  const base = {
    coreId: command.coreId,
    coreName: command.coreName,
    ...(command.timeoutMs === undefined ? {} : { timeoutMs: command.timeoutMs })
  };
  switch (command.operation) {
    case "debugControl":
      return { ...base, name: "debugControl", debugRequest: command.debugRequest };
    case "openCcsView":
      return { ...base, name: "openCcsView" };
    case "connect":
      return { ...base, name: "connect" };
    case "disconnect":
      return { ...base, name: "disconnect" };
    case "run":
      return { ...base, name: "runAsynch" };
    case "halt":
      return { ...base, name: "halt" };
    case "reset":
      return { ...base, name: "reset", resetType: command.resetType };
    case "loadProgram":
      return { ...base, name: "load", program: command.programUri,
        binaryLoadAddress: command.binaryLoadAddress, limitFlashErase: command.limitFlashErase };
    case "loadSymbols":
      return { ...base, name: "loadSymbols", program: command.programUri };
    case "prepareFlashLoad":
      // `base.coreId` is the executing owner core (the socket it is sent to);
      // the target core travels as an explicit field so the server can never
      // infer it from whichever channel happened to carry the command.
      return { ...base, name: "prepareFlashLoad", targetCoreId: command.targetCoreId, flashBanks: command.flashBanks };
    case "preparePairedFlash":
    case "verifyPairedFlash":
      return { ...base, name: command.operation, targetCoreId: command.targetCoreId,
        cpu1FlashBanks: command.cpu1FlashBanks, flashBanks: command.flashBanks };
    case "prepareFirmwareHandoff":
      return { ...base, name: "prepareFirmwareHandoff" };
    case "writeMemory":
      return { ...base, name: "writeData", page: command.page, address: command.address, value: command.value, typeSize: command.typeSize };
    case "readMemory":
      return { ...base, name: "readData", page: command.page, address: command.address, typeSize: command.typeSize };
    case "readMemoryBatch":
      return { ...base, name: "readDataBatch", page: command.page, reads: command.reads, diagnostics: command.diagnostics };
    case "readPc":
      return { ...base, name: "evaluateExpression", expression: "PC" };
    case "getState":
      return { ...base, name: "getState" };
    case "evaluateExpression":
      return { ...base, name: "evaluateExpression", expression: command.expression };
    case "evaluateExpressions":
      return {
        ...base,
        name: "evaluateMany",
        expressions: command.expressions,
        diagnostics: command.diagnostics ?? "full"
      };
    case "assignExpression":
      return { ...base, name: "assignExpression", expression: command.expression, valueExpression: command.valueExpression };
    case "resolveAddress":
      return { ...base, name: "resolveAddress", address: command.address };
  }
}

async function sendJsonLine(
  host: string,
  port: number,
  command: Record<string, unknown>,
  timeoutMs: number,
  context?: () => Record<string, unknown>
): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const errorDetails = (details: Record<string, unknown>) => ({
      host,
      port,
      ...context?.(),
      ...details
    });
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("close", onClose);
    };
    const resolveOnce = (value: Record<string, any>) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(value);
    };
    const rejectOnce = (error: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    };
    const timer = setTimeout(() => {
      settled = true;
      socket.destroy();
      cleanup();
      reject(new DebugMcpError("DssTimeout", `Timed out waiting for DSS server on ${host}:${port}`, {
        ...errorDetails({
        rawResponse: buffer
        })
      }));
    }, timeoutMs);
    let buffer = "";
    const onError = (error: Error) => {
      rejectOnce(new DebugMcpError("DssTransportFailed", `DSS socket error on ${host}:${port}`, {
        ...errorDetails({
        error: error.message
        })
      }));
    };
    const onClose = () => {
      if (settled) {
        return;
      }
      rejectOnce(new DebugMcpError("DssTransportFailed", "DSS server closed the socket before returning a JSON line", {
        ...errorDetails({
        rawResponse: buffer
        })
      }));
    };
    socket.on("connect", () => {
      socket.write(`${JSON.stringify(command)}\n`);
    });
    socket.on("data", chunk => {
      buffer += chunk.toString("utf8");
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex < 0) {
        return;
      }
      clearTimeout(timer);
      socket.end();
      const rawResponse = buffer.slice(0, newlineIndex);
      try {
        resolveOnce(JSON.parse(rawResponse));
      } catch (error) {
        rejectOnce(new DebugMcpError("DssTransportFailed", "DSS server returned malformed JSON", {
          ...errorDetails({
          rawResponse,
          error: error instanceof Error ? error.message : String(error)
          })
        }));
      }
    });
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

async function requestDssServerShutdown(host: string, port: number, authToken: string, timeoutMs: number): Promise<void> {
  await sendJsonLine(host, port, { name: "shutdown", authToken }, timeoutMs);
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (hasExited(child)) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new DebugMcpError("DssTimeout", "Timed out waiting for persistent DSS server exit", {
        pid: child.pid
      }));
    }, timeoutMs);
    const onExit = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off("exit", onExit);
    };
    child.once("exit", onExit);
  });
}

function createProcessOutputBuffer(limit = 12000) {
  let stdout = "";
  let stderr = "";
  const trim = (value: string) => value.length > limit ? value.slice(value.length - limit) : value;
  return {
    appendStdout(chunk: string) {
      stdout = trim(stdout + chunk);
    },
    appendStderr(chunk: string) {
      stderr = trim(stderr + chunk);
    },
    stdoutTail() {
      return stdout;
    },
    stderrTail() {
      return stderr;
    }
  };
}

async function waitForReady(child: ChildProcess, timeoutMs: number, output = createProcessOutputBuffer()): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new DebugMcpError(
      "DssTimeout",
      "Timed out waiting for persistent DSS server readiness",
      {
        pid: child.pid,
        stdout: output.stdoutTail(),
        stderr: output.stderrTail()
      }
    ))), timeoutMs);
    const readyLine = /(?:^|\n)C2000_DSS_SERVER_READY\r?\n/;
    child.stdout?.on("data", chunk => {
      output.appendStdout(chunk.toString("utf8"));
      if (!settled && readyLine.test(output.stdoutTail())) {
        finish(() => resolve());
      }
    });
    child.stderr?.on("data", chunk => {
      output.appendStderr(chunk.toString("utf8"));
      if (!settled && readyLine.test(output.stderrTail())) {
        finish(() => resolve());
      }
    });
    child.once("error", error => {
      finish(() => reject(new DebugMcpError("DssLaunchFailed", `Failed to start persistent DSS server: ${error.message}`)));
    });
    // Eclipse can exit with code zero on a Rhino exception. Drain its output first.
    child.once("close", code => {
      finish(() => reject(new DebugMcpError("DssLaunchFailed", `Persistent DSS server exited before ready: ${code}`, {
        exitCode: code,
        stdout: output.stdoutTail(),
        stderr: output.stderrTail()
      })));
    });
  });
}

export function persistentServerScriptSource(json2Path: string, startup?: {
  ccxmlPath: string;
  coreMap: CcsBridgeCreateSessionOptions["coreMap"];
  host: string;
  basePort: number;
  timeoutMs: number;
}): string {
  return String.raw`
importPackage(Packages.com.ti.debug.engine.scripting);
importPackage(Packages.com.ti.ccstudio.scripting.environment);
importPackage(Packages.java.lang);
importPackage(Packages.java.net);
importPackage(Packages.java.io);
importClass(java.lang.Thread, java.lang.Runnable);
importClass(java.lang.Runtime);
importClass(java.net.InetSocketAddress);

load(${dssScriptLiteral(json2Path)});

function writeResponse(output, response) {
  output.println(JSON.stringify(response));
}

function logDiagnostic(event, details) {
  try {
    var payload = { event: event };
    for (var key in details) {
      payload[key] = details[key];
    }
    java.lang.System.err.println("C2000_DSS_SERVER_EVENT " + JSON.stringify(payload));
  } catch (ignoreDiagnostic) {}
}

var args = this.arguments;
logDiagnostic("startup:readConfig", {});
var config = ${startup ? dssScriptLiteral(startup) : 'JSON.parse(readFile(String(args[0]), "UTF-8"))'};
${startup ? 'config.authToken = java.lang.System.getenv("C2000_DSS_AUTH_TOKEN");' : ""}
if (!config.authToken || !String(config.authToken).length) throw "Missing DSS session credential";
logDiagnostic("startup:getServer", {});
var script = ScriptingEnvironment.instance();
script.setScriptTimeout(config.timeoutMs || 15000);
var debugServer = script.getServer("DebugServer.1");
logDiagnostic("startup:setConfig", {});
debugServer.setConfig(config.ccxmlPath);
var threads = [];
var sessions = [];
var sessionsByCoreId = {};
var coreNamesByCoreId = {};
// A preparation arms exactly one CPU2 Flash load; no firmware symbols or PC reads.
var pendingFlashLoadEvidence = {};
var sockets = [];
var cleanupDone = false;
var ccsViewProcess = null;
var ccsCloudAgentLoader = null;
var eclipseViewServer = null;
var eclipseViewSession = null;

function openEclipseCcsView() {
  if (eclipseViewSession && eclipseViewServer.getSessionCount() > 0) {
    return { backend: "eclipse", attached: null, alreadyOpen: true };
  }
  eclipseViewServer = script.getServer("CCSServer.1");
  eclipseViewSession = eclipseViewServer.openSession(".*");
  if (!eclipseViewSession) throw "Eclipse DSS did not return a CCS GUI session";
  // Eclipse starts the GUI on a separate thread with no attach acknowledgment.
  return { backend: "eclipse", attached: null, alreadyOpen: false };
}

function closeEclipseCcsView() {
  if (eclipseViewSession) {
    try {
      eclipseViewSession.terminate();
    } catch (ignoreSession) {}
  }
  if (eclipseViewServer) eclipseViewServer.stop();
}

function getCcsCloudAgentLoader(ccsRoot) {
  if (ccsCloudAgentLoader) return ccsCloudAgentLoader;
  // TI's DSS launcher does not put Cloud Agent on Rhino's classpath.
  // Inherit DebugServer from the parent loader so both clients share one engine.
  var jarDirectory = new File(ccsRoot, "ccs_base/DebugServer/packages/ti/dss/java");
  var files = jarDirectory.listFiles();
  var urls = [];
  if (files) {
    for (var index = 0; index < files.length; index++) {
      var name = String(files[index].getName());
      if (/^(com\.ti\.cloudagent_.+|org\.json|java_websocket)\.jar$/.test(name)) {
        urls.push(files[index].toURI().toURL());
      }
    }
  }
  var parent = debugServer.getClass().getClassLoader();
  ccsCloudAgentLoader = new java.net.URLClassLoader(urls, parent);
  return ccsCloudAgentLoader;
}

function closeCcsView() {
  if (ccsViewProcess && ccsViewProcess.isAlive()) {
    ccsViewProcess.destroy();
    if (!ccsViewProcess.waitFor(1, java.util.concurrent.TimeUnit.SECONDS)) {
      ccsViewProcess.destroyForcibly();
      ccsViewProcess.waitFor(1, java.util.concurrent.TimeUnit.SECONDS);
    }
  }
}

function openCcsView() {
  if (ccsViewProcess && ccsViewProcess.isAlive()) {
    return { backend: "theia", attached: true, alreadyOpen: true };
  }
  var ccsRoot = java.lang.System.getenv("C2000_MCP_CCS_INSTALL_PATH");
  var osName = String(java.lang.System.getProperty("os.name"));
  var relativePath = osName.indexOf("Mac") === 0
    ? "Code Composer Studio.app/Contents/MacOS/Code Composer Studio"
    : osName.indexOf("Windows") === 0 ? "theia/ccstudio.exe" : "theia/ccstudio";
  var executable = new File(ccsRoot, relativePath);
  if (!ccsRoot || !executable.isFile()) {
    if (ccsRoot && new File(ccsRoot, "eclipse").isDirectory()) return openEclipseCcsView();
    throw "Sharing the DSS session requires a desktop CCS Theia or Eclipse installation";
  }

  // TI's Cloud Agent registers the same DebugServer already used by this JVM.
  var seconds = java.util.concurrent.TimeUnit.SECONDS;
  var loader = getCcsCloudAgentLoader(ccsRoot);
  var agentClass = loader.loadClass("com.ti.cloudagent.Agent");
  var agent = agentClass.getMethod("instance", []).invoke(null, []).get(10, seconds);
  var port = Number(agent.getPort());
  var broker = agent.createEventBroker().get(5, seconds);
  try {
    var attached = new java.util.concurrent.CountDownLatch(1);
    var event = broker.onEvent("attachedToCloudAgent", loader.loadClass("org.json.JSONObject"));
    event.addIObjectEventListener(new Packages.com.ti.debug.engine.events.types.IObjectEventListener({
      onEvent: function(data) {
        if (data.optInt("agentPort") === port) attached.countDown();
      }
    }));
    var launcher = new java.lang.ProcessBuilder([String(executable.getPath()),
      "--agent-port=" + port, "--ccxml=" + config.ccxmlPath]);
    launcher.redirectOutput(java.lang.ProcessBuilder.Redirect.INHERIT);
    launcher.redirectError(java.lang.ProcessBuilder.Redirect.INHERIT);
    ccsViewProcess = launcher.start();
    for (var attempt = 0; attempt < 30; attempt++) {
      if (attached.await(1, seconds) && ccsViewProcess.isAlive()) {
        return { backend: "theia", attached: true, alreadyOpen: false };
      }
      if (!ccsViewProcess.isAlive()) throw "CCS exited before attaching to the DSS session";
    }
    throw "CCS did not confirm attachment to the DSS session within 30 seconds";
  } catch (error) {
    closeCcsView();
    throw error;
  } finally {
    broker.close();
  }
}

function isAuthenticated(command) {
  return command != null && typeof command.authToken === "string" &&
    command.authToken === String(config.authToken);
}

// One ScriptingEnvironment serves every core thread, so the DSS script
// deadline is process-wide. A short state poll on one core must never shorten
// a long Flash preparation another core is still running: the deadline applied
// to the environment is the longest budget currently in flight.
var inFlightScriptTimeouts = {};
var commandTimeoutSlot = 0;

function commandTimeoutMs(command) {
  var timeoutMs = Number(command && command.timeoutMs);
  if (!isFinite(timeoutMs) || timeoutMs <= 0) {
    timeoutMs = Number(config.timeoutMs);
  }
  if (!isFinite(timeoutMs) || timeoutMs <= 0) {
    timeoutMs = 15000;
  }
  return Math.floor(timeoutMs);
}

function effectiveScriptTimeoutMs() {
  var effective = 0;
  for (var slot in inFlightScriptTimeouts) {
    if (inFlightScriptTimeouts[slot] > effective) {
      effective = inFlightScriptTimeouts[slot];
    }
  }
  return effective > 0 ? effective : commandTimeoutMs({});
}

function applyCommandScriptTimeout(command) {
  var timeoutMs = commandTimeoutMs(command);
  commandTimeoutSlot = commandTimeoutSlot + 1;
  command.__scriptTimeoutSlot = "slot-" + commandTimeoutSlot;
  inFlightScriptTimeouts[command.__scriptTimeoutSlot] = timeoutMs;
  script.setScriptTimeout(Math.floor(effectiveScriptTimeoutMs()));
  return timeoutMs;
}

function releaseCommandScriptTimeout(command) {
  if (!command || command.__scriptTimeoutSlot === undefined) {
    return;
  }
  delete inFlightScriptTimeouts[command.__scriptTimeoutSlot];
  delete command.__scriptTimeoutSlot;
  script.setScriptTimeout(Math.floor(effectiveScriptTimeoutMs()));
}

function cleanupPersistentDebugServer() {
  if (cleanupDone) {
    return;
  }
  cleanupDone = true;
  try {
    closeCcsView();
  } catch (ignoreCcsView) {}
  for (var socketIndex = 0; socketIndex < sockets.length; socketIndex++) {
    try {
      sockets[socketIndex].close();
    } catch (ignoreSocket) {}
  }
  for (var cleanupIndex = 0; cleanupIndex < sessions.length; cleanupIndex++) {
    try {
      sessions[cleanupIndex].terminate();
    } catch (ignoreSession) {}
  }
  try {
    debugServer.stop();
  } catch (ignoreServer) {}
  try {
    closeEclipseCcsView();
  } catch (ignoreEclipseView) {}
}

Runtime.getRuntime().addShutdownHook(new Thread(new Runnable({
  run: function() {
    cleanupPersistentDebugServer();
  }
})));

function getSessionForCommand(command) {
  var coreIdKey = String(command.coreId);
  var session = sessionsByCoreId[coreIdKey];
  if (!session) {
    throw "No DebugSession for coreId " + coreIdKey;
  }
  return session;
}

function withCoreIdentity(command, value) {
  var result = {};
  for (var key in value) {
    result[key] = value[key];
  }
  result.coreId = command.coreId;
  result.coreName = command.coreName;
  return result;
}

var F28P65X_FLASH_BANK_COUNT = ${F28P65X_FLASH_BANK_COUNT};
var F28P65X_CPU1_FLASH_BANK_SELECTOR = ${F28P65X_CPU1_FLASH_BANK_SELECTOR};
var F28P65X_CPU2_FLASH_BANK_SELECTOR = ${F28P65X_CPU2_FLASH_BANK_SELECTOR};
var F28P65X_DEVCFG_BANKMUXSEL_ADDRESS = ${F28P65X_DEVCFG_BANKMUXSEL_ADDRESS};
var F28P65X_DEVCFGLOCK2_ADDRESS = ${F28P65X_DEVCFGLOCK2_ADDRESS};
var F28P65X_DEVCFGLOCK2_BANKMUXSEL_MASK = ${F28P65X_DEVCFGLOCK2_BANKMUXSEL_MASK};

function isDssBadAccessSentinel(value) {
  var unsigned = value >>> 0;
  return unsigned === 0x0BAD0BAD || unsigned === 0x0BAD;
}

function findFlashRegister(snapshot, name) {
  if (!snapshot || !snapshot.registers) return undefined;
  for (var index = 0; index < snapshot.registers.length; index++) {
    var register = snapshot.registers[index];
    if (register.name === name && register.coreId === 0 && register.success === true) {
      return register.value >>> 0;
    }
  }
  return undefined;
}

function decodeBankMuxSel(value) {
  var actual = value >>> 0;
  var owners = [];
  for (var bank = 0; bank < F28P65X_FLASH_BANK_COUNT; bank++) {
    var selector = (actual >>> (bank * 2)) & 0x3;
    var owner = selector === F28P65X_CPU1_FLASH_BANK_SELECTOR ? "CPU1"
      : selector === F28P65X_CPU2_FLASH_BANK_SELECTOR ? "CPU2" : "unknown";
    owners.push({ bank: bank, selector: selector, owner: owner });
  }
  return owners;
}

function expectedBankMuxSel(flashBanks) {
  var expected = 0;
  var seen = {};
  for (var index = 0; index < flashBanks.length; index++) {
    var bank = Number(flashBanks[index]);
    if (bank >= 0 && bank < F28P65X_FLASH_BANK_COUNT && Math.floor(bank) === bank && !seen[String(bank)]) {
      expected = expected | (F28P65X_CPU2_FLASH_BANK_SELECTOR << (bank * 2));
      seen[String(bank)] = true;
    }
  }
  return expected >>> 0;
}

function validateFlashBoundary(snapshot, flashBanks) {
  var expected = expectedBankMuxSel(flashBanks);
  var actual = findFlashRegister(snapshot, "BANKMUXSEL");
  var lock = findFlashRegister(snapshot, "DEVCFGLOCK2");
  var result = {
    status: "unavailable",
    expectedBankMuxSel: expected,
    expectedCpu2Banks: flashBanks.slice(0, F28P65X_FLASH_BANK_COUNT),
    reason: "BANKMUXSEL or DEVCFGLOCK2 was not readable after ConfigureBanks."
  };
  if (actual === undefined || lock === undefined) return result;
  var bankFieldMask = (1 << (F28P65X_FLASH_BANK_COUNT * 2)) - 1;
  var bankMuxLocked = (lock & F28P65X_DEVCFGLOCK2_BANKMUXSEL_MASK) !== 0;
  var bankMuxMatches = (actual & bankFieldMask) === expected;
  result.actualBankMuxSel = actual;
  result.devcfgLock2 = lock;
  result.bankMuxLocked = bankMuxLocked;
  result.actualBankOwners = decodeBankMuxSel(actual);
  if (bankMuxLocked) {
    result.status = "mismatch";
    result.reason = "DEVCFGLOCK2.BANKMUXSEL is set after ConfigureBanks.";
  } else if (!bankMuxMatches) {
    result.status = "mismatch";
    result.reason = "BANKMUXSEL does not match the CPU2 linker-map banks.";
  } else {
    result.status = "verified";
    delete result.reason;
  }
  return result;
}

function classifyFlashLoadFailure(message, evidence) {
  if (evidence && evidence.boundaryValidation && evidence.boundaryValidation.status === "mismatch") {
    return "bank_mapping_boundary_mismatch";
  }
  // A DSS deadline is not a Flash programming defect; keep it separately
  // labelled so a long ConfigureClock is never reported as a bank failure.
  if (/timeout|timed out|time-out/i.test(String(message))) {
    return "flash_operation_timeout";
  }
  if (/registers are locked|operation cancelled \(3\)|flash programmer/i.test(String(message))) {
    return "flash_programmer_state";
  }
  if (/dcsm|flprot|protected|security/i.test(String(message))) {
    return "target_flash_protection";
  }
  return "flash_program_load";
}

function describeCommandException(ex) {
  var causes = [];
  var current = ex;
  try { if (ex.javaException) current = ex.javaException; } catch (ignoreJava) {}
  for (var depth = 0; current && depth < 4; depth++) {
    var item = { message: String(current).slice(0, 2048), stack: [] };
    try {
      var frames = current.getStackTrace();
      for (var frame = 0; frame < frames.length && frame < 8; frame++) {
        item.stack.push(String(frames[frame]).slice(0, 256));
      }
    } catch (ignoreFrames) {}
    causes.push(item);
    try {
      var next = current.getCause();
      if (next === current) break;
      current = next;
    } catch (ignoreCause) { break; }
  }
  return { causes: causes };
}

function captureFlashLoadState(command, evidence, phase) {
  // F28P65x fixed DATA registers; no clear-on-read, OTP/password or FSM probes.
  // Fixed probe count, no retries, and the existing DSS/command deadlines apply.
  var snapshot = { phase: phase, startedAtMs: new Date().getTime(), cores: [], registers: [] };
  evidence.snapshots.push(snapshot);
  var readableCores = {};
  for (var index = 0; index < 2; index++) {
    var coreId = index === 0 ? 0 : 2;
    var core = { coreId: coreId, coreName: coreNamesByCoreId[String(coreId)], success: false };
    snapshot.cores.push(core);
    try {
      var target = sessionsByCoreId[String(coreId)].target;
      core.connected = Boolean(target.isConnected());
      core.state = core.connected ? (target.isHalted() ? "Halted" : "Running") : "Disconnected";
      core.success = true;
      readableCores[String(coreId)] = core.connected;
    } catch (stateError) { core.error = String(stateError).slice(0, 256); }
  }
  var registers = [{ name: "BANKMUXSEL", address: F28P65X_DEVCFG_BANKMUXSEL_ADDRESS },
    { name: "DEVCFGLOCK2", address: F28P65X_DEVCFGLOCK2_ADDRESS },
    { name: "CLKSEM", address: 0x0005D200 },
    { name: "CLKCFGLOCK1", address: 0x0005D202 },
    { name: "CLKSRCCTL1", address: 0x0005D208 },
    { name: "SYSPLLCTL1", address: 0x0005D20E },
    { name: "SYSPLLMULT", address: 0x0005D214 },
    { name: "SYSPLLSTS", address: 0x0005D216 },
    { name: "SYSCLKDIVSEL", address: 0x0005D222 },
    { name: "MCDCR", address: 0x0005D22E },
    { name: "SYNCBUSY", address: 0x0005D242 }];
  // Clock/mapping reads use CPU1; Flash protection/access has an explicit view
  // from each connected core. The same address is not proof of the same access.
  for (var viewIndex = 0; viewIndex < 2; viewIndex++) {
    var viewCoreId = viewIndex === 0 ? 0 : 2;
    registers.push({ name: "FLASHCTLSEM", address: 0x0005CE24, coreId: viewCoreId },
      { name: "FLSEM", address: 0x0005F0C0, coreId: viewCoreId },
      { name: "Z1_CR", address: 0x0005F018, coreId: viewCoreId },
      { name: "Z2_CR", address: 0x0005F098, coreId: viewCoreId },
      { name: "FRDCNTL", address: 0x0005F800, coreId: viewCoreId },
      { name: "FLPROT", address: 0x0005F804, coreId: viewCoreId });
  }
  for (var registerIndex = 0; registerIndex < registers.length; registerIndex++) {
    var item = registers[registerIndex];
    if (item.coreId === undefined) item.coreId = 0;
    item.page = "DATA";
    item.typeSize = 32;
    item.success = false;
    snapshot.registers.push(item);
    if (!readableCores[String(item.coreId)]) {
      item.error = "Core connection/state unavailable"; continue;
    }
    try {
      var value = Number(sessionsByCoreId[String(item.coreId)].memory.readData(
        Memory.Page.DATA, item.address, 32));
      if (!isFinite(value) || Math.floor(value) !== value || value < -2147483648 || value > 4294967295) {
        throw "Invalid register read result";
      }
      if (isDssBadAccessSentinel(value)) {
        item.rawValue = value >>> 0;
        throw "Suspect DSS bad-access sentinel; not usable as register evidence";
      }
      item.value = value >>> 0;
      item.success = true;
    } catch (readError) { item.error = String(readError).slice(0, 256); }
  }
  if (evidence.pairedFlash === true) {
    snapshot.pluginOptions = capturePairedFlashOptions();
  }
  snapshot.finishedAtMs = new Date().getTime();
  logDiagnostic("flash-load:snapshot", { coreId: command.coreId,
    targetCoreId: command.targetCoreId, snapshot: snapshot });
  return snapshot;
}

function capturePairedFlashOptions() {
  var options = [];
  for (var coreIndex = 0; coreIndex < 2; coreIndex++) {
    var coreId = coreIndex === 0 ? 0 : 2;
    var plugin = sessionsByCoreId[String(coreId)].flash.options;
    var names = ["FlashCoreSelection", "FlashEraseSelection"];
    if (coreId === 0) {
      for (var mappedBank = 0; mappedBank < F28P65X_FLASH_BANK_COUNT; mappedBank++)
        names.push("FlashMapC28Bank" + mappedBank);
    }
    for (var bank = 0; bank < F28P65X_FLASH_BANK_COUNT; bank++) names.push("FlashC28Bank" + bank);
    for (var index = 0; index < names.length; index++) {
      var name = names[index];
      var item = { coreId: coreId, name: name, success: false };
      options.push(item);
      try {
        item.value = name.indexOf("FlashC28Bank") === 0
          ? Boolean(plugin.getBoolean(name)) : String(plugin.getString(name));
        item.success = true;
      } catch (optionError) { item.error = String(optionError).slice(0, 256); }
    }
  }
  return options;
}

function assertPairedFlashOptions(snapshot, cpu1Banks, cpu2Banks) {
  var expected = {};
  expected["0:FlashCoreSelection"] = "CPU1";
  expected["2:FlashCoreSelection"] = "CPU2";
  expected["0:FlashEraseSelection"] = "Selected Banks Only";
  expected["2:FlashEraseSelection"] = "Selected Banks Only";
  for (var bank = 0; bank < F28P65X_FLASH_BANK_COUNT; bank++) {
    expected["0:FlashMapC28Bank" + bank] = cpu2Banks.indexOf(bank) >= 0 ? "1" : "0";
    expected["0:FlashC28Bank" + bank] = cpu1Banks.indexOf(bank) >= 0;
    expected["2:FlashC28Bank" + bank] = cpu2Banks.indexOf(bank) >= 0;
  }
  var actual = snapshot && snapshot.pluginOptions ? snapshot.pluginOptions : [];
  for (var key in expected) {
    var found = null;
    for (var index = 0; index < actual.length; index++) {
      if (actual[index].coreId + ":" + actual[index].name === key) { found = actual[index]; break; }
    }
    if (!found || found.success !== true || found.value !== expected[key]) {
      throw "F28P65x paired Flash option readback mismatch: " + key +
        " expected=" + expected[key] + " actual=" + (found ? JSON.stringify(found) : "unavailable");
    }
  }
}

function runFlashLoadWithEvidence(command, evidence, phase, operation) {
  // A diagnostic exception must never prevent the requested operation or mask its error.
  function capture(suffix) {
    try { return captureFlashLoadState(command, evidence, phase + suffix); }
    catch (captureError) {
      evidence.captureError = String(captureError).slice(0, 256);
      return undefined;
    }
  }
  capture(":before");
  var result;
  try {
    result = operation(capture);
    var afterSnapshot = capture(":after");
    if (result && result.validateFlashBoundary === true) {
      var boundaryValidation = validateFlashBoundary(afterSnapshot, command.flashBanks);
      evidence.boundaryValidation = boundaryValidation;
      delete result.validateFlashBoundary;
      // A readable, contradictory boundary is unsafe. An unavailable
      // diagnostic remains evidence-incomplete but must not mask the TI call.
      if (boundaryValidation.status === "mismatch") {
        throw "F28P65x Flash boundary validation failed: " + JSON.stringify(boundaryValidation);
      }
    }
  }
  catch (loadError) {
    // Freeze the original cause before any post-failure read can fail too.
    evidence.failureClass = classifyFlashLoadFailure(String(loadError), evidence);
    var failure = { status: "FAIL", message: String(loadError).slice(0, 2048),
      details: describeCommandException(loadError), flashLoadEvidence: evidence };
    logDiagnostic("command:failure", { coreId: command.coreId, commandName: command.name,
      message: failure.message });
    capture(":failure");
    return failure;
  }
  result.flashLoadEvidence = evidence;
  return { status: "OK", value: withCoreIdentity(command, result) };
}

function normalizeFlashBanks(flashBanks) {
  var normalized = [];
  if (!flashBanks) {
    return normalized;
  }
  for (var index = 0; index < flashBanks.length && index < F28P65X_FLASH_BANK_COUNT; index++) {
    var bank = Number(flashBanks[index]);
    if (bank >= 0 && bank < F28P65X_FLASH_BANK_COUNT && Math.floor(bank) === bank &&
        normalized.indexOf(bank) < 0) {
      normalized.push(bank);
    }
  }
  return normalized;
}

${dssProgramLoadHelperSource}

${dssDebugControlSource}

function readCoreRunState(coreId) {
  var session = sessionsByCoreId[String(coreId)];
  if (!session) {
    return { coreId: coreId, connected: false, state: "Disconnected" };
  }
  try {
    if (!session.target.isConnected()) {
      return { coreId: coreId, connected: false, state: "Disconnected" };
    }
    return { coreId: coreId, connected: true,
      state: session.target.isHalted() ? "Halted" : "Running" };
  } catch (stateError) {
    // An unreadable owner state is never proof of a halted owner, so it stays
    // outside the run-state vocabulary and fails the halted precondition.
    return { coreId: coreId, connected: false, state: "Unavailable",
      error: String(stateError).slice(0, 256) };
  }
}

function handleCommand(command) {
  if (command.name === "shutdown") {
    return { status: "OK", value: { shutdown: true } };
  }
  if (command.name === "openCcsView") {
    try {
      return { status: "OK", value: withCoreIdentity(command, openCcsView()) };
    } catch (error) {
      return { status: "FAIL", message: String(error).slice(0, 2048), details: describeCommandException(error) };
    }
  }
  var session = getSessionForCommand(command);
  if (command.name === "debugControl") {
    try {
      return { status: "OK", value: withCoreIdentity(command, handleDebugControl(session, command)) };
    } catch (debugError) {
      return { status: "FAIL", message: String(debugError).slice(0, 2048), debugControlCode: debugError.debugControlCode };
    }
  } else if (command.name === "connect") {
    session.target.connect();
    return { status: "OK", value: withCoreIdentity(command, { connected: true }) };
  } else if (command.name === "disconnect") {
    session.target.disconnect();
    return { status: "OK", value: withCoreIdentity(command, { connected: false }) };
  } else if (command.name === "runAsynch") {
    session.target.runAsynch();
    return { status: "OK", value: withCoreIdentity(command, { state: "Running" }) };
  } else if (command.name === "halt") {
    session.target.halt();
    return { status: "OK", value: withCoreIdentity(command, { state: "Halted" }) };
  } else if (command.name === "reset") {
    return { status: "OK", value: withCoreIdentity(command, applyTargetReset(session, command.resetType)) };
  } else if (command.name === "load") {
    clearManagedBreakpoints(session, command.coreId);
    var loadEvidence = pendingFlashLoadEvidence[String(command.coreId)];
    delete pendingFlashLoadEvidence[String(command.coreId)];
    if (loadEvidence) {
      return runFlashLoadWithEvidence(command, loadEvidence, "load", function() {
        return loadProgramFile(session, command.program, command.binaryLoadAddress, command.limitFlashErase);
      });
    }
    var loaded = loadProgramFile(session, command.program, command.binaryLoadAddress, command.limitFlashErase);
    return { status: "OK", value: withCoreIdentity(command, loaded) };
  } else if (command.name === "loadSymbols") {
    clearManagedBreakpoints(session, command.coreId);
    session.symbol.load(command.program);
    return { status: "OK", value: withCoreIdentity(command, { symbolsLoaded: true, targetMemoryWritten: false }) };
  } else if (command.name === "prepareFirmwareHandoff") {
    // Debugger callbacks only: prevent CPU2 connect-time RAM init/reset and
    // CPU1 OnReset ROM breakpoints/CPU2 release during firmware-owned boot.
    session.expression.evaluate("GEL_UnloadAllGels()");
    return { status: "OK", value: withCoreIdentity(command, { gelInitializationDisabled: true }) };
  } else if (command.name === "prepareFlashLoad" || command.name === "preparePairedFlash") {
    // F28P65x paired Flash contract. The owner core executes the shared Flash
    // Plugin preparation in its own DSS context while it holds the target, and
    // the target core is named explicitly rather than implied by the channel
    // that happened to carry the command.
    var ownerCoreId = Number(command.coreId);
    var flashTargetCoreId = Number(command.targetCoreId);
    if (!isFinite(flashTargetCoreId) || Math.floor(flashTargetCoreId) !== flashTargetCoreId ||
        flashTargetCoreId === ownerCoreId) {
      throw "prepareFlashLoad requires an explicit targetCoreId that differs from the executing owner core";
    }
    var pairedFlash = command.name === "preparePairedFlash";
    var flashBanks = normalizeFlashBanks(command.flashBanks);
    var cpu1FlashBanks = pairedFlash ? normalizeFlashBanks(command.cpu1FlashBanks) : [];
    if (pairedFlash && (ownerCoreId !== 0 || flashTargetCoreId !== 2 ||
        !command.cpu1FlashBanks || !command.flashBanks ||
        cpu1FlashBanks.length !== command.cpu1FlashBanks.length ||
        flashBanks.length !== command.flashBanks.length ||
        cpu1FlashBanks.length === 0 || flashBanks.length === 0)) {
      throw "preparePairedFlash requires explicit, valid CPU1 and CPU2 linker-map bank sets";
    }
    for (var overlapIndex = 0; overlapIndex < cpu1FlashBanks.length; overlapIndex++) {
      if (flashBanks.indexOf(cpu1FlashBanks[overlapIndex]) >= 0)
        throw "preparePairedFlash rejected overlapping CPU1/CPU2 Flash banks";
    }
    var ownerSession = sessionsByCoreId[String(ownerCoreId)];
    if (!ownerSession) {
      throw "DebugSession for owner core " + ownerCoreId + " is required to configure F28P65x Flash banks";
    }
    var targetSession = sessionsByCoreId[String(flashTargetCoreId)];
    if (!targetSession) {
      throw "DebugSession for target core " + flashTargetCoreId + " is required to receive the F28P65x bank mapping";
    }
    // Fail closed instead of halting the owner here: an automatically halted
    // owner would hide a workflow that started an application core before
    // paired Flash programming finished.
    var ownerRunState = readCoreRunState(ownerCoreId);
    if (!ownerRunState.connected || ownerRunState.state !== "Halted") {
      throw "F28P65x Flash preparation requires owner core " + ownerCoreId +
        " to be connected and halted; observed " + JSON.stringify(ownerRunState);
    }
    var targetRunState = readCoreRunState(flashTargetCoreId);
    if (pairedFlash && (!targetRunState.connected || targetRunState.state !== "Halted")) {
      throw "F28P65x paired Flash preparation requires CPU2 connected and halted; observed " + JSON.stringify(targetRunState);
    }
    // This existing operation is F28P65x-specific. Do not probe other loads/devices.
    delete pendingFlashLoadEvidence[String(flashTargetCoreId)];
    var evidence = { device: "F28P65x", coreId: flashTargetCoreId,
      ownerCoreId: ownerCoreId, targetCoreId: flashTargetCoreId, ownerState: ownerRunState,
      requestedFlashBanks: flashBanks.slice(0, F28P65X_FLASH_BANK_COUNT),
      expectedBankMuxSel: expectedBankMuxSel(flashBanks),
      readOnly: !pairedFlash, atomic: pairedFlash, pairedFlash: pairedFlash,
      cpu1FlashBanks: cpu1FlashBanks.slice(0), snapshots: [] };
    var preparation = runFlashLoadWithEvidence(command, evidence, "prepare", function(capture) {
      // A core-explicit DebugSession does not prove the Flash plugin's separate
      // Core Select option. Bind and verify it before any clock/bank operation.
      evidence.loaderCoreSelection = [];
      var loaderCores = [0, 2];
      for (var loaderIndex = 0; loaderIndex < loaderCores.length; loaderIndex++) {
        var loaderCoreId = loaderCores[loaderIndex];
        var loaderOptions = sessionsByCoreId[String(loaderCoreId)].flash.options;
        var selection = { coreId: loaderCoreId, coreName: coreNamesByCoreId[String(loaderCoreId)],
          option: "FlashCoreSelection", expected: loaderCoreId === 0 ? "CPU1" : "CPU2",
          verified: false };
        evidence.loaderCoreSelection.push(selection);
        try {
          selection.before = String(loaderOptions.getString(selection.option));
          selection.changed = selection.before !== selection.expected;
          if (selection.changed) loaderOptions.setString(selection.option, selection.expected);
          selection.after = String(loaderOptions.getString(selection.option));
          if (selection.after !== selection.expected) {
            throw "Flash plugin Core Select readback mismatch for core " + loaderCoreId;
          }
          selection.verified = true;
        } catch (selectionError) {
          selection.error = String(selectionError).slice(0, 256);
          throw selectionError;
        }
      }
      var cpu2BankMap = {};
      for (var selectedIndex = 0; selectedIndex < flashBanks.length; selectedIndex++) {
        cpu2BankMap[String(flashBanks[selectedIndex])] = true;
      }
      for (var bankIndex = 0; bankIndex < F28P65X_FLASH_BANK_COUNT; bankIndex++) {
        var mappedToCpu2 = cpu2BankMap[String(bankIndex)] === true;
        ownerSession.flash.options.setString("FlashMapC28Bank" + bankIndex, mappedToCpu2 ? "1" : "0");
        // Ownership and erase selection are separate concepts even when the
        // linker map currently contains the same bank set for both.
        targetSession.flash.options.setBoolean("FlashC28Bank" + bankIndex, mappedToCpu2);
        if (pairedFlash) ownerSession.flash.options.setBoolean("FlashC28Bank" + bankIndex,
          cpu1FlashBanks.indexOf(bankIndex) >= 0);
      }
      targetSession.flash.options.setString("FlashEraseSelection", "Selected Banks Only");
      if (pairedFlash) ownerSession.flash.options.setString("FlashEraseSelection", "Selected Banks Only");
      ownerSession.flash.performOperation("ConfigureClock");
      if (pairedFlash) evidence.configureClock = { status: "completed", coreId: 0, completedAtMs: new Date().getTime() };
      capture(":clock-ready");
      ownerSession.flash.performOperation("ConfigureBanks");
      if (pairedFlash) evidence.configureBanks = { status: "completed", coreId: 0, completedAtMs: new Date().getTime() };
      if (pairedFlash) {
        var configuredSnapshot = capture(":configured");
        assertPairedFlashOptions(configuredSnapshot, cpu1FlashBanks, flashBanks);
        var configuredBoundary = validateFlashBoundary(configuredSnapshot, flashBanks);
        evidence.boundaryValidation = configuredBoundary;
        if (configuredBoundary.status !== "verified")
          throw "F28P65x paired Flash bank mapping readback failed: " + JSON.stringify(configuredBoundary);
      }
      return { flashBanks: flashBanks, ownerCoreId: ownerCoreId, targetCoreId: flashTargetCoreId,
        configured: true, validateFlashBoundary: true };
    });
    if (preparation.status === "OK") {
      pendingFlashLoadEvidence[String(flashTargetCoreId)] = evidence;
      if (pairedFlash) pendingFlashLoadEvidence[String(ownerCoreId)] = evidence;
    }
    return preparation;
  } else if (command.name === "verifyPairedFlash") {
    var verifyCpu1Banks = normalizeFlashBanks(command.cpu1FlashBanks);
    var verifyCpu2Banks = normalizeFlashBanks(command.flashBanks);
    var verifyEvidence = pendingFlashLoadEvidence[String(command.targetCoreId)];
    if (!verifyEvidence || verifyEvidence.pairedFlash !== true || command.coreId !== 0 || command.targetCoreId !== 2)
      throw "No prepared F28P65x paired Flash transaction exists in this DSS session";
    if (JSON.stringify(verifyCpu1Banks) !== JSON.stringify(verifyEvidence.cpu1FlashBanks) ||
        JSON.stringify(verifyCpu2Banks) !== JSON.stringify(verifyEvidence.requestedFlashBanks))
      throw "F28P65x paired Flash verification bank sets differ from preparation";
    var cpu1State = readCoreRunState(0);
    var cpu2State = readCoreRunState(2);
    if (!cpu1State.connected || cpu1State.state !== "Halted" || !cpu2State.connected || cpu2State.state !== "Halted")
      throw "F28P65x paired Flash boundary requires both cores halted";
    try {
      var verifySnapshot = captureFlashLoadState(command, verifyEvidence, "verify:before");
      assertPairedFlashOptions(verifySnapshot, verifyCpu1Banks, verifyCpu2Banks);
      var verifyBoundary = validateFlashBoundary(verifySnapshot, verifyCpu2Banks);
      verifyEvidence.boundaryValidation = verifyBoundary;
      if (verifyBoundary.status !== "verified")
        throw "F28P65x paired Flash boundary mismatch: " + JSON.stringify(verifyBoundary);
      return { status: "OK", value: withCoreIdentity(command, {
        targetCoreId: 2, flashLoadEvidence: verifyEvidence, boundaryValidation: verifyBoundary
      }) };
    } catch (verifyError) {
      verifyEvidence.failureClass = classifyFlashLoadFailure(String(verifyError), verifyEvidence);
      return { status: "FAIL", message: String(verifyError).slice(0, 2048),
        details: describeCommandException(verifyError), flashLoadEvidence: verifyEvidence };
    }
  } else if (command.name === "writeData") {
    session.memory.writeData(resolveMemoryPage(command.page), command.address, command.value, command.typeSize);
    return { status: "OK", value: withCoreIdentity(command, { page: command.page, address: command.address, value: command.value, typeSize: command.typeSize }) };
  } else if (command.name === "readData") {
    var readValue = session.memory.readData(resolveMemoryPage(command.page), command.address, command.typeSize);
    return { status: "OK", value: withCoreIdentity(command, { page: command.page, address: command.address, value: Number(readValue), typeSize: command.typeSize }) };
  } else if (command.name === "readDataBatch") {
    var page = resolveMemoryPage(command.page);
    var readings = [];
    for (var readIndex = 0; readIndex < command.reads.length; readIndex++) {
      var read = command.reads[readIndex];
      try {
        readings.push({ value: Number(session.memory.readData(page, read.address, read.typeSize)) });
      } catch (readError) {
        readings.push({ error: String(readError).slice(0, 2048) });
      }
    }
    return { status: "OK", value: withCoreIdentity(command, { results: readings }) };
  } else if (command.name === "evaluateExpression") {
    var value = session.expression.evaluate(command.expression);
    return { status: "OK", value: withCoreIdentity(command, { expression: command.expression, success: true, value: String(value) }) };
  } else if (command.name === "evaluateMany") {
    var results = [];
    for (var expressionIndex = 0; expressionIndex < command.expressions.length; expressionIndex++) {
      var expression = String(command.expressions[expressionIndex]);
      try {
        var expressionValue = session.expression.evaluate(expression);
        results.push({ expression: expression, success: true, value: String(expressionValue) });
      } catch (expressionError) {
        results.push({ expression: expression, success: false, error: { code: "ExpressionEvaluationFailed", message: String(expressionError) } });
      }
    }
    return { status: "OK", value: withCoreIdentity(command, { results: results }) };
  } else if (command.name === "assignExpression") {
    var assignment = String(command.expression) + " = " + String(command.valueExpression);
    var assigned = session.expression.evaluate(assignment);
    return { status: "OK", value: withCoreIdentity(command, { expression: command.expression, assignedValue: String(command.valueExpression), success: true, value: String(assigned) }) };
  } else if (command.name === "getState") {
    var connected = session.target.isConnected();
    var state = connected ? (session.target.isHalted() ? "Halted" : "Running") : "Disconnected";
    return { status: "OK", value: withCoreIdentity(command, { connected: connected, state: state }) };
  } else if (command.name === "resolveAddress") {
    return {
      status: "OK",
      value: withCoreIdentity(command, {
        success: false,
        address: command.address,
        pc: command.address,
        partial: true,
        error: "Address-to-source mapping is not implemented by the CCS scripting adapter"
      })
    };
  }
  return { status: "FAIL", message: "Unsupported command: " + command.name };
}

${dssResetHelperSource}

function resolveMemoryPage(page) {
  if (page === "PROGRAM") {
    return Memory.Page.PROGRAM;
  }
  return Memory.Page.DATA;
}

function startCoreThread(port, boundCoreId) {
  // Constructing ServerSocket(port) binds all interfaces.  The persistent DSS
  // control protocol is intentionally explicit about its configured endpoint.
  var socket = new ServerSocket();
  socket.bind(new InetSocketAddress(String(config.host || "127.0.0.1"), port));
  var boundCoreName = coreNamesByCoreId[String(boundCoreId)];
  sockets.push(socket);
  var thread = new Thread(new Runnable({
    run: function() {
      while (true) {
        var client = socket.accept();
        var input = new BufferedReader(new InputStreamReader(client.getInputStream(), "UTF-8"));
        var output = new PrintWriter(new OutputStreamWriter(client.getOutputStream(), "UTF-8"), true);
        var line = input.readLine();
        while (line != null) {
          try {
            var command = JSON.parse(String(line));
            if (!isAuthenticated(command)) {
              logDiagnostic("command:failure", {
                boundCoreId: boundCoreId,
                boundCoreName: boundCoreName,
                commandName: command && command.name,
                message: "Unauthorized DSS command"
              });
              writeResponse(output, { status: "FAIL", message: "Unauthorized DSS command" });
              line = input.readLine();
              continue;
            }
            var shouldShutdown = command.name === "shutdown";
            if (command.diagnostics !== "errors-only") {
              logDiagnostic("command:start", {
                boundCoreId: boundCoreId,
                boundCoreName: boundCoreName,
                commandCoreId: command.coreId,
                commandCoreName: command.coreName,
                commandName: command.name
              });
            }
            if (command.name !== "shutdown" && String(command.coreId) !== String(boundCoreId)) {
              logDiagnostic("command:failure", {
                boundCoreId: boundCoreId,
                boundCoreName: boundCoreName,
                commandCoreId: command.coreId,
                commandCoreName: command.coreName,
                commandName: command.name,
                message: "Command coreId does not match bound core socket"
              });
              writeResponse(output, {
                status: "FAIL",
                message: "Command coreId does not match bound core socket",
                boundCoreId: boundCoreId,
                commandCoreId: command.coreId
              });
              line = input.readLine();
              continue;
            }
            if (command.name !== "shutdown" && command.coreName !== boundCoreName) {
              logDiagnostic("command:failure", {
                boundCoreId: boundCoreId,
                boundCoreName: boundCoreName,
                commandCoreId: command.coreId,
                commandCoreName: command.coreName,
                commandName: command.name,
                message: "Command coreName does not match bound core mapping"
              });
              writeResponse(output, {
                status: "FAIL",
                message: "Command coreName does not match bound core socket",
                boundCoreId: boundCoreId,
                boundCoreName: boundCoreName,
                commandCoreId: command.coreId,
                commandCoreName: command.coreName
              });
              line = input.readLine();
              continue;
            }
            if (command.name !== "shutdown") {
              applyCommandScriptTimeout(command);
            }
            var response;
            try {
              response = handleCommand(command);
            } finally {
              // Always retire this command's budget so a finished long
              // operation cannot keep the environment deadline inflated.
              if (command.name !== "shutdown") {
                releaseCommandScriptTimeout(command);
              }
            }
            response.requestId = command.requestId;
            if (response.value && command.name !== "shutdown") {
              response.coreId = response.value.coreId;
              response.coreName = response.value.coreName;
            }
            writeResponse(output, response);
            if (command.diagnostics !== "errors-only") {
              logDiagnostic("command:success", {
                boundCoreId: boundCoreId,
                boundCoreName: boundCoreName,
                commandCoreId: command.coreId,
                commandCoreName: command.coreName,
                commandName: command.name,
                status: response.status
              });
            }
            if (shouldShutdown) {
              cleanupPersistentDebugServer();
              java.lang.System.exit(0);
            }
          } catch (ex) {
            logDiagnostic("command:failure", {
              boundCoreId: boundCoreId,
              boundCoreName: boundCoreName,
              commandName: command && command.name,
              message: String(ex).slice(0, 2048)
            });
            writeResponse(output, { status: "FAIL", message: String(ex).slice(0, 2048),
              details: describeCommandException(ex) });
          }
          line = input.readLine();
        }
        input.close();
        output.close();
        client.close();
      }
    }
  }));
  thread.start();
  return thread;
}

for (var i = 0; i < config.coreMap.length; i++) {
  var core = config.coreMap[i];
  var pattern = core.corePattern || core.coreName;
  logDiagnostic("startup:openSession", { coreId: core.coreId, coreName: core.coreName });
  var session = debugServer.openSession("*", pattern);
  sessions.push(session);
  sessionsByCoreId[String(core.coreId)] = session;
  coreNamesByCoreId[String(core.coreId)] = core.coreName;
  logDiagnostic("startup:bindSocket", { coreId: core.coreId, port: config.basePort + i });
  threads.push(startCoreThread(config.basePort + i, core.coreId));
}

java.lang.System.out.println("C2000_DSS_SERVER_READY");
for (var j = 0; j < threads.length; j++) threads[j].join();
`;
}
