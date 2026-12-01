export type CoreId = number;

export type ResetType = "cpu" | "system" | "restart" | "default";

/** Observed debugger reset operation; not proof of a physical cold boot. */
export interface ResetEvidence {
  requestedResetType: ResetType;
  effectiveResetType: ResetType;
  resetName: string;
  resetIndex?: number;
  mechanism: string;
  completion: "halt-observed";
}

export type ResetTargetState = TargetRunState & { reset?: ResetEvidence };

export type TargetStateName = "Disconnected" | "Connected" | "Running" | "Halted" | "Unknown";

export interface CoreConfig {
  coreId: CoreId;
  coreName: string;
  corePattern?: string;
}

export interface CoreInfo extends CoreConfig {
  connected: boolean;
  active: boolean;
}

export interface CoreTopology extends CoreConfig {
  targetSelector: string;
  debugSessionKey: string;
}

export interface SessionTopology {
  sessionId: string;
  sessionName: string;
  ccxmlPath?: string;
  workspacePath?: string;
  adapterName: string;
  effectiveAdapterType: "ccs" | "mock";
  adapterSessionId: string;
  debugSessionRoute: "sessionId -> adapterSessionId -> coreId -> DebugSession";
  cores: CoreTopology[];
}

export interface CreateDebugSessionOptions {
  sessionName: string;
  ccxmlPath?: string;
  /** Optional board identity retained in launch diagnostics and multi-board callers. */
  boardId?: string;
  coreMap: CoreConfig[];
  probeId?: string;
  preferredProbeIds?: string[];
  allowAutoProbeAllocation?: boolean;
  /** Bound only the host-side wait for a shared probe; does not limit DSS startup. */
  probeQueueTimeoutMs?: number;
}

/**
 * Target state returned by a status query.  This deliberately excludes PC:
 * reading PC is a separate target operation because CCS may evaluate it in a
 * way that perturbs real-time execution on another core.
 */
export interface TargetRunState {
  coreId: CoreId;
  coreName: string;
  connected: boolean;
  state: TargetStateName;
}

/** Full target evidence when a caller explicitly reads PC. */
export interface TargetState extends TargetRunState {
  pc?: string;
}

export interface LoadProgramRequest {
  coreId: CoreId;
  programUri: string;
  mapUri?: string;
  binaryLoadAddress?: number;
  flashBanks?: number[];
  ramOwnershipPolicy?: RamOwnershipPolicy;
  fallbackGsRegions?: number[];
  loadPolicy?: LoadPolicy;
  /**
   * Explicitly authorizes reprogramming a CPU2 image when the session already
   * has a resident image that may occupy Flash.  Without this confirmation,
   * repeated loads fail closed before CCS can erase a Flash bank.
   */
  allowDestructiveFlashReload?: boolean;
}

export type LoadPolicy = "always" | "if-changed" | "verify-mcp-registry" | "verify-only";

export type RamOwnershipPolicy = "require-map" | "explicit-fallback" | "skip";

export interface RamOwnershipPreparation {
  ramOwnershipPolicy: RamOwnershipPolicy;
  ramOwnershipPrepared: boolean;
  ramOwnershipSkipped: boolean;
  fallbackUsed: boolean;
  ownershipWrites: Array<unknown>;
}

export interface LoadedProgramInfo {
  sessionId: string;
  coreId: CoreId;
  coreName: string;
  programUri: string;
  mapUri?: string;
  binaryLoadAddress?: number;
  flashBanks?: number[];
  loadedAt: string;
  fileMTime: string;
  fileSize: number;
  sha256: string;
  symbolsLoaded: boolean;
  /** True only when the target memory was programmed; false marks symbol-only evidence. */
  targetMemoryWritten?: boolean;
  loadTimingMs?: { preparation: number; adapterLoad: number };
  warning: string;
  ramOwnership?: RamOwnershipPreparation;
  /** Read-only, non-atomic F28P65x preparation/load snapshots, when available. */
  flashLoadEvidence?: Record<string, unknown>;
}

export interface EvaluateResult {
  expression: string;
  success: boolean;
  value?: string;
  type?: string;
  address?: string;
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export type ExpressionAssignmentValue = string | number | boolean;

export interface ExpressionAssignmentResult {
  sessionId: string;
  coreId: CoreId;
  coreName: string;
  expression: string;
  assignedValue: string;
  write: {
    success: boolean;
    value?: string;
  };
  readback?: EvaluateResult;
}

export interface ExpressionAssignmentRequest {
  coreId: CoreId;
  expression: string;
  value: ExpressionAssignmentValue;
  verify?: boolean;
}

export type ExpressionAssignmentBatchItemResult = (ExpressionAssignmentResult & { success: true }) | {
  coreId: CoreId;
  expression: string;
  success: false;
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
};

export interface FaultInjectionRequest extends ExpressionAssignmentRequest {
  label?: string;
}

export type FaultInjectionBatchItemResult = (ExpressionAssignmentResult & { success: true; label?: string }) | {
  label?: string;
  coreId: CoreId;
  expression: string;
  success: false;
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
};

export interface ExpressionEndpoint {
  coreId: CoreId;
  expression: string;
}

export interface ExpressionComparisonRequest {
  label?: string;
  left: ExpressionEndpoint;
  right: ExpressionEndpoint;
}

export interface ExpressionEndpointResult extends ExpressionEndpoint {
  success: boolean;
  value?: string;
  type?: string;
  address?: string;
  error?: EvaluateResult["error"];
}

export interface ExpressionComparisonResult {
  label?: string;
  matched: boolean;
  left: ExpressionEndpointResult;
  right: ExpressionEndpointResult;
}

export interface ResolveResult {
  success: boolean;
  address: string;
  pc?: string;
  function?: string;
  sourceFile?: string;
  line?: number;
  offset?: string;
  memoryRegion?: string;
  resolutionSource?: "ccs" | "linker-map" | "out-dwarf";
  imageSha256?: string;
  programUri?: string;
  symbolBinding?: "program-load" | "symbol-load";
  partial?: boolean;
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

/** Optional expressions and bounded windows used by the CPU2 fault snapshot. */
export interface Cpu2FaultEvidenceOptions {
  cpu2SpExpression?: string;
  cpu2IerExpression?: string;
  cpu2IfrExpression?: string;
  /** Usually evaluated on CPU1 because F28P65x exposes CPU2 reset status there. */
  cpu2ResetReasonExpression?: string;
  systemResetCauseExpression?: string;
  resetReasonCoreId?: CoreId;
  stackPage?: string;
  codePage?: string;
  stackWindowWords?: number;
  illegalInstructionWindowWords?: number;
  memoryTypeSize?: 8 | 16 | 32;
}

export interface DiagnosticExpressionEvidence {
  label: string;
  coreId: CoreId;
  coreName: string;
  expression: string;
  result: EvaluateResult;
}

export interface DiagnosticMemoryWord {
  address: number;
  addressHex: string;
  success: boolean;
  value?: number;
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export interface DiagnosticMemoryWindow {
  coreId: CoreId;
  coreName: string;
  page: string;
  typeSize: 8 | 16 | 32;
  purpose: "stack-neighborhood" | "illegal-instruction-neighborhood";
  centerAddress?: number;
  centerAddressHex?: string;
  startAddress?: number;
  endAddress?: number;
  beforeWords: number;
  afterWords: number;
  words: DiagnosticMemoryWord[];
  complete: boolean;
  reason?: string;
}

export interface Cpu2FaultEvidence {
  coreId: CoreId;
  coreName: string;
  pc: ResolveResult;
  registers: {
    sp: DiagnosticExpressionEvidence;
    ier: DiagnosticExpressionEvidence;
    ifr: DiagnosticExpressionEvidence;
  };
  resetReason: {
    cpu2: DiagnosticExpressionEvidence;
    system: DiagnosticExpressionEvidence;
  };
  stack: DiagnosticMemoryWindow;
  illegalInstructionRegion: DiagnosticMemoryWindow;
  collection: {
    readOnly: true;
    bestEffort: true;
    targetMemoryWritten: false;
    executionControlIssued: false;
    complete: boolean;
    failures: Array<Record<string, unknown>>;
  };
}

export interface CoreSnapshot {
  coreId: CoreId;
  coreName: string;
  name: string;
  connected: boolean;
  state: TargetStateName;
  pc?: string;
  loadedProgram?: string;
  loadedProgramInfo?: LoadedProgramInfo;
}

export interface BatchItemResult {
  coreId: CoreId;
  coreName?: string;
  connected?: boolean;
  state?: TargetStateName;
  success: boolean;
  programUri?: string;
  loaded?: boolean;
  loadTimingMs?: LoadedProgramInfo["loadTimingMs"];
  skipped?: boolean;
  skipReason?: string;
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export const defaultF28P65xCoreMap: CoreConfig[] = [
  { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1" },
  { coreId: 2, coreName: "C28xx_CPU2", corePattern: "C28xx_CPU2" }
];
