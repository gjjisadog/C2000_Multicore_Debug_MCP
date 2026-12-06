import { loadProgramSchema, loadProgramsSchema, verifyResidentImageSchema } from "../src/mcp/toolSchemas.js";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { MockDebugAdapter } from "../src/adapters/MockDebugAdapter.js";
import type { AdapterSession } from "../src/adapters/types.js";
import { DebugSessionManager } from "../src/debug/DebugSessionManager.js";
import { LoadedProgramRegistry } from "../src/debug/LoadedProgramRegistry.js";
import type { CoreId, EvaluateResult, ResetType } from "../src/debug/types.js";
import { createToolHandlers } from "../src/mcp/toolHandlers.js";
import { sha256File } from "../src/utils/fileHash.js";
import { DebugMcpError } from "../src/utils/errors.js";

const coreMap = [
  { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1" },
  { coreId: 2, coreName: "C28xx_CPU2", corePattern: "C28xx_CPU2" }
];

function serialBoundCcxml(serial: string, debugProbeSelection = "0"): string {
  return `<configurations>
  <property Type="choicelist" Value="${debugProbeSelection}" id="Debug Probe Selection">
    <choice Name="Select by serial number" value="0">
      <property Type="stringfield" Value="${serial}" id="-- Enter the serial number"/>
    </choice>
  </property>
</configurations>`;
}

const hybrid30kReadyExpressionValues = {
  "g_stCoreCommCpu1Watch.emStage": { value: "5" },
  "g_stCoreCommCpu1Watch.uiCpu2Ready": { value: "1" },
  "g_stCoreCommCpu1Watch.ulCpu2BootLastError": { value: "0" },
  "g_stCoreCommCpu2Watch.emStage": { value: "5" },
  "g_stCoreCommCpu2Watch.uiInitParamApplied": { value: "1" }
};

function createHandlers(adapter = new MockDebugAdapter()) {
  const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
  return createToolHandlers(manager);
}

class CcsNamedMockAdapter extends MockDebugAdapter {
  override readonly name = "ccs-scripting";
}

class CountingAdapter extends MockDebugAdapter {
  createSessionCount = 0;

  override async createSession(options: Parameters<MockDebugAdapter["createSession"]>[0]) {
    this.createSessionCount += 1;
    return super.createSession(options);
  }
}

class WorkflowRecordingAdapter extends MockDebugAdapter {
  readonly events: string[] = [];
  readonly expressionBatches: Array<{ coreId: CoreId; expressions: string[] }> = [];
  applicationEntryAddress?: string;
  private applicationStarted = false;

  override async prepareFirmwareHandoff(session: AdapterSession, coreId: CoreId): Promise<void> {
    this.events.push(`prepare-firmware-handoff:${coreId}`);
    await super.prepareFirmwareHandoff(session, coreId);
  }

  override async connect(session: AdapterSession, coreId: CoreId): Promise<void> {
    this.events.push(`connect:${coreId}`);
    await super.connect(session, coreId);
  }

  override async disconnect(session: AdapterSession, coreId: CoreId): Promise<void> {
    this.events.push(`disconnect:${coreId}`);
    await super.disconnect(session, coreId);
  }

  override async halt(session: AdapterSession, coreId: CoreId): Promise<void> {
    this.events.push(`halt:${coreId}`);
    await super.halt(session, coreId);
  }

  override async reset(session: AdapterSession, coreId: CoreId, resetType: ResetType): Promise<void> {
    this.events.push(`reset:${coreId}:${resetType}`);
    await super.reset(session, coreId, resetType);
    if (coreId === 0) this.applicationStarted = false;
  }

  override async loadProgram(session: AdapterSession, coreId: CoreId, programUri: string): Promise<void> {
    this.events.push(`load:${coreId}:${path.basename(programUri)}`);
    await super.loadProgram(session, coreId, programUri);
  }

  override async run(session: AdapterSession, coreId: CoreId): Promise<void> {
    this.events.push(`run:${coreId}`);
    await super.run(session, coreId);
    if (coreId === 0 && this.applicationEntryAddress) this.applicationStarted = true;
  }

  override async readPc(session: AdapterSession, coreId: CoreId): Promise<string> {
    if (coreId === 0 && this.applicationStarted && this.applicationEntryAddress) return this.applicationEntryAddress;
    return super.readPc(session, coreId);
  }

  override async evaluateExpressions(session: AdapterSession, coreId: CoreId, expressions: string[]): Promise<EvaluateResult[]> {
    this.expressionBatches.push({ coreId, expressions });
    return super.evaluateExpressions(session, coreId, expressions);
  }
}

class ApplicationEntryRecordingAdapter extends WorkflowRecordingAdapter {
  private readonly runningCores = new Set<CoreId>();

  override async run(session: AdapterSession, coreId: CoreId): Promise<void> {
    await super.run(session, coreId);
    this.runningCores.add(coreId);
  }

  override async readPc(session: AdapterSession, coreId: CoreId): Promise<string> {
    return this.runningCores.has(coreId) ? "0x00008010" : super.readPc(session, coreId);
  }
}

class ExpressionBatchRecordingAdapter extends MockDebugAdapter {
  readonly batches: Array<{ coreId: CoreId; expressions: string[] }> = [];

  override async evaluateExpressions(session: AdapterSession, coreId: CoreId, expressions: string[]): Promise<EvaluateResult[]> {
    this.batches.push({ coreId, expressions });
    return super.evaluateExpressions(session, coreId, expressions);
  }
}

class Cpu2LoadFailureAdapter extends WorkflowRecordingAdapter {
  override async loadProgram(session: AdapterSession, coreId: CoreId, programUri: string): Promise<void> {
    this.events.push(`load:${coreId}:${path.basename(programUri)}`);
    if (coreId === 2) {
      throw new Error("simulated CPU2 load failure");
    }
    await MockDebugAdapter.prototype.loadProgram.call(this, session, coreId, programUri);
  }
}

type CriticalBatchStage = "initialHalt" | "reset" | "postLoadHalt";

class CriticalBatchFailureAdapter extends WorkflowRecordingAdapter {
  private haltCount = 0;

  constructor(private readonly stage: CriticalBatchStage) {
    super();
  }

  override async halt(session: AdapterSession, coreId: CoreId): Promise<void> {
    this.haltCount += 1;
    this.events.push(`halt:${coreId}`);
    const isFailingHalt = coreId === 2
      && ((this.stage === "initialHalt" && this.haltCount === 2)
        || (this.stage === "postLoadHalt" && this.haltCount === 4));
    if (isFailingHalt) {
      throw new Error(`simulated ${this.stage} failure`);
    }
    await MockDebugAdapter.prototype.halt.call(this, session, coreId);
  }

  override async reset(session: AdapterSession, coreId: CoreId, resetType: ResetType): Promise<void> {
    this.events.push(`reset:${coreId}:${resetType}`);
    if (this.stage === "reset" && coreId === 2) {
      throw new Error("simulated reset failure");
    }
    await MockDebugAdapter.prototype.reset.call(this, session, coreId, resetType);
  }
}

class OwnershipMismatchAdapter extends MockDebugAdapter {
  override async readMemory(
    session: AdapterSession,
    coreId: CoreId,
    page: string,
    address: number,
    typeSize: number
  ): Promise<number> {
    await super.readMemory(session, coreId, page, address, typeSize);
    return 0;
  }
}

class OwnershipMismatchRecordingAdapter extends WorkflowRecordingAdapter {
  override async readMemory(
    session: AdapterSession,
    coreId: CoreId,
    page: string,
    address: number,
    typeSize: number
  ): Promise<number> {
    await super.readMemory(session, coreId, page, address, typeSize);
    return 0;
  }
}

class ArtifactMutatingAdapter extends WorkflowRecordingAdapter {
  override async loadProgram(session: AdapterSession, coreId: CoreId, programUri: string): Promise<void> {
    await super.loadProgram(session, coreId, programUri);
    if (coreId === 0) {
      await writeFile(programUri, "cpu1-image-mutated-during-load");
    }
  }
}

class PhaseChangingOwnershipAdapter extends WorkflowRecordingAdapter {
  readonly ownershipReads: number[] = [];
  readonly ownershipWrites: number[] = [];
  private ownershipReadIndex = 0;

  constructor(
    private readonly ownershipValues: number[],
    options: ConstructorParameters<typeof MockDebugAdapter>[0] = {}
  ) {
    super(options);
  }

  override async evaluateExpressions(session: AdapterSession, coreId: CoreId, expressions: string[]): Promise<EvaluateResult[]> {
    this.events.push(`evaluate:${coreId}:${expressions.join(",")}`);
    return super.evaluateExpressions(session, coreId, expressions);
  }

  override async loadSymbols(session: AdapterSession, coreId: CoreId, programUri: string): Promise<void> {
    this.events.push(`symbols:${coreId}:${path.basename(programUri)}`);
    await super.loadSymbols(session, coreId, programUri);
  }

  override async readMemory(
    session: AdapterSession,
    coreId: CoreId,
    page: string,
    address: number,
    typeSize: number
  ): Promise<number> {
    await super.readMemory(session, coreId, page, address, typeSize);
    const value = this.ownershipValues[Math.min(this.ownershipReadIndex++, this.ownershipValues.length - 1)] ?? 0;
    this.ownershipReads.push(value);
    this.events.push(`readMemory:${value}`);
    return value;
  }

  override async writeMemory(
    session: AdapterSession,
    coreId: CoreId,
    page: string,
    address: number,
    value: number,
    typeSize: number
  ): Promise<void> {
    this.ownershipWrites.push(value);
    this.events.push(`writeMemory:${value}`);
    await super.writeMemory(session, coreId, page, address, value, typeSize);
  }
}

class OwnershipReadFailureAdapter extends WorkflowRecordingAdapter {
  override async readMemory(
    _session: AdapterSession,
    _coreId: CoreId,
    _page: string,
    _address: number,
    _typeSize: number
  ): Promise<number> {
    throw new Error("simulated MEMCFG read failure");
  }
}

class ResidentImageVerificationAdapter extends MockDebugAdapter {
  readonly operations: string[] = [];

  override async connect(session: AdapterSession, coreId: CoreId): Promise<void> {
    this.operations.push(`connect:${coreId}`);
    await super.connect(session, coreId);
  }

  override async readMemory(
    session: AdapterSession,
    coreId: CoreId,
    page: string,
    address: number,
    typeSize: number
  ): Promise<number> {
    this.operations.push(`read:${coreId}:${page}:${address}:${typeSize}`);
    await super.readMemory(session, coreId, page, address, typeSize);
    return 0xA5A5A5A5;
  }

  override async loadProgram(): Promise<void> {
    throw new Error("resident-image verification must not load a program");
  }

  override async loadSymbols(): Promise<void> {
    throw new Error("resident-image verification must not load symbols");
  }

  override async reset(): Promise<void> {
    throw new Error("resident-image verification must not reset a core");
  }

  override async run(): Promise<void> {
    throw new Error("resident-image verification must not run a core");
  }

  override async writeMemory(): Promise<void> {
    throw new Error("resident-image verification must not write target memory");
  }
}

class BankOwnerResidentAdapter extends ResidentImageVerificationAdapter {
  bankMuxSel = 0;
  cpu1MarkerValue = 0xA5A5A5A5;
  cpu2MarkerValue = 0;
  override async readMemory(session: AdapterSession, coreId: CoreId, page: string, address: number, typeSize: number): Promise<number> {
    this.operations.push(`read:${coreId}:${page}:${address}:${typeSize}`);
    if (address === 0x5D060) return this.bankMuxSel;
    if (address === 0xE0100) return coreId === 0 ? this.cpu1MarkerValue : this.cpu2MarkerValue;
    return 0xA5A5A5A5;
  }
}

async function createIpcWorkflowArtifacts(tempDir: string) {
  const files = {
    cpu1OutPath: path.join(tempDir, "cpu1.out"),
    cpu2OutPath: path.join(tempDir, "cpu2.out"),
    cpu1MapPath: path.join(tempDir, "cpu1.map"),
    cpu2MapPath: path.join(tempDir, "cpu2.map")
  };
  await writeFile(files.cpu1OutPath, "cpu1-image");
  await writeFile(files.cpu2OutPath, "cpu2-image");
  await writeFile(files.cpu1MapPath, "MEMORY CONFIGURATION\n  RAMLS0  00008000 00000800 00000010 000007f0 RWIX\n");
  await writeFile(files.cpu2MapPath, "MEMORY CONFIGURATION\n  RAMGS4  00018000 00002000 00000871 0000178f RWIX\n");
  return files;
}

async function createIpcWorkflowArtifactsWithoutGs(tempDir: string) {
  const files = {
    cpu1OutPath: path.join(tempDir, "cpu1.out"),
    cpu2OutPath: path.join(tempDir, "cpu2.out"),
    cpu1MapPath: path.join(tempDir, "cpu1.map"),
    cpu2MapPath: path.join(tempDir, "cpu2.map")
  };
  await writeFile(files.cpu1OutPath, "cpu1-image");
  await writeFile(files.cpu2OutPath, "cpu2-image");
  await writeFile(files.cpu1MapPath, "MEMORY CONFIGURATION\n  RAMLS0  00008000 00000800 00000010 000007f0 RWIX\n");
  await writeFile(files.cpu2MapPath, "MEMORY CONFIGURATION\n  RAMLS1  00008800 00000800 00000010 000007f0 RWIX\n");
  return files;
}

describe("tool handlers", () => {
  test("getEnvironment returns validated TI paths and discovery evidence", async () => {
    const manager = new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager, {
      resolveTiEnvironment: async options => ({
        ccs: { path: options?.ccsInstallPath, version: "21.0.0", source: "explicit", valid: true },
        c2000Ware: { path: options?.c2000WarePath, version: "26.1.0.0", source: "explicit", valid: true },
        ccxml: { path: options?.ccxmlPath, source: "explicit", valid: true },
        attempts: [{ kind: "ccs", path: options?.ccsInstallPath ?? "", source: "explicit", valid: true, reason: "Validated CCS DSLite anchor" }]
      }),
      tiEnvironment: { ccsInstallPath: "/ti/ccs", c2000WarePath: "/ti/C2000Ware", ccxmlPath: "/ti/target.ccxml" }
    });

    const result = await handlers.getEnvironment({});

    expect(result).toEqual(expect.objectContaining({
      success: true,
      ccs: expect.objectContaining({ path: "/ti/ccs", valid: true }),
      c2000Ware: expect.objectContaining({ path: "/ti/C2000Ware", valid: true }),
      ccxml: expect.objectContaining({ path: "/ti/target.ccxml", valid: true }),
      attempts: [expect.objectContaining({ kind: "ccs", valid: true })]
    }));
  });

  test("getToolContracts returns injected scope metadata", async () => {
    const manager = new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager, {
      getToolContracts: () => [
        {
          name: "c2000_continue",
          inputScope: "core",
          inputFields: ["sessionId", "coreId"],
          requiredInputFields: ["sessionId", "coreId"]
        }
      ]
    });

    const result = await handlers.getToolContracts({});

    expect(result).toEqual(expect.objectContaining({
      success: true,
      tools: [
        expect.objectContaining({
          name: "c2000_continue",
          inputScope: "core",
          requiredInputFields: ["sessionId", "coreId"]
        })
      ],
      toolSurface: expect.any(Object)
    }));
  });

  test("verifies a manifest-bound resident image without programming, reset, run, or target writes", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-resident-image-"));
    const programUri = path.join(tempDir, "cpu1.out");
    const manifestUri = path.join(tempDir, "cpu1.resident-image.json");
    await writeFile(programUri, "cpu1-image-v1");
    const programSha256 = await sha256File(programUri);
    await writeFile(manifestUri, JSON.stringify({
      format: "c2000-resident-image-manifest",
      version: 1,
      programSha256,
      identity: {
        address: "0x1000",
        page: "DATA",
        typeSize: 32,
        expectedValue: "0xA5A5A5A5"
      }
    }));
    const adapter = new ResidentImageVerificationAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const created = await manager.createDebugSession({ coreMap: [{ coreId: 0, coreName: "C28xx_CPU1" }] });
    const handlers = createToolHandlers(manager);

    const result = await handlers.verifyResidentImage(verifyResidentImageSchema.parse({
      sessionId: created.sessionId,
      checks: [{ coreId: 0, programUri, manifestUri }]
    }));

    expect(result).toEqual(expect.objectContaining({
      success: true,
      verified: true,
      verificationMethod: "resident-image-manifest-raw-memory",
      targetAccess: expect.objectContaining({
        connection: "connect-if-needed",
        programming: false,
        symbolLoad: false,
        reset: false,
        run: false,
        targetMemoryWrite: false
      }),
      checks: [expect.objectContaining({
        coreId: 0,
        programSha256,
        marker: expect.objectContaining({ matched: true, actualValue: 0xA5A5A5A5 })
      })]
    }));
    expect(adapter.operations).toEqual(["connect:0", "read:0:DATA:4096:32"]);
  });

  test("keeps resident-image verification failed when the marker does not match", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-resident-image-mismatch-"));
    const programUri = path.join(tempDir, "cpu1.out");
    const manifestUri = path.join(tempDir, "cpu1.resident-image.json");
    await writeFile(programUri, "cpu1-image-v1");
    const programSha256 = await sha256File(programUri);
    await writeFile(manifestUri, JSON.stringify({
      format: "c2000-resident-image-manifest",
      version: 1,
      programSha256,
      identity: { address: "0x1000", page: "DATA", typeSize: 32, expectedValue: 0x12345678 }
    }));
    const adapter = new ResidentImageVerificationAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const created = await manager.createDebugSession({ coreMap: [{ coreId: 0, coreName: "C28xx_CPU1" }] });
    const handlers = createToolHandlers(manager);

    const result = await handlers.verifyResidentImage(verifyResidentImageSchema.parse({
      sessionId: created.sessionId,
      checks: [{ coreId: 0, programUri, manifestUri }]
    }));

    expect(result).toEqual(expect.objectContaining({
      success: false,
      verified: false,
      error: expect.objectContaining({ code: "ResidentImageMismatch" })
    }));
    expect(adapter.operations).toEqual(["connect:0", "read:0:DATA:4096:32"]);
  });

  test("verifies the CPU2 Bank3 image through CPU1 after power-on ownership returns to CPU1", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-resident-bank-owner-"));
    const programUri = path.join(tempDir, "cpu2.out");
    const manifestUri = path.join(tempDir, "cpu2.resident-image.json");
    await writeFile(programUri, "cpu2-image-v1");
    await writeFile(manifestUri, JSON.stringify({
      format: "c2000-resident-image-manifest", version: 1,
      programSha256: await sha256File(programUri),
      identity: { address: "0xE0100", page: "DATA", typeSize: 32, expectedValue: "0xA5A5A5A5" }
    }));
    const adapter = new BankOwnerResidentAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const created = await manager.createDebugSession({ coreMap });
    const result = await createToolHandlers(manager).verifyResidentImage(verifyResidentImageSchema.parse({
      sessionId: created.sessionId, checks: [{ coreId: 2, programUri, manifestUri }]
    }));

    expect(result).toMatchObject({ success: true, verified: true, checks: [{
      coreId: 2, imageCoreId: 2, readCoreId: 0, flashBank: 3, bankOwner: "CPU1",
      marker: { matched: true, actualValue: 0xA5A5A5A5 }
    }] });
    expect(adapter.operations).toContain("read:0:DATA:917760:32");
    expect(adapter.operations).not.toContain("read:2:DATA:917760:32");
    expect(adapter.operations).toContain("read:0:DATA:381024:32");

    adapter.bankMuxSel = 0xC0;
    adapter.cpu2MarkerValue = 0xA5A5A5A5;
    const before = adapter.operations.length;
    const programmedState = await createToolHandlers(manager).verifyResidentImage(verifyResidentImageSchema.parse({
      sessionId: created.sessionId, checks: [{ coreId: 2, programUri, manifestUri }]
    }));
    expect(programmedState).toMatchObject({ success: true, verified: true, checks: [{
      imageCoreId: 2, readCoreId: 2, flashBank: 3, bankOwner: "CPU2"
    }] });
    expect(adapter.operations.slice(before)).toContain("read:2:DATA:917760:32");
  });

  test("reports an unavailable route instead of a CPU2 image mismatch for an unknown Bank3 owner", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-resident-owner-unknown-"));
    const programUri = path.join(tempDir, "cpu2.out");
    const manifestUri = path.join(tempDir, "cpu2.resident-image.json");
    await writeFile(programUri, "cpu2-image-v1");
    await writeFile(manifestUri, JSON.stringify({
      format: "c2000-resident-image-manifest", version: 1,
      programSha256: await sha256File(programUri),
      identity: { address: "0xE0100", page: "DATA", typeSize: 32, expectedValue: "0xA5A5A5A5" }
    }));
    const adapter = new BankOwnerResidentAdapter();
    adapter.bankMuxSel = 0x40; // Bank3 selector 1 has no CPU read owner.
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const created = await manager.createDebugSession({ coreMap });
    const result = await createToolHandlers(manager).verifyResidentImage(verifyResidentImageSchema.parse({
      sessionId: created.sessionId, checks: [{ coreId: 2, programUri, manifestUri }]
    }));

    expect(result).toMatchObject({ success: false, error: { code: "ResidentImageAccessUnavailable" } });
    expect(adapter.operations).not.toContain("read:2:DATA:917760:32");
  });

  test("does not treat a DSS invalid marker read as Flash content", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-resident-invalid-read-"));
    const programUri = path.join(tempDir, "cpu2.out");
    const manifestUri = path.join(tempDir, "cpu2.resident-image.json");
    await writeFile(programUri, "cpu2-image-v1");
    await writeFile(manifestUri, JSON.stringify({
      format: "c2000-resident-image-manifest", version: 1,
      programSha256: await sha256File(programUri),
      identity: { address: "0xE0100", page: "DATA", typeSize: 32, expectedValue: "0xA5A5A5A5" }
    }));
    const adapter = new BankOwnerResidentAdapter();
    adapter.cpu1MarkerValue = 0x0BAD0BAD;
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const created = await manager.createDebugSession({ coreMap });
    const result = await createToolHandlers(manager).verifyResidentImage(verifyResidentImageSchema.parse({
      sessionId: created.sessionId, checks: [{ coreId: 2, programUri, manifestUri }]
    }));
    expect(result).toMatchObject({ success: false, error: { code: "ResidentImageAccessUnavailable" } });
  });

  test("getHardwarePreflight returns read-only XDS110 and debug process status", async () => {
    const manager = new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager, {
      runHardwarePreflight: async (options = {}) => ({
        xdsdfuPath: `${options.ccsInstallPath}/ccs_base/common/uscif/xds110/xdsdfu`,
        xdsdfu: {
          ok: true,
          stdout: "xdsdfu output",
          stderr: "",
          devices: [
            { serialNumber: "CL650001", mode: "Runtime", configuration: "Standard", version: "3.0.0.43", name: "XDS110" }
          ]
        },
        debugProcesses: ["93717 ./DSLite"],
        debugProcessDetails: [{ pid: 93717, ppid: 93710, elapsed: "18:57:01", command: "./DSLite", kind: "DSLite", rawLine: "93717 ./DSLite" }]
      })
    });

    const result = await handlers.getHardwarePreflight({ ccsInstallPath: "/Applications/ti/ccs2100/ccs" });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      xdsdfuPath: "/Applications/ti/ccs2100/ccs/ccs_base/common/uscif/xds110/xdsdfu",
      xdsdfu: expect.objectContaining({
        ok: true,
        devices: [expect.objectContaining({ serialNumber: "CL650001", mode: "Runtime" })]
      }),
      debugProcesses: ["93717 ./DSLite"],
      debugProcessDetails: [{ pid: 93717, ppid: 93710, elapsed: "18:57:01", command: "./DSLite", kind: "DSLite", rawLine: "93717 ./DSLite" }]
    }));
  });

  test("getAcceptanceEvidence returns the final acceptance proof plan without touching debug sessions", async () => {
    const adapter = new CountingAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);

    const result = await handlers.getAcceptanceEvidence({});

    expect(result).toEqual(expect.objectContaining({
      success: true,
      evidence: "c2000_multicore_acceptance_evidence_plan",
      hostReadinessTool: "c2000_getAcceptanceReadiness",
      hardwareAcceptanceTool: "c2000_verifyRunPauseIsolation",
      requirements: expect.arrayContaining([
        expect.objectContaining({
          id: "continue_cpu1_only",
          proofTool: "c2000_verifyRunPauseIsolation",
          proofLabel: "c2000_continue(cpu1)",
          requiredInputs: ["sessionId", "coreId"],
          checkedCommandFields: ["coreId", "coreName"],
          checkedPeerFields: ["connected", "state", "pc", "loadedProgram", "loadedProgramInfo"]
        }),
        expect.objectContaining({
          id: "multicore_snapshot",
          proofTool: "c2000_getMulticoreSnapshot",
          requiredInputs: ["sessionId"],
          expectedCoreFields: ["coreName", "connected", "state", "pc", "loadedProgram", "loadedProgramInfo"]
        }),
        expect.objectContaining({
          id: "debug_tool_contracts",
          proofTool: "c2000_getToolContracts",
          expectedCoreDebugTools: [
            "c2000_connectTarget",
            "c2000_disconnectTarget",
            "c2000_runCore",
            "c2000_continue",
            "c2000_haltCore",
            "c2000_pause",
            "c2000_reset",
            "c2000_getTargetState",
            "c2000_loadProgram",
            "c2000_loadSymbols"
          ],
          expectedRequiredInputs: ["sessionId", "coreId"],
          expectedResponseCoreIdentityFields: ["coreId", "coreName"]
        }),
        expect.objectContaining({
          id: "multicore_tool_contracts",
          proofTool: "c2000_getToolContracts",
          expectedMulticoreToolContracts: expect.arrayContaining([
            expect.objectContaining({
              name: "c2000_loadPrograms",
              inputScope: "batch",
              requiredInputFields: ["sessionId", "programs"],
              coreIdentityFields: ["programs[].coreId"],
              responseCoreIdentityFields: ["results[].coreId", "results[].coreName"]
            }),
            expect.objectContaining({
              name: "c2000_getMulticoreSnapshot",
              inputScope: "session",
              requiredInputFields: ["sessionId"],
              coreIdentityFields: ["coreIds[]"],
              responseCoreIdentityFields: ["cores[].coreId", "cores[].coreName"]
            })
          ])
        }),
        expect.objectContaining({
          id: "advanced_automation_contracts",
          proofTool: "c2000_getToolContracts",
          expectedAdvancedAutomationToolContracts: expect.arrayContaining([
            expect.objectContaining({
              name: "c2000_assignExpressions",
              inputScope: "batch",
              targetEffect: "memory-write",
              requiredInputFields: ["sessionId", "assignments"],
              coreIdentityFields: ["assignments[].coreId"],
              responseCoreIdentityFields: ["results[].coreId", "results[].coreName"]
            }),
            expect.objectContaining({
              name: "c2000_compareExpressions",
              inputScope: "session",
              targetEffect: "target-read",
              requiredInputFields: ["sessionId", "comparisons"],
              coreIdentityFields: ["comparisons[].left.coreId", "comparisons[].right.coreId"],
              responseCoreIdentityFields: ["comparisons[].left.coreId", "comparisons[].right.coreId"]
            }),
            expect.objectContaining({
              name: "c2000_diagnoseCpu2Boot",
              inputScope: "session",
              targetEffect: "target-read",
              requiredInputFields: ["sessionId", "cpu1CoreId", "cpu2CoreId"],
              coreIdentityFields: ["cpu1CoreId", "cpu2CoreId"],
              responseCoreIdentityFields: ["cpu1.coreId", "cpu2.coreId", "snapshot.cores[].coreId"]
            }),
            expect.objectContaining({
              name: "c2000_launchMulticoreDebug",
              inputScope: "launch",
              targetEffect: "launch-workflow",
              requiredInputFields: ["cores"],
              coreIdentityFields: expect.arrayContaining([
                "cores[].coreId",
                "postLaunchChecks.diagnoseCpu2Boot.cpu1CoreId",
                "postLaunchChecks.diagnoseCpu2Boot.cpu2CoreId"
              ]),
              responseCoreIdentityFields: expect.arrayContaining(["snapshot.cores[].coreId"])
            })
          ])
        }),
        expect.objectContaining({
          id: "no_ccs_ui_focus",
          evidenceField: "uiIndependenceEvidence",
          expectedEvidence: expect.objectContaining({
            officialTiMcpDebugControlsUsed: false,
            activeTargetAllowed: false,
            uiFocusRequired: false,
            selectedCpuRequired: false
          })
        })
      ])
    }));
    expect(adapter.createSessionCount).toBe(0);
  });

  test("discoverAcceptancePrograms returns read-only CPU1 and CPU2 .out discovery", async () => {
    const manager = new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager, {
      discoverAcceptancePrograms: async (options = {}) => ({
        searchRoots: options.searchRoots ?? [],
        cpu1: {
          selected: options.cpu1Program ?? "/workspace/cpu1.out",
          source: options.cpu1Program ? "env" : "discovered",
          candidates: [options.cpu1Program ?? "/workspace/cpu1.out"]
        },
        cpu2: {
          selected: options.cpu2Program ?? "/workspace/cpu2.out",
          source: options.cpu2Program ? "env" : "discovered",
          candidates: [options.cpu2Program ?? "/workspace/cpu2.out"]
        }
      })
    });

    const result = await handlers.discoverAcceptancePrograms({
      cpu1Program: "/explicit/cpu1.out",
      searchRoots: ["/workspace"],
      maxDepth: 4
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      searchRoots: ["/workspace"],
      cpu1: expect.objectContaining({
        selected: "/explicit/cpu1.out",
        source: "env",
        candidates: ["/explicit/cpu1.out"]
      }),
      cpu2: expect.objectContaining({
        selected: "/workspace/cpu2.out",
        source: "discovered",
        candidates: ["/workspace/cpu2.out"]
      })
    }));
  });

  test("analyzeRamOwnership parses CPU2 map files without touching debug sessions", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-map-tool-"));
    const cpu2Map = path.join(tempDir, "cpu2.map");
    await writeFile(cpu2Map, [
      "MEMORY CONFIGURATION",
      "  RAMGS4                00018000   00002000  00000871  0000178f  RWIX",
      "SECTION ALLOCATION MAP",
      ".text      0    00018000    000007bc"
    ].join("\n"));
    const adapter = new CountingAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);

    const result = await handlers.analyzeRamOwnership({
      maps: [{ coreId: 2, coreName: "C28xx_CPU2", mapPath: cpu2Map }]
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      ownershipActions: [
        expect.objectContaining({ ownerCoreId: 0, targetCoreId: 2, memoryRegion: "RAMGS4", value: 0x10 })
      ]
    }));
    expect(adapter.createSessionCount).toBe(0);
  });

  test("diagnoseBootHandoff combines boot diagnostics with RAM ownership evidence", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-boot-handoff-"));
    const cpu2Map = path.join(tempDir, "cpu2.map");
    await writeFile(cpu2Map, [
      "MEMORY CONFIGURATION",
      "  RAMGS4                00018000   00002000  00000871  0000178f  RWIX",
      "SECTION ALLOCATION MAP",
      ".text      0    00018000    000007bc"
    ].join("\n"));
    const handlers = createHandlers(new MockDebugAdapter({
      expressionValues: hybrid30kReadyExpressionValues
    }));
    const created = await handlers.createDebugSession({ sessionName: "boot-handoff", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });

    const result = await handlers.diagnoseBootHandoff({
      sessionId: created.sessionId,
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      maps: [{ coreId: 2, coreName: "C28xx_CPU2", mapPath: cpu2Map }]
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      sessionId: created.sessionId,
      cpu1: expect.objectContaining({ coreId: 0 }),
      cpu2: expect.objectContaining({ coreId: 2 }),
      verdict: expect.objectContaining({ cpu1Ready: true, cpu2Ready: true, ramOwnershipReady: true, ready: true }),
      ramOwnership: expect.objectContaining({
        ownershipActions: [expect.objectContaining({ targetCoreId: 2, memoryRegion: "RAMGS4" })]
      })
    }));
  });

  test("diagnoseBootHandoff requires explicit CPU core IDs", async () => {
    const handlers = createHandlers(new MockDebugAdapter());
    const created = await handlers.createDebugSession({ sessionName: "boot-handoff-explicit", coreMap });

    const result = await handlers.diagnoseBootHandoff({
      sessionId: created.sessionId
    } as any);

    expect(result).toEqual(expect.objectContaining({
      success: false,
      error: expect.objectContaining({
        message: expect.stringContaining("cpu1CoreId")
      })
    }));
  });

  test("waitForIpcReady leaves readiness unevaluated without caller-defined conditions", async () => {
    const handlers = createHandlers(new MockDebugAdapter({
      expressionValues: {
        ...hybrid30kReadyExpressionValues,
        "g_stCoreCommCpu1Watch.ulMsgRamPass": { value: "0" },
        "g_stCoreCommCpu1Watch.ulParamPass": { value: "0" }
      }
    }));
    const created = await handlers.createDebugSession({ sessionName: "ipc-ready", coreMap });

    const missing = await handlers.waitForIpcReady({
      sessionId: created.sessionId,
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      timeoutMs: 10,
      intervalMs: 1
    } as any);
    expect(missing).toMatchObject({ success: true, status: "NOT_EVALUATED", skipped: true, matched: null, conditions: [] });

    const result = await handlers.waitForIpcReady({
      sessionId: created.sessionId,
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      timeoutMs: 10,
      intervalMs: 1,
      conditions: [
        { coreId: 0, expression: "g_stCoreCommCpu1Watch.emStage", expected: 5 },
        { coreId: 0, expression: "g_stCoreCommCpu1Watch.uiCpu2Ready", expected: 1 },
        { coreId: 0, expression: "g_stCoreCommCpu1Watch.ulCpu2BootLastError", expected: 0 },
        { coreId: 2, expression: "g_stCoreCommCpu2Watch.emStage", expected: 5 },
        { coreId: 2, expression: "g_stCoreCommCpu2Watch.uiInitParamApplied", expected: 1 }
      ]
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      matched: true,
      conditions: expect.arrayContaining([
        expect.objectContaining({ coreId: 0, expression: "g_stCoreCommCpu1Watch.uiCpu2Ready", matched: true }),
        expect.objectContaining({ coreId: 2, expression: "g_stCoreCommCpu2Watch.emStage", matched: true })
      ])
    }));
    expect(result.conditions).toHaveLength(5);
    expect(result.conditions.map((condition: { expression: string }) => condition.expression)).not.toEqual(
      expect.arrayContaining([
        "g_stCoreCommCpu1Watch.ulMsgRamPass",
        "g_stCoreCommCpu1Watch.ulParamPass"
      ])
    );
  });

  test("reloadResetRunToMain performs supported per-core reload reset run steps and reports run-to-main limitation", async () => {
    class RecordingAdapter extends MockDebugAdapter {
      readonly events: string[] = [];

      override async loadProgram(session: AdapterSession, coreId: CoreId, programUri: string): Promise<void> {
        this.events.push(`load:${coreId}:${programUri}`);
        await super.loadProgram(session, coreId, programUri);
      }

      override async reset(session: AdapterSession, coreId: CoreId, resetType: ResetType): Promise<void> {
        this.events.push(`reset:${coreId}:${resetType}`);
        await super.reset(session, coreId, resetType);
      }

      override async run(session: AdapterSession, coreId: CoreId): Promise<void> {
        this.events.push(`run:${coreId}`);
        await super.run(session, coreId);
      }
    }
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-reload-"));
    const programUri = path.join(tempDir, "cpu1.out");
    await writeFile(programUri, "cpu1-image");
    const adapter = new RecordingAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "reload-reset-run", coreMap });
    await handlers.connectTarget({ sessionId: created.sessionId, coreId: 0 });

    const result = await handlers.reloadResetRunToMain({
      sessionId: created.sessionId,
      coreId: 0,
      programUri,
      resetType: "cpu"
    });

    expect(adapter.events).toEqual([
      `load:0:${programUri}`,
      "reset:0:cpu",
      "run:0"
    ]);
    expect(result).toEqual(expect.objectContaining({
      success: true,
      sessionId: created.sessionId,
      coreId: 0,
      coreName: "C28xx_CPU1",
      runToMainSupported: false,
      runToMainAchieved: false,
      unsupportedReason: expect.stringContaining("breakpoint"),
      finalState: expect.objectContaining({ coreId: 0, state: "Running" })
    }));
  });

  test("reloadResetRunToMain verifies a CPU1-only restart reaches the declared entry", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-entry-reload-"));
    const programUri = path.join(tempDir, "cpu1.out");
    await writeFile(programUri, "cpu1-image");
    const adapter = new WorkflowRecordingAdapter();
    adapter.applicationEntryAddress = "0x00080000";
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "entry-reload", coreMap });
    await handlers.connectTarget({ sessionId: created.sessionId, coreId: 0 });
    adapter.events.length = 0;

    const result = await handlers.reloadResetRunToMain({
      sessionId: created.sessionId,
      coreId: 0,
      programUri,
      resetType: "restart",
      entryAddress: "0x00080000",
      entryTimeoutMs: 10
    });

    expect(adapter.events).toEqual(["load:0:cpu1.out", "reset:0:restart", "run:0"]);
    expect(result).toEqual(expect.objectContaining({
      success: true,
      runToMainSupported: true,
      runToMainAchieved: true,
      applicationEntry: expect.objectContaining({ reached: true, entryAddress: "0x00080000" })
    }));
    await manager.closeDebugSession(created.sessionId);
  });

  test("runIpcAcceptance performs the full server-side workflow in one handler call", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-ipc-workflow-"));
    const cpu1OutPath = path.join(tempDir, "cpu1.out");
    const cpu2OutPath = path.join(tempDir, "cpu2.out");
    const cpu1MapPath = path.join(tempDir, "cpu1.map");
    const cpu2MapPath = path.join(tempDir, "cpu2.map");
    await writeFile(cpu1OutPath, "cpu1-image");
    await writeFile(cpu2OutPath, "cpu2-image");
    await writeFile(cpu1MapPath, "MEMORY CONFIGURATION\n  RAMLS0                00008000   00000800  00000010  000007f0  RWIX\n");
    await writeFile(cpu2MapPath, [
      "MEMORY CONFIGURATION",
      "  RAMGS4                00018000   00002000  00000871  0000178f  RWIX",
      "SECTION ALLOCATION MAP",
      ".text      0    00018000    000007bc"
    ].join("\n"));
    const adapter = new OwnershipMismatchRecordingAdapter({
      expressionValues: {
        "customCpu1.ipcPass": { value: "1" },
        "customCpu1.msgRamPass": { value: "1" },
        "customCpu1.paramPass": { value: "1" },
        "customCpu2.stage": { value: "5" }
      }
    });
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry(), undefined, {
      defaultWorkspacePath: tempDir
    });
    const handlers = createToolHandlers(manager, {
      filesystem: { allowedReadRoots: [tempDir], allowedWriteRoots: [tempDir] }
    });
    const created = await handlers.createDebugSession({ sessionName: "ipc-acceptance-workflow", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
    adapter.events.length = 0;

    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu1OutPath: path.basename(cpu1OutPath),
      cpu2OutPath: path.basename(cpu2OutPath),
      cpu1MapPath: path.basename(cpu1MapPath),
      cpu2MapPath: path.basename(cpu2MapPath),
      resetType: "cpu",
      runSequence: { runMode: "debugger_runs_both", runCpu1First: true, runCpu2: true },
      ipcReadyExpressions: [
        { label: "ipc", coreId: 0, expression: "customCpu1.ipcPass", expected: 1 },
        { label: "msgram", coreId: 0, expression: "customCpu1.msgRamPass", expected: 1 },
        { label: "param", coreId: 0, expression: "customCpu1.paramPass", expected: 1 },
        { label: "cpu2", coreId: 2, expression: "customCpu2.stage", expected: 5 }
      ],
      timeoutMs: 20,
      intervalMs: 1,
      verifyRuntimeRamOwnership: true,
      collectDebugBundle: true
    });

    expect(adapter.events).toEqual([
      "halt:0",
      "halt:2",
      "reset:0:cpu",
      "reset:2:cpu",
      "load:0:cpu1.out",
      "load:2:cpu2.out",
      "halt:0",
      "halt:2",
      "run:0",
      "run:2"
    ]);
    expect(result).toEqual(expect.objectContaining({
      success: false,
      workflow: "c2000_runIpcAcceptance",
      orchestration: "server-internal",
      mcpToolCalls: [],
      sessionId: created.sessionId,
      runPlan: expect.objectContaining({ mode: "debugger_runs_both", coreOrder: [0, 2] }),
      ipcReady: expect.objectContaining({
        matched: true,
        conditions: expect.arrayContaining([
          expect.objectContaining({ coreId: 0, expression: "customCpu1.ipcPass", matched: true }),
          expect.objectContaining({ coreId: 2, expression: "customCpu2.stage", matched: true })
        ])
      }),
      snapshot: expect.objectContaining({
        cores: expect.arrayContaining([
          expect.objectContaining({ coreId: 0, loadedProgram: cpu1OutPath }),
          expect.objectContaining({ coreId: 2, loadedProgram: cpu2OutPath })
        ])
      }),
      ramOwnership: expect.objectContaining({
        ownershipActions: [expect.objectContaining({ targetCoreId: 2, memoryRegion: "RAMGS4" })]
      }),
      elfFreshness: expect.objectContaining({
        allFresh: true,
        programs: expect.arrayContaining([
          expect.objectContaining({ coreId: 0, fresh: true }),
          expect.objectContaining({ coreId: 2, fresh: true })
        ])
      }),
      diagnosis: expect.objectContaining({
        diagnosisCode: "IPC_ACCEPTANCE_NOT_READY",
        severity: "warning",
        cpu1: expect.objectContaining({ coreId: 0 }),
        cpu2: expect.objectContaining({ coreId: 2 }),
        verdict: expect.objectContaining({
          cpu1Ready: true,
          cpu2Ready: true,
          runtimeRamOwnershipReady: false,
          ready: false
        })
      }),
      runtimeRamOwnership: expect.objectContaining({ requested: true, matched: false }),
      artifactPreflight: expect.objectContaining({
        hostFiles: expect.arrayContaining([
          expect.objectContaining({ path: cpu1OutPath, sha256: expect.any(String) }),
          expect.objectContaining({ path: cpu2OutPath, sha256: expect.any(String) })
        ])
      }),
      debugBundle: expect.objectContaining({
        outputDir: expect.stringContaining(path.join(tempDir, ".c2000-debug-bundles")),
        files: expect.arrayContaining([
          expect.stringContaining("summary.md"),
          expect.stringContaining("snapshot.json"),
          expect.stringContaining("evidence.json")
        ])
      })
    }));
  });

  test("runIpcAcceptance verifies runtime RAM ownership after IPC readiness observes the post-start value", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-ipc-runtime-ownership-phase-"));
    const files = await createIpcWorkflowArtifacts(tempDir);
    const adapter = new PhaseChangingOwnershipAdapter([0, 0x10], {
      expressionValues: { "ipc.responsePass": { value: "1" } }
    });
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "ipc-runtime-ownership-phase", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
    adapter.events.length = 0;

    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      ...files,
      resetType: "cpu",
      runSequence: { runMode: "debugger_runs_both", runCpu1First: true, runCpu2: true },
      ipcReadyExpressions: [{ coreId: 0, expression: "ipc.responsePass", expected: 1 }],
      timeoutMs: 20,
      intervalMs: 1,
      verifyRuntimeRamOwnership: true
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      ipcReady: expect.objectContaining({ matched: true, timedOut: false }),
      runtimeRamOwnership: expect.objectContaining({ requested: true, matched: true, expectedMask: 0x10, actualValue: 0x10 })
    }));
    expect(adapter.ownershipReads).toEqual([0, 0x10]);
    const lastReadyEvaluation = Math.max(...adapter.events
      .map((event, index) => event.startsWith("evaluate:") ? index : -1));
    expect(adapter.events.indexOf("run:2")).toBeGreaterThanOrEqual(0);
    expect(adapter.events.indexOf("readMemory:16")).toBeGreaterThan(lastReadyEvaluation);
    expect(result.performedSteps.indexOf("waitForIpcReady")).toBeLessThan(result.performedSteps.indexOf("verifyRuntimeRamOwnership"));
    expect(result.performedSteps.indexOf("verifyRuntimeRamOwnership")).toBeLessThan(result.performedSteps.indexOf("diagnoseBootHandoff"));
  });

  test("does not fail IPC acceptance when requested runtime ownership is not applicable to the maps", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-ipc-runtime-ownership-not-applicable-"));
    const files = await createIpcWorkflowArtifactsWithoutGs(tempDir);
    const adapter = new PhaseChangingOwnershipAdapter([0x10], {
      expressionValues: { "ipc.responsePass": { value: "1" } }
    });
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "ipc-runtime-ownership-not-applicable", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });

    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      ...files,
      resetType: "cpu",
      runSequence: { runMode: "debugger_runs_both", runCpu1First: true, runCpu2: true },
      ipcReadyExpressions: [{ coreId: 0, expression: "ipc.responsePass", expected: 1 }],
      timeoutMs: 20,
      intervalMs: 1,
      verifyRuntimeRamOwnership: true
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      ipcReady: expect.objectContaining({ matched: true }),
      ramOwnership: expect.objectContaining({ ownershipActions: [] }),
      runtimeRamOwnership: expect.objectContaining({
        requested: true,
        applicable: false,
        supported: true,
        skipped: true,
        reason: "No ownership actions to verify."
      })
    }));
    expect(result.runtimeRamOwnership).not.toHaveProperty("matched");
    expect(adapter.ownershipReads).toEqual([]);
  });

  test.each(["pc", "diagnosis", "fenced"] as const)(
    "preserves first IPC timeout evidence and stops on subsequent %s failure", async failureAt => {
      const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-ipc-first-failure-"));
      const files = await createIpcWorkflowArtifacts(tempDir);
      const adapter = new WorkflowRecordingAdapter({
        expressionValues: { "ipc.responsePass": { value: "0" } }
      });
      adapter.applicationEntryAddress = "0x00080000";
      const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
      const handlers = createToolHandlers(manager);
      const created = await handlers.createDebugSession({ sessionName: "first-failure", coreMap });
      await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
      const diagnosticError = new DebugMcpError(
        failureAt === "fenced" ? "LeaseFencingRejected" : "DssCommandFailed", "CPU2 held in reset"
      );
      const resolvedCores: number[] = [];
      vi.spyOn(manager, "resolvePc").mockImplementation(async (_sessionId, coreId) => {
        resolvedCores.push(coreId);
        if (failureAt !== "diagnosis" && coreId === (failureAt === "fenced" ? 0 : 2)) throw diagnosticError;
        return { success: true, address: "0x00086e71", pc: "0x00086e71", source: "pc" };
      });
      const diagnosis = vi.spyOn(manager, "diagnoseCpu2Boot").mockRejectedValue(diagnosticError);
      const failure = await handlers.runIpcAcceptance({
        sessionId: created.sessionId, device: "F28P65x", cpu1CoreId: 0, cpu2CoreId: 2, ...files,
        resetType: "cpu", cpu1EntryAddress: "0x80000",
        runSequence: { runMode: "cpu1_boots_cpu2", runCpu1First: true, runCpu2: false },
        ipcReadyExpressions: [{ coreId: 0, expression: "ipc.responsePass", expected: 1 }],
        applicationEntryTimeoutMs: 20, timeoutMs: 5, intervalMs: 1, verifyRuntimeRamOwnership: false
      }).catch(error => error);

      expect(failure.success).toBe(false);
      expect(failure.error.code).toBe(diagnosticError.code);
      const evidence = failure.error.details.firstFailureEvidence;
      expect(evidence).toMatchObject({
        sessionId: created.sessionId, success: false, diagnosticCompleteness: "incomplete",
        firstFailureStage: "ipc-readiness-wait", firstFailureCode: "IPC_READY_TIMEOUT",
        applicationEntry: { reached: true }, ipcReady: { matched: false, timedOut: true },
        artifactPreflight: expect.any(Object), elfFreshness: { allFresh: true },
        timeoutRecovery: { halt: expect.any(Object) }
      });
      expect(JSON.parse(JSON.stringify(failure.error.details)).firstFailureEvidence).toEqual(evidence);
      expect(resolvedCores).toEqual(failureAt === "fenced" ? [0] : [0, 2]);
      if (failureAt !== "fenced") expect(evidence.timeoutRecovery.pc[0]).toMatchObject({ coreId: 0, pc: "0x00086e71" });
      if (failureAt !== "diagnosis") {
        expect(evidence.timeoutRecovery.pc.at(-1)).toMatchObject({ error: { code: diagnosticError.code } });
        expect(diagnosis).not.toHaveBeenCalled();
      }
    }
  );

  test("runIpcAcceptance keeps IPC timeout as the first failure when runtime ownership also mismatches", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-ipc-timeout-ownership-"));
    const files = await createIpcWorkflowArtifacts(tempDir);
    const adapter = new PhaseChangingOwnershipAdapter([0, 0], {
      expressionValues: { "ipc.responsePass": { value: "0" } }
    });
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "ipc-timeout-ownership", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
    adapter.events.length = 0;

    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      ...files,
      resetType: "cpu",
      runSequence: { runMode: "debugger_runs_both", runCpu1First: true, runCpu2: true },
      ipcReadyExpressions: [{ coreId: 0, expression: "ipc.responsePass", expected: 1 }],
      timeoutMs: 5,
      intervalMs: 1,
      verifyRuntimeRamOwnership: true
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      ipcReady: expect.objectContaining({ matched: false, timedOut: true }),
      runtimeRamOwnership: expect.objectContaining({ requested: true, matched: false }),
      diagnosis: expect.objectContaining({ diagnosisCode: "IPC_READY_TIMEOUT", severity: "error" }),
      optimization: expect.objectContaining({ failureSignature: "IPC_READY_TIMEOUT" })
    }));
    expect(result.performedSteps.indexOf("waitForIpcReady")).toBeLessThan(result.performedSteps.indexOf("haltAndResolvePcOnTimeout"));
    expect(result.performedSteps.indexOf("haltAndResolvePcOnTimeout")).toBeLessThan(result.performedSteps.indexOf("verifyRuntimeRamOwnership"));
  });

  test.each(["unsupported", "read-failure"] as const)("runIpcAcceptance cannot pass requested runtime ownership verification when the register is %s", async mode => {
    const tempDir = await mkdtemp(path.join(tmpdir(), `c2000-mcp-ipc-ownership-${mode}-`));
    const files = await createIpcWorkflowArtifacts(tempDir);
    const adapter = mode === "unsupported"
      ? new WorkflowRecordingAdapter({ expressionValues: { "ipc.responsePass": { value: "1" } } })
      : new OwnershipReadFailureAdapter({ expressionValues: { "ipc.responsePass": { value: "1" } }});
    if (mode === "unsupported") {
      Object.defineProperty(adapter, "readMemory", { configurable: true, value: undefined });
    }
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: `ipc-ownership-${mode}`, coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });

    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      ...files,
      resetType: "cpu",
      runSequence: { runMode: "debugger_runs_both", runCpu1First: true, runCpu2: true },
      ipcReadyExpressions: [{ coreId: 0, expression: "ipc.responsePass", expected: 1 }],
      timeoutMs: 20,
      intervalMs: 1,
      verifyRuntimeRamOwnership: true
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      ipcReady: expect.objectContaining({ matched: true }),
      runtimeRamOwnership: expect.objectContaining({ requested: true })
    }));
    if (mode === "unsupported") {
      expect(result.runtimeRamOwnership).toEqual(expect.objectContaining({ supported: false, skipped: true }));
    } else {
      expect(result.runtimeRamOwnership).toEqual(expect.objectContaining({ matched: false, error: expect.any(Object) }));
    }
  });

  test("runIpcAcceptance symbols-only loads hashes and symbols without programming or GS ownership writes", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-ipc-symbols-only-"));
    const files = await createIpcWorkflowArtifacts(tempDir);
    const hashes = {
      cpu1OutSha256: await sha256File(files.cpu1OutPath),
      cpu2OutSha256: await sha256File(files.cpu2OutPath),
      cpu1MapSha256: await sha256File(files.cpu1MapPath),
      cpu2MapSha256: await sha256File(files.cpu2MapPath)
    };
    const adapter = new PhaseChangingOwnershipAdapter([0x10], {
      expressionValues: {
        "ipc.responsePass": { value: "1" },
        "safety.symbolsReady": { value: "1" }
      }
    });
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "ipc-symbols-only", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
    adapter.events.length = 0;

    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      ...files,
      ...hashes,
      programPreparation: "symbols-only",
      preStartupSafetyGuard: {
        conditions: [{ coreId: 0, expression: "safety.symbolsReady", expected: "1" }],
        haltCoreIds: [0, 2]
      },
      resetType: "cpu",
      runSequence: { runMode: "debugger_runs_both", runCpu1First: true, runCpu2: true },
      ipcReadyExpressions: [{ coreId: 0, expression: "ipc.responsePass", expected: 1 }],
      timeoutMs: 20,
      intervalMs: 1,
      verifyRuntimeRamOwnership: true
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      programPreparation: "symbols-only",
      targetFlashVerified: false,
      programPreparationEvidence: expect.objectContaining({
        symbolsLoaded: true,
        targetMemoryWritten: false,
        targetFlashVerified: false,
        note: expect.stringContaining("target Flash contents were not verified")
      }),
      load: expect.objectContaining({ mode: "symbols-only", targetMemoryWritten: false, targetFlashVerified: false }),
      artifactPreflight: expect.objectContaining({ declaredHashes: expect.arrayContaining([
        expect.objectContaining({ field: "cpu1OutSha256", sha256: hashes.cpu1OutSha256 }),
        expect.objectContaining({ field: "cpu2MapSha256", sha256: hashes.cpu2MapSha256 })
      ]) }),
      elfFreshness: expect.objectContaining({ allFresh: true })
    }));
    expect(adapter.events).toEqual(expect.arrayContaining(["symbols:0:cpu1.out", "symbols:2:cpu2.out"]));
    expect(adapter.events.some(event => event.startsWith("load:"))).toBe(false);
    expect(adapter.events.some(event => event.startsWith("writeMemory:"))).toBe(false);
    expect(adapter.ownershipWrites).toEqual([]);
    expect(result.effectsApplied).not.toContain("program-load");
    expect(result.effectsApplied).not.toContain("ram-ownership-change");
    const cpu2Symbols = adapter.events.indexOf("symbols:2:cpu2.out");
    const safetyGuard = adapter.events.indexOf("evaluate:0:safety.symbolsReady");
    const firstHalt = adapter.events.indexOf("halt:0");
    expect(cpu2Symbols).toBeGreaterThanOrEqual(0);
    expect(safetyGuard).toBeGreaterThan(cpu2Symbols);
    expect(firstHalt).toBeGreaterThan(safetyGuard);
    expect(result.safetyGuardChecks).toEqual([
      expect.objectContaining({ phase: "symbols-loaded-before-startup", matched: true })
    ]);
  });

  test("symbols-only safety guard remains fail-closed after symbols load and before reset", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-ipc-symbols-guard-fail-"));
    const files = await createIpcWorkflowArtifacts(tempDir);
    const adapter = new PhaseChangingOwnershipAdapter([0x10], {
      expressionValues: {
        "ipc.responsePass": { value: "1" },
        "safety.symbolsReady": { value: "0" }
      }
    });
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "ipc-symbols-only-guard-fail", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
    adapter.events.length = 0;

    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      ...files,
      programPreparation: "symbols-only",
      preStartupSafetyGuard: {
        conditions: [{ coreId: 0, expression: "safety.symbolsReady", expected: "1" }],
        haltCoreIds: [0, 2]
      },
      resetType: "cpu",
      runSequence: { runMode: "debugger_runs_both", runCpu1First: true, runCpu2: true },
      ipcReadyExpressions: [{ coreId: 0, expression: "ipc.responsePass", expected: 1 }],
      timeoutMs: 20,
      intervalMs: 1
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      error: expect.objectContaining({ code: "SafetyGuardViolation" })
    }));
    expect(adapter.events).toEqual([
      "symbols:0:cpu1.out",
      "symbols:2:cpu2.out",
      "evaluate:0:safety.symbolsReady",
      "halt:0",
      "halt:2"
    ]);
    expect(adapter.events.some(event => event.startsWith("reset:"))).toBe(false);
    expect(adapter.events.some(event => event.startsWith("run:"))).toBe(false);
  });

  test("runIpcAcceptance keeps CPU1 owner-first RAM preparation before CPU2 load", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-ipc-owner-first-"));
    const files = await createIpcWorkflowArtifacts(tempDir);
    const adapter = new PhaseChangingOwnershipAdapter([0, 0x10], {
      expressionValues: { "ipc.responsePass": { value: "1" } }
    });
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "ipc-owner-first", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
    adapter.events.length = 0;

    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      ...files,
      resetType: "cpu",
      loadSequence: { mode: "cpu1-run-before-cpu2", cpu1SettleMs: 0 },
      runSequence: { runMode: "debugger_runs_both", runCpu1First: true, runCpu2: true },
      ipcReadyExpressions: [{ coreId: 0, expression: "ipc.responsePass", expected: 1 }],
      timeoutMs: 20,
      intervalMs: 1,
      verifyRuntimeRamOwnership: true
    });

    expect(result.success).toBe(true);
    expect(adapter.ownershipWrites).toEqual([0x10]);
    const firstCpu1Run = adapter.events.indexOf("run:0");
    const ownershipWrite = adapter.events.indexOf("writeMemory:16");
    const cpu2Load = adapter.events.indexOf("load:2:cpu2.out");
    expect(firstCpu1Run).toBeGreaterThanOrEqual(0);
    expect(firstCpu1Run).toBeLessThan(ownershipWrite);
    expect(ownershipWrite).toBeLessThan(cpu2Load);
  });

  test("runIpcAcceptance uses supplied IPC conditions without evaluating default Hybrid symbols", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-ipc-custom-condition-"));
    const cpu1OutPath = path.join(tempDir, "cpu1.out");
    const cpu2OutPath = path.join(tempDir, "cpu2.out");
    const cpu1MapPath = path.join(tempDir, "cpu1.map");
    const cpu2MapPath = path.join(tempDir, "cpu2.map");
    await writeFile(cpu1OutPath, "cpu1-image");
    await writeFile(cpu2OutPath, "cpu2-image");
    await writeFile(cpu1MapPath, "MEMORY CONFIGURATION\n  RAMLS0                00008000   00000800  00000010  000007f0  RWIX\n");
    await writeFile(cpu2MapPath, "MEMORY CONFIGURATION\n  RAMGS4                00018000   00002000  00000871  0000178f  RWIX\n");
    const adapter = new WorkflowRecordingAdapter({
      expressionValues: { "ipc.responsePass": { value: "1" } }
    });
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry(), undefined, {
      defaultWorkspacePath: tempDir
    });
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "ipc-custom-condition", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
    adapter.expressionBatches.length = 0;

    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu1OutPath,
      cpu2OutPath,
      cpu1MapPath,
      cpu2MapPath,
      resetType: "cpu",
      runSequence: { runMode: "debugger_runs_both", runCpu1First: true, runCpu2: true },
      ipcReadyExpressions: [
        { label: "cpu1-response", coreId: 0, expression: "ipc.responsePass", expected: 1 }
      ],
      timeoutMs: 20,
      intervalMs: 1
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      diagnosis: expect.objectContaining({
        diagnosisCode: "IPC_ACCEPTANCE_READY",
        severity: "info",
        performance: expect.objectContaining({ expressionReadsReused: true }),
        cpu1: expect.objectContaining({
          expressions: [expect.objectContaining({ expression: "ipc.responsePass", success: true, value: "1" })]
        }),
        cpu2: expect.objectContaining({ expressions: [] }),
        verdict: expect.objectContaining({
          ipcReady: true,
          readinessBasis: "matched-ipc-conditions",
          ramOwnershipReady: true,
          ready: true
        })
      })
    }));
    expect(adapter.expressionBatches).toEqual([
      { coreId: 0, expressions: ["ipc.responsePass"] }
    ]);
  });

  test("runIpcAcceptance rejects an output artifact that changes during target load", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-ipc-artifact-change-"));
    const cpu1OutPath = path.join(tempDir, "cpu1.out");
    const cpu2OutPath = path.join(tempDir, "cpu2.out");
    const cpu1MapPath = path.join(tempDir, "cpu1.map");
    const cpu2MapPath = path.join(tempDir, "cpu2.map");
    await writeFile(cpu1OutPath, "cpu1-image");
    await writeFile(cpu2OutPath, "cpu2-image");
    await writeFile(cpu1MapPath, "MEMORY CONFIGURATION\n  RAMLS0                00008000   00000800  00000010  000007f0  RWIX\n");
    await writeFile(cpu2MapPath, "MEMORY CONFIGURATION\n  RAMGS4                00018000   00002000  00000871  0000178f  RWIX\n");
    const adapter = new ArtifactMutatingAdapter({ expressionValues: { "ipc.responsePass": { value: "1" } } });
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry(), undefined, { defaultWorkspacePath: tempDir });
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "ipc-artifact-change", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });

    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu1OutPath,
      cpu2OutPath,
      cpu1MapPath,
      cpu2MapPath,
      resetType: "cpu",
      runSequence: { runMode: "debugger_runs_both", runCpu1First: true, runCpu2: true },
      ipcReadyExpressions: [{ label: "cpu1-response", coreId: 0, expression: "ipc.responsePass", expected: 1 }],
      timeoutMs: 20,
      intervalMs: 1
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      elfFreshness: expect.objectContaining({
        allFresh: false,
        programs: expect.arrayContaining([
          expect.objectContaining({ coreId: 0, fresh: false, preflightStable: false }),
          expect.objectContaining({ coreId: 2, preflightStable: true })
        ])
      }),
      optimization: expect.objectContaining({ failureSignature: "ELF_STALE", nextAction: "host-artifact-repair" })
    }));
  });

  test("runIpcAcceptance disconnects CPU2 during the firmware-owned CPU1 boot handoff", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-ipc-cpu2-release-"));
    const cpu1OutPath = path.join(tempDir, "cpu1.out");
    const cpu2OutPath = path.join(tempDir, "cpu2.out");
    const cpu1MapPath = path.join(tempDir, "cpu1.map");
    const cpu2MapPath = path.join(tempDir, "cpu2.map");
    await writeFile(cpu1OutPath, "cpu1-image");
    await writeFile(cpu2OutPath, "cpu2-image");
    await writeFile(cpu1MapPath, "MEMORY CONFIGURATION\n  RAMLS0  00008000 00000800 00000010 000007f0 RWIX\nSECTION ALLOCATION MAP\n.text      0    00008000    00000100\n");
    await writeFile(cpu2MapPath, "MEMORY CONFIGURATION\n  RAMGS4  00018000 00002000 00000871 0000178f RWIX\n");
    const adapter = new ApplicationEntryRecordingAdapter({ expressionValues: { "ipc.responsePass": { value: "1" } } });
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "ipc-cpu2-release", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
    adapter.events.length = 0;

    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu1OutPath,
      cpu2OutPath,
      cpu1MapPath,
      cpu2MapPath,
      resetType: "cpu",
      cpu1EntryAddress: "0x00080000",
      runSequence: { runMode: "cpu1_boots_cpu2", runCpu1First: true, runCpu2: false, settleMs: 0 },
      ipcReadyExpressions: [{ coreId: 0, expression: "ipc.responsePass", expected: 1 }],
      timeoutMs: 20,
      intervalMs: 1
    });

    expect(adapter.events).toEqual([
      "halt:0",
      "halt:2",
      "load:0:cpu1.out",
      "load:2:cpu2.out",
      "prepare-firmware-handoff:2",
      "halt:0",
      "disconnect:2",
      "reset:0:restart",
      "run:0",
      "connect:2"
    ]);
    expect(result).toEqual(expect.objectContaining({
      success: true,
      runPlan: expect.objectContaining({ mode: "cpu1_boots_cpu2", coreOrder: [0], releaseCpu2BeforeCpu1: true }),
      cpu2Release: expect.objectContaining({ mode: "disconnect-before-cpu1", reconnected: expect.objectContaining({ coreId: 2, connected: true }) }),
      ipcReady: expect.objectContaining({ matched: true })
    }));
  });

  test("launchMultiBoardDebug allocates each connected XDS110 to an isolated session", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-multiboard-"));
    const boardAConfig = path.join(tempDir, "board-a.ccxml");
    const boardBConfig = path.join(tempDir, "board-b.ccxml");
    await writeFile(boardAConfig, serialBoundCcxml("CL650001"));
    await writeFile(boardBConfig, serialBoundCcxml("CL650002"));
    const manager = new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager, {
      runHardwarePreflight: async () => ({
        xdsdfuPath: "xdsdfu",
        xdsdfu: {
          ok: true,
          commandOk: true,
          probeReady: true,
          devices: [
            { serialNumber: "CL650001", mode: "Runtime" },
            { serialNumber: "CL650002", mode: "Runtime" }
          ]
        },
        debugProcesses: [],
        debugProcessDetails: [],
        processInspection: { ok: true, platform: "win32" }
      })
    });

    const result = await handlers.launchMultiBoardDebug({
      boards: [
        {
          boardId: "board-a",
          probeSerial: "CL650001",
          ccxmlPath: boardAConfig,
          cores: coreMap.map(core => ({ ...core, connect: true, load: false, haltAtEntry: false }))
        },
        {
          boardId: "board-b",
          probeSerial: "CL650002",
          ccxmlPath: boardBConfig,
          cores: coreMap.map(core => ({ ...core, connect: true, load: false, haltAtEntry: false }))
        }
      ]
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      allocationMode: "sequential-session-allocation",
      connectedProbeSerials: ["CL650001", "CL650002"],
      results: [
        expect.objectContaining({ boardId: "board-a", probeSerial: "CL650001", sessionId: expect.any(String) }),
        expect.objectContaining({ boardId: "board-b", probeSerial: "CL650002", sessionId: expect.any(String) })
      ]
    }));
    const sessionIds = result.results.map((item: { sessionId: string }) => item.sessionId);
    expect(sessionIds[0]).not.toBe(sessionIds[1]);
    await Promise.all(sessionIds.map((sessionId: string) => manager.closeDebugSession(sessionId)));
  });

  test("launchMultiBoardDebug connects and loads CPU1 first while preserving the CPU2 map", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-multiboard-cpu-order-"));
    const ccxmlPath = path.join(tempDir, "board.ccxml");
    const cpu1OutPath = path.join(tempDir, "cpu1.out");
    const cpu2OutPath = path.join(tempDir, "cpu2.out");
    const cpu2MapPath = path.join(tempDir, "cpu2.map");
    await writeFile(ccxmlPath, serialBoundCcxml("CL650001"));
    await writeFile(cpu1OutPath, "cpu1-image");
    await writeFile(cpu2OutPath, "cpu2-image");
    await writeFile(cpu2MapPath, "MEMORY CONFIGURATION\n  RAMGS5                0001A000   00002000  00000871  0000178f  RWIX\n");
    const adapter = new WorkflowRecordingAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager, {
      runHardwarePreflight: async () => ({
        xdsdfuPath: "xdsdfu",
        xdsdfu: { ok: true, commandOk: true, probeReady: true, devices: [{ serialNumber: "CL650001", mode: "Runtime" }] },
        debugProcesses: [],
        debugProcessDetails: [],
        processInspection: { ok: true, platform: "win32" }
      })
    });

    const result = await handlers.launchMultiBoardDebug({
      boards: [{
        boardId: "board-a",
        probeSerial: "CL650001",
        ccxmlPath,
        cores: [...coreMap].reverse().map(core => ({
          ...core,
          connect: true,
          load: true,
          haltAtEntry: false,
          programUri: core.coreId === 0 ? cpu1OutPath : cpu2OutPath,
          ...(core.coreId === 2 ? { mapUri: cpu2MapPath } : {})
        }))
      }]
    });

    expect(result).toEqual(expect.objectContaining({ success: true }));
    expect(adapter.events).toEqual([
      "connect:0",
      "load:0:cpu1.out",
      "connect:2",
      "load:2:cpu2.out"
    ]);
    const sessionId = result.results[0].sessionId;
    await expect(manager.getLoadedProgramInfo(sessionId, 2)).resolves.toEqual(expect.objectContaining({ mapUri: cpu2MapPath }));
    await manager.closeDebugSession(sessionId);
  });

  test("launchMultiBoardDebug rejects a ccxml that contains a serial but does not select by serial number", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-invalid-binding-"));
    const ccxmlPath = path.join(tempDir, "invalid-binding.ccxml");
    await writeFile(ccxmlPath, serialBoundCcxml("CL650001", "1"));
    const adapter = new CountingAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager, {
      runHardwarePreflight: async () => ({
        xdsdfuPath: "xdsdfu",
        xdsdfu: { ok: true, commandOk: true, probeReady: true, devices: [{ serialNumber: "CL650001", mode: "Runtime" }] },
        debugProcesses: [],
        debugProcessDetails: [],
        processInspection: { ok: true, platform: "win32" }
      })
    });

    const result = await handlers.launchMultiBoardDebug({
      boards: [{
        boardId: "board-a",
        probeSerial: "CL650001",
        ccxmlPath,
        cores: coreMap.map(core => ({ ...core, connect: false, load: false, haltAtEntry: false }))
      }]
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      error: expect.objectContaining({
        code: "ProbeBindingInvalid",
        details: expect.objectContaining({ actualDebugProbeSelection: "1", expectedDebugProbeSelection: "0" })
      })
    }));
    expect(adapter.createSessionCount).toBe(0);
  });

  test("runIpcAcceptance fails closed before running either core when CPU2 program load fails", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-ipc-load-failure-"));
    const cpu1OutPath = path.join(tempDir, "cpu1.out");
    const cpu2OutPath = path.join(tempDir, "cpu2.out");
    const cpu1MapPath = path.join(tempDir, "cpu1.map");
    const cpu2MapPath = path.join(tempDir, "cpu2.map");
    await writeFile(cpu1OutPath, "cpu1-image");
    await writeFile(cpu2OutPath, "cpu2-image");
    await writeFile(cpu1MapPath, "MEMORY CONFIGURATION\n  RAMLS0  00008000 00000800 00000010 000007f0 RWIX\n");
    await writeFile(cpu2MapPath, "MEMORY CONFIGURATION\n  RAMGS4  00018000 00002000 00000871 0000178f RWIX\n");
    const adapter = new Cpu2LoadFailureAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "ipc-load-failure", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
    adapter.events.length = 0;

    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu1OutPath,
      cpu2OutPath,
      cpu1MapPath,
      cpu2MapPath,
      resetType: "cpu",
      runSequence: { runCpu1First: true, runCpu2: true },
      ipcReadyExpressions: [{ coreId: 0, expression: "ipc.ready", expected: 1 }],
      timeoutMs: 20,
      intervalMs: 1
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      error: expect.objectContaining({
        code: "BatchOperationFailed",
        details: expect.objectContaining({
          workflowStage: "program-load",
          effectiveStartup: expect.objectContaining({
            resetType: "cpu",
            timeoutMs: 20,
            intervalMs: 1
          }),
          failed: [expect.objectContaining({ coreId: 2, success: false })]
        })
      })
    }));
    expect(adapter.events).toEqual([
      "halt:0",
      "halt:2",
      "reset:0:cpu",
      "reset:2:cpu",
      "load:0:cpu1.out",
      "load:2:cpu2.out"
    ]);
    expect(adapter.events).not.toContain("run:0");
    expect(adapter.events).not.toContain("run:2");
  });

  test("IPC workflow rejects conflicting presets and unbounded polling before target access", async () => {
    const adapter = new MockDebugAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const common = {
      sessionId: "not-opened",
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu1OutPath: "cpu1.out",
      cpu2OutPath: "cpu2.out",
      cpu1MapPath: "cpu1.map",
      cpu2MapPath: "cpu2.map"
    };
    const presetConflict = await handlers.runIpcAcceptance({
      ...common,
      startupPreset: "hybrid30k-dk9-owner-first",
      runSequence: { runCpu1First: true, runCpu2: true, settleMs: 33 },
      timeoutMs: 1000
    });
    expect(presetConflict).toEqual(expect.objectContaining({
      success: false,
      error: expect.objectContaining({ code: "EvidenceLimitExceeded", details: expect.objectContaining({ field: "runSequence" }) })
    }));
    const unbounded = await handlers.runIpcAcceptance({ ...common, timeoutMs: 10001, intervalMs: 1 });
    expect(unbounded).toEqual(expect.objectContaining({
      success: false,
      error: expect.objectContaining({ code: "EvidenceLimitExceeded", details: expect.objectContaining({ maxPollIterations: 10000 }) })
    }));
  });

  test.each(["initialHalt", "reset", "postLoadHalt"] as const)("runIpcAcceptance fails closed when %s has a per-core failure", async stage => {
    const tempDir = await mkdtemp(path.join(tmpdir(), `c2000-mcp-ipc-${stage}-failure-`));
    const cpu1OutPath = path.join(tempDir, "cpu1.out");
    const cpu2OutPath = path.join(tempDir, "cpu2.out");
    const cpu1MapPath = path.join(tempDir, "cpu1.map");
    const cpu2MapPath = path.join(tempDir, "cpu2.map");
    await writeFile(cpu1OutPath, "cpu1-image");
    await writeFile(cpu2OutPath, "cpu2-image");
    await writeFile(cpu1MapPath, "MEMORY CONFIGURATION\n  RAMLS0  00008000 00000800 00000010 000007f0 RWIX\n");
    await writeFile(cpu2MapPath, "MEMORY CONFIGURATION\n  RAMGS4  00018000 00002000 00000871 0000178f RWIX\n");
    const adapter = new CriticalBatchFailureAdapter(stage);
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: `ipc-${stage}-failure`, coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
    adapter.events.length = 0;

    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu1OutPath,
      cpu2OutPath,
      cpu1MapPath,
      cpu2MapPath,
      resetType: "cpu",
      runSequence: { runCpu1First: true, runCpu2: true },
      ipcReadyExpressions: [{ coreId: 0, expression: "ipc.ready", expected: 1 }],
      timeoutMs: 20,
      intervalMs: 1
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      error: expect.objectContaining({
        code: "BatchOperationFailed",
        details: expect.objectContaining({
          failed: [expect.objectContaining({ coreId: 2, success: false })]
        })
      })
    }));
    expect(adapter.events).not.toContain("run:0");
    expect(adapter.events).not.toContain("run:2");
  });

  test("runReloadAndDiagnose rejects a single core duplicated as CPU1 and CPU2 before target access", async () => {
    const adapter = new WorkflowRecordingAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const result = await handlers.runReloadAndDiagnose({
      sessionId: "not-opened",
      cpu1CoreId: 0,
      cpu2CoreId: 0,
      cpu1OutPath: "cpu1.out",
      cpu2OutPath: "cpu1.out"
    });
    expect(result).toMatchObject({ success: false, error: { message: expect.stringContaining("c2000_loadProgram") } });
    expect(adapter.events).toEqual([]);
  });

  test("runReloadAndDiagnose fails closed when reset has a per-core failure", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-reload-reset-failure-"));
    const cpu1OutPath = path.join(tempDir, "cpu1.out");
    const cpu2OutPath = path.join(tempDir, "cpu2.out");
    await writeFile(cpu1OutPath, "cpu1-image");
    await writeFile(cpu2OutPath, "cpu2-image");
    const adapter = new CriticalBatchFailureAdapter("reset");
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "reload-reset-failure", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
    adapter.events.length = 0;

    const result = await handlers.runReloadAndDiagnose({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu1OutPath,
      cpu2OutPath,
      resetType: "cpu",
      runCpu1: true,
      runCpu2: false
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      error: expect.objectContaining({
        code: "BatchOperationFailed",
        details: expect.objectContaining({
          failed: [expect.objectContaining({ coreId: 2, success: false })]
        })
      })
    }));
    expect(adapter.events).not.toContain("load:0:cpu1.out");
    expect(adapter.events).not.toContain("load:2:cpu2.out");
  });

  test("runIpcAcceptance rejects output/map configuration mismatch before touching either core", async () => {
    const adapter = new WorkflowRecordingAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "artifact-mismatch", coreMap });
    adapter.events.length = 0;

    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu1OutPath: "C:/f28p65x/ipc_ex1_c28x1/CPU1_RAM/ipc_ex1_c28x1.out",
      cpu2OutPath: "C:/f28p65x/ipc_ex1_c28x2/CPU2_RAM/ipc_ex1_c28x2.out",
      cpu1MapPath: "C:/f28p65x/ipc_ex1_c28x1/CPU1_FLASH/ipc_ex1_c28x1.map",
      cpu2MapPath: "C:/f28p65x/ipc_ex1_c28x2/CPU2_RAM/ipc_ex1_c28x2.map",
      runSequence: { runCpu1First: true, runCpu2: true },
      ipcReadyExpressions: [{ coreId: 0, expression: "ipc.ready", expected: 1 }],
      timeoutMs: 20
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      error: expect.objectContaining({
        code: "ArtifactPairInvalid",
        details: expect.objectContaining({ issues: expect.arrayContaining([expect.stringContaining("configuration mismatch")]) })
      })
    }));
    expect(adapter.events).toEqual([]);
  });

  test("runIpcAcceptance rejects an IPC expression missing from a real map symbol table", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-ipc-symbol-preflight-"));
    const cpu1OutPath = path.join(tempDir, "cpu1.out");
    const cpu2OutPath = path.join(tempDir, "cpu2.out");
    const cpu1MapPath = path.join(tempDir, "cpu1.map");
    const cpu2MapPath = path.join(tempDir, "cpu2.map");
    await writeFile(cpu1OutPath, "cpu1-image");
    await writeFile(cpu2OutPath, "cpu2-image");
    await writeFile(cpu1MapPath, [
      "GLOBAL SYMBOLS: SORTED ALPHABETICALLY BY Name",
      "0     00002000  g_present"
    ].join("\n"));
    await writeFile(cpu2MapPath, [
      "GLOBAL SYMBOLS: SORTED ALPHABETICALLY BY Name",
      "0     00012000  g_cpu2_present"
    ].join("\n"));
    const adapter = new WorkflowRecordingAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry(), undefined, { defaultWorkspacePath: tempDir });
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "ipc-symbol-preflight", coreMap });

    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu1OutPath,
      cpu2OutPath,
      cpu1MapPath,
      cpu2MapPath,
      ipcReadyExpressions: [{ coreId: 0, expression: "g_missing.ipcReady", expected: 1 }],
      runSequence: { runMode: "debugger_runs_both" },
      timeoutMs: 20
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      error: expect.objectContaining({
        code: "ArtifactPairInvalid",
        details: expect.objectContaining({
          artifactSemantics: expect.objectContaining({
            results: expect.arrayContaining([
              expect.objectContaining({ coreId: 0, missingSymbols: ["g_missing"] })
            ])
          })
        })
      })
    }));
    expect(adapter.events).toEqual([]);
  });

  test("runIpcAcceptance rejects contradictory load/run modes before touching the target", async () => {
    const adapter = new WorkflowRecordingAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "ipc-startup-contract", coreMap });
    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu1OutPath: "C:/f28p65x/cpu1.out",
      cpu2OutPath: "C:/f28p65x/cpu2.out",
      cpu1MapPath: "C:/f28p65x/cpu1.map",
      cpu2MapPath: "C:/f28p65x/cpu2.map",
      loadSequence: { mode: "cpu1-run-before-cpu2", cpu1SettleMs: 0 },
      runSequence: { runMode: "cpu2_pre_running" },
      timeoutMs: 20
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      error: expect.objectContaining({ code: "StartupContractInvalid" })
    }));
    expect(adapter.events).toEqual([]);
  });

  test("runIpcAcceptance rejects a legacy firmware-release flag with CPU1 pre-run", async () => {
    const adapter = new WorkflowRecordingAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "ipc-legacy-release-contract", coreMap });
    const result = await handlers.runIpcAcceptance({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu1OutPath: "C:/f28p65x/cpu1.out",
      cpu2OutPath: "C:/f28p65x/cpu2.out",
      cpu1MapPath: "C:/f28p65x/cpu1.map",
      cpu2MapPath: "C:/f28p65x/cpu2.map",
      loadSequence: { mode: "cpu1-run-before-cpu2", cpu1SettleMs: 0 },
      runSequence: { runCpu1First: true, runCpu2: false, releaseCpu2BeforeCpu1: true },
      timeoutMs: 20
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      error: expect.objectContaining({ code: "StartupContractInvalid" })
    }));
    expect(adapter.events).toEqual([]);
  });

  test("one-call Flash power plan fails before target access without daemon authority", async () => {
    const result = await createHandlers().launchAndRunIpcAcceptance({
      startupPreset: "f28p65x-paired-flash", programPreparation: "load",
      cpu1CoreId: 0, cpu2CoreId: 2, cpu1OutPath: "cpu1.out", cpu2OutPath: "cpu2.out", timeoutMs: 5000,
      afterFlashPowerCycle: { flashChecks: [
        { coreId: 0, programUri: "cpu1.out", manifestUri: "cpu1.json" },
        { coreId: 2, programUri: "cpu2.out", manifestUri: "cpu2.json" }
      ] }
    });
    expect(result).toMatchObject({ success: false, error: { code: "PowerCycleRequiresDaemon",
      details: { targetAccessAttempted: false, powerActionAttempted: false } } });
  });

  test("launchAndRunIpcAcceptance can run CPU1 initialization before loading a CPU2 RAM image", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-launch-ipc-workflow-"));
    const cpu1OutPath = path.join(tempDir, "cpu1.out");
    const cpu2OutPath = path.join(tempDir, "cpu2.out");
    const cpu1MapPath = path.join(tempDir, "cpu1.map");
    const cpu2MapPath = path.join(tempDir, "cpu2.map");
    await writeFile(cpu1OutPath, "cpu1-image");
    await writeFile(cpu2OutPath, "cpu2-image");
    await writeFile(cpu1MapPath, "MEMORY CONFIGURATION\n  RAMLS0                00008000   00000800  00000010  000007f0  RWIX\n");
    await writeFile(cpu2MapPath, [
      "MEMORY CONFIGURATION",
      "  RAMGS4                00018000   00002000  00000871  0000178f  RWIX",
      "SECTION ALLOCATION MAP",
      ".text      0    00018000    000007bc"
    ].join("\n"));
    const adapter = new WorkflowRecordingAdapter({
      expressionValues: hybrid30kReadyExpressionValues
    });
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);

    const input = {
      sessionName: "single-approval-ipc",
      ccxmlPath: "/tmp/f28p65x.ccxml",
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu1OutPath,
      cpu2OutPath,
      cpu1MapPath,
      cpu2MapPath,
      sessionMode: "interactive" as const,
      resetType: "cpu" as const,
      loadSequence: { mode: "cpu1-run-before-cpu2" as const, cpu1SettleMs: 0 },
      runSequence: { runCpu1First: true, runCpu2: true },
      ipcReadyExpressions: [{ coreId: 0, expression: "g_stCoreCommCpu1Watch.uiCpu2Ready", expected: 1 }],
      timeoutMs: 20,
      intervalMs: 1
    };
    const result = await handlers.launchAndRunIpcAcceptance(input);

    expect(adapter.events).toEqual([
      "connect:0",
      "connect:2",
      "halt:0",
      "halt:2",
      "reset:0:cpu",
      "reset:2:cpu",
      "load:0:cpu1.out",
      "run:0",
      "load:2:cpu2.out",
      "halt:0",
      "halt:2",
      "run:0",
      "run:2"
    ]);
    expect(result).toEqual(expect.objectContaining({
      success: true,
      workflow: "c2000_launchAndRunIpcAcceptance",
      orchestration: "server-internal",
      mcpToolCalls: [],
      performedSteps: expect.arrayContaining([
        "loadCpu1Program",
        "runCpu1BeforeCpu2Load",
        "loadCpu2Program"
      ]),
      autoCloseOnComplete: false,
      sessionId: expect.any(String),
      launch: expect.objectContaining({
        sessionName: "single-approval-ipc",
        ccxmlPath: "/tmp/f28p65x.ccxml",
        connectedCoreIds: [0, 2]
      }),
      ipcReady: expect.objectContaining({ matched: true })
    }));
    await expect(manager.listCores(result.sessionId)).resolves.toHaveLength(2);

    const autoCloseResult = await handlers.launchAndRunIpcAcceptance({
      ...input,
      sessionName: "single-approval-ipc-auto-close",
      autoCloseOnComplete: true,
      autoCloseIdleTimeoutMs: 1000
    });
    expect(autoCloseResult).toEqual(expect.objectContaining({
      success: true,
      autoCloseOnComplete: true,
      autoClose: expect.objectContaining({ armed: true, idleTimeoutMs: 1000 }),
      sessionId: expect.any(String)
    }));
    await expect(manager.listCores(autoCloseResult.sessionId)).resolves.toHaveLength(2);
  });

  test("runBootHandoffDiagnosis returns explicit diagnosis evidence without client-side tool chaining", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-boot-workflow-"));
    const cpu2MapPath = path.join(tempDir, "cpu2.map");
    await writeFile(cpu2MapPath, [
      "MEMORY CONFIGURATION",
      "  RAMGS4                00018000   00002000  00000871  0000178f  RWIX",
      "SECTION ALLOCATION MAP",
      ".text      0    00018000    000007bc"
    ].join("\n"));
    const handlers = createHandlers(new MockDebugAdapter({
      expressionValues: {
        ...hybrid30kReadyExpressionValues,
        "g_stCoreCommCpu1Watch.uiCpu2Ready": { value: "0" }
      }
    }));
    const created = await handlers.createDebugSession({ sessionName: "boot-handoff-workflow", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });

    const result = await handlers.runBootHandoffDiagnosis({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu2MapPath,
      expectedPostLoadHalt: true
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      workflow: "c2000_runBootHandoffDiagnosis",
      orchestration: "server-internal",
      mcpToolCalls: [],
      diagnosisCode: "BOOT_HANDOFF_NOT_READY",
      severity: "warning",
      postLoadHaltSemantics: expect.objectContaining({ expected: true, bootHandoffNotReadyIsExpected: true, normalAcceptanceRunExecuted: false }),
      evidence: expect.objectContaining({
        explicitCores: { cpu1CoreId: 0, cpu2CoreId: 2 }
      }),
      recommendedActions: expect.arrayContaining([expect.stringContaining("IPC")]),
      cpu1: expect.objectContaining({ coreId: 0 }),
      cpu2: expect.objectContaining({ coreId: 2 }),
      ramOwnership: expect.objectContaining({
        ownershipActions: [expect.objectContaining({ targetCoreId: 2, memoryRegion: "RAMGS4" })]
      })
    }));
  });

  test("runReloadAndDiagnose reloads both cores then performs wait and boot diagnosis", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-reload-workflow-"));
    const cpu1OutPath = path.join(tempDir, "cpu1.out");
    const cpu2OutPath = path.join(tempDir, "cpu2.out");
    await writeFile(cpu1OutPath, "cpu1-image");
    await writeFile(cpu2OutPath, "cpu2-image");
    const adapter = new WorkflowRecordingAdapter({
      expressionValues: hybrid30kReadyExpressionValues
    });
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "reload-diagnose-workflow", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
    adapter.events.length = 0;

    const result = await handlers.runReloadAndDiagnose({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu1OutPath,
      cpu2OutPath,
      ramOwnershipPolicy: "skip",
      resetType: "cpu",
      runCpu1: true,
      runCpu2: false,
      waitExpressions: [
        { coreId: 0, expression: "g_stCoreCommCpu1Watch.uiCpu2Ready", expected: 1 },
        { coreId: 2, expression: "g_stCoreCommCpu2Watch.emStage", expected: 5 }
      ],
      timeoutMs: 20,
      intervalMs: 1
    });

    expect(adapter.events).toEqual([
      "halt:0",
      "halt:2",
      "reset:0:cpu",
      "reset:2:cpu",
      "load:0:cpu1.out",
      "load:2:cpu2.out",
      "halt:0",
      "halt:2",
      "run:0"
    ]);
    expect(result).toEqual(expect.objectContaining({
      success: true,
      workflow: "c2000_runReloadAndDiagnose",
      wait: expect.objectContaining({ matched: true }),
      diagnosis: expect.objectContaining({ diagnosisCode: "BOOT_HANDOFF_READY" }),
      snapshot: expect.objectContaining({
        cores: expect.arrayContaining([
          expect.objectContaining({ coreId: 0 }),
          expect.objectContaining({ coreId: 2 })
        ])
      })
    }));
  });

  test("runReloadAndDiagnose can reset after Flash programming and boot CPU1 before CPU2", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-post-load-boot-"));
    const cpu1OutPath = path.join(tempDir, "cpu1.out");
    const cpu2OutPath = path.join(tempDir, "cpu2.out");
    await writeFile(cpu1OutPath, "cpu1-image");
    await writeFile(cpu2OutPath, "cpu2-image");
    const adapter = new WorkflowRecordingAdapter({
      expressionValues: hybrid30kReadyExpressionValues
    });
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "post-load-boot", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
    adapter.events.length = 0;

    const result = await handlers.runReloadAndDiagnose({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu1OutPath,
      cpu2OutPath,
      ramOwnershipPolicy: "skip",
      resetType: "cpu",
      runCpu1: false,
      runCpu2: false,
      postLoadBoot: {
        resetType: "system",
        runCpu1: true,
        cpu1SettleMs: 0,
        runCpu2: true
      }
    });

    expect(adapter.events).toEqual([
      "halt:0",
      "halt:2",
      "reset:0:cpu",
      "reset:2:cpu",
      "load:0:cpu1.out",
      "load:2:cpu2.out",
      "halt:0",
      "halt:2",
      "reset:0:system",
      "reset:2:system",
      "halt:0",
      "halt:2",
      "run:0",
      "run:2"
    ]);
    expect(result).toEqual(expect.objectContaining({
      success: true,
      performedSteps: expect.arrayContaining([
        "resetCoresAfterLoad",
        "haltCoresAfterPostLoadReset",
        "runCpu1",
        "runCpu2"
      ]),
      postLoadBoot: {
        controlled: true,
        resetType: "system",
        runCpu1: true,
        runCpu2: true,
        cpu1SettleMs: 0,
        pcWritten: false
      },
      postLoadReset: expect.objectContaining({ results: expect.any(Array) }),
      postLoadResetHalt: expect.objectContaining({ results: expect.any(Array) })
    }));
  });

  test("runReloadAndDiagnose releases CPU2 around a post-load CPU1 boot", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-post-load-release-"));
    const cpu1OutPath = path.join(tempDir, "cpu1.out");
    const cpu2OutPath = path.join(tempDir, "cpu2.out");
    const cpu1MapPath = path.join(tempDir, "cpu1.map");
    const cpu2MapPath = path.join(tempDir, "cpu2.map");
    await writeFile(cpu1OutPath, "cpu1-image");
    await writeFile(cpu2OutPath, "cpu2-image");
    await writeFile(cpu1MapPath, "MEMORY CONFIGURATION\n  RAMLS0  00008000 00000800 00000010 000007f0 RWIX\nSECTION ALLOCATION MAP\n.text      0    00008000    00000100\n");
    await writeFile(cpu2MapPath, "MEMORY CONFIGURATION\n  RAMGS4  00018000 00002000 00000871 0000178f RWIX\n");
    const adapter = new WorkflowRecordingAdapter({ expressionValues: hybrid30kReadyExpressionValues });
    adapter.applicationEntryAddress = "0x00080000";
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const created = await handlers.createDebugSession({ sessionName: "post-load-release", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
    adapter.events.length = 0;

    const result = await handlers.runReloadAndDiagnose({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      cpu1OutPath,
      cpu2OutPath,
      cpu1MapPath,
      cpu2MapPath,
      ramOwnershipPolicy: "skip",
      resetType: "cpu",
      cpu1EntryAddress: "0x00080000",
      runCpu1: false,
      runCpu2: false,
      postLoadBoot: {
        resetType: "restart",
        runCpu1: true,
        cpu1SettleMs: 0,
        runCpu2: false,
        releaseCpu2BeforeCpu1: true
      }
    });

    expect(adapter.events).toEqual([
      "halt:0",
      "halt:2",
      "load:0:cpu1.out",
      "load:2:cpu2.out",
      "prepare-firmware-handoff:2",
      "halt:0",
      "disconnect:2",
      "reset:0:restart",
      "run:0",
      "connect:2"
    ]);
    expect(result).toEqual(expect.objectContaining({
      success: true,
      performedSteps: expect.arrayContaining(["disconnectCpu2BeforeCpu1", "reconnectCpu2AfterCpu1"]),
      postLoadBoot: expect.objectContaining({ releaseCpu2BeforeCpu1: true }),
      cpu2Release: expect.objectContaining({ mode: "disconnect-before-cpu1", reconnected: expect.objectContaining({ connected: true }) })
    }));
  });

  test("runFullDebugBundle writes summary and structured evidence files", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-full-bundle-"));
    const outputDir = path.join(tempDir, "bundle");
    const cpu1OutPath = path.join(tempDir, "cpu1.out");
    const cpu2OutPath = path.join(tempDir, "cpu2.out");
    const cpu2MapPath = path.join(tempDir, "cpu2.map");
    await writeFile(cpu1OutPath, "cpu1-image");
    await writeFile(cpu2OutPath, "cpu2-image");
    await writeFile(cpu2MapPath, [
      "MEMORY CONFIGURATION",
      "  RAMGS4                00018000   00002000  00000871  0000178f  RWIX"
    ].join("\n"));
    const handlers = createHandlers(new OwnershipMismatchAdapter({
      expressionValues: hybrid30kReadyExpressionValues
    }));
    const created = await handlers.createDebugSession({ sessionName: "full-debug-bundle", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
    await handlers.loadPrograms(loadProgramsSchema.parse({
      sessionId: created.sessionId,
      programs: [
        { coreId: 0, programUri: cpu1OutPath },
        { coreId: 2, programUri: cpu2OutPath, mapUri: cpu2MapPath }
      ]
    }));

    const result = await handlers.runFullDebugBundle({
      sessionId: created.sessionId,
      device: "F28P65x",
      cpu1CoreId: 0,
      cpu2CoreId: 2,
      coreIds: [0, 2],
      cpu1OutPath,
      cpu2OutPath,
      maps: [{ coreId: 2, coreName: "C28xx_CPU2", mapPath: cpu2MapPath }],
      expressions: [
        { coreId: 0, expressions: ["g_stCoreCommCpu1Watch.uiCpu2Ready"] },
        { coreId: 2, expressions: ["g_stCoreCommCpu2Watch.emStage"] }
      ],
      verifyRuntimeRamOwnership: true,
      outputDir
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      workflow: "c2000_runFullDebugBundle",
      bundle: expect.objectContaining({
        outputDir,
        files: expect.arrayContaining([
          path.join(outputDir, "summary.md"),
          path.join(outputDir, "snapshot.json"),
          path.join(outputDir, "boot-handoff.json")
        ])
      }),
      snapshot: expect.objectContaining({
        cores: expect.arrayContaining([
          expect.objectContaining({ coreId: 0 }),
          expect.objectContaining({ coreId: 2 })
        ])
      }),
      expressions: expect.arrayContaining([
        expect.objectContaining({
          coreId: 0,
          results: [expect.objectContaining({ expression: "g_stCoreCommCpu1Watch.uiCpu2Ready" })]
        })
      ]),
      bootHandoff: expect.objectContaining({
        diagnosisCode: "BOOT_HANDOFF_NOT_READY",
        verdict: expect.objectContaining({ runtimeRamOwnershipReady: false, ready: false })
      }),
      runtimeRamOwnership: expect.objectContaining({ requested: true, matched: false })
    }));
  });

  test("getAcceptanceReadiness returns blockers without touching debug sessions", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-readiness-"));
    const ccxmlPath = path.join(tempDir, "f28p65x.ccxml");
    const cpu1Program = path.join(tempDir, "cpu1.out");
    const cpu2Program = path.join(tempDir, "cpu2.out");
    await writeFile(ccxmlPath, "<configurations />");
    await writeFile(cpu1Program, "cpu1");
    await writeFile(cpu2Program, "cpu2");
    const adapter = new CountingAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager, {
      runHardwarePreflight: async (options = {}) => ({
        xdsdfuPath: `${options.ccsInstallPath}/ccs_base/common/uscif/xds110/xdsdfu`,
        xdsdfu: {
          ok: true,
          stdout: "xdsdfu output",
          stderr: "",
          devices: [
            { serialNumber: "CL650001", mode: "Runtime", configuration: "Standard", version: "3.0.0.43", name: "XDS110" }
          ]
        },
        debugProcesses: ["93717 ./DSLite"],
        debugProcessDetails: [{ pid: 93717, ppid: 93710, elapsed: "18:57:01", command: "./DSLite", kind: "DSLite", rawLine: "93717 ./DSLite" }]
      }),
      discoverAcceptancePrograms: async (options = {}) => ({
        searchRoots: options.searchRoots ?? [],
        cpu1: {
          selected: options.cpu1Program ?? cpu1Program,
          source: options.cpu1Program ? "env" : "discovered",
          candidates: [options.cpu1Program ?? cpu1Program]
        },
        cpu2: {
          selected: options.cpu2Program ?? cpu2Program,
          source: options.cpu2Program ? "env" : "discovered",
          candidates: [options.cpu2Program ?? cpu2Program]
        }
      })
    });

    const result = await handlers.getAcceptanceReadiness({
      ccsInstallPath: "/Applications/ti/ccs2100/ccs",
      ccxmlPath,
      searchRoots: [tempDir]
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      readyForHardwareAcceptance: false,
      blockers: ["Existing debug-related process(es) may own the XDS probe: 93717 DSLite: ./DSLite"],
      checks: expect.objectContaining({
        ccxml: expect.objectContaining({ ok: true, path: ccxmlPath }),
        cpu1Program: expect.objectContaining({ ok: true, path: cpu1Program }),
        cpu2Program: expect.objectContaining({ ok: true, path: cpu2Program }),
        xds110: expect.objectContaining({ ok: true }),
        debugProcessOwnership: expect.objectContaining({
          ok: false,
          owners: "93717 DSLite: ./DSLite",
          details: [{ pid: 93717, ppid: 93710, elapsed: "18:57:01", command: "./DSLite", kind: "DSLite", rawLine: "93717 ./DSLite" }]
        })
      }),
      programDiscovery: expect.objectContaining({
        cpu1: expect.objectContaining({ selected: cpu1Program }),
        cpu2: expect.objectContaining({ selected: cpu2Program })
      }),
      preflight: expect.objectContaining({
        debugProcessDetails: [{ pid: 93717, ppid: 93710, elapsed: "18:57:01", command: "./DSLite", kind: "DSLite", rawLine: "93717 ./DSLite" }]
      }),
      debugBoundary: expect.objectContaining({
        officialTiMcpDebugControlsUsed: false,
        activeTargetAllowed: false,
        uiFocusRequired: false
      }),
      uiIndependenceEvidence: {
        success: true,
        evidence: "c2000_debug_boundary_ui_independence",
        debugControlPath: "c2000-multicore-mcp -> CCS Scripting DebugServer -> DebugSession(coreId)",
        officialTiMcpDebugControlsUsed: false,
        activeTargetAllowed: false,
        uiFocusRequired: false,
        selectedCpuRequired: false,
        requiredPerCoreInputs: ["sessionId", "coreId"],
        coreIdConvention: {
          "0": "C28xx_CPU1",
          "2": "C28xx_CPU2"
        },
        fallbackPolicy: "Debug control must not fall back to TI official MCP active-target tools."
      },
      acceptanceEvidence: expect.objectContaining({
        success: true,
        evidence: "c2000_multicore_acceptance_evidence_plan",
        hostReadinessTool: "c2000_getAcceptanceReadiness",
        hardwareAcceptanceTool: "c2000_verifyRunPauseIsolation",
        requirements: expect.arrayContaining([
          expect.objectContaining({ id: "continue_cpu1_only", proofLabel: "c2000_continue(cpu1)" }),
          expect.objectContaining({ id: "continue_cpu2_only", proofLabel: "c2000_continue(cpu2)" }),
          expect.objectContaining({ id: "pause_cpu1_only", proofLabel: "c2000_pause(cpu1)" }),
          expect.objectContaining({ id: "pause_cpu2_only", proofLabel: "c2000_pause(cpu2)" }),
          expect.objectContaining({ id: "multicore_snapshot", proofTool: "c2000_getMulticoreSnapshot" }),
          expect.objectContaining({ id: "no_ccs_ui_focus", evidenceField: "uiIndependenceEvidence" })
        ])
      }),
      nextCommand: expect.stringContaining("npm run acceptance:ccs:mcp")
    }));
    expect(result.nextCommand).toContain(`C2000_CPU1_OUT='${cpu1Program}'`);
    expect(result.nextCommand).toContain(`C2000_CPU2_OUT='${cpu2Program}'`);
    expect(adapter.createSessionCount).toBe(0);
  });

  test("getAcceptanceReadiness reports the host-only failure stage", async () => {
    const handlers = createToolHandlers(new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry()), {
      discoverAcceptancePrograms: async () => {
        throw new Error("program discovery failed");
      }
    });

    await expect(handlers.getAcceptanceReadiness({})).resolves.toEqual(expect.objectContaining({
      success: false,
      error: expect.objectContaining({
        code: "UnknownError",
        details: expect.objectContaining({ stage: "program-discovery", targetAccessAttempted: false })
      })
    }));
  });

  test.each([false, true])("getAcceptanceReadiness reports ready with editor open=%s", async editorOpen => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-readiness-ready-"));
    const ccxmlPath = path.join(tempDir, "f28p65x.ccxml");
    const cpu1Program = path.join(tempDir, "cpu1.out");
    const cpu2Program = path.join(tempDir, "cpu2.out");
    await writeFile(ccxmlPath, "<configurations />");
    await writeFile(cpu1Program, "cpu1");
    await writeFile(cpu2Program, "cpu2");
    const handlers = createToolHandlers(new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry()), {
      runHardwarePreflight: async () => ({
        xdsdfuPath: "/Applications/ti/ccs2100/ccs/ccs_base/common/uscif/xds110/xdsdfu",
        xdsdfu: {
          ok: true,
          devices: [{ serialNumber: "CL650001", mode: "Runtime", configuration: "Standard", version: "3.0.0.43", name: "XDS110" }]
        },
        debugProcesses: editorOpen ? ["123 /ti/ccstudio"] : [],
        debugProcessDetails: editorOpen ? [{ pid: 123, kind: "ccstudio", command: "/ti/ccstudio", rawLine: "123 /ti/ccstudio" }] : []
      }),
      discoverAcceptancePrograms: async () => ({
        searchRoots: [tempDir],
        cpu1: { selected: cpu1Program, source: "discovered", candidates: [cpu1Program] },
        cpu2: { selected: cpu2Program, source: "discovered", candidates: [cpu2Program] }
      })
    });

    const result = await handlers.getAcceptanceReadiness({ ccxmlPath, searchRoots: [tempDir] });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      readyForHardwareAcceptance: true,
      blockers: [],
      checks: expect.objectContaining({
        ccxml: expect.objectContaining({ ok: true }),
        cpu1Program: expect.objectContaining({ ok: true }),
        cpu2Program: expect.objectContaining({ ok: true }),
        xds110: expect.objectContaining({ ok: true }),
        debugProcessOwnership: expect.objectContaining({ ok: true })
      })
    }));
  });

  test("getAcceptanceReadiness blocks daemon hardware acceptance until a board route is ready", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-readiness-daemon-route-"));
    const ccxmlPath = path.join(tempDir, "f28p65x.ccxml");
    const otherCcxmlPath = path.join(tempDir, "other.ccxml");
    const cpu1Program = path.join(tempDir, "cpu1.out");
    const cpu2Program = path.join(tempDir, "cpu2.out");
    await writeFile(ccxmlPath, '<property id="USCIF.ECOM_SERIAL" Value="CL650001" />');
    await writeFile(otherCcxmlPath, '<property id="USCIF.ECOM_SERIAL" Value="CL650002" />');
    await writeFile(cpu1Program, "cpu1");
    await writeFile(cpu2Program, "cpu2");
    const sharedDeps = {
      runHardwarePreflight: async () => ({
        xdsdfuPath: "/Applications/ti/ccs2100/ccs/ccs_base/common/uscif/xds110/xdsdfu",
        xdsdfu: {
          ok: true,
          devices: [{ serialNumber: "CL650001", mode: "Runtime", configuration: "Standard", version: "3.0.0.43", name: "XDS110" }]
        },
        debugProcesses: [],
        debugProcessDetails: []
      }),
      discoverAcceptancePrograms: async () => ({
        searchRoots: [tempDir],
        cpu1: { selected: cpu1Program, source: "discovered" as const, candidates: [cpu1Program] },
        cpu2: { selected: cpu2Program, source: "discovered" as const, candidates: [cpu2Program] }
      }),
      getDaemonHealth: async () => ({
        workers: { total: 1, healthy: 1, unhealthy: 0 },
        boardConcurrency: { limit: 1, active: 0, available: 1 }
      })
    };
    const manager = new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry());
    const withoutBoard = createToolHandlers(manager, {
      ...sharedDeps,
      listBoards: async () => ({ boards: [] })
    });

    const blocked = await withoutBoard.getAcceptanceReadiness({ ccxmlPath, searchRoots: [tempDir] });
    expect(blocked).toEqual(expect.objectContaining({
      readyForHardwareAcceptance: false,
      blockers: expect.arrayContaining([expect.stringContaining("c2000_registerBoard")]),
      checks: expect.objectContaining({
        daemonRoute: expect.objectContaining({
          applicable: true,
          ok: false,
          registeredBoardIds: [],
          nextTool: "c2000_registerBoard"
        })
      })
    }));

    const withDifferentProbe = createToolHandlers(manager, {
      ...sharedDeps,
      listBoards: async () => ({
        boards: [{
          boardId: "board-b",
          probeSerial: "CL659999",
          ccxmlPath: otherCcxmlPath,
          status: "READY",
          currentWorkerInstanceId: "worker-b"
        }]
      })
    });
    const mismatched = await withDifferentProbe.getAcceptanceReadiness({ ccxmlPath, searchRoots: [tempDir] });
    expect(mismatched).toEqual(expect.objectContaining({
      readyForHardwareAcceptance: false,
      checks: expect.objectContaining({
        daemonRoute: expect.objectContaining({
          ok: false,
          enumeratedProbeSerials: ["CL650001"],
          registeredBoardIds: ["board-b"],
          selectedBoards: []
        })
      })
    }));

    const withLeasedBoard = createToolHandlers(manager, {
      ...sharedDeps,
      listBoards: async () => ({
        boards: [{
          boardId: "board-a",
          probeSerial: "CL650001",
          ccxmlPath,
          status: "READY",
          currentLeaseId: "lease-running",
          currentWorkerInstanceId: "worker-a"
        }]
      })
    });
    const leased = await withLeasedBoard.getAcceptanceReadiness({ ccxmlPath, searchRoots: [tempDir] });
    expect(leased).toEqual(expect.objectContaining({
      readyForHardwareAcceptance: false,
      checks: expect.objectContaining({
        daemonRoute: expect.objectContaining({
          ok: false,
          selectedBoards: [
            expect.objectContaining({ boardId: "board-a", currentLeaseId: "lease-running" })
          ]
        })
      })
    }));

    const boardA = { boardId: "board-a", probeSerial: "CL650001", ccxmlPath, status: "READY", currentWorkerInstanceId: "worker-a" };
    const withReadyBoard = createToolHandlers(manager, { ...sharedDeps, listBoards: () => ({ boards: [boardA] }) });
    const ready = await withReadyBoard.getAcceptanceReadiness({ searchRoots: [tempDir] });
    expect(ready).toEqual(expect.objectContaining({
      readyForHardwareAcceptance: true,
      blockers: [],
      nextLaunchArguments: { boardId: "board-a", ccxmlPath },
      nextCommand: expect.stringContaining("C2000_BOARD_ID='board-a'"),
      checks: expect.objectContaining({
        daemonRoute: expect.objectContaining({
          applicable: true,
          ok: true,
          registeredBoardIds: ["board-a"]
        })
      })
    }));
    expect(ready.nextCommand).toContain("C2000_HARDWARE_TEST='1'");
    expect(ready.nextCommand).not.toContain("C2000_MCP_CCXML_PATH=");

    const boardB = { boardId: "board-b", device: "F28374S", probeSerial: "CL650002", ccxmlPath: otherCcxmlPath,
      status: "READY", currentWorkerInstanceId: "worker-b" };
    let boardBLease: string | undefined = "lease-b";
    const withBothBoards = createToolHandlers(manager, {
      ...sharedDeps,
      listBoards: () => ({ boards: [boardA, { ...boardB, currentLeaseId: boardBLease }] }),
      runHardwarePreflight: async () => {
        const preflight = await sharedDeps.runHardwarePreflight();
        preflight.xdsdfu.devices.push({ ...preflight.xdsdfu.devices[0]!, serialNumber: "CL650002" });
        return preflight;
      }
    });
    const ambiguous = await withBothBoards.getAcceptanceReadiness({ searchRoots: [tempDir] });
    expect(ambiguous.blockers).toContain("Multiple boards are registered; supply boardId to check readiness");
    expect(ambiguous.nextCommand).toBeUndefined();
    const busy = await withBothBoards.getAcceptanceReadiness({ boardId: "board-b", searchRoots: [tempDir] });
    expect(busy).toMatchObject({ readyForHardwareAcceptance: false, blockers: ["Board board-b already has a lease"],
      nextLaunchArguments: { boardId: "board-b", ccxmlPath: otherCcxmlPath } });
    boardBLease = undefined;
    const singleCore = await withBothBoards.getAcceptanceReadiness({ boardId: "board-b", searchRoots: [tempDir] });
    expect(singleCore).toMatchObject({ readyForHardwareAcceptance: true, acceptanceEvidence: { applicable: false },
      checks: { cpu2Program: { applicable: false } }, nextLaunchArguments: { coreMap: [{ coreId: 0 }] } });
    expect(singleCore.nextCommand).toBeUndefined();
    const wrongCcxml = await withBothBoards.getAcceptanceReadiness({ boardId: "board-a", ccxmlPath: otherCcxmlPath, searchRoots: [tempDir] });
    expect(wrongCcxml).toMatchObject({ readyForHardwareAcceptance: false,
      checks: { ccxml: { ok: false, reason: "Use the registered CCXML for board board-a" } } });
    expect(wrongCcxml.nextCommand).toBeUndefined();
    await writeFile(ccxmlPath, '<property id="USCIF.ECOM_SERIAL" Value="CL650002" />');
    const changedBinding = await withBothBoards.getAcceptanceReadiness({ boardId: "board-a", searchRoots: [tempDir] });
    expect(changedBinding).toMatchObject({ readyForHardwareAcceptance: false, checks: { ccxml: { ok: false,
      reason: "CCXML probe serial does not match the registered board" } } });
  });

  test("getAcceptanceReadiness waits for an existing probe owner to release", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-readiness-wait-"));
    const ccxmlPath = path.join(tempDir, "f28p65x.ccxml");
    const cpu1Program = path.join(tempDir, "cpu1.out");
    const cpu2Program = path.join(tempDir, "cpu2.out");
    await writeFile(ccxmlPath, "<configurations />");
    await writeFile(cpu1Program, "cpu1");
    await writeFile(cpu2Program, "cpu2");
    let preflightCalls = 0;
    const handlers = createToolHandlers(new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry()), {
      runHardwarePreflight: async () => {
        preflightCalls++;
        const owned = preflightCalls === 1;
        return {
          xdsdfuPath: "/Applications/ti/ccs2100/ccs/ccs_base/common/uscif/xds110/xdsdfu",
          xdsdfu: {
            ok: true,
            devices: [{ serialNumber: "CL650001", mode: "Runtime", configuration: "Standard", version: "3.0.0.43", name: "XDS110" }]
          },
          debugProcesses: owned ? ["93717 ./DSLite"] : [],
          debugProcessDetails: owned
            ? [{ pid: 93717, ppid: 93710, elapsed: "00:00:01", command: "./DSLite", kind: "DSLite", rawLine: "93717 ./DSLite" }]
            : []
        };
      },
      discoverAcceptancePrograms: async () => ({
        searchRoots: [tempDir],
        cpu1: { selected: cpu1Program, source: "discovered", candidates: [cpu1Program] },
        cpu2: { selected: cpu2Program, source: "discovered", candidates: [cpu2Program] }
      })
    });

    const result = await handlers.getAcceptanceReadiness({
      ccxmlPath,
      searchRoots: [tempDir],
      waitForProbeMs: 50,
      probePollIntervalMs: 1
    });

    expect(preflightCalls).toBe(2);
    expect(result).toEqual(expect.objectContaining({
      readyForHardwareAcceptance: true,
      probeWait: expect.objectContaining({ requestedMs: 50, attempts: 2, released: true })
    }));
  });

  test("getAcceptanceReadiness allows explicit debug-process override with a warning", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-readiness-override-"));
    const ccxmlPath = path.join(tempDir, "f28p65x.ccxml");
    const cpu1Program = path.join(tempDir, "cpu1.out");
    const cpu2Program = path.join(tempDir, "cpu2.out");
    await writeFile(ccxmlPath, "<configurations />");
    await writeFile(cpu1Program, "cpu1");
    await writeFile(cpu2Program, "cpu2");
    const handlers = createToolHandlers(new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry()), {
      runHardwarePreflight: async () => ({
        xdsdfuPath: "/Applications/ti/ccs2100/ccs/ccs_base/common/uscif/xds110/xdsdfu",
        xdsdfu: {
          ok: true,
          devices: [{ serialNumber: "CL650001", mode: "Runtime", configuration: "Standard", version: "3.0.0.43", name: "XDS110" }]
        },
        debugProcesses: ["93717 93710 18:59:56 ./DSLite"],
        debugProcessDetails: [{ pid: 93717, ppid: 93710, elapsed: "18:59:56", command: "./DSLite", kind: "DSLite", rawLine: "93717 93710 18:59:56 ./DSLite" }]
      }),
      discoverAcceptancePrograms: async () => ({
        searchRoots: [tempDir],
        cpu1: { selected: cpu1Program, source: "discovered", candidates: [cpu1Program] },
        cpu2: { selected: cpu2Program, source: "discovered", candidates: [cpu2Program] }
      })
    });

    const result = await handlers.getAcceptanceReadiness({
      ccxmlPath,
      searchRoots: [tempDir],
      allowExistingDebugProcesses: true
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      readyForHardwareAcceptance: true,
      blockers: [],
      warnings: ["Existing debug-related process override accepted: 93717 DSLite: ./DSLite"],
      checks: expect.objectContaining({
        debugProcessOwnership: expect.objectContaining({
          ok: true,
          overrideAccepted: true,
          owners: "93717 DSLite: ./DSLite",
          details: [{ pid: 93717, ppid: 93710, elapsed: "18:59:56", command: "./DSLite", kind: "DSLite", rawLine: "93717 93710 18:59:56 ./DSLite" }]
        })
      }),
      nextCommand: expect.stringContaining("C2000_ALLOW_EXISTING_DEBUG_PROCESSES='1'")
    }));
  });

  test("returns structured JSON for create/connect/run/getTargetState", async () => {
    const handlers = createHandlers();

    const created = await handlers.createDebugSession({ sessionName: "flow", coreMap });
    expect(created).toEqual(expect.objectContaining({ success: true, sessionId: expect.any(String), timestamp: expect.any(String) }));

    await expect(handlers.connectTarget({ sessionId: created.sessionId, coreId: 0 })).resolves.toEqual(
      expect.objectContaining({ success: true, sessionId: created.sessionId, coreId: 0, coreName: "C28xx_CPU1" })
    );
    await handlers.runCore({ sessionId: created.sessionId, coreId: 0 });

    await expect(handlers.getTargetState({ sessionId: created.sessionId, coreId: 0 })).resolves.toEqual(
      expect.objectContaining({ success: true, sessionId: created.sessionId, coreId: 0, state: "Running" })
    );
  });

  test("runCores returns the actual halted state and fails batch acceptance", async () => {
    class HaltingRunAdapter extends MockDebugAdapter {
      override async run(session: AdapterSession, coreId: CoreId): Promise<void> {
        await super.run(session, coreId);
        await super.halt(session, coreId);
      }
    }

    const handlers = createHandlers(new HaltingRunAdapter());
    const created = await handlers.createDebugSession({ sessionName: "halted-run-batch", coreMap });
    await handlers.connectTarget({ sessionId: created.sessionId, coreId: 2 });

    const result = await handlers.runCores({ sessionId: created.sessionId, coreIds: [2] });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      sessionId: created.sessionId,
      results: [expect.objectContaining({
        coreId: 2,
        coreName: "C28xx_CPU2",
        connected: true,
        state: "Halted",
        success: false,
        error: expect.objectContaining({ code: "TargetStateMismatch" })
      })],
      error: expect.objectContaining({
        code: "BatchOperationFailed",
        details: expect.objectContaining({ failed: [expect.objectContaining({ coreId: 2, state: "Halted" })] })
      })
    }));
  });

  test("opens a CCS view on the existing adapter session outside paired Flash programming", async () => {
    const openCcsView = vi.fn(async (_session: AdapterSession) => ({
      backend: "theia" as const, attached: true as const, alreadyOpen: false
    }));
    const adapter = Object.assign(new MockDebugAdapter(), { openCcsView });
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);
    const { sessionId } = await manager.createDebugSession({ coreMap });
    await manager.beginPairedFlashProgramming(sessionId, { ownerCoreId: 0, targetCoreId: 2, flashBanks: [1] });
    await expect(handlers.openCcsView({ sessionId })).resolves.toMatchObject({
      success: false, error: { code: "FlashProgrammingWindowActive" }
    });
    expect(openCcsView).not.toHaveBeenCalled();
    await manager.endPairedFlashProgramming(sessionId);
    const { adapterSessionId } = await manager.getSessionTopology(sessionId);
    await expect(handlers.openCcsView({ sessionId })).resolves.toMatchObject({
      success: true, sessionId, backend: "theia", attached: true, alreadyOpen: false
    });
    expect(openCcsView).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ adapterSessionId }));
    await manager.closeDebugSession(sessionId);
    await expect(handlers.openCcsView({ sessionId })).resolves.toMatchObject({
      success: false, error: { code: "SessionNotFound" }
    });
  });

  test("getSessionTopology exposes the logical core mapping without target control", async () => {
    const handlers = createHandlers();
    const created = await handlers.createDebugSession({
      sessionName: "topology-tool",
      ccxmlPath: "/tmp/f28p65x.ccxml",
      coreMap
    });

    const result = await handlers.getSessionTopology({ sessionId: created.sessionId });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      sessionId: created.sessionId,
      sessionName: "topology-tool",
      ccxmlPath: "/tmp/f28p65x.ccxml",
      adapterName: "mock",
      adapterSessionId: expect.stringMatching(/^mock-/),
      debugSessionRoute: "sessionId -> adapterSessionId -> coreId -> DebugSession",
      cores: [
        expect.objectContaining({ coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", targetSelector: "C28xx_CPU1", debugSessionKey: expect.stringMatching(/^mock-.*:0$/) }),
        expect.objectContaining({ coreId: 2, coreName: "C28xx_CPU2", corePattern: "C28xx_CPU2", targetSelector: "C28xx_CPU2", debugSessionKey: expect.stringMatching(/^mock-.*:2$/) })
      ]
    }));
  });

  test("createDebugSession returns a structured DuplicateCoreId error for ambiguous core maps", async () => {
    const handlers = createHandlers();

    const result = await handlers.createDebugSession({
      sessionName: "duplicate-core-id",
      coreMap: [
        { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1" },
        { coreId: 0, coreName: "C28xx_CPU1_ALIAS", corePattern: "C28xx_CPU1" }
      ]
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      error: expect.objectContaining({
        code: "DuplicateCoreId",
        details: expect.objectContaining({ coreId: 0 })
      })
    }));
  });

  test("createDebugSession returns a structured DuplicateCoreTarget error for ambiguous target mappings", async () => {
    const handlers = createHandlers();

    const result = await handlers.createDebugSession({
      sessionName: "duplicate-core-target",
      coreMap: [
        { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1" },
        { coreId: 2, coreName: "C28xx_CPU2_ALIAS", corePattern: "C28xx_CPU1" }
      ]
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      error: expect.objectContaining({
        code: "DuplicateCoreTarget",
        details: expect.objectContaining({ coreTarget: "C28xx_CPU1" })
      })
    }));
  });

  test("evaluateMany reports each expression independently", async () => {
    const handlers = createHandlers(new MockDebugAdapter({
      expressionValues: {
        g_emHybrid30kCpu1Stage: { value: "3", type: "uint16_t", address: "0x00001234" }
      }
    }));
    const created = await handlers.createDebugSession({ sessionName: "eval", coreMap });
    await handlers.connectTarget({ sessionId: created.sessionId, coreId: 0 });

    const result = await handlers.evaluateMany({
      sessionId: created.sessionId,
      coreId: 0,
      expressions: ["g_emHybrid30kCpu1Stage", "g_ulHybrid30kIpcPass"]
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      coreName: "C28xx_CPU1",
      results: [
        expect.objectContaining({ expression: "g_emHybrid30kCpu1Stage", success: true, value: "3" }),
        expect.objectContaining({ expression: "g_ulHybrid30kIpcPass", success: false, error: expect.objectContaining({ code: "SymbolNotFound" }) })
      ]
    }));
  });

  test("programs a single CPU1 binary on a dual-core target and includes its address in change detection", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "c2000-single-cpu1-"));
    const programUri = path.join(directory, "CPU1.BIN");
    await writeFile(programUri, Buffer.from([0x01, 0x02]));
    const adapter = new WorkflowRecordingAdapter();
    const load = vi.spyOn(adapter, "loadProgram");
    const handlers = createHandlers(adapter);
    const { sessionId } = await handlers.createDebugSession({ sessionName: "single-cpu1", coreMap });
    await handlers.connectTarget({ sessionId, coreId: 0 });
    const input = { sessionId, coreId: 0, programUri };

    await expect(handlers.loadProgram(loadProgramSchema.parse(input))).resolves.toMatchObject({
      success: false, error: { code: "ProgramLoadInputInvalid", message: expect.stringContaining("binaryLoadAddress") }
    });
    expect(load).not.toHaveBeenCalled();

    for (const binaryLoadAddress of [0x80000, 0x80001]) {
      await expect(handlers.loadProgram(loadProgramSchema.parse({
        ...input, binaryLoadAddress, loadPolicy: "if-changed"
      }))).resolves.toMatchObject({ success: true, loaded: true, coreId: 0, symbolsLoaded: false, binaryLoadAddress });
    }
    await expect(handlers.loadProgram(loadProgramSchema.parse({
      ...input, binaryLoadAddress: 0x80001, loadPolicy: "if-changed"
    }))).resolves.toMatchObject({ success: true, skipped: true });
    expect(load.mock.calls).toEqual([
      [expect.anything(), 0, programUri, { binaryLoadAddress: 0x80000, limitFlashErase: true }],
      [expect.anything(), 0, programUri, { binaryLoadAddress: 0x80001, limitFlashErase: true }]
    ]);
    expect(adapter.events).toEqual(["connect:0", "load:0:CPU1.BIN", "load:0:CPU1.BIN"]);
  });

  test("programs a single CPU2 hex image after CPU1 prepares Flash and blocks an implicit reload", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "c2000-single-cpu2-"));
    const programUri = path.join(directory, "cpu2.hex");
    await writeFile(programUri, ":02000004000EEC\n:020000000102FB\n:00000001FF\n");
    const prepareFlashLoad = vi.fn(async () => {});
    const adapter = Object.assign(new WorkflowRecordingAdapter(), { prepareFlashLoad });
    const handlers = createHandlers(adapter);
    const { sessionId } = await handlers.createDebugSession({ sessionName: "single-cpu2", coreMap });
    await handlers.connectCores({ sessionId, coreIds: [0, 2] });
    const input = { sessionId, coreId: 2, programUri };

    await expect(handlers.loadProgram(loadProgramSchema.parse(input))).resolves.toMatchObject({
      success: false, error: { code: "ProgramLoadInputInvalid", message: expect.stringContaining("flashBanks") }
    });
    const request = loadProgramSchema.parse({ ...input, flashBanks: [3] });
    await expect(handlers.loadProgram(request)).resolves.toMatchObject({
      success: false, error: { code: "FlashOwnerCoreNotHalted" }
    });
    expect(prepareFlashLoad).not.toHaveBeenCalled();
    await handlers.haltCore({ sessionId, coreId: 0 });
    await expect(handlers.loadProgram(request)).resolves.toMatchObject({
      success: true, coreId: 2, targetMemoryWritten: true, symbolsLoaded: false, flashBanks: [3]
    });
    await expect(handlers.loadProgram(request)).resolves.toMatchObject({
      success: false, error: { code: "DestructiveFlashReloadBlocked" }
    });
    expect(prepareFlashLoad.mock.calls).toEqual([[expect.anything(), 0, 2, [3]]]);
    expect(adapter.events).toEqual(["connect:0", "connect:2", "halt:0", "load:2:cpu2.hex"]);
  });

  test("loadProgram and getLoadedProgramInfo expose hash metadata through handlers", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-handler-"));
    const programUri = path.join(tempDir, "cpu1.out");
    await writeFile(programUri, "image");
    const handlers = createHandlers();
    const created = await handlers.createDebugSession({ sessionName: "load", coreMap });
    await handlers.connectTarget({ sessionId: created.sessionId, coreId: 0 });

    await expect(handlers.loadProgram(loadProgramSchema.parse({ sessionId: created.sessionId, coreId: 0, programUri }))).resolves.toEqual(
      expect.objectContaining({ success: true, programUri, sha256: expect.any(String), loaded: true, skipped: false })
    );
    await expect(handlers.loadProgram(loadProgramSchema.parse({
      sessionId: created.sessionId,
      coreId: 0,
      programUri,
      loadPolicy: "verify-mcp-registry"
    }))).resolves.toEqual(
      expect.objectContaining({
        success: true,
        programUri,
        loaded: false,
        skipped: true,
        verificationScope: "mcp-session-loaded-program-registry",
        targetFlashVerified: false
      })
    );
    await expect(handlers.getLoadedProgramInfo({ sessionId: created.sessionId, coreId: 0 })).resolves.toEqual(
      expect.objectContaining({ success: true, coreName: "C28xx_CPU1", programUri, warning: expect.stringContaining("loaded through this MCP") })
    );
    await expect(handlers.getLoadedProgramInfo({ sessionId: created.sessionId, coreId: 2 })).resolves.toEqual(
      expect.objectContaining({ success: true, coreName: "C28xx_CPU2", warning: expect.stringContaining("No program was loaded") })
    );
  });

  test("loadSymbols remembers the symbol pair without writing a target program", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-symbols-"));
    const programUri = path.join(tempDir, "cpu2-flash.out");
    await writeFile(programUri, "flash-symbols");
    const handlers = createHandlers();
    const created = await handlers.createDebugSession({ sessionName: "symbols-only", coreMap });
    await handlers.connectTarget({ sessionId: created.sessionId, coreId: 2 });

    await expect(handlers.loadSymbols({ sessionId: created.sessionId, coreId: 2, programUri })).resolves.toEqual(
      expect.objectContaining({
        success: true,
        coreId: 2,
        coreName: "C28xx_CPU2",
        programUri,
        symbolsLoaded: true,
        targetMemoryWritten: false,
        sha256: expect.any(String)
      })
    );
    await expect(handlers.getLoadedProgramInfo({ sessionId: created.sessionId, coreId: 2 })).resolves.toEqual(
      expect.objectContaining({ success: true, programUri, symbolsLoaded: true, warning: expect.stringContaining("Symbols were loaded") })
    );
  });

  test("batch handlers return top-level failure when any requested core fails", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-batch-"));
    const programUri = path.join(tempDir, "cpu.out");
    await writeFile(programUri, "image");
    const handlers = createHandlers();
    const created = await handlers.createDebugSession({ sessionName: "partial-batch", coreMap });
    await handlers.connectTarget({ sessionId: created.sessionId, coreId: 0 });

    await expect(handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 9] })).resolves.toEqual(
      expect.objectContaining({
        success: false,
        error: expect.objectContaining({ code: "BatchOperationFailed" }),
        results: expect.arrayContaining([
          expect.objectContaining({ coreId: 0, success: true }),
          expect.objectContaining({ coreId: 9, success: false, error: expect.objectContaining({ code: "CoreNotFound" }) })
        ])
      })
    );

    await expect(handlers.loadPrograms(loadProgramsSchema.parse({
      sessionId: created.sessionId,
      programs: [
        { coreId: 0, programUri },
        { coreId: 9, programUri }
      ]
    }))).resolves.toEqual(
      expect.objectContaining({
        success: false,
        error: expect.objectContaining({ code: "BatchOperationFailed" }),
        results: expect.arrayContaining([
          expect.objectContaining({ coreId: 0, success: true, programUri }),
          expect.objectContaining({ coreId: 9, success: false, error: expect.objectContaining({ code: "CoreNotFound" }) })
        ])
      })
    );
  });

  test("waitUntilExpression returns the last value on timeout", async () => {
    const handlers = createHandlers(new MockDebugAdapter({
      expressionValues: {
        g_ulHybrid30kIpcPass: { value: "0", type: "uint32_t", address: "0x00002000" }
      }
    }));
    const created = await handlers.createDebugSession({ sessionName: "wait", coreMap });
    await handlers.connectTarget({ sessionId: created.sessionId, coreId: 0 });

    const result = await handlers.waitUntilExpression({
      sessionId: created.sessionId,
      coreId: 0,
      expression: "g_ulHybrid30kIpcPass",
      expected: 1,
      timeoutMs: 20,
      intervalMs: 5
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      coreName: "C28xx_CPU1",
      timedOut: true,
      lastResult: expect.objectContaining({ value: "0" })
    }));
  });

  test("core read helpers include coreName response identity", async () => {
    const handlers = createHandlers(new MockDebugAdapter({
      expressionValues: {
        g_ulHybrid30kIpcPass: { value: "1", type: "uint32_t", address: "0x00002000" }
      }
    }));
    const created = await handlers.createDebugSession({ sessionName: "core-read-identity", coreMap });
    await handlers.connectTarget({ sessionId: created.sessionId, coreId: 0 });

    await expect(handlers.resolvePc({ sessionId: created.sessionId, coreId: 0 })).resolves.toEqual(
      expect.objectContaining({ success: true, coreId: 0, coreName: "C28xx_CPU1", partial: true })
    );
    // resolveAddress is honest about missing symbol/source mapping (partial, success=false).
    await expect(handlers.resolveAddress({ sessionId: created.sessionId, coreId: 0, address: "0x00C4E1" })).resolves.toEqual(
      expect.objectContaining({
        success: false,
        coreId: 0,
        coreName: "C28xx_CPU1",
        address: "0x00C4E1",
        partial: true,
        error: expect.objectContaining({ code: "AddressResolveFailed" })
      })
    );
    await expect(handlers.waitUntilExpression({
      sessionId: created.sessionId,
      coreId: 0,
      expression: "g_ulHybrid30kIpcPass",
      expected: 1,
      timeoutMs: 20,
      intervalMs: 5
    })).resolves.toEqual(
      expect.objectContaining({ success: true, coreId: 0, coreName: "C28xx_CPU1", matched: true })
    );
  });

  test("closeDebugSession returns success and subsequent calls for that session fail", async () => {
    const handlers = createHandlers();
    const created = await handlers.createDebugSession({ sessionName: "close-tool", coreMap });

    await expect(handlers.closeDebugSession({ sessionId: created.sessionId })).resolves.toEqual(
      expect.objectContaining({ success: true, sessionId: created.sessionId })
    );
    await expect(handlers.listCores({ sessionId: created.sessionId })).resolves.toEqual(
      expect.objectContaining({ success: false, error: expect.objectContaining({ code: "SessionNotFound" }) })
    );
  });

  test("diagnoseCpu2Boot returns snapshot and per-core boot expressions", async () => {
    const handlers = createHandlers(new MockDebugAdapter({
      expressionValues: {
        "g_stCoreCommCpu1Watch.emStage": { value: "2", type: "enum", address: "0x0000A844" },
        "g_stCoreCommCpu1Watch.uiCpu2Ready": { value: "0", type: "uint16_t", address: "0x0000A80A" },
        "g_stCoreCommCpu1Watch.ulCpu2BootLastError": { value: "1", type: "uint32_t", address: "0x0000A816" },
        "g_stCoreCommCpu2Watch.emStage": { value: "0", type: "enum", address: "0x00018870" },
        "g_stCoreCommCpu2Watch.uiInitParamApplied": { value: "0", type: "uint16_t" }
      }
    }));
    const created = await handlers.createDebugSession({ sessionName: "diag-cpu2", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });

    const result = await handlers.diagnoseCpu2Boot({ sessionId: created.sessionId, cpu1CoreId: 0, cpu2CoreId: 2 });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      sessionId: created.sessionId,
      cpu1: expect.objectContaining({
        coreId: 0,
        expressions: expect.arrayContaining([
          expect.objectContaining({ expression: "g_stCoreCommCpu1Watch.emStage", success: true, value: "2" }),
          expect.objectContaining({ expression: "g_stCoreCommCpu1Watch.uiCpu2Ready", success: true, value: "0" })
        ])
      }),
      cpu2: expect.objectContaining({
        coreId: 2,
        expressions: [
          expect.objectContaining({ expression: "g_stCoreCommCpu2Watch.emStage", success: true, value: "0" }),
          expect.objectContaining({ expression: "g_stCoreCommCpu2Watch.uiInitParamApplied", success: true, value: "0" })
        ]
      }),
      snapshot: expect.objectContaining({
        cores: expect.arrayContaining([
          expect.objectContaining({ coreId: 0, name: "C28xx_CPU1" }),
          expect.objectContaining({ coreId: 2, name: "C28xx_CPU2" })
        ])
      })
    }));
  });

  test("verifyRunPauseIsolation returns per-step assertions for CPU1 and CPU2", async () => {
    const handlers = createHandlers();
    const created = await handlers.createDebugSession({ sessionName: "verify-isolation", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
    await handlers.haltCores({ sessionId: created.sessionId, coreIds: [0, 2] });

    const result = await handlers.verifyRunPauseIsolation({ sessionId: created.sessionId, settleMs: 1 });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      sessionId: created.sessionId,
      steps: [
        expect.objectContaining({
          label: "c2000_continue(cpu1)",
          assertion: expect.objectContaining({ targetCoreId: 0, expectedTargetState: "Running", success: true })
        }),
        expect.objectContaining({
          label: "c2000_pause(cpu1)",
          assertion: expect.objectContaining({ targetCoreId: 0, expectedTargetState: "Halted", success: true })
        }),
        expect.objectContaining({
          label: "c2000_continue(cpu2)",
          assertion: expect.objectContaining({ targetCoreId: 2, expectedTargetState: "Running", success: true })
        }),
        expect.objectContaining({
          label: "c2000_pause(cpu2)",
          assertion: expect.objectContaining({ targetCoreId: 2, expectedTargetState: "Halted", success: true })
        })
      ],
      finalSnapshot: expect.objectContaining({
        cores: expect.arrayContaining([
          expect.objectContaining({ coreId: 0, state: "Halted" }),
          expect.objectContaining({ coreId: 2, state: "Halted" })
        ])
      }),
      acceptanceSummary: expect.objectContaining({
        success: true,
        requiredLabels: [
          "c2000_continue(cpu1)",
          "c2000_pause(cpu1)",
          "c2000_continue(cpu2)",
          "c2000_pause(cpu2)"
        ],
        steps: [
          expect.objectContaining({ label: "c2000_continue(cpu1)", targetCoreId: 0, expectedTargetState: "Running", success: true }),
          expect.objectContaining({ label: "c2000_pause(cpu1)", targetCoreId: 0, expectedTargetState: "Halted", success: true }),
          expect.objectContaining({ label: "c2000_continue(cpu2)", targetCoreId: 2, expectedTargetState: "Running", success: true }),
          expect.objectContaining({ label: "c2000_pause(cpu2)", targetCoreId: 2, expectedTargetState: "Halted", success: true })
        ]
      })
    }));
  });

  test("assignExpression returns a verified per-core fault injection result", async () => {
    const handlers = createHandlers(new MockDebugAdapter({
      expressionValues: {
        g_ulHybrid30kIpcPass: { value: "1", type: "uint32_t", address: "0x00002000" }
      }
    }));
    const created = await handlers.createDebugSession({ sessionName: "assign-expression", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });

    const result = await handlers.assignExpression({
      sessionId: created.sessionId,
      coreId: 0,
      expression: "g_ulHybrid30kIpcPass",
      value: 0
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      sessionId: created.sessionId,
      coreId: 0,
      expression: "g_ulHybrid30kIpcPass",
      assignedValue: "0",
      readback: expect.objectContaining({ success: true, value: "0" })
    }));
    await expect(handlers.evaluateMany({
      sessionId: created.sessionId,
      coreId: 2,
      expressions: ["g_ulHybrid30kIpcPass"]
    })).resolves.toEqual(expect.objectContaining({
      success: true,
      results: [expect.objectContaining({ value: "1" })]
    }));
  });

  test("assignExpression supports explicit write-only semantics for one-shot hooks", async () => {
    const handlers = createHandlers(new MockDebugAdapter({
      expressionValues: {
        g_ulOneShotHook: { value: "0", type: "uint32_t", address: "0x00002004" }
      }
    }));
    const created = await handlers.createDebugSession({ sessionName: "assign-write-only", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });

    const result = await handlers.assignExpression({
      sessionId: created.sessionId,
      coreId: 0,
      expression: "g_ulOneShotHook",
      value: 1,
      verification: "write-only"
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      expression: "g_ulOneShotHook",
      assignedValue: "1"
    }));
    expect(result.readback).toBeUndefined();
  });

  test("assignExpressions returns batch failure with explicit per-core results", async () => {
    const handlers = createHandlers(new MockDebugAdapter({
      expressionValues: {
        g_ulHybrid30kCpu1Fault: { value: "0", type: "uint32_t", address: "0x00002030" },
        g_ulHybrid30kCpu2Fault: { value: "0", type: "uint32_t", address: "0x00012030" }
      }
    }));
    const created = await handlers.createDebugSession({ sessionName: "batch-assign-tool", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });

    const result = await handlers.assignExpressions({
      sessionId: created.sessionId,
      assignments: [
        { coreId: 0, expression: "g_ulHybrid30kCpu1Fault", value: 1 },
        { coreId: 2, expression: "g_ulHybrid30kCpu2Fault", value: true },
        { coreId: 9, expression: "g_ulHybrid30kMissingCoreFault", value: 1 }
      ]
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      sessionId: created.sessionId,
      error: expect.objectContaining({ code: "BatchOperationFailed" }),
      results: [
        expect.objectContaining({ coreId: 0, success: true, expression: "g_ulHybrid30kCpu1Fault", assignedValue: "1" }),
        expect.objectContaining({ coreId: 2, success: true, expression: "g_ulHybrid30kCpu2Fault", assignedValue: "1" }),
        expect.objectContaining({ coreId: 9, success: false, expression: "g_ulHybrid30kMissingCoreFault", error: expect.objectContaining({ code: "CoreNotFound" }) })
      ]
    }));
  });

  test("injectFaults returns labeled batch failure with explicit per-core results", async () => {
    const handlers = createHandlers(new MockDebugAdapter({
      expressionValues: {
        g_ulHybrid30kCpu1Fault: { value: "0", type: "uint32_t", address: "0x00002030" },
        g_ulHybrid30kCpu2Fault: { value: "0", type: "uint32_t", address: "0x00012030" }
      }
    }));
    const created = await handlers.createDebugSession({ sessionName: "inject-faults-tool", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });

    const result = await handlers.injectFaults({
      sessionId: created.sessionId,
      faults: [
        { label: "cpu1-trip", coreId: 0, expression: "g_ulHybrid30kCpu1Fault", value: 1 },
        { label: "missing-core", coreId: 9, expression: "g_ulHybrid30kMissingCoreFault", value: 1 }
      ]
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      sessionId: created.sessionId,
      summary: { total: 2, succeeded: 1, failed: 1 },
      error: expect.objectContaining({ code: "BatchOperationFailed" }),
      results: [
        expect.objectContaining({ label: "cpu1-trip", coreId: 0, success: true, expression: "g_ulHybrid30kCpu1Fault", assignedValue: "1" }),
        expect.objectContaining({ label: "missing-core", coreId: 9, success: false, expression: "g_ulHybrid30kMissingCoreFault", error: expect.objectContaining({ code: "CoreNotFound" }) })
      ]
    }));
  });

  test("compareExpressions returns parameter synchronization matches and mismatches", async () => {
    const handlers = createHandlers(new MockDebugAdapter({
      expressionValues: {
        g_ulHybrid30kCpu1ParamCrc: { value: "0x55AA", type: "uint32_t", address: "0x00002010" },
        g_ulHybrid30kCpu2ParamCrc: { value: "0x55AA", type: "uint32_t", address: "0x00012010" },
        g_ulHybrid30kCpu1FaultCount: { value: "0", type: "uint32_t", address: "0x00002020" },
        g_ulHybrid30kCpu2FaultCount: { value: "1", type: "uint32_t", address: "0x00012020" }
      }
    }));
    const created = await handlers.createDebugSession({ sessionName: "compare-expressions", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });

    const result = await handlers.compareExpressions({
      sessionId: created.sessionId,
      comparisons: [
        {
          label: "param-crc",
          left: { coreId: 0, expression: "g_ulHybrid30kCpu1ParamCrc" },
          right: { coreId: 2, expression: "g_ulHybrid30kCpu2ParamCrc" }
        },
        {
          label: "fault-count",
          left: { coreId: 0, expression: "g_ulHybrid30kCpu1FaultCount" },
          right: { coreId: 2, expression: "g_ulHybrid30kCpu2FaultCount" }
        }
      ]
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      sessionId: created.sessionId,
      matched: false,
      comparisons: [
        expect.objectContaining({ label: "param-crc", matched: true }),
        expect.objectContaining({ label: "fault-count", matched: false })
      ]
    }));
  });

  test("waitForExpressionSet returns matched when all explicit-core conditions are satisfied", async () => {
    const adapter = new ExpressionBatchRecordingAdapter({
      expressionValues: {
        g_ulHybrid30kIpcPass: { value: "1", type: "uint32_t", address: "0x00002000" },
        g_ulHybrid30kMsgRamPass: { value: "1", type: "uint32_t", address: "0x00002004" },
        g_emHybrid30kCpu2Stage: { value: "3", type: "uint16_t", address: "0x00018870" }
      }
    });
    const handlers = createHandlers(adapter);
    const created = await handlers.createDebugSession({ sessionName: "wait-expression-set", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });

    const result = await handlers.waitForExpressionSet({
      sessionId: created.sessionId,
      conditions: [
        { label: "cpu1-ipc-pass", coreId: 0, expression: "g_ulHybrid30kIpcPass", expected: 1 },
        { label: "cpu1-msgram-pass", coreId: 0, expression: "g_ulHybrid30kMsgRamPass", expected: 1 },
        { label: "cpu2-stage", coreId: 2, expression: "g_emHybrid30kCpu2Stage", expected: "3" }
      ],
      timeoutMs: 20,
      intervalMs: 5
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      sessionId: created.sessionId,
      matched: true,
      timedOut: false,
      pollIterations: 1,
      expressionBatchCalls: 2,
      expressionCount: 3,
      pollDurationMs: expect.any(Number),
      matchedAtMs: expect.any(Number),
      conditions: [
        expect.objectContaining({ label: "cpu1-ipc-pass", coreId: 0, matched: true, result: expect.objectContaining({ value: "1" }) }),
        expect.objectContaining({ label: "cpu1-msgram-pass", coreId: 0, matched: true, result: expect.objectContaining({ value: "1" }) }),
        expect.objectContaining({ label: "cpu2-stage", coreId: 2, matched: true, result: expect.objectContaining({ value: "3" }) })
      ]
    }));
    expect(adapter.batches).toEqual([
      { coreId: 0, expressions: ["g_ulHybrid30kIpcPass", "g_ulHybrid30kMsgRamPass"] },
      { coreId: 2, expressions: ["g_emHybrid30kCpu2Stage"] }
    ]);
  });

  test("waitForExpressionSet returns last results when any explicit-core condition times out", async () => {
    const handlers = createHandlers(new MockDebugAdapter({
      expressionValues: {
        g_ulHybrid30kIpcPass: { value: "0", type: "uint32_t", address: "0x00002000" },
        g_emHybrid30kCpu2Stage: { value: "3", type: "uint16_t", address: "0x00018870" }
      }
    }));
    const created = await handlers.createDebugSession({ sessionName: "wait-expression-set-timeout", coreMap });
    await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });

    const result = await handlers.waitForExpressionSet({
      sessionId: created.sessionId,
      conditions: [
        { label: "cpu1-ipc-pass", coreId: 0, expression: "g_ulHybrid30kIpcPass", expected: 1 },
        { label: "cpu2-stage", coreId: 2, expression: "g_emHybrid30kCpu2Stage", expected: "3" }
      ],
      timeoutMs: 20,
      intervalMs: 5
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      matched: false,
      timedOut: true,
      conditions: [
        expect.objectContaining({ label: "cpu1-ipc-pass", coreId: 0, matched: false, result: expect.objectContaining({ value: "0" }) }),
        expect.objectContaining({ label: "cpu2-stage", coreId: 2, matched: true, result: expect.objectContaining({ value: "3" }) })
      ]
    }));
  });

  test("launchMulticoreDebug can run post-launch wait, diagnosis and isolation checks", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-launch-"));
    const cpu1Out = path.join(tempDir, "cpu1.out");
    const cpu2Out = path.join(tempDir, "cpu2.out");
    await writeFile(cpu1Out, "cpu1-image");
    await writeFile(cpu2Out, "cpu2-image");
    const handlers = createHandlers(new MockDebugAdapter({
      expressionValues: {
        ...hybrid30kReadyExpressionValues,
        g_ulHybrid30kIpcPass: { value: "1", type: "uint32_t", address: "0x00002000" },
        g_emHybrid30kCpu2Stage: { value: "0", type: "uint16_t", address: "0x00018870" }
      }
    }));

    const result = await handlers.launchMulticoreDebug({
      sessionName: "advanced-launch",
      autoCloseOnComplete: false,
      cores: [
        { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", programUri: cpu1Out, connect: true, load: true, haltAtEntry: true },
        { coreId: 2, coreName: "C28xx_CPU2", corePattern: "C28xx_CPU2", programUri: cpu2Out, connect: true, load: true, haltAtEntry: true }
      ],
      postLaunchChecks: {
        waitForExpressionSet: {
          conditions: [
            { label: "cpu1-ipc-pass", coreId: 0, expression: "g_ulHybrid30kIpcPass", expected: 1 },
            { label: "cpu2-stage", coreId: 2, expression: "g_emHybrid30kCpu2Stage", expected: "0" }
          ],
          timeoutMs: 20,
          intervalMs: 5
        },
        diagnoseCpu2Boot: { cpu1CoreId: 0, cpu2CoreId: 2 },
        verifyRunPauseIsolation: { cpu1CoreId: 0, cpu2CoreId: 2, settleMs: 1 }
      }
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      autoCloseOnComplete: false,
      sessionId: expect.any(String),
      snapshot: expect.objectContaining({
        cores: expect.arrayContaining([
          expect.objectContaining({ coreId: 0, state: "Halted", loadedProgram: cpu1Out }),
          expect.objectContaining({ coreId: 2, state: "Halted", loadedProgram: cpu2Out })
        ])
      }),
      postLaunchChecks: expect.objectContaining({
        waitForExpressionSet: expect.objectContaining({ matched: true, timedOut: false }),
        diagnoseCpu2Boot: expect.objectContaining({ cpu1: expect.objectContaining({ coreId: 0 }), cpu2: expect.objectContaining({ coreId: 2 }) }),
        verifyRunPauseIsolation: expect.objectContaining({
          steps: expect.arrayContaining([
            expect.objectContaining({ label: "c2000_continue(cpu1)" }),
            expect.objectContaining({ label: "c2000_pause(cpu2)" })
          ])
        })
      })
    }));
  });

  test("launchMulticoreDebug arms activity-aware idle cleanup by default", async () => {
    const manager = new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);

    const result = await handlers.launchMulticoreDebug({
      sessionName: "auto-close-successful-launch",
      autoCloseIdleTimeoutMs: 1000,
      cores: [
        { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", connect: true, load: false, haltAtEntry: true }
      ]
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      autoCloseOnComplete: true,
      autoClose: expect.objectContaining({ armed: true, idleTimeoutMs: 1000 }),
      sessionId: expect.any(String),
      snapshot: expect.objectContaining({ cores: [expect.objectContaining({ coreId: 0 })] })
    }));
    await expect(manager.listCores(result.sessionId)).resolves.toHaveLength(1);
  });

  test("launchMulticoreDebug can discover missing CPU1 and CPU2 programs before loading", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-launch-discovery-"));
    const cpu1Out = path.join(tempDir, "cpu1.out");
    const cpu2Out = path.join(tempDir, "cpu2.out");
    await writeFile(cpu1Out, "cpu1-image");
    await writeFile(cpu2Out, "cpu2-image");
    const manager = new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager, {
      discoverAcceptancePrograms: async (options = {}) => ({
        searchRoots: options.searchRoots ?? [],
        cpu1: { selected: cpu1Out, source: "discovered", candidates: [cpu1Out] },
        cpu2: { selected: cpu2Out, source: "discovered", candidates: [cpu2Out] }
      })
    });

    const result = await handlers.launchMulticoreDebug({
      sessionName: "launch-discovered-programs",
      programDiscovery: { enabled: true, searchRoots: [tempDir] },
      cores: [
        { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", load: true, connect: true, haltAtEntry: true },
        { coreId: 2, coreName: "C28xx_CPU2", corePattern: "C28xx_CPU2", load: true, connect: true, haltAtEntry: true }
      ]
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      programDiscovery: expect.objectContaining({
        searchRoots: [tempDir],
        cpu1: expect.objectContaining({ selected: cpu1Out, source: "discovered" }),
        cpu2: expect.objectContaining({ selected: cpu2Out, source: "discovered" })
      }),
      snapshot: expect.objectContaining({
        cores: expect.arrayContaining([
          expect.objectContaining({ coreId: 0, loadedProgram: cpu1Out }),
          expect.objectContaining({ coreId: 2, loadedProgram: cpu2Out })
        ])
      })
    }));
  });

  test("launchMulticoreDebug honors explicit CPU1 pre-run load sequence", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-launch-sequence-"));
    const cpu1Out = path.join(tempDir, "cpu1.out");
    const cpu2Out = path.join(tempDir, "cpu2.out");
    await writeFile(cpu1Out, "cpu1-image");
    await writeFile(cpu2Out, "cpu2-image");
    const adapter = new WorkflowRecordingAdapter();
    const handlers = createHandlers(adapter);

    const result = await handlers.launchMulticoreDebug({
      sessionName: "cpu1-pre-run",
      loadSequence: { mode: "cpu1-run-before-cpu2", cpu1SettleMs: 0 },
      cores: [
        { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", programUri: cpu1Out, connect: true, load: true, haltAtEntry: true },
        { coreId: 2, coreName: "C28xx_CPU2", corePattern: "C28xx_CPU2", programUri: cpu2Out, connect: true, load: true, haltAtEntry: true }
      ]
    });

    expect(result).toEqual(expect.objectContaining({ success: true, loadSequence: { mode: "cpu1-run-before-cpu2", cpu1SettleMs: 0 } }));
    expect(adapter.events).toEqual([
      "connect:0", "connect:2", "halt:0", "halt:2", "reset:0:cpu", "reset:2:cpu",
      "load:0:cpu1.out", "run:0", "load:2:cpu2.out", "halt:0", "halt:2"
    ]);
  });

  test("launchMulticoreDebug persists physical preflight for an effective CCS session", async () => {
    const manager = new DebugSessionManager(new CcsNamedMockAdapter(), new LoadedProgramRegistry());
    let preflightCalls = 0;
    const handlers = createToolHandlers(manager, {
      effectiveAdapterType: "ccs",
      tiEnvironment: { ccsInstallPath: "C:/ti/ccs" },
      runHardwarePreflight: async options => {
        preflightCalls += 1;
        expect(options?.ccsInstallPath).toBe("C:/ti/ccs");
        return {
          xdsdfuPath: "C:/ti/ccs/xdsdfu",
          xdsdfu: {
            ok: true,
            commandOk: true,
            probeReady: true,
            attempts: 1,
            devices: [{ serialNumber: "XDS110-TEST", name: "XDS110" }]
          },
          debugProcesses: [],
          debugProcessDetails: []
        };
      }
    });

    const result = await handlers.launchMulticoreDebug({
      sessionName: "ccs-preflight-evidence",
      autoCloseOnComplete: false,
      loadPrograms: false,
      cores: [{ coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", connect: true, load: false, haltAtEntry: false }]
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      effectiveAdapterType: "ccs",
      preflight: expect.objectContaining({ xdsdfu: expect.objectContaining({ probeReady: true }) }),
      performedSteps: expect.arrayContaining(["hardwarePreflight"])
    }));
    expect(preflightCalls).toBe(1);
    await manager.closeDebugSession(result.sessionId);
  });

  test("launchMulticoreDebug rejects a conflicting startup preset before target access", async () => {
    const adapter = new CountingAdapter();
    const handlers = createHandlers(adapter);
    const result = await handlers.launchMulticoreDebug({
      startupPreset: "hybrid30k-dk9-owner-first",
      resetType: "system",
      cores: [{
        coreId: 0,
        coreName: "C28xx_CPU1",
        corePattern: "C28xx_CPU1",
        programUri: path.join(tmpdir(), "must-not-be-read.out"),
        connect: true,
        load: true,
        haltAtEntry: true
      }]
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      targetAccessAttempted: false,
      workflowStage: "startup-contract-validation",
      error: expect.objectContaining({
        code: "EvidenceLimitExceeded",
        details: expect.objectContaining({ field: "resetType" })
      })
    }));
    expect(adapter.createSessionCount).toBe(0);
  });

  test("CPU2 launch failure captures live diagnostics before closing the original session", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-launch-precleanup-"));
    const cpu1Out = path.join(tempDir, "cpu1.out");
    const cpu2Out = path.join(tempDir, "cpu2.out");
    const cpu1Map = path.join(tempDir, "cpu1.map");
    const cpu2Map = path.join(tempDir, "cpu2.map");
    await writeFile(cpu1Out, "cpu1-image");
    await writeFile(cpu2Out, "cpu2-image");
    await writeFile(cpu1Map, "MEMORY CONFIGURATION\n  RAMLS0  00008000 00000800 00000010 000007f0 RWIX\n");
    await writeFile(cpu2Map, "MEMORY CONFIGURATION\n  RAMGS4  00018000 00002000 00000871 0000178f RWIX\n");
    const adapter = new Cpu2LoadFailureAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);

    const result = await handlers.launchMulticoreDebug({
      sessionName: "launch-precleanup-diagnostics",
      autoCloseOnComplete: false,
      startupPreset: "hybrid30k-dk9-owner-first",
      resetType: "cpu",
      loadSequence: { mode: "cpu1-run-before-cpu2", cpu1SettleMs: 250 },
      runSequence: { runMode: "debugger_runs_both", runCpu1First: true, runCpu2: true, settleMs: 500 },
      cores: [
        { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", programUri: cpu1Out, mapUri: cpu1Map, connect: true, load: true, haltAtEntry: true },
        { coreId: 2, coreName: "C28xx_CPU2", corePattern: "C28xx_CPU2", programUri: cpu2Out, mapUri: cpu2Map, connect: true, load: true, haltAtEntry: true }
      ]
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      sessionId: expect.any(String),
      cleanedUp: true,
      workflowStage: "cpu2-load",
      performedSteps: [
        "connectCores", "haltCores", "resetCores", "loadCpu1Program",
        "runCpu1BeforeCpu2Load", "waitCpu1Settle"
      ],
      error: expect.objectContaining({
        code: "ProgramLoadFailed",
        details: expect.objectContaining({ workflowStage: "cpu2-load" })
      }),
      preCleanupDiagnostics: expect.objectContaining({
        provenance: expect.objectContaining({
          captureSource: "live-pre-cleanup-session",
          capturedBeforeSessionClose: true,
          targetReadsOnly: true
        }),
        targetState: expect.arrayContaining([
          expect.objectContaining({ name: "target-state:0", status: "COLLECTED" }),
          expect.objectContaining({ name: "target-state:2", status: "COLLECTED" })
        ]),
        resolvedPc: expect.arrayContaining([
          expect.objectContaining({ name: "pc:0", status: "COLLECTED" }),
          expect.objectContaining({ name: "pc:2", status: "COLLECTED" })
        ]),
        loadedProgramIdentity: expect.arrayContaining([
          expect.objectContaining({ name: "loaded-program:0", status: "COLLECTED" }),
          expect.objectContaining({ name: "loaded-program:2", status: "COLLECTED" })
        ]),
        snapshot: expect.objectContaining({ status: "COLLECTED" }),
        staticRamOwnership: expect.objectContaining({ status: "COLLECTED" }),
        bootHandoffDiagnosis: expect.objectContaining({ name: "boot-handoff-diagnosis" })
      })
    }));
    await expect(manager.listCores(result.sessionId)).rejects.toMatchObject({ code: "SessionNotFound" });
  });

  test("launchMulticoreDebug honors top-level loadPrograms=false without discovering or loading images", async () => {
    const adapter = new WorkflowRecordingAdapter();
    const handlers = createHandlers(adapter);
    const result = await handlers.launchMulticoreDebug({
      sessionName: "connect-only",
      loadPrograms: false,
      programDiscovery: { enabled: true, searchRoots: ["/must/not/be/read"] },
      cores: [
        { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", connect: true, load: true, haltAtEntry: true },
        { coreId: 2, coreName: "C28xx_CPU2", corePattern: "C28xx_CPU2", connect: true, load: true, haltAtEntry: true }
      ]
    });
    expect(result).toEqual(expect.objectContaining({ success: true, loadPrograms: false }));
    expect(result.programDiscovery).toBeUndefined();
    expect(adapter.events).toEqual(["connect:0", "halt:0", "connect:2", "halt:2"]);
  });

  test("launchMulticoreDebug rejects incomplete discovery before creating a target session", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-launch-discovery-missing-"));
    const cpu1Out = path.join(tempDir, "cpu1.out");
    await writeFile(cpu1Out, "cpu1-image");
    const adapter = new CountingAdapter();
    const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager, {
      discoverAcceptancePrograms: async (options = {}) => ({
        searchRoots: options.searchRoots ?? [],
        cpu1: { selected: cpu1Out, source: "discovered", candidates: [cpu1Out] },
        cpu2: { source: "missing", candidates: [] }
      })
    });

    const result = await handlers.launchMulticoreDebug({
      sessionName: "launch-discovery-missing-program",
      programDiscovery: { enabled: true, searchRoots: [tempDir] },
      cores: [
        { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", load: true, connect: true, haltAtEntry: true },
        { coreId: 2, coreName: "C28xx_CPU2", corePattern: "C28xx_CPU2", load: true, connect: true, haltAtEntry: true }
      ]
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      programDiscovery: expect.objectContaining({
        cpu1: expect.objectContaining({ selected: cpu1Out }),
        cpu2: expect.objectContaining({ source: "missing", candidates: [] })
      }),
      error: expect.objectContaining({
        code: "LaunchProgramMissing",
        details: expect.objectContaining({ coreId: 2 })
      })
    }));
    expect(result.sessionId).toBeUndefined();
    expect(result.cleanedUp).toBeUndefined();
    expect(adapter.createSessionCount).toBe(0);
  });

  test("launchMulticoreDebug rejects incompatible RAM/FLASH pairs before creating a target session", async () => {
    const adapter = new CountingAdapter();
    const handlers = createHandlers(adapter);

    const result = await handlers.launchMulticoreDebug({
      sessionName: "mismatched-build-configs",
      cores: [
        { coreId: 0, coreName: "C28xx_CPU1", programUri: "C:/f28p65x/ipc_ex1_c28x1/CPU1_RAM/ipc_ex1_c28x1.out" },
        { coreId: 2, coreName: "C28xx_CPU2", programUri: "C:/f28p65x/ipc_ex1_c28x2/CPU2_FLASH/ipc_ex1_c28x2.out" }
      ]
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      error: expect.objectContaining({ code: "ArtifactPairInvalid" }),
      artifactPair: expect.objectContaining({ compatible: false })
    }));
    expect(adapter.createSessionCount).toBe(0);
  });

  test("launchMulticoreDebug passes explicit isolation core ids from postLaunchChecks", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-launch-explicit-"));
    const cpu1Out = path.join(tempDir, "cpu1.out");
    const cpu2Out = path.join(tempDir, "cpu2.out");
    await writeFile(cpu1Out, "cpu1-image");
    await writeFile(cpu2Out, "cpu2-image");
    const handlers = createHandlers(new MockDebugAdapter());

    const result = await handlers.launchMulticoreDebug({
      sessionName: "explicit-isolation-cores",
      cores: [
        { coreId: 4, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", programUri: cpu1Out, connect: true, load: true, haltAtEntry: true },
        { coreId: 6, coreName: "C28xx_CPU2", corePattern: "C28xx_CPU2", programUri: cpu2Out, connect: true, load: true, haltAtEntry: true }
      ],
      postLaunchChecks: {
        verifyRunPauseIsolation: { cpu1CoreId: 4, cpu2CoreId: 6, settleMs: 1 }
      }
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      postLaunchChecks: expect.objectContaining({
        verifyRunPauseIsolation: expect.objectContaining({
          acceptanceSummary: expect.objectContaining({
            steps: [
              expect.objectContaining({ label: "c2000_continue(cpu1)", targetCoreId: 4, peerCoreIds: [6], success: true }),
              expect.objectContaining({ label: "c2000_pause(cpu1)", targetCoreId: 4, peerCoreIds: [6], success: true }),
              expect.objectContaining({ label: "c2000_continue(cpu2)", targetCoreId: 6, peerCoreIds: [4], success: true }),
              expect.objectContaining({ label: "c2000_pause(cpu2)", targetCoreId: 6, peerCoreIds: [4], success: true })
            ]
          })
        })
      })
    }));
  });

  test("launchMulticoreDebug can run post-launch per-core assignments before compare checks", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-launch-actions-"));
    const cpu1Out = path.join(tempDir, "cpu1.out");
    const cpu2Out = path.join(tempDir, "cpu2.out");
    await writeFile(cpu1Out, "cpu1-image");
    await writeFile(cpu2Out, "cpu2-image");
    const handlers = createHandlers(new MockDebugAdapter({
      expressionValues: {
        g_ulHybrid30kBatchFault: { value: "0", type: "uint32_t", address: "0x00002030" },
        g_ulHybrid30kCpu1ParamCrc: { value: "0x55AA", type: "uint32_t", address: "0x00002010" },
        g_ulHybrid30kCpu2ParamCrc: { value: "0x55AA", type: "uint32_t", address: "0x00012010" }
      }
    }));

    const result = await handlers.launchMulticoreDebug({
      sessionName: "launch-actions-and-compare",
      cores: [
        { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", programUri: cpu1Out, connect: true, load: true, haltAtEntry: true },
        { coreId: 2, coreName: "C28xx_CPU2", corePattern: "C28xx_CPU2", programUri: cpu2Out, connect: true, load: true, haltAtEntry: true }
      ],
      postLaunchActions: {
        assignExpressions: [
          { coreId: 0, expression: "g_ulHybrid30kBatchFault", value: 1 },
          { coreId: 2, expression: "g_ulHybrid30kBatchFault", value: 1 }
        ]
      },
      postLaunchChecks: {
        compareExpressions: [
          {
            label: "param-crc",
            left: { coreId: 0, expression: "g_ulHybrid30kCpu1ParamCrc" },
            right: { coreId: 2, expression: "g_ulHybrid30kCpu2ParamCrc" }
          },
          {
            label: "batch-fault-sync",
            left: { coreId: 0, expression: "g_ulHybrid30kBatchFault" },
            right: { coreId: 2, expression: "g_ulHybrid30kBatchFault" }
          }
        ]
      }
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      postLaunchActions: expect.objectContaining({
        assignExpressions: expect.objectContaining({
          results: [
            expect.objectContaining({ coreId: 0, success: true, assignedValue: "1" }),
            expect.objectContaining({ coreId: 2, success: true, assignedValue: "1" })
          ]
        })
      }),
      postLaunchChecks: expect.objectContaining({
        compareExpressions: expect.objectContaining({
          matched: true,
          comparisons: [
            expect.objectContaining({ label: "param-crc", matched: true }),
            expect.objectContaining({ label: "batch-fault-sync", matched: true })
          ]
        })
      })
    }));
  });

  test("launchMulticoreDebug can run labeled fault injections before compare checks", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-launch-faults-"));
    const cpu1Out = path.join(tempDir, "cpu1.out");
    const cpu2Out = path.join(tempDir, "cpu2.out");
    await writeFile(cpu1Out, "cpu1-image");
    await writeFile(cpu2Out, "cpu2-image");
    const handlers = createHandlers(new MockDebugAdapter({
      expressionValues: {
        g_ulHybrid30kInjectedFault: { value: "0", type: "uint32_t", address: "0x00002030" }
      }
    }));

    const result = await handlers.launchMulticoreDebug({
      sessionName: "launch-fault-actions-and-compare",
      cores: [
        { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", programUri: cpu1Out, connect: true, load: true, haltAtEntry: true },
        { coreId: 2, coreName: "C28xx_CPU2", corePattern: "C28xx_CPU2", programUri: cpu2Out, connect: true, load: true, haltAtEntry: true }
      ],
      postLaunchActions: {
        injectFaults: [
          { label: "cpu1-fault", coreId: 0, expression: "g_ulHybrid30kInjectedFault", value: 5 },
          { label: "cpu2-fault", coreId: 2, expression: "g_ulHybrid30kInjectedFault", value: 5 }
        ]
      },
      postLaunchChecks: {
        compareExpressions: [
          {
            label: "fault-sync",
            left: { coreId: 0, expression: "g_ulHybrid30kInjectedFault" },
            right: { coreId: 2, expression: "g_ulHybrid30kInjectedFault" }
          }
        ]
      }
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      postLaunchActions: expect.objectContaining({
        injectFaults: expect.objectContaining({
          summary: { total: 2, succeeded: 2, failed: 0 },
          results: [
            expect.objectContaining({ label: "cpu1-fault", coreId: 0, success: true, assignedValue: "5" }),
            expect.objectContaining({ label: "cpu2-fault", coreId: 2, success: true, assignedValue: "5" })
          ]
        })
      }),
      postLaunchChecks: expect.objectContaining({
        compareExpressions: expect.objectContaining({
          matched: true,
          comparisons: [expect.objectContaining({ label: "fault-sync", matched: true })]
        })
      })
    }));
  });

  test("launchMulticoreDebug fails and cleans up when post-launch fault injection fails", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-launch-fault-fail-"));
    const cpu1Out = path.join(tempDir, "cpu1.out");
    await writeFile(cpu1Out, "cpu1-image");
    const manager = new DebugSessionManager(new MockDebugAdapter({
      expressionValues: {
        g_ulHybrid30kInjectedFault: { value: "0", type: "uint32_t", address: "0x00002030" }
      }
    }), new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);

    const result = await handlers.launchMulticoreDebug({
      sessionName: "post-fault-fail-cleanup",
      cores: [
        { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", programUri: cpu1Out, connect: true, load: true, haltAtEntry: true }
      ],
      postLaunchActions: {
        injectFaults: [
          { label: "missing-core-fault", coreId: 9, expression: "g_ulHybrid30kInjectedFault", value: 1 }
        ]
      }
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      sessionId: expect.any(String),
      cleanedUp: true,
      postLaunchActions: expect.objectContaining({
        injectFaults: expect.objectContaining({
          summary: { total: 1, succeeded: 0, failed: 1 },
          results: [expect.objectContaining({ label: "missing-core-fault", coreId: 9, success: false })]
        })
      }),
      error: expect.objectContaining({ code: "PostLaunchActionFailed" })
    }));
    await expect(manager.listCores(result.sessionId)).rejects.toMatchObject({ code: "SessionNotFound" });
  });

  test("launchMulticoreDebug fails and cleans up when a required compare check does not match", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-launch-compare-fail-"));
    const cpu1Out = path.join(tempDir, "cpu1.out");
    const cpu2Out = path.join(tempDir, "cpu2.out");
    await writeFile(cpu1Out, "cpu1-image");
    await writeFile(cpu2Out, "cpu2-image");
    const manager = new DebugSessionManager(new MockDebugAdapter({
      expressionValues: {
        g_ulHybrid30kCpu1ParamCrc: { value: "0x55AA", type: "uint32_t", address: "0x00002010" },
        g_ulHybrid30kCpu2ParamCrc: { value: "0x1234", type: "uint32_t", address: "0x00012010" }
      }
    }), new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);

    const result = await handlers.launchMulticoreDebug({
      sessionName: "post-compare-fail-cleanup",
      cores: [
        { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", programUri: cpu1Out, connect: true, load: true, haltAtEntry: true },
        { coreId: 2, coreName: "C28xx_CPU2", corePattern: "C28xx_CPU2", programUri: cpu2Out, connect: true, load: true, haltAtEntry: true }
      ],
      postLaunchChecks: {
        compareExpressions: [
          {
            label: "param-crc",
            left: { coreId: 0, expression: "g_ulHybrid30kCpu1ParamCrc" },
            right: { coreId: 2, expression: "g_ulHybrid30kCpu2ParamCrc" }
          }
        ]
      }
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      sessionId: expect.any(String),
      cleanedUp: true,
      postLaunchChecks: expect.objectContaining({
        compareExpressions: expect.objectContaining({
          matched: false,
          comparisons: [expect.objectContaining({ label: "param-crc", matched: false })]
        })
      }),
      error: expect.objectContaining({ code: "PostLaunchCheckFailed" })
    }));
    await expect(manager.listCores(result.sessionId)).rejects.toMatchObject({ code: "SessionNotFound" });
  });

  test("launchMulticoreDebug fails and cleans up when a post-launch expression check does not match", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-launch-check-fail-"));
    const cpu1Out = path.join(tempDir, "cpu1.out");
    await writeFile(cpu1Out, "cpu1-image");
    const manager = new DebugSessionManager(new MockDebugAdapter({
      expressionValues: {
        g_ulHybrid30kIpcPass: { value: "0", type: "uint32_t", address: "0x00002000" }
      }
    }), new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);

    const result = await handlers.launchMulticoreDebug({
      sessionName: "post-check-fail-cleanup",
      cores: [
        { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", programUri: cpu1Out, connect: true, load: true, haltAtEntry: true }
      ],
      postLaunchChecks: {
        waitForExpressionSet: {
          conditions: [
            { label: "cpu1-ipc-pass", coreId: 0, expression: "g_ulHybrid30kIpcPass", expected: 1 }
          ],
          timeoutMs: 10,
          intervalMs: 5
        }
      }
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      sessionId: expect.any(String),
      cleanedUp: true,
      postLaunchChecks: expect.objectContaining({
        waitForExpressionSet: expect.objectContaining({
          matched: false,
          timedOut: true,
          conditions: [
            expect.objectContaining({ label: "cpu1-ipc-pass", matched: false, result: expect.objectContaining({ value: "0" }) })
          ]
        })
      }),
      error: expect.objectContaining({ code: "PostLaunchCheckFailed" })
    }));
    await expect(manager.listCores(result.sessionId)).rejects.toMatchObject({ code: "SessionNotFound" });
  });

  test("launchMulticoreDebug fails and cleans up when isolation acceptance summary is missing", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-launch-isolation-malformed-"));
    const cpu1Out = path.join(tempDir, "cpu1.out");
    const cpu2Out = path.join(tempDir, "cpu2.out");
    await writeFile(cpu1Out, "cpu1-image");
    await writeFile(cpu2Out, "cpu2-image");
    const manager = new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry());
    (manager as any).verifyRunPauseIsolation = async (options: { sessionId: string }) => ({
      sessionId: options.sessionId,
      initialSnapshot: await manager.getMulticoreSnapshot(options.sessionId),
      steps: [],
      finalSnapshot: await manager.getMulticoreSnapshot(options.sessionId)
    });
    const handlers = createToolHandlers(manager);

    const result = await handlers.launchMulticoreDebug({
      sessionName: "post-isolation-malformed-cleanup",
      cores: [
        { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", programUri: cpu1Out, connect: true, load: true, haltAtEntry: true },
        { coreId: 2, coreName: "C28xx_CPU2", corePattern: "C28xx_CPU2", programUri: cpu2Out, connect: true, load: true, haltAtEntry: true }
      ],
      postLaunchChecks: {
        verifyRunPauseIsolation: { settleMs: 1 }
      }
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      sessionId: expect.any(String),
      cleanedUp: true,
      postLaunchChecks: expect.objectContaining({
        verifyRunPauseIsolation: expect.not.objectContaining({
          acceptanceSummary: expect.anything()
        })
      }),
      error: expect.objectContaining({ code: "PostLaunchCheckFailed" })
    }));
    await expect(manager.listCores(result.sessionId)).rejects.toMatchObject({ code: "SessionNotFound" });
  });

  test("launchMulticoreDebug fails and cleans up when isolation acceptance summary has the wrong evidence", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "c2000-mcp-launch-isolation-wrong-evidence-"));
    const cpu1Out = path.join(tempDir, "cpu1.out");
    const cpu2Out = path.join(tempDir, "cpu2.out");
    await writeFile(cpu1Out, "cpu1-image");
    await writeFile(cpu2Out, "cpu2-image");
    const manager = new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry());
    (manager as any).verifyRunPauseIsolation = async (options: { sessionId: string }) => ({
      sessionId: options.sessionId,
      initialSnapshot: await manager.getMulticoreSnapshot(options.sessionId),
      steps: [],
      acceptanceSummary: {
        success: true,
        evidence: "mocked-shortcut",
        requiredLabels: [],
        steps: []
      },
      finalSnapshot: await manager.getMulticoreSnapshot(options.sessionId)
    });
    const handlers = createToolHandlers(manager);

    const result = await handlers.launchMulticoreDebug({
      sessionName: "post-isolation-wrong-evidence-cleanup",
      cores: [
        { coreId: 0, coreName: "C28xx_CPU1", corePattern: "C28xx_CPU1", programUri: cpu1Out, connect: true, load: true, haltAtEntry: true },
        { coreId: 2, coreName: "C28xx_CPU2", corePattern: "C28xx_CPU2", programUri: cpu2Out, connect: true, load: true, haltAtEntry: true }
      ],
      postLaunchChecks: {
        verifyRunPauseIsolation: { settleMs: 1 }
      }
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      sessionId: expect.any(String),
      cleanedUp: true,
      postLaunchChecks: expect.objectContaining({
        verifyRunPauseIsolation: expect.objectContaining({
          acceptanceSummary: expect.objectContaining({
            success: true,
            evidence: "mocked-shortcut"
          })
        })
      }),
      error: expect.objectContaining({ code: "PostLaunchCheckFailed" })
    }));
    await expect(manager.listCores(result.sessionId)).rejects.toMatchObject({ code: "SessionNotFound" });
  });

  test("launchMulticoreDebug cleans up the logical session when launch fails after creation", async () => {
    const manager = new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry());
    const handlers = createToolHandlers(manager);

    const result = await handlers.launchMulticoreDebug({
      sessionName: "launch-fail-cleanup",
      cores: [
        {
          coreId: 0,
          coreName: "C28xx_CPU1",
          corePattern: "C28xx_CPU1",
          programUri: path.join(tmpdir(), "does-not-exist.out"),
          connect: true,
          load: true,
          haltAtEntry: true
        }
      ]
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      sessionId: expect.any(String),
      cleanedUp: true,
      error: expect.objectContaining({ code: "ProgramFileNotFound" })
    }));
    await expect(manager.listCores(result.sessionId)).rejects.toMatchObject({ code: "SessionNotFound" });
  });
});
