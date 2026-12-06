import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MockDebugAdapter } from "../src/adapters/MockDebugAdapter.js";
import type { AdapterSession } from "../src/adapters/types.js";
import { DebugSessionManager } from "../src/debug/DebugSessionManager.js";
import { LoadedProgramRegistry } from "../src/debug/LoadedProgramRegistry.js";
import type { CoreId, ResetEvidence, ResetType } from "../src/debug/types.js";
import { createToolHandlers } from "../src/mcp/toolHandlers.js";
import { createC2000ToolInvoker } from "../src/mcp/tools.js";
import { DebugWorkflowService, resolvePairedFlashContract } from "../src/workflows/DebugWorkflowService.js";
import { F28P65X_PAIRED_FLASH_STARTUP, isPairedFlashPreset, ipcStartupPreset, resolveIpcStartupPreset } from "../src/workflows/startupProfiles.js";
import { F28P65X_DEVCFG_BANKMUXSEL_ADDRESS, expectedF28P65xBankMuxSel } from "../src/hardware/mapOwnership.js";
import { sha256File } from "../src/utils/fileHash.js";
import { DebugMcpError } from "../src/utils/errors.js";

const coreMap = [{ coreId: 0, coreName: "C28xx_CPU1" }, { coreId: 2, coreName: "C28xx_CPU2" }];
const cpu1MarkerAddress = 0x80010;
const cpu2MarkerAddress = 0xe0010;
const cpu1Marker = 0x13572468;
const cpu2Marker = 0x24681357;

/**
 * Records the target-operation order. Flash preparation is recorded with the
 * owner and target core so a wrong routing cannot pass as a correct sequence.
 */
class PairedFlashAdapter extends MockDebugAdapter {
  events: string[] = [];
  resetRequests: Array<{ coreId: CoreId; resetType: ResetType }> = [];
  cpu2StopsAfterRun = false;
  failCpu2Load = false;
  failSecondVerify = false;
  verifyCount = 0;
  flashMarkers?: Map<number, number>;
  failMarkerRead = false;
  updateMarkersOnLoad = true;

  async refreshSessionForProgramLoad(session: AdapterSession, coreId: CoreId): Promise<AdapterSession> {
    this.events.push(`refresh:${coreId}`);
    await this.disposeSession(session);
    return this.createSession({ sessionName: session.sessionName, ccxmlPath: session.ccxmlPath, coreMap: session.coreMap });
  }

  override async connect(session: AdapterSession, coreId: CoreId) {
    this.events.push(`connect:${coreId}`);
    await super.connect(session, coreId);
  }
  override async halt(session: AdapterSession, coreId: CoreId) {
    this.events.push(`halt:${coreId}`);
    await super.halt(session, coreId);
  }
  override async run(session: AdapterSession, coreId: CoreId) {
    this.events.push(`run:${coreId}`);
    await super.run(session, coreId);
    if (coreId === 2 && this.cpu2StopsAfterRun) await super.halt(session, coreId);
  }
  override async reset(session: AdapterSession, coreId: CoreId, resetType: ResetType): Promise<ResetEvidence> {
    this.events.push(`reset:${coreId}:${resetType}`);
    this.resetRequests.push({ coreId, resetType });
    await super.reset(session, coreId, resetType);
    return {
      requestedResetType: resetType,
      effectiveResetType: resetType,
      resetName: resetType === "system" ? "System Reset" : resetType === "cpu" ? "CPU Reset" : "Program Restart",
      mechanism: resetType === "restart" ? "target.restart" : resetType === "default" ? "target.reset" : "ResetType.issueReset",
      completion: "halt-observed"
    };
  }
  override async loadProgram(session: AdapterSession, coreId: CoreId, uri: string) {
    this.events.push(`load:${coreId}`);
    if (coreId === 2 && this.failCpu2Load) throw Error("first CPU2 erase failure");
    await super.loadProgram(session, coreId, uri);
    if (this.updateMarkersOnLoad) this.flashMarkers?.set(coreId === 0 ? cpu1MarkerAddress : cpu2MarkerAddress,
      coreId === 0 ? cpu1Marker : cpu2Marker);
  }
  override async readMemory(session: AdapterSession, coreId: CoreId, page: string, address: number, typeSize: number) {
    if (this.flashMarkers && address === F28P65X_DEVCFG_BANKMUXSEL_ADDRESS) return expectedF28P65xBankMuxSel([3]);
    if (this.flashMarkers?.has(address)) {
      this.events.push(`readMarker:${coreId}`);
      if (this.failMarkerRead) throw Error("probe read failed");
      return this.flashMarkers.get(address)!;
    }
    return super.readMemory(session, coreId, page, address, typeSize);
  }
  async prepareFlashLoad(
    _session: AdapterSession,
    ownerCoreId: CoreId,
    targetCoreId: CoreId,
    flashBanks: number[]
  ): Promise<{ flashLoadEvidence: Record<string, unknown> }> {
    this.events.push(`prepareFlashLoad:${ownerCoreId}->${targetCoreId}:[${flashBanks.join(",")}]`);
    return {
      flashLoadEvidence: {
        device: "F28P65x",
        ownerCoreId,
        targetCoreId,
        requestedFlashBanks: flashBanks,
        readOnly: true,
        atomic: false,
        snapshots: []
      }
    };
  }
  async preparePairedFlash(_session: AdapterSession, ownerCoreId: CoreId, targetCoreId: CoreId,
    cpu1Banks: number[], cpu2Banks: number[]) {
    this.events.push(`preparePairedFlash:${ownerCoreId}->${targetCoreId}:[${cpu1Banks.join(",")}]:[${cpu2Banks.join(",")}]`);
    return { flashLoadEvidence: { device: "F28P65x", cpu1Banks, cpu2Banks } };
  }
  async verifyPairedFlash(_session: AdapterSession, ownerCoreId: CoreId, targetCoreId: CoreId,
    _cpu1Banks: number[], _cpu2Banks: number[]) {
    this.events.push(`verifyPairedFlash:${ownerCoreId}->${targetCoreId}`);
    this.verifyCount++;
    if (this.failSecondVerify && this.verifyCount === 2) throw Error("paired Flash option readback mismatch");
    return { flashLoadEvidence: { device: "F28P65x", verified: true } };
  }
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const FLASH_CPU1_MAP = [
  "MEMORY CONFIGURATION",
  "  FLASH_BANK0           00080000   00020000  00001000  0001f000  RWIX"
].join("\n");
const FLASH_CPU2_MAP = [
  "MEMORY CONFIGURATION",
  "  FLASH_BANK3           000e0002   0001fffe  00000872  0001f78c  RWIX"
].join("\n");
const RAM_CPU2_MAP = [
  "MEMORY CONFIGURATION",
  "  RAMLS0                00008000   00000800  00000010  000007f0  RWIX"
].join("\n");

async function fixture(options: { cpu2Map?: string; cpu1Map?: string } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "c2000-paired-flash-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const paths = {
    cpu1OutPath: path.join(dir, "cpu1.out"), cpu2OutPath: path.join(dir, "cpu2.out"),
    cpu1MapPath: path.join(dir, "cpu1.map"), cpu2MapPath: path.join(dir, "cpu2.map")
  };
  await writeFile(paths.cpu1OutPath, "cpu1-image");
  await writeFile(paths.cpu2OutPath, "cpu2-image");
  await writeFile(paths.cpu1MapPath, options.cpu1Map ?? FLASH_CPU1_MAP);
  await writeFile(paths.cpu2MapPath, options.cpu2Map ?? FLASH_CPU2_MAP);
  const adapter = new PairedFlashAdapter({ expressionValues: { "ipc.ready": { value: "1" } } });
  const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
  const handlers = createToolHandlers(manager);
  const created = await handlers.createDebugSession({ sessionName: "paired-flash", coreMap });
  cleanups.push(() => manager.closeDebugSession(created.sessionId));
  await handlers.connectCores({ sessionId: created.sessionId, coreIds: [0, 2] });
  adapter.events = [];
  const input = {
    sessionId: created.sessionId, cpu1CoreId: 0, cpu2CoreId: 2, device: "F28P65x", ...paths,
    startupPreset: "f28p65x-paired-flash" as const,
    ipcReadyExpressions: [{ coreId: 0, expression: "ipc.ready", expected: 1 }],
    timeoutMs: 20, intervalMs: 1
  };
  return { adapter, handlers, manager, input };
}

describe("F28P65x paired Flash programming contract", () => {
  test.each(["batch", "same-image", "separate"])("rejects conflicting Flash writes via %s program loads", async mode => {
    const appFlash = "MEMORY CONFIGURATION\n  APP_FLASH  00088000  00031ffe  00021767  00010897  RWIX";
    const { adapter, handlers, input } = await fixture({ cpu1Map: appFlash, cpu2Map: FLASH_CPU1_MAP });
    const cpu1 = { coreId: 0, programUri: input.cpu1OutPath, loadPolicy: "always" as const, allowDestructiveFlashReload: false };
    const cpu2 = { ...cpu1, coreId: 2, programUri: mode === "same-image" ? input.cpu1OutPath : input.cpu2OutPath };
    const separateLoads = mode === "separate";
    if (separateLoads) {
      expect(await handlers.loadProgram({ sessionId: input.sessionId, ...cpu1 })).toMatchObject({ success: true });
    }
    const result = separateLoads
      ? await handlers.loadProgram({ sessionId: input.sessionId, ...cpu2 })
      : await handlers.loadPrograms({ sessionId: input.sessionId, programs: [cpu1, cpu2] });
    expect(result).toMatchObject({ success: false, error: { code: "PairedFlashMapInvalid", details: {
      overlap: mode === "same-image" ? [0, 1] : [0],
      targetMemoryWritten: false, nextAction: expect.stringContaining("CPU1 only")
    } } });
    expect(adapter.events.filter(event => event.startsWith("load:") || event.startsWith("prepareFlashLoad:")))
      .toEqual(separateLoads ? ["load:0"] : []);
  });

  test("burns explicitly paired images with different names without starting firmware", async () => {
    const cpu1Map = `${FLASH_CPU1_MAP}\nGLOBAL SYMBOLS: SORTED BY Symbol Address\n00008000 unrelated`;
    const { adapter, manager, input } = await fixture({ cpu1Map });
    const directory = path.dirname(input.cpu1OutPath);
    const paths = {
      cpu1OutPath: path.join(directory, "cpu1_controller.out"), cpu2OutPath: path.join(directory, "cpu2_communications.out"),
      cpu1MapPath: path.join(directory, "cpu1_controller.map"), cpu2MapPath: path.join(directory, "cpu2_communications.map")
    };
    await Promise.all([
      writeFile(paths.cpu1OutPath, "cpu1-image"), writeFile(paths.cpu2OutPath, "cpu2-image"),
      writeFile(paths.cpu1MapPath, cpu1Map), writeFile(paths.cpu2MapPath, FLASH_CPU2_MAP)
    ]);
    const result = await createC2000ToolInvoker(manager).invokeTool("c2000_runIpcAcceptance", {
      ...input, ...paths, runSequence: { runMode: "cpu1_boots_cpu2" }
    });
    expect(result).toMatchObject({
      success: true, status: "flash_prepared", ipcAcceptance: "NOT_RUN",
      artifactPreflight: { programPair: { compatible: true, warnings: [expect.stringContaining("build family mismatch")] } }
    });
    expect(adapter.events.filter(event => event.startsWith("load:") || event.startsWith("run:"))).toEqual(["load:0", "load:2"]);
  });

  test.each(["match", "changed", "read-failed", "readback-mismatch", "invalid-bank"] as const)("one-shot conditional Flash: %s", async scenario => {
    const { adapter, manager, input } = await fixture();
    const { sessionId: _sessionId, ...launchInput } = input;
    adapter.flashMarkers = new Map([[cpu1MarkerAddress, cpu1Marker], [cpu2MarkerAddress, scenario === "match" ? cpu2Marker : 0x100]]);
    adapter.failMarkerRead = scenario === "read-failed";
    adapter.updateMarkersOnLoad = scenario !== "readback-mismatch";
    const manifests = await Promise.all([
      [input.cpu1OutPath, scenario === "invalid-bank" ? cpu2MarkerAddress : cpu1MarkerAddress, cpu1Marker],
      [input.cpu2OutPath, cpu2MarkerAddress, cpu2Marker]
    ].map(async ([out, address, expectedValue]) => {
      const programPath = String(out);
      const manifestPath = `${programPath}.json`;
      await writeFile(manifestPath, JSON.stringify({
        format: "c2000-resident-image-manifest", version: 1, programSha256: await sha256File(programPath),
        identity: { address: `0x${Number(address).toString(16)}`, expectedValue }
      }));
      return manifestPath;
    }));

    const result = await createC2000ToolInvoker(manager).invokeTool("c2000_launchAndRunIpcAcceptance", { ...launchInput,
      flashIfChanged: { cpu1ManifestUri: manifests[0]!, cpu2ManifestUri: manifests[1]! }
    });
    const loads = adapter.events.filter(event => event.startsWith("load:"));
    if (scenario === "match") {
      expect(result).toMatchObject({ success: true, status: "flash_skipped", mode: "attach-only", targetMemoryWritten: false,
        targetFlashVerified: true, performance: { verifyBeforeMs: expect.any(Number), attachMs: expect.any(Number) } });
      expect(adapter.events).toEqual(["connect:0", "connect:2", "readMarker:0", "readMarker:2"]);
    } else if (scenario === "changed") {
      expect(result).toMatchObject({ success: true, status: "flash_prepared", targetMemoryWritten: true,
        targetFlashVerified: true, flashCheckBefore: { verified: false },
        flashProgramming: { performance: { flashPreparationMs: expect.any(Number), cpu1LoadMs: expect.any(Number), cpu2LoadMs: expect.any(Number) } },
        performance: { programMs: expect.any(Number), verifyAfterMs: expect.any(Number) } });
      expect(loads).toEqual(["load:0", "load:2"]);
      expect(adapter.events.slice(-2)).toEqual(["readMarker:0", "readMarker:2"]);
      expect(adapter.events.some(event => event.startsWith("run:"))).toBe(false);
    } else if (scenario === "invalid-bank") {
      expect(result).toMatchObject({ success: false, error: { code: "ResidentImageManifestInvalid" } });
      expect(adapter.events).toEqual([]);
    } else {
      expect(result).toMatchObject({ success: false, cleanedUp: true, error: { details: { cause: {
        code: scenario === "read-failed" ? "ResidentImageAccessUnavailable" : "ResidentImageMismatch",
        details: { targetMemoryWritten: scenario === "readback-mismatch" }
      } } } });
      expect(loads).toEqual(scenario === "readback-mismatch" ? ["load:0", "load:2"] : []);
    }
    if (result.success && typeof result.sessionId === "string") await manager.closeDebugSession(result.sessionId);
  });

  test("stops after both Flash writes when product power cycling is selected", async () => {
    const { adapter, handlers, input } = await fixture();
    const result = await handlers.runIpcAcceptance({ ...input, stopAfterFlashPreparation: true });

    expect(result).toMatchObject({
      success: true,
      status: "flash_prepared",
      ipcAcceptance: "NOT_RUN",
      coldStartVerified: false,
      startupSequenceExecuted: false,
      targetMemoryWritten: true,
      targetFlashVerified: false,
      flashProgramming: { performed: true }
    });
    expect(adapter.events).toContain("load:0");
    expect(adapter.events).toContain("load:2");
    expect(adapter.events.some(event => event.startsWith("run:"))).toBe(false);
  });

  test("paired Flash preparation does not require firmware-specific IPC watch symbols", async () => {
    const { adapter, handlers, input } = await fixture({
      cpu1Map: `${FLASH_CPU1_MAP}\nGLOBAL SYMBOLS: SORTED BY Symbol Address\n00008000 stCoreCommCpu1Watch`,
      cpu2Map: `${FLASH_CPU2_MAP}\nGLOBAL SYMBOLS: SORTED BY Symbol Address\n00018000 stCoreCommCpu2Watch`
    });
    const { ipcReadyExpressions: _unused, ...withoutIpcConditions } = input;
    const result = await handlers.runIpcAcceptance(withoutIpcConditions);
    expect(result).toMatchObject({ success: true, status: "flash_prepared", ipcAcceptance: "NOT_RUN" });
    expect(adapter.events).toContain("load:0");
    expect(adapter.events).toContain("load:2");
  });

  test("one-shot paired Flash preset retains its session for the power-cycle step", async () => {
    const { adapter, handlers, manager, input } = await fixture();
    const { sessionId: _sessionId, ...launchInput } = input;
    const result = await handlers.launchAndRunIpcAcceptance(launchInput);
    expect(result).toMatchObject({
      success: true, status: "flash_prepared", sessionMode: "interactive",
      ipcAcceptance: "NOT_RUN", cleanup: { sessionClosed: false }
    });
    expect(adapter.events.some(event => event.startsWith("run:"))).toBe(false);
    await expect(manager.listCores(result.sessionId)).resolves.toHaveLength(2);
    await manager.closeDebugSession(result.sessionId);
  });

  test("programs both images with every application core halted and stops before startup", async () => {
    const { adapter, handlers, input } = await fixture();
    const result = await handlers.runIpcAcceptance(input);

    expect(result).toMatchObject({ success: true, status: "flash_prepared", ipcAcceptance: "NOT_RUN" });
    expect(adapter.events).toEqual([
      "refresh:0", "connect:0", "connect:2",
      "halt:0", "halt:2",
      "reset:0:cpu", "reset:2:cpu",
      "preparePairedFlash:0->2:[0]:[3]",
      "verifyPairedFlash:0->2",
      "load:0",
      "verifyPairedFlash:0->2",
      "load:2"
    ]);
    expect(result.flashProgramming).toMatchObject({
      stage: "paired-flash",
      performed: true,
      mode: "cpu1-then-cpu2",
      preset: "f28p65x-paired-flash",
      ownerCoreId: 0,
      targetCoreId: 2,
      flashBanks: [3],
      applicationCoresStartedDuringFlash: false
    });
    expect(result.flashProgramming.ownerStateAfterCpu1Load).toMatchObject({ coreId: 0, state: "Halted" });
    expect(result.performedSteps).toContain("preparePairedFlash");
    expect(result.performedSteps).toContain("verifyPairedFlash");
    expect(result.performedSteps).toContain("completePairedFlashProgramming");
  });

  test("never starts an application core between the two Flash loads", async () => {
    const { adapter, handlers, input } = await fixture();
    await handlers.runIpcAcceptance(input);

    const cpu1Load = adapter.events.indexOf("load:0");
    const cpu2Load = adapter.events.indexOf("load:2");
    expect(cpu1Load).toBeGreaterThanOrEqual(0);
    expect(cpu2Load).toBeGreaterThan(cpu1Load);
    const flashProgrammingWindow = adapter.events.slice(cpu1Load, cpu2Load + 1);
    expect(flashProgrammingWindow.filter(event => event.startsWith("run:"))).toEqual([]);
    // No run, reset, session refresh, or Flash reconfiguration is allowed here.
    expect(flashProgrammingWindow).toEqual([
      "load:0", "verifyPairedFlash:0->2", "load:2"
    ]);
    expect(adapter.events.filter(event => event.startsWith("refresh:"))).toEqual(["refresh:0"]);
    expect(adapter.events.indexOf("refresh:0")).toBeLessThan(adapter.events.indexOf("preparePairedFlash:0->2:[0]:[3]"));
  });

  test("rejects overlapping map banks before touching the target", async () => {
    const { adapter, handlers, input } = await fixture({ cpu1Map: FLASH_CPU2_MAP });
    const result = await handlers.runIpcAcceptance(input);
    expect(result).toMatchObject({ success: false, error: { code: "PairedFlashMapInvalid" } });
    expect(adapter.events).toEqual([]);
  });

  test("requires CPU reset before paired Flash preparation", async () => {
    const { adapter, handlers, input } = await fixture();
    const result = await handlers.runIpcAcceptance({
      ...input, startupPreset: undefined, resetType: "default", stopAfterFlashPreparation: true
    });
    expect(result).toMatchObject({ success: false, error: { code: "PairedFlashContractInvalid" } });
    expect(adapter.events).toEqual([]);
  });

  test("derives both erase sets from linker maps and assigns every unused bank", async () => {
    const { adapter, handlers, input } = await fixture({
      cpu1Map: FLASH_CPU1_MAP.replace("FLASH_BANK0", "FLASH_BANK2"),
      cpu2Map: FLASH_CPU2_MAP.replace("FLASH_BANK3", "FLASH_BANK4")
    });
    const result = await handlers.runIpcAcceptance(input);
    expect(result.success).toBe(true);
    expect(adapter.events).toContain("preparePairedFlash:0->2:[2]:[4]");
    expect(result.flashProgramming.bankOwners).toEqual([
      { bank: 0, owner: "CPU1", programmed: false },
      { bank: 1, owner: "CPU1", programmed: false },
      { bank: 2, owner: "CPU1", programmed: true },
      { bank: 3, owner: "CPU1", programmed: false },
      { bank: 4, owner: "CPU2", programmed: true }
    ]);
  });

  test("quarantines the first CPU2 erase failure without an automatic retry", async () => {
    const { adapter, handlers, manager, input } = await fixture();
    adapter.failCpu2Load = true;
    const result = await handlers.runIpcAcceptance(input);
    expect(result.success).toBe(false);
    expect(adapter.events.filter(event => event === "load:2")).toHaveLength(1);
    await expect(manager.loadPrograms(input.sessionId, [{ coreId: 2, programUri: input.cpu2OutPath,
      mapUri: input.cpu2MapPath, loadPolicy: "always" }])).rejects.toMatchObject({ code: "FlashLoadSessionQuarantined" });
  });

  test("stops before CPU2 erase when the post-CPU1 readback changes", async () => {
    const { adapter, handlers, input } = await fixture();
    adapter.failSecondVerify = true;
    const result = await handlers.runIpcAcceptance(input);
    expect(result.success).toBe(false);
    expect(adapter.events).toContain("load:0");
    expect(adapter.events).not.toContain("load:2");
  });

  test("keeps the requested reset type for both cores and never substitutes a fallback", async () => {
    const { adapter, handlers, input } = await fixture();
    const result = await handlers.runIpcAcceptance(input);

    expect(adapter.resetRequests).toEqual([
      { coreId: 0, resetType: "cpu" },
      { coreId: 2, resetType: "cpu" }
    ]);
    expect(result.performedSteps).toContain("completePairedFlashProgramming");
    expect(result.status).toBe("flash_prepared");
  });

  test("rejects an explicit request to run freshly programmed Flash before a power cycle", async () => {
    const { adapter, handlers, input } = await fixture();
    const result = await handlers.runIpcAcceptance({ ...input, stopAfterFlashPreparation: false });
    expect(result).toMatchObject({
      success: false,
      error: expect.objectContaining({ code: "StartupContractInvalid", details: expect.objectContaining({
        targetMemoryWritten: false, coldStartVerified: false
      }) })
    });
    expect(adapter.events).toEqual([]);
  });

  test("starts CPU2 and verifies it is running before releasing CPU1 in resident debug", async () => {
    const { adapter, handlers, input } = await fixture();
    const result = await handlers.runIpcAcceptance({
      ...input, programPreparation: "symbols-only",
      runSequence: { runMode: "cpu2_pre_running", settleMs: 0 }
    });
    expect(result.success).toBe(true);
    expect(adapter.events.indexOf("run:2")).toBeLessThan(adapter.events.indexOf("run:0"));
    expect(result.cpu2PreRunEvidence).toMatchObject({ coreId: 2, connected: true, state: "Running" });
    expect(result.performedSteps).toEqual(expect.arrayContaining([
      "runCpu2", "verifyCpu2RunningBeforeCpu1", "runCpu1"
    ]));
  });

  test("does not release CPU1 when CPU2 stops during the pre-run window", async () => {
    const { adapter, handlers, input } = await fixture();
    adapter.cpu2StopsAfterRun = true;
    const result = await handlers.runIpcAcceptance({
      ...input, programPreparation: "symbols-only",
      runSequence: { runMode: "cpu2_pre_running", settleMs: 0 }
    });
    expect(result).toMatchObject({ success: false, error: expect.objectContaining({
      code: "StartupContractInvalid",
      details: expect.objectContaining({ cpu1RunSkipped: true,
        cpu2PreRunEvidence: expect.objectContaining({ coreId: 2, state: "Halted" }) })
    }) });
    expect(adapter.events).toContain("run:2");
    expect(adapter.events).not.toContain("run:0");
  });

  test("rejects the historical CPU1-pre-run load sequence for a CPU2 Flash image before any target access", async () => {
    const { adapter, handlers, input } = await fixture();
    const result = await handlers.runIpcAcceptance({
      ...input,
      startupPreset: undefined,
      loadSequence: { mode: "cpu1-run-before-cpu2", cpu1SettleMs: 0 }
    });

    expect(result).toMatchObject({
      success: false,
      error: expect.objectContaining({
        code: "StartupContractInvalid",
        details: expect.objectContaining({
          diagnosisCode: "PAIRED_FLASH_REQUIRES_HALTED_OWNER",
          loadMode: "cpu1-run-before-cpu2",
          cpu2FlashBanks: [3],
          requiredLoadMode: "cpu1-then-cpu2",
          targetMemoryWritten: false
        })
      })
    });
    expect(adapter.events).toEqual([]);
  });

  test("keeps the historical CPU1-pre-run sequence available for a CPU2 RAM image", async () => {
    const { adapter, handlers, input } = await fixture({ cpu2Map: RAM_CPU2_MAP });
    const result = await handlers.runIpcAcceptance({
      ...input,
      startupPreset: undefined,
      loadSequence: { mode: "cpu1-run-before-cpu2", cpu1SettleMs: 1 },
      runSequence: { runCpu1First: true, runCpu2: false, settleMs: 0 }
    });

    expect(result.success).toBe(true);
    const cpu1Load = adapter.events.indexOf("load:0");
    const cpu1Run = adapter.events.indexOf("run:0");
    const cpu2Load = adapter.events.indexOf("load:2");
    expect(cpu1Load).toBeGreaterThanOrEqual(0);
    expect(cpu1Run).toBeGreaterThan(cpu1Load);
    expect(cpu2Load).toBeGreaterThan(cpu1Run);
    expect(adapter.events.some(event => event.startsWith("prepareFlashLoad:"))).toBe(false);
    expect(result.flashProgramming).toMatchObject({
      performed: false,
      contractSource: "none",
      flashBanks: [],
      reason: "no CPU2 Flash image was found in the CPU2 linker map"
    });
  });

  test("reports no Flash boundary for a symbols-only acceptance", async () => {
    const { adapter, handlers, input } = await fixture();
    const result = await handlers.runIpcAcceptance({ ...input, programPreparation: "symbols-only" });

    expect(result.flashProgramming).toMatchObject({
      performed: false,
      reason: "symbols-only preparation does not program Flash",
      contractSource: "startup-preset",
      flashBanks: [3]
    });
    expect(adapter.events.some(event => event.startsWith("load:"))).toBe(false);
    expect(adapter.events.some(event => event.startsWith("prepareFlashLoad:"))).toBe(false);
  });

  test("resident debug shortcut loads symbols and never enters the Flash programming path", async () => {
    const { adapter, handlers, input } = await fixture();
    const result = await handlers.runResidentIpcDebug({
      ...input,
      runMode: "debugger_runs_both",
      timeoutMs: 20,
      intervalMs: 1
    });

    expect(result).toMatchObject({
      success: true,
      workflow: "c2000_runResidentIpcDebug",
      programPreparation: "symbols-only",
      targetFlashVerified: false,
      residentDebug: {
        programPreparation: "symbols-only",
        targetMemoryWritten: false,
        targetFlashVerified: false,
        flashProgramming: false
      }
    });
    expect(adapter.events.some(event => event.startsWith("load:"))).toBe(false);
    expect(adapter.events.some(event => event.startsWith("prepareFlashLoad:"))).toBe(false);
  });

  test.each(["attach-only", "restart-and-diagnose"] as const)("resident %s reconnects only a disconnected CPU2 before symbols", async mode => {
    const { adapter, handlers, manager, input } = await fixture();
    await manager.disconnectTarget(input.sessionId, 2);
    if (mode === "attach-only") await manager.runCore(input.sessionId, 0);
    adapter.events = [];
    const connect = vi.spyOn(adapter, "connect");
    const symbols = vi.spyOn(adapter, "loadSymbols");
    const result = await handlers.runResidentIpcDebug({ ...input, mode, runMode: "debugger_runs_both" });
    expect(result).toMatchObject({ success: true, residentConnection: { checkedCoreIds: [0, 2], reconnectedCoreIds: [2] } });
    expect(connect.mock.calls.map(call => call[1])).toEqual([2]);
    expect(connect.mock.invocationCallOrder[0]).toBeLessThan(symbols.mock.invocationCallOrder[0]!);
    expect(adapter.events.some(event => /^(load|prepareFlashLoad):/.test(event))).toBe(false);
    if (mode === "attach-only") {
      expect(adapter.events).toEqual(["connect:2"]);
      expect(await manager.getTargetState(input.sessionId, 0)).toMatchObject({ state: "Running" });
    } else {
      expect(adapter.events).toContain("run:0");
      expect(adapter.events).toContain("run:2");
    }
  });

  test.each(["attach-only", "restart-and-diagnose"] as const)("resident %s stops before symbols/reset/run when reconnect fails", async mode => {
    const { adapter, handlers, manager, input } = await fixture();
    await manager.disconnectTarget(input.sessionId, 2);
    adapter.events = [];
    vi.spyOn(adapter, "connect").mockRejectedValueOnce(new DebugMcpError("TargetConnectFailed", "probe unavailable"));
    const symbols = vi.spyOn(adapter, "loadSymbols");
    const result = await handlers.runResidentIpcDebug({ ...input, mode, runMode: "debugger_runs_both" });
    expect(result).toMatchObject({ success: false, error: { code: "BatchOperationFailed" } });
    expect(result.error.details.failed).toMatchObject([{ coreId: 2, error: { code: "TargetConnectFailed" } }]);
    if (mode === "restart-and-diagnose") expect(result.error.details.workflowStage).toBe("resident-connect");
    expect(symbols).not.toHaveBeenCalled();
    expect(adapter.events).toEqual([]);
  });

  test.each(["attach-only", "restart-and-diagnose"] as const)("resident %s validates artifacts before reconnecting", async mode => {
    const { adapter, handlers, manager, input } = await fixture();
    await manager.disconnectTarget(input.sessionId, 2);
    await rm(input.cpu2OutPath);
    adapter.events = [];
    const result = await handlers.runResidentIpcDebug({ ...input, mode, runMode: "debugger_runs_both" });
    expect(result).toMatchObject({ success: false, error: { code: "ArtifactPairInvalid" } });
    expect(adapter.events).toEqual([]);
  });

  test("resident debug reuses the session image pair and inferred maps", async () => {
    const { adapter, handlers, input } = await fixture();
    await handlers.loadSymbols({
      sessionId: input.sessionId,
      coreId: input.cpu1CoreId,
      programUri: input.cpu1OutPath
    });
    await handlers.loadSymbols({
      sessionId: input.sessionId,
      coreId: input.cpu2CoreId,
      programUri: input.cpu2OutPath
    });
    adapter.events = [];

    const result = await handlers.runResidentIpcDebug({
      sessionId: input.sessionId,
      cpu1CoreId: input.cpu1CoreId,
      cpu2CoreId: input.cpu2CoreId,
      runMode: "debugger_runs_both",
      ipcReadyExpressions: input.ipcReadyExpressions,
      timeoutMs: 20,
      intervalMs: 1
    });

    expect(result).toMatchObject({
      success: true,
      workflow: "c2000_runResidentIpcDebug",
      artifactPreflight: {
        normalizedPaths: {
          cpu1OutPath: input.cpu1OutPath,
          cpu2OutPath: input.cpu2OutPath,
          cpu1MapPath: input.cpu1MapPath,
          cpu2MapPath: input.cpu2MapPath
        }
      }
    });
    expect(adapter.events.some(event => event.startsWith("prepareFlashLoad:"))).toBe(false);
  });

  test("no-session resident debug creates and connects both cores before loading symbols", async () => {
    const { adapter, handlers, input, manager } = await fixture();
    const result = await handlers.launchResidentIpcDebug({
      ...input,
      sessionId: undefined,
      startupPreset: undefined,
      runMode: "debugger_runs_both",
      timeoutMs: 20,
      intervalMs: 1
    } as any);

    expect(result).toMatchObject({
      success: true,
      workflow: "c2000_launchResidentIpcDebug",
      sessionMode: "interactive",
      residentDebug: {
        programPreparation: "symbols-only",
        targetMemoryWritten: false,
        targetFlashVerified: false,
        flashProgramming: false,
        residentIdentityPolicy: "operator-confirmed"
      },
      readOnlyIpc: { status: "MATCHED", matched: true,
        evaluatedConditions: [{ coreId: 0, expression: "ipc.ready", expected: 1, matched: true }] },
      launch: {
        connectedCoreIds: [0, 2]
      }
    });
    expect(result.launch?.created?.sessionId).toEqual(expect.any(String));
    expect(adapter.events.filter(event => event.startsWith("connect:"))).toEqual(["connect:0", "connect:2"]);
    expect(adapter.events.some(event => event.startsWith("load:"))).toBe(false);
    expect(adapter.events.some(event => event.startsWith("prepareFlashLoad:"))).toBe(false);

    await manager.closeDebugSession(result.launch.created.sessionId);
  });

  test("the paired Flash preset pins programming but leaves post-program startup selectable", () => {
    expect(isPairedFlashPreset("f28p65x-paired-flash")).toBe(true);
    expect(isPairedFlashPreset("hybrid30k-dk9-owner-first")).toBe(false);
    expect(isPairedFlashPreset(undefined)).toBe(false);

    const resolved = resolveIpcStartupPreset({ startupPreset: "f28p65x-paired-flash", timeoutMs: 1000 });
    expect(resolved).toMatchObject({
      ...F28P65X_PAIRED_FLASH_STARTUP,
      startupPreset: "f28p65x-paired-flash",
      timeoutMs: 1000
    });
    expect(resolved.loadSequence).toEqual({ mode: "cpu1-then-cpu2", cpu1SettleMs: 250 });
    expect(ipcStartupPreset("f28p65x-paired-flash")).toEqual(F28P65X_PAIRED_FLASH_STARTUP);

    const firmwareOwned = resolveIpcStartupPreset({
      startupPreset: "f28p65x-paired-flash",
      resetType: "default",
      loadSequence: { mode: "cpu1-then-cpu2" },
      runSequence: { runMode: "cpu1_boots_cpu2" }
    });
    expect(firmwareOwned).toMatchObject({
      resetType: "cpu",
      loadSequence: { mode: "cpu1-then-cpu2", cpu1SettleMs: 250 },
      runSequence: { runMode: "cpu1_boots_cpu2" }
    });

    expect(() => resolveIpcStartupPreset({
      startupPreset: "f28p65x-paired-flash",
      resetType: "system"
    })).toThrowError(/conflicts with explicit resetType/);

    expect(() => resolveIpcStartupPreset({
      startupPreset: "f28p65x-paired-flash",
      loadSequence: { mode: "cpu1-run-before-cpu2", cpu1SettleMs: 250 }
    })).toThrowError(/conflicts with explicit loadSequence/);
    // The historical preset still resolves and still selects the CPU1-pre-run mode.
    expect(resolveIpcStartupPreset({ startupPreset: "hybrid30k-dk9-owner-first" }))
      .toMatchObject({ loadSequence: { mode: "cpu1-run-before-cpu2", cpu1SettleMs: 250 } });
    expect(isPairedFlashPreset("hybrid30k-dk9-owner-first")).toBe(false);
  });

  test("resolves the Flash boundary from the linker map when no preset is selected", () => {
    expect(resolvePairedFlashContract({
      startupPreset: null,
      loadMode: "cpu1-then-cpu2",
      ownerCoreId: 0,
      targetCoreId: 2,
      cpu2FlashBanks: [3, 3, 4]
    })).toEqual({
      required: true,
      preset: null,
      source: "cpu2-linker-map",
      ownerCoreId: 0,
      targetCoreId: 2,
      flashBanks: [3, 4]
    });
    expect(resolvePairedFlashContract({
      startupPreset: null,
      loadMode: "cpu1-then-cpu2",
      ownerCoreId: 0,
      targetCoreId: 2,
      cpu2FlashBanks: []
    })).toMatchObject({ required: false, source: "none", flashBanks: [] });
    expect(resolvePairedFlashContract({
      startupPreset: "f28p65x-paired-flash",
      loadMode: "cpu1-then-cpu2",
      ownerCoreId: 0,
      targetCoreId: 2,
      cpu2FlashBanks: []
    })).toMatchObject({ required: true, source: "startup-preset" });
    expect(() => resolvePairedFlashContract({
      startupPreset: null,
      loadMode: "cpu1-run-before-cpu2",
      ownerCoreId: 0,
      targetCoreId: 2,
      cpu2FlashBanks: [3]
    })).toThrowError(/cannot use loadSequence.mode cpu1-run-before-cpu2/);
    expect(() => resolvePairedFlashContract({
      startupPreset: "f28p65x-paired-flash",
      loadMode: "cpu1-run-before-cpu2",
      ownerCoreId: 0,
      targetCoreId: 2,
      cpu2FlashBanks: []
    })).toThrowError(/cannot use loadSequence.mode cpu1-run-before-cpu2/);
  });

  test("the same logical session cannot be reused for a second paired Flash stage", async () => {
    const { adapter, manager, input } = await fixture();
    const service = new DebugWorkflowService(manager, undefined as never);
    expect(service).toBeDefined();

    await manager.beginPairedFlashProgramming(input.sessionId, {
      ownerCoreId: 0, targetCoreId: 2, flashBanks: [3]
    });
    await expect(manager.beginPairedFlashProgramming(input.sessionId, {
      ownerCoreId: 0, targetCoreId: 2, flashBanks: [3]
    })).rejects.toMatchObject({ code: "FlashProgrammingWindowActive" });
    await manager.endPairedFlashProgramming(input.sessionId, { success: true });
    expect(adapter.events).toEqual([]);
  });
});
