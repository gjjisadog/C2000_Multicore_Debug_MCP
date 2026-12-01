import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { programSearchRootsFromEnvironment } from "../src/hardware/programDiscovery.js";

export function acceptanceMcpEnvironment(): Record<string, string> {
  const env: Record<string, string> = {
    ...getDefaultEnvironment(),
    C2000_MCP_ADAPTER: "ccs",
    C2000_MCP_LOG_LEVEL: process.env.C2000_MCP_LOG_LEVEL ?? "error",
    C2000_MCP_TOOL_PROFILE: "full",
    C2000_MCP_TOOL_SURFACE: "compatibility"
  };
  for (const key of [
    "C2000_MCP_CONFIG",
    "C2000_MCP_CCS_INSTALL_PATH",
    "C2000_MCP_C2000WARE_PATH",
    "C2000_MCP_CCXML_PATH",
    "C2000_MCP_WORKSPACE_PATH",
    "C2000_MCP_JAVA_HOME",
    "C2000_MCP_DSS_TIMEOUT_MS",
    "C2000_MCP_LOG_FILE",
    "C2000_MCP_DAEMON_RUNTIME_DIR",
    "C2000_MCP_ALLOWED_READ_ROOTS",
    "C2000_PROGRAM_SEARCH_ROOTS"
  ]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

export function acceptanceReadinessArguments() {
  return {
    boardId: process.env.C2000_BOARD_ID || undefined,
    ccsInstallPath: process.env.C2000_MCP_CCS_INSTALL_PATH || undefined,
    ccxmlPath: process.env.C2000_MCP_CCXML_PATH || undefined,
    cpu1Program: process.env.C2000_CPU1_OUT || undefined,
    cpu2Program: process.env.C2000_CPU2_OUT || undefined,
    searchRoots: programSearchRootsFromEnvironment(),
    allowExistingDebugProcesses: process.env.C2000_ALLOW_EXISTING_DEBUG_PROCESSES === "1"
  };
}
