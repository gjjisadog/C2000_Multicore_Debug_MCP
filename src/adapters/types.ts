import type { DebugControlRequest, DebugControlResult } from "../debug/DebugControlSchemas.js";
import type {
  CoreConfig,
  CoreId,
  CoreInfo,
  EvaluateResult,
  ExpressionAssignmentValue,
  ResolveResult,
  ResetType,
  ResetEvidence,
  TargetRunState
} from "../debug/types.js";
import type { StructuredError } from "../utils/errors.js";

export interface AdapterSession {
  adapterSessionId: string;
  sessionName: string;
  ccxmlPath?: string;
  coreMap: CoreConfig[];
}

export interface AdapterCreateSessionOptions {
  sessionName: string;
  ccxmlPath?: string;
  coreMap: CoreConfig[];
}

export type CcsViewResult = { alreadyOpen: boolean } & (
  | { backend: "theia"; attached: true }
  | { backend: "eclipse"; attached: null }
);

export interface MemoryReadRequest {
  address: number;
  typeSize: number;
}

export type MemoryReadResult = { value: number } | { error: StructuredError };

export interface DebugAdapter {
  readonly name: string;
  readonly supportsPairedFlash?: boolean;
  readonly supportsSimultaneousOperations?: boolean;
  ownedProcesses?(): Record<string, unknown>[];
  createSession(options: AdapterCreateSessionOptions): Promise<AdapterSession>;
  openCcsView?(session: AdapterSession): Promise<CcsViewResult>;
  disposeSession?(session: AdapterSession): Promise<void>;
  /**
   * Return the adapter session that must be used for the next program load.
   * Adapters may replace a poisoned physical debugger session while preserving
   * the caller-visible logical session.
   */
  refreshSessionForProgramLoad?(session: AdapterSession, coreId: CoreId): Promise<AdapterSession>;
  listCores(session: AdapterSession): Promise<CoreInfo[]>;
  connect(session: AdapterSession, coreId: CoreId): Promise<void>;
  disconnect(session: AdapterSession, coreId: CoreId): Promise<void>;
  debugControl?(session: AdapterSession, coreId: CoreId, request: DebugControlRequest): Promise<DebugControlResult>;
  run(session: AdapterSession, coreId: CoreId): Promise<void>;
  halt(session: AdapterSession, coreId: CoreId): Promise<void>;
  reset(session: AdapterSession, coreId: CoreId, resetType: ResetType): Promise<ResetEvidence | void>;
  /** Remove core-local GEL callbacks before firmware-owned boot/reset. */
  prepareFirmwareHandoff?(session: AdapterSession, coreId: CoreId): Promise<void>;
  loadProgram(session: AdapterSession, coreId: CoreId, programUri: string, options?: {
    binaryLoadAddress?: number;
    limitFlashErase?: boolean;
  }): Promise<{
    flashLoadEvidence?: Record<string, unknown>;
  } | void>;
  loadSymbols?(session: AdapterSession, coreId: CoreId, programUri: string): Promise<void>;
  /**
   * F28P65x shared-Flash preparation. The owner core executes the Flash Plugin
   * preparation; the target core is the one that will be programmed with the
   * resulting bank mapping. Adapters must fail closed when the owner is not
   * halted instead of halting it on the caller's behalf.
   */
  prepareFlashLoad?(session: AdapterSession, ownerCoreId: CoreId, targetCoreId: CoreId, flashBanks: number[]): Promise<{
    flashLoadEvidence?: Record<string, unknown>;
  } | void>;
  /** Configure both Flash plugins and the complete bank map before either image is loaded. */
  preparePairedFlash?(session: AdapterSession, ownerCoreId: CoreId, targetCoreId: CoreId,
    cpu1Banks: number[], cpu2Banks: number[]): Promise<{ flashLoadEvidence?: Record<string, unknown> } | void>;
  /** Read-only check of the prepared plugin options, bank mapping, and halted cores. */
  verifyPairedFlash?(session: AdapterSession, ownerCoreId: CoreId, targetCoreId: CoreId,
    cpu1Banks: number[], cpu2Banks: number[]): Promise<{ flashLoadEvidence?: Record<string, unknown> } | void>;
  writeMemory(session: AdapterSession, coreId: CoreId, page: string, address: number, value: number, typeSize: number): Promise<void>;
  readMemory?(session: AdapterSession, coreId: CoreId, page: string, address: number, typeSize: number): Promise<number>;
  readMemoryBatch?(
    session: AdapterSession, coreId: CoreId, page: string, reads: MemoryReadRequest[],
    timeoutMs?: number, options?: { diagnostics?: "full" | "errors-only" }
  ): Promise<MemoryReadResult[]>;
  /** Read connection/run state only; use readPc for an explicit PC read. */
  getState(session: AdapterSession, coreId: CoreId): Promise<TargetRunState>;
  readPc(session: AdapterSession, coreId: CoreId): Promise<string>;
  evaluateExpression(session: AdapterSession, coreId: CoreId, expression: string): Promise<EvaluateResult>;
  evaluateExpressions?(
    session: AdapterSession,
    coreId: CoreId,
    expressions: string[],
    timeoutMs?: number,
    options?: { diagnostics?: "full" | "errors-only" }
  ): Promise<EvaluateResult[]>;
  assignExpression(session: AdapterSession, coreId: CoreId, expression: string, value: ExpressionAssignmentValue): Promise<{ success: boolean; value?: string }>;
  resolveAddress(session: AdapterSession, coreId: CoreId, address: string): Promise<ResolveResult>;
}
