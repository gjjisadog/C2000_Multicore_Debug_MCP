import type { DebugControlRequest } from "../debug/DebugControlSchemas.js";
import { existsSync } from "node:fs";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile, spawnSync, type ExecFileOptions } from "node:child_process";
import { promisify } from "node:util";
import { resolveCcsInstallPathSync } from "./ccsInstallPath.js";
import type { CoreConfig, CoreId, ExpressionAssignmentValue, ResetType } from "../debug/types.js";
import { DebugMcpError } from "../utils/errors.js";
import { dssResetHelperSource } from "./DssResetSource.js";
import type { MemoryReadRequest } from "./types.js";

const execFileAsync = promisify(execFile);

export type CcsScriptingOperation =
  | "debugControl"
  | "openCcsView"
  | "connect"
  | "disconnect"
  | "run"
  | "halt"
  | "reset"
  | "loadProgram"
  | "loadSymbols"
  | "prepareFlashLoad"
  | "preparePairedFlash"
  | "verifyPairedFlash"
  | "prepareFirmwareHandoff"
  | "writeMemory"
  | "readMemory"
  | "readMemoryBatch"
  | "getState"
  | "readPc"
  | "evaluateExpression"
  | "evaluateExpressions"
  | "assignExpression"
  | "resolveAddress";

export interface CcsScriptingCommand {
  adapterSessionId: string;
  operation: CcsScriptingOperation;
  debugRequest?: DebugControlRequest & { token?: string };
  ccxmlPath?: string;
  coreId: CoreId;
  coreName: string;
  corePattern: string;
  /**
   * Flash-preparation routing only: `coreId` identifies the core that executes
   * the preparation (the Flash Plugin owner), while `targetCoreId` identifies
   * the core whose image the prepared bank mapping applies to.
   */
  targetCoreId?: CoreId;
  resetType?: ResetType;
  programUri?: string;
  binaryLoadAddress?: number;
  limitFlashErase?: boolean;
  expression?: string;
  expressions?: string[];
  diagnostics?: "full" | "errors-only";
  valueExpression?: string;
  page?: string;
  address?: string | number;
  value?: number;
  typeSize?: number;
  reads?: MemoryReadRequest[];
  flashBanks?: number[];
  cpu1FlashBanks?: number[];
  timeoutMs?: number;
}

export interface CcsBridgeCreateSessionOptions {
  adapterSessionId: string;
  sessionName: string;
  ccxmlPath: string;
  coreMap: CoreConfig[];
}

export interface CcsScriptingBridge {
  readonly supportsDebugControl?: boolean;
  readonly supportsCcsView?: boolean;
  readonly supportsFirmwareHandoff?: boolean;
  readonly supportsPairedFlash?: boolean;
  readonly supportsMemoryReadBatch?: boolean;
  createSession?(options: CcsBridgeCreateSessionOptions): Promise<void>;
  disposeSession?(adapterSessionId: string): Promise<void>;
  execute(command: CcsScriptingCommand): Promise<Record<string, unknown>>;
  ownedProcesses?(): Record<string, unknown>[];
}

export const CCS_VIEW_COMMAND_TIMEOUT_MS = 50_000;

export interface DssCliBridgeOptions {
  ccsInstallPath?: string;
  workspacePath?: string;
  dssScriptPath?: string;
  timeoutMs?: number;
}

export class DssCliBridge implements CcsScriptingBridge {
  constructor(private readonly options: DssCliBridgeOptions = {}) {}

  async createSession(_options: CcsBridgeCreateSessionOptions): Promise<void> {
    // Stateless compatibility bridge. Persistent bridges use this hook to keep
    // per-core DebugSession objects alive across commands.
  }

  async execute(command: CcsScriptingCommand): Promise<Record<string, unknown>> {
    const ccsRoot = resolveCcsRoot(this.options.ccsInstallPath);
    const dssScriptPath = this.options.dssScriptPath ?? resolveDssScriptPath(ccsRoot);
    await assertExecutableExists(dssScriptPath);
    const launch = resolveDssLaunch(dssScriptPath, ccsRoot, this.options.workspacePath);
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-dss-"));
    const commandPath = path.join(tempDir, "command.json");
    const scriptPath = path.join(tempDir, "c2000-dss-command.js");
    try {
      await writeFile(commandPath, JSON.stringify({ ...command, timeoutMs: command.timeoutMs ?? this.options.timeoutMs ?? 15000 }), "utf8");
      await writeFile(scriptPath, dssCommandScriptSource(resolveDssJson2Path(ccsRoot)), "utf8");
      const { stdout, stderr } = await execFileAsync(launch.command, dssLaunchArguments(launch, [scriptPath, commandPath]), {
        timeout: command.timeoutMs ?? this.options.timeoutMs ?? 30000,
        maxBuffer: 1024 * 1024 * 8,
        env: launch.env,
        cwd: launch.cwd
      });
      return parseDssResult(stdout, stderr);
    } catch (error) {
      if (error instanceof DebugMcpError) {
        throw error;
      }
      throw new DebugMcpError("DssCommandFailed", "DSS command execution failed", {
        operation: command.operation,
        coreId: command.coreId,
        coreName: command.coreName,
        error: error instanceof Error ? error.message : String(error)
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}

export function resolveCcsRoot(ccsInstallPath?: string, platform: NodeJS.Platform = process.platform): string {
  const root = ccsInstallPath || resolveCcsInstallPathSync({ platform }).installPath;
  if (!root) {
    throw new DebugMcpError("AdapterNotAvailable", "CCS install path is unresolved. Set ccs.installPath or C2000_MCP_CCS_INSTALL_PATH.");
  }
  return root;
}

export function resolveDssScriptPath(ccsInstallPath?: string, platform: NodeJS.Platform = process.platform): string {
  const ccsRoot = resolveCcsRoot(ccsInstallPath, platform);
  const platformPath = platform === "win32" ? path.win32 : path.posix;
  return platformPath.join(ccsRoot, "ccs_base", "scripting", "bin", platform === "win32" ? "dss.bat" : "dss.sh");
}

export function resolveDssJson2Path(ccsInstallPath?: string, platform: NodeJS.Platform = process.platform): string {
  const ccsRoot = resolveCcsRoot(ccsInstallPath, platform);
  const platformPath = platform === "win32" ? path.win32 : path.posix;
  return platformPath.join(ccsRoot, "ccs_base", "scripting", "examples", "TestServer", "json2.js");
}

export interface DssLaunch {
  command: string;
  args: string[];
  env: ExecFileOptions["env"];
  cwd?: string;
  /** True when the launcher is a Windows batch file invoked through cmd.exe. */
  windowsBatch?: boolean;
  /** Validated path to the batch launcher when `windowsBatch` is true. */
  windowsBatchScript?: string;
}

export function resolveDssLaunch(
  dssScriptPath: string,
  ccsInstallPath?: string,
  workspacePathOrPlatform?: string,
  platformOrArchitecture?: NodeJS.Platform | string,
  architecture = process.arch
): DssLaunch {
  const platform = isPlatform(workspacePathOrPlatform)
    ? workspacePathOrPlatform
    : isPlatform(platformOrArchitecture)
      ? platformOrArchitecture
      : process.platform;
  const workspacePath = isPlatform(workspacePathOrPlatform) ? undefined : workspacePathOrPlatform;
  const resolvedArchitecture = isPlatform(workspacePathOrPlatform) && typeof platformOrArchitecture === "string"
    ? platformOrArchitecture
    : architecture;
  const env = { ...process.env };
  const ccsRoot = resolveCcsRoot(ccsInstallPath, platform);
  const platformPath = platform === "win32" ? path.win32 : path.posix;
  const debugServerBin = platformPath.join(ccsRoot, "ccs_base", "DebugServer", "bin");
  const commonBin = platformPath.join(ccsRoot, "ccs_base", "common", "bin");
  const pathDelimiter = platform === "win32" ? ";" : ":";
  if (platform === "darwin") {
    env.DYLD_LIBRARY_PATH = [debugServerBin, commonBin, env.DYLD_LIBRARY_PATH].filter(Boolean).join(pathDelimiter);
    env.JAVA_HOME = env.C2000_MCP_JAVA_HOME ?? platformPath.join(ccsRoot, "ccs-server.app", "jre", "Contents", "Home");
  } else if (env.C2000_MCP_JAVA_HOME) {
    env.JAVA_HOME = env.C2000_MCP_JAVA_HOME;
  }
  env.PATH = [
    debugServerBin,
    commonBin,
    ...(env.JAVA_HOME ? [platformPath.join(env.JAVA_HOME, "bin")] : []),
    env.PATH ?? env.Path
  ].filter(Boolean).join(pathDelimiter);
  env.C2000_MCP_CCS_INSTALL_PATH = ccsRoot;
  if (workspacePath && workspacePath.length > 0) {
    env.C2000_MCP_WORKSPACE_PATH = workspacePath;
    // Common CCS Scripting / Eclipse-style workspace hints used by tooling and relative path resolution.
    env.WORKSPACE = workspacePath;
    env.CCS_WORKSPACE = workspacePath;
  }

  const dssArchitectures = platform === "darwin"
    && resolvedArchitecture === "arm64"
    && process.platform === "darwin"
    ? discoverMacDssArchitectures(ccsRoot, env.JAVA_HOME)
    : undefined;
  const useRosetta = platform === "darwin"
    && requiresRosettaForDss(resolvedArchitecture, dssArchitectures);

  const launch: DssLaunch = platform === "win32"
    ? {
        // Node cannot execute .bat files directly without shell:true.  Invoke a
        // fixed cmd.exe explicitly and reject cmd metacharacters in all dynamic
        // paths before they are passed to its command parser.
        command: process.env.ComSpec ?? "cmd.exe",
        args: ["/d", "/s", "/c"],
        env,
        windowsBatch: true,
        windowsBatchScript: assertSafeWindowsCmdPath(dssScriptPath)
      }
    : useRosetta
      ? { command: "arch", args: ["-x86_64", dssScriptPath], env }
      : { command: dssScriptPath, args: [], env };
  if (workspacePath && workspacePath.length > 0) {
    launch.cwd = workspacePath;
  }
  return launch;
}

/**
 * Keep Apple Silicon on the native path when CCS ships an ARM64 or universal
 * DSS runtime. Unknown runtimes retain the historical Rosetta default.
 */
export function requiresRosettaForDss(
  hostArchitecture: string,
  dssArchitectures?: readonly string[]
): boolean {
  if (hostArchitecture !== "arm64") return false;
  if (!dssArchitectures?.length) return true;
  return !dssArchitectures.includes("arm64");
}

function discoverMacDssArchitectures(ccsRoot: string, javaHome?: string): string[] | undefined {
  // dss.sh prefers these CCS-bundled JRE locations in this order. The Java
  // executable determines the architecture of the DSS runtime process.
  const dssLauncher = path.join(ccsRoot, "eclipse", "ccstudio");
  const javaHomes = [
    path.join(ccsRoot, "ccs_base", "jre"),
    path.join(ccsRoot, "ccs_base", "eclipse", "jre"),
    path.join(ccsRoot, "eclipse", "jre"),
    path.join(ccsRoot, "eclipse", "Ccstudio.app", "jre", "Contents", "Home"),
    javaHome
  ].filter((candidate): candidate is string => Boolean(candidate));
  const javaExecutable = javaHomes
    .map(candidate => path.join(candidate, "bin", "java"))
    .find(candidate => existsSync(candidate));

  for (const executable of [javaExecutable, dssLauncher]) {
    if (!executable || !existsSync(executable)) continue;
    const result = spawnSync("/usr/bin/lipo", ["-archs", executable], { encoding: "utf8" });
    if (result.error || result.status !== 0) continue;
    const architectures = (result.stdout ?? "").trim().split(/\s+/).filter(Boolean);
    if (architectures.some(architecture => architecture === "arm64" || architecture === "x86_64")) {
      return architectures;
    }
  }
  return undefined;
}

/**
 * Appends generated DSS script/config paths to a launch command without ever
 * enabling Node's implicit shell.  Windows batch launchers still need cmd.exe,
 * so inputs that could alter cmd parsing are rejected rather than quoted
 * optimistically.
 */
export function dssLaunchArguments(launch: DssLaunch, dssArguments: string[]): string[] {
  if (!launch.windowsBatch) {
    return [...launch.args, ...dssArguments];
  }
  if (!launch.windowsBatchScript) {
    throw new DebugMcpError("UnsafeDssLaunchPath", "Windows batch launch is missing its DSS launcher path");
  }
  // Do not assemble `call "…" "…"` into one argument. Node correctly
  // escapes embedded quotes while constructing the process command line, but
  // cmd.exe then receives the backslashes as part of the batch-file path.
  // Separate arguments let Node quote paths containing spaces once, at the
  // Windows process boundary.
  return [
    ...launch.args,
    "call",
    assertSafeWindowsCmdPath(launch.windowsBatchScript),
    ...dssArguments.map(assertSafeWindowsCmdPath)
  ];
}

function assertSafeWindowsCmdPath(filePath: string): string {
  if (/["&|<>^()%!]/.test(filePath)) {
    throw new DebugMcpError(
      "UnsafeDssLaunchPath",
      "DSS launcher paths containing cmd.exe metacharacters are not supported",
      { filePath }
    );
  }
  return filePath;
}

function isPlatform(value: string | undefined): value is NodeJS.Platform {
  return value === "darwin" || value === "win32" || value === "linux" || value === "aix" || value === "android" || value === "freebsd" || value === "haiku" || value === "openbsd" || value === "sunos" || value === "cygwin" || value === "netbsd";
}

async function assertExecutableExists(filePath: string) {
  try {
    await access(filePath);
  } catch {
    throw new DebugMcpError("DssNotFound", `DSS launcher was not found: ${filePath}`, { dssScriptPath: filePath });
  }
}

function parseDssResult(stdout: string, stderr: string): Record<string, unknown> {
  const marker = "__C2000_MCP_RESULT__";
  const line = stdout.split(/\r?\n/).find(item => item.startsWith(marker));
  if (!line) {
    throw new DebugMcpError("DssCommandFailed", "DSS command did not return a structured result", { stdout, stderr });
  }
  const payload = JSON.parse(line.slice(marker.length));
  if (payload.success === false) {
    throw new DebugMcpError("DssCommandFailed", String(payload.error ?? "DSS command failed"), { payload, stdout, stderr });
  }
  return payload.result ?? {};
}

export const dssProgramLoadHelperSource = `
function loadProgramFile(session, program, binaryLoadAddress, limitFlashErase) {
  if (limitFlashErase === true) {
    var options = session.flash.options;
    var erase = "Necessary Sectors Only (for Program Load)";
    options.setString("FlashEraseSelection", erase);
    if (String(options.getString("FlashEraseSelection")) !== erase) {
      throw "Could not verify the Flash erase scope before program load";
    }
  }
  if (typeof binaryLoadAddress === "number") {
    session.memory.loadBinaryProgram(program, binaryLoadAddress);
    return { symbolsLoaded: false };
  }
  session.memory.loadProgram(program);
  return { symbolsLoaded: !/\\.hex$/i.test(program) };
}
`;

export function dssCommandScriptSource(json2Path: string): string {
  return String.raw`
importPackage(Packages.com.ti.debug.engine.scripting);
importPackage(Packages.com.ti.ccstudio.scripting.environment);
importPackage(Packages.java.lang);
importPackage(Packages.java.io);

load(${dssScriptLiteral(json2Path)});

var resultOutput = new PrintWriter(new OutputStreamWriter(java.lang.System.out, "UTF-8"), true);

function printResult(result) {
  resultOutput.println("__C2000_MCP_RESULT__" + JSON.stringify({ success: true, result: result }));
}

function printError(error) {
  resultOutput.println("__C2000_MCP_RESULT__" + JSON.stringify({ success: false, error: String(error) }));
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

var debugServer = null;
var debugSession = null;

try {
  var args = this.arguments;
  var command = JSON.parse(readFile(String(args[0]), "UTF-8"));
  var script = ScriptingEnvironment.instance();
  if (command.timeoutMs) {
    script.setScriptTimeout(command.timeoutMs);
  }
  debugServer = script.getServer("DebugServer.1");
  debugServer.setConfig(command.ccxmlPath);
  debugSession = debugServer.openSession("*", command.corePattern || command.coreName);

  var result = {};
  if (command.operation === "connect") {
    debugSession.target.connect();
    result = { connected: true };
  } else if (command.operation === "disconnect") {
    debugSession.target.disconnect();
    result = { connected: false };
  } else if (command.operation === "run") {
    debugSession.target.runAsynch();
    result = { state: "Running" };
  } else if (command.operation === "halt") {
    debugSession.target.halt();
    result = { state: "Halted" };
  } else if (command.operation === "reset") {
    result = applyTargetReset(debugSession, command.resetType);
  } else if (command.operation === "loadProgram") {
    result = loadProgramFile(debugSession, command.programUri, command.binaryLoadAddress, command.limitFlashErase);
  } else if (command.operation === "loadSymbols") {
    debugSession.symbol.load(command.programUri);
    result = { symbolsLoaded: true, targetMemoryWritten: false };
  } else if (command.operation === "writeMemory") {
    debugSession.memory.writeData(resolveMemoryPage(command.page), command.address, command.value, command.typeSize);
    result = { page: command.page, address: command.address, value: command.value, typeSize: command.typeSize };
  } else if (command.operation === "readMemory") {
    var readValue = debugSession.memory.readData(resolveMemoryPage(command.page), command.address, command.typeSize);
    result = { page: command.page, address: command.address, value: Number(readValue), typeSize: command.typeSize };
  } else if (command.operation === "readPc") {
    result = { pc: String(debugSession.expression.evaluate("PC")) };
  } else if (command.operation === "getState") {
    var connected = debugSession.target.isConnected();
    var state = connected ? (debugSession.target.isHalted() ? "Halted" : "Running") : "Disconnected";
    result = { connected: connected, state: state };
  } else if (command.operation === "evaluateExpression") {
    var value = debugSession.expression.evaluate(command.expression);
    result = { expression: command.expression, success: true, value: String(value) };
  } else if (command.operation === "assignExpression") {
    var assignment = String(command.expression) + " = " + String(command.valueExpression);
    var assigned = debugSession.expression.evaluate(assignment);
    result = { expression: command.expression, assignedValue: String(command.valueExpression), success: true, value: String(assigned) };
  } else if (command.operation === "resolveAddress") {
    result = {
      success: false,
      address: command.address,
      pc: command.address,
      partial: true,
      error: "Address-to-source mapping is not implemented by the CCS scripting adapter"
    };
  } else {
    throw "Unsupported operation: " + command.operation;
  }

  printResult(withCoreIdentity(command, result));
} catch (ex) {
  printError(ex);
} finally {
  try {
    if (debugSession != null) {
      debugSession.terminate();
    }
  } catch (ignoreSession) {}
  try {
    if (debugServer != null) {
      debugServer.stop();
    }
  } catch (ignoreServer) {}
}

${dssResetHelperSource}
${dssProgramLoadHelperSource}

function resolveMemoryPage(page) {
  if (page === "PROGRAM") {
    return Memory.Page.PROGRAM;
  }
  return Memory.Page.DATA;
}
`;
}

export function formatExpressionAssignmentValue(value: ExpressionAssignmentValue): string {
  if (typeof value === "boolean") {
    return value ? "1" : "0";
  }
  return String(value);
}

export function dssScriptLiteral(value: string | object): string {
  // Rhino can load the generated script using the Windows system code page.
  return JSON.stringify(value).replace(/[^\x00-\x7f]/g, char =>
    "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}
