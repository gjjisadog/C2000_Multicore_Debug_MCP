import path from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DebugSessionManager } from "../src/debug/DebugSessionManager.js";
import { LoadedProgramRegistry } from "../src/debug/LoadedProgramRegistry.js";
import { MockDebugAdapter } from "../src/adapters/MockDebugAdapter.js";
import { CcsScriptingAdapter } from "../src/adapters/CcsScriptingAdapter.js";
import { type CcsScriptingBridge, type CcsScriptingCommand } from "../src/adapters/CcsScriptingBridge.js";
import { dssDebugControlSource } from "../src/adapters/DssDebugControlSource.js";
import { persistentServerScriptSource } from "../src/adapters/PersistentDssBridge.js";
import { managedBreakpointSchema, addBreakpointSchema, runToBreakpointSchema, stepCoreSchema } from "../src/debug/DebugControlSchemas.js";
import { createC2000ToolInvoker, definitionsForSafetyProfile, definitionsForDynamicExposure } from "../src/mcp/tools.js";

const managers: DebugSessionManager[] = [];
afterEach(async () => { for (const manager of managers.splice(0)) await manager.disposeAllSessions(); });
async function fixture() {
  const adapter = new MockDebugAdapter({ expressionValues: { counter: { value: "17", type: "uint16_t" } } });
  const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
  managers.push(manager);
  const { sessionId } = await manager.createDebugSession({});
  await manager.connectTarget(sessionId, 0);
  await manager.connectTarget(sessionId, 2);
  await manager.haltCore(sessionId, 0);
  await manager.haltCore(sessionId, 2);
  const invoker = createC2000ToolInvoker(manager);
  return { adapter, manager, sessionId, invoker, call: (name: string, args: Record<string, unknown> = {}) =>
    invoker.invokeTool(`c2000_${name}`, { sessionId, coreId: 0, ...args }) };
}

describe("core-scoped breakpoint and stepping tools", () => {
  test.each([
    { kind: "function", symbol: "controlISR" },
    { kind: "source", sourceFile: "control.c", line: 32 },
    { kind: "address", address: "0x80000" }
  ])("adds and lists $kind breakpoints; refuses other-core/session IDs", async location => {
    const f = await fixture();
    const added = await f.call("addBreakpoint", { location });
    expect(added).toMatchObject({ success: true, sessionId: f.sessionId, coreId: 0, coreName: "C28xx_CPU1", breakpoint: { location: location.kind === "source" ? { ...location, sourceFile: path.resolve(location.sourceFile!) } : location, hardware: true } });
    const breakpointId = managedBreakpointSchema.parse(added.breakpoint).breakpointId;
    expect((await f.call("listBreakpoints")).breakpoints).toHaveLength(1);
    expect((await f.call("listBreakpoints", { coreId: 2 })).breakpoints).toEqual([]);
    expect(await f.call("removeBreakpoint", { coreId: 2, breakpointId })).toMatchObject({ success: false, error: { code: "BreakpointNotFound" } });
    const other = await f.manager.createDebugSession({});
    await f.manager.connectTarget(other.sessionId, 0); await f.manager.haltCore(other.sessionId, 0);
    expect(await f.call("runToBreakpoint", { sessionId: other.sessionId, breakpointId })).toMatchObject({ success: false, error: { code: "BreakpointNotFound" } });
    expect(await f.call("removeBreakpoint", { breakpointId })).toMatchObject({ success: true, removed: true });
    expect((await f.call("listBreakpoints")).breakpoints).toEqual([]);
  });

  test.each(["into", "over", "out"])("steps %s and captures variables without affecting CPU2", async mode => {
    const f = await fixture();
    await f.manager.runCore(f.sessionId, 2);
    const before = await f.manager.getTargetState(f.sessionId, 2);
    const stepped = await f.call("stepCore", { mode, expressions: ["counter"] });
    expect(stepped).toMatchObject({ success: true, mode, state: "Halted", captureComplete: true, results: [{ expression: "counter", success: true, value: "17" }] });
    expect(await f.manager.getTargetState(f.sessionId, 2)).toEqual(before);
  });

  test("captures variables after halt and distinguishes unresolved source-line attribution", async () => {
    const f = await fixture();
    const added = await f.call("addBreakpoint", { location: { kind: "address", address: "0x80000" } });
    expect(await f.call("runToBreakpoint", { breakpointId: managedBreakpointSchema.parse(added.breakpoint).breakpointId, expressions: ["counter"] })).toMatchObject({
      success: true, state: "Halted", pc: "0x80000", breakpointHit: true, hitVerification: "pc-match", captureComplete: true
    });
    const source = await f.call("addBreakpoint", { location: { kind: "source", sourceFile: "control.c", line: 1 } });
    expect(await f.call("runToBreakpoint", { breakpointId: managedBreakpointSchema.parse(source.breakpoint).breakpointId })).toMatchObject({ breakpointHit: null, hitVerification: "unavailable" });
  });

  test("reports a different halt as a failed breakpoint wait while preserving captured evidence", async () => {
    const f = await fixture();
    vi.spyOn(f.adapter, "debugControl").mockResolvedValue({
      operation: "runToBreakpoint", expectedBreakpointId: "bp-expected", breakpointHit: false,
      hitVerification: "pc-mismatch", state: "Halted", pc: "0x1000", results: [], captureComplete: true
    });
    expect(await f.call("runToBreakpoint", { breakpointId: "bp-expected" })).toMatchObject({
      success: false, error: { code: "BreakpointNotHit" }, pc: "0x1000", breakpointHit: false, state: "Halted"
    });
  });

  test("requires explicit halt and respects open Flash boundaries for all mutations", async () => {
    const f = await fixture();
    const control = vi.spyOn(f.adapter, "debugControl");
    await f.manager.runCore(f.sessionId, 0);
    expect(await f.call("stepCore", { mode: "into" })).toMatchObject({ success: false, error: { code: "CoreNotHalted" } });
    expect(control).not.toHaveBeenCalled();
    await f.manager.haltCore(f.sessionId, 0);
    await f.manager.beginPairedFlashProgramming(f.sessionId, { ownerCoreId: 0, targetCoreId: 2, flashBanks: [1] });
    for (const [name, args] of [
      ["addBreakpoint", { location: { kind: "address", address: "0x80000" } }],
      ["removeBreakpoint", { breakpointId: "bp-missing" }], ["stepCore", { mode: "over" }], ["runToBreakpoint", { breakpointId: "bp-missing" }]
    ] as const) expect(await f.call(name, args)).toMatchObject({ success: false, error: { code: "FlashProgrammingWindowActive" } });
    expect(control).not.toHaveBeenCalled();
    await f.manager.endPairedFlashProgramming(f.sessionId, { success: true });
  });

  test("disables mutations in readonly and exposes the tools through debug.manual", () => {
    const readonly = definitionsForSafetyProfile("readonly").map(item => item.name);
    expect(readonly).toContain("c2000_listBreakpoints");
    for (const name of ["addBreakpoint", "removeBreakpoint", "stepCore", "runToBreakpoint"]) expect(readonly).not.toContain(`c2000_${name}`);
    expect(definitionsForDynamicExposure("safe", "agent", ["debug.manual"]).map(item => item.name)).toEqual(expect.arrayContaining([
      "c2000_addBreakpoint", "c2000_listBreakpoints", "c2000_removeBreakpoint", "c2000_stepCore", "c2000_runToBreakpoint"
    ]));
  });

  test("bounds and validates location, step mode and capture requests", () => {
    const identity = { sessionId: "s", coreId: 0 };
    expect(addBreakpointSchema.safeParse({ ...identity, location: { kind: "source", sourceFile: "a.c", line: 0 } }).success).toBe(false);
    expect(addBreakpointSchema.safeParse({ ...identity, location: { kind: "address", address: "PC + 1" } }).success).toBe(false);
    expect(addBreakpointSchema.safeParse({ ...identity, location: { kind: "function", symbol: "f()" } }).success).toBe(false);
    expect(stepCoreSchema.safeParse({ ...identity, mode: "restart" }).success).toBe(false);
    expect(stepCoreSchema.safeParse({ ...identity, mode: "into", expressions: Array(33).fill("x") }).success).toBe(false);
    expect(runToBreakpointSchema.safeParse({ ...identity, breakpointId: "bp-1", timeoutMs: 30_001 }).success).toBe(false);
  });

  test("fails explicitly for adapters without debug control", async () => {
    const f = await fixture();
    f.adapter.debugControl = undefined as never;
    expect(await f.call("stepCore", { mode: "out" })).toMatchObject({ success: false, error: { code: "DebugControlUnsupported" } });
  });

  test("does not accept an adapter completion for a different request", async () => {
    const f = await fixture();
    vi.spyOn(f.adapter, "debugControl").mockResolvedValue({ operation: "stepCore", mode: "over", state: "Halted", pc: "0x0", results: [], captureComplete: true });
    expect(await f.call("stepCore", { mode: "into" })).toMatchObject({ success: false, error: { code: "DebugControlIncomplete" } });
    expect(await f.call("stepCore", { mode: "over", expressions: ["counter"] })).toMatchObject({ success: false, error: { code: "DebugControlIncomplete" } });
  });
});

function nativeFixture(options: { noHardware?: boolean; neverHalt?: boolean; otherHalt?: boolean } = {}) {
  let pc = 0;
  let halted = true;
  let now = 0;
  let nextId = 0;
  const removed: number[] = [];
  const step = vi.fn((_mode: string) => { pc += 2; });
  const add = vi.fn(() => nextId++);
  const session = {
    breakpoint: {
      getTypes: () => options.noHardware ? ["Software Breakpoint"] : ["Software Breakpoint", "Hardware Breakpoint"],
      createProperties: vi.fn((type: number) => {
        expect(type).toBe(1);
        return { setString: vi.fn(), setNumeric: vi.fn(), setSourceLocation: vi.fn() };
      }),
      add, remove: (id: number) => { removed.push(id); }
    },
    target: {
      isConnected: () => true, isHalted: () => halted,
      sourceStep: { into: () => step("into"), over: () => step("over"), out: () => step("out") },
      runAsynch: vi.fn(() => { halted = !options.neverHalt; pc = options.otherHalt ? 0x1000 : 0x80000; })
    },
    symbol: { getAddress: () => 0x80000 },
    expression: { evaluate: (expression: string) => {
      if (expression === "PC") return pc;
      if (expression === "missing") throw new Error("symbol absent");
      return 17;
    } }
  };
  const helper = runInNewContext(`${dssDebugControlSource}; ({ handleDebugControl, clearManagedBreakpoints });`, {
    java: { lang: { System: { nanoTime: () => (now += 10_000_000) }, Thread: { sleep: vi.fn() } } }
  });
  const invoke = (debugRequest: Record<string, unknown>, coreId = 0) => helper.handleDebugControl(session, { coreId, debugRequest });
  return { session, removed, step, add, invoke, clear: () => helper.clearManagedBreakpoints(session, 0) };
}

describe("DSS debug-control helper against simulated native APIs", () => {
  test.each([
    { kind: "function", symbol: "main" }, { kind: "source", sourceFile: "a.c", line: 2 }, { kind: "address", address: "0x80000" }
  ])("uses hardware properties for $kind and preserves ownership", location => {
    const f = nativeFixture();
    const result = f.invoke({ operation: "addBreakpoint", location, token: "bp-1" });
    expect(result.breakpoint).toMatchObject({ breakpointId: "bp-1", hardware: true, location });
    expect(f.invoke({ operation: "listBreakpoints" }, 2).breakpoints).toEqual([]);
    expect(() => f.invoke({ operation: "removeBreakpoint", breakpointId: "bp-1" }, 2)).toThrow(/does not belong/);
    f.clear();
    expect(f.removed).toEqual([0]);
    expect(f.invoke({ operation: "listBreakpoints" }).breakpoints).toEqual([]);
  });

  test("refuses software fallback and negative native creation handles", () => {
    const unsupported = nativeFixture({ noHardware: true });
    expect(() => unsupported.invoke({ operation: "addBreakpoint", token: "bp-1", location: { kind: "address", address: "0x0" } })).toThrow(/software fallback is disabled/);
    expect(unsupported.add).not.toHaveBeenCalled();
    const failed = nativeFixture(); failed.add.mockReturnValue(-1);
    expect(() => failed.invoke({ operation: "addBreakpoint", token: "bp-1", location: { kind: "address", address: "0x0" } })).toThrow(/did not confirm/);
    expect(failed.invoke({ operation: "listBreakpoints" }).breakpoints).toEqual([]);
  });

  test.each(["into", "over", "out"])("invokes sourceStep.%s and keeps per-variable errors", mode => {
    const f = nativeFixture();
    const result = f.invoke({ operation: "stepCore", mode, expressions: ["counter", "missing"] });
    expect(f.step).toHaveBeenCalledTimes(1);
    expect(f.step).toHaveBeenCalledWith(mode);
    expect(result).toMatchObject({ state: "Halted", pc: "0x2", captureComplete: false, results: [
      { expression: "counter", success: true, value: "17" }, { expression: "missing", success: false }
    ] });
  });

  test.each([false, true])("reports PC match honestly, other stop=%s", otherHalt => {
    const f = nativeFixture({ otherHalt });
    f.invoke({ operation: "addBreakpoint", token: "bp-1", location: { kind: "address", address: "0x80000" } });
    expect(f.invoke({ operation: "runToBreakpoint", breakpointId: "bp-1", expressions: ["counter"], timeoutMs: 50 })).toMatchObject({
      state: "Halted", breakpointHit: !otherHalt, hitVerification: otherHalt ? "pc-mismatch" : "pc-match"
    });
  });

  test("timeout never replays run or invents a halt/capture", () => {
    const f = nativeFixture({ neverHalt: true });
    f.invoke({ operation: "addBreakpoint", token: "bp-1", location: { kind: "address", address: "0x80000" } });
    expect(() => f.invoke({ operation: "runToBreakpoint", breakpointId: "bp-1", expressions: [], timeoutMs: 50 })).toThrow(/may still be running/);
    expect(f.session.target.runAsynch).toHaveBeenCalledTimes(1);
    expect(f.session.target.isHalted()).toBe(false);
  });

  test("embeds the tested helper in persistent DSS and clears managed breakpoints before loads", () => {
    const script = persistentServerScriptSource("json2.js");
    expect(script).toContain(dssDebugControlSource);
    expect(script).toMatch(/command.name === "load"\) \{\s+clearManagedBreakpoints/);
    expect(script).toMatch(/command.name === "loadSymbols"\) \{\s+clearManagedBreakpoints/);
  });
});

describe("CCS bridge routing", () => {
  test("routes exact core identity, unique tokens and completion validation", async () => {
    const commands: CcsScriptingCommand[] = [];
    const bridge: CcsScriptingBridge = {
      supportsDebugControl: true,
      execute: async command => {
        commands.push(command);
        return { coreId: command.coreId, coreName: command.coreName, operation: "addBreakpoint", breakpoint: {
          breakpointId: command.debugRequest!.token, location: { kind: "function", symbol: "main" }, address: "0x80000", hardware: true
        } };
      }
    };
    const adapter = new CcsScriptingAdapter({}, bridge);
    const session = await adapter.createSession({ sessionName: "native", ccxmlPath: "board.ccxml", coreMap: [{ coreId: 2, coreName: "C28xx_CPU2" }] });
    const first = await adapter.debugControl(session, 2, { operation: "addBreakpoint", location: { kind: "function", symbol: "main" } });
    const second = await adapter.debugControl(session, 2, { operation: "addBreakpoint", location: { kind: "function", symbol: "main" } });
    expect(commands[0]).toMatchObject({ coreId: 2, coreName: "C28xx_CPU2", operation: "debugControl" });
    expect(first.operation === "addBreakpoint" && second.operation === "addBreakpoint" && first.breakpoint.breakpointId !== second.breakpoint.breakpointId).toBe(true);
    const wrong = new CcsScriptingAdapter({}, { supportsDebugControl: true, execute: async () => ({ coreId: 0, coreName: "CPU1" }) });
    await expect(wrong.debugControl(session, 2, { operation: "listBreakpoints" })).rejects.toMatchObject({ code: "CoreIdentityMismatch" });
    const stateless = new CcsScriptingAdapter({}, { execute: vi.fn() });
    await expect(stateless.debugControl(session, 2, { operation: "listBreakpoints" })).rejects.toMatchObject({ code: "DebugControlUnsupported" });
  });
});
