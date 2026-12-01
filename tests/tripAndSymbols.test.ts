import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { MockDebugAdapter } from "../src/adapters/MockDebugAdapter.js";
import { DebugSessionManager } from "../src/debug/DebugSessionManager.js";
import { LoadedProgramRegistry } from "../src/debug/LoadedProgramRegistry.js";
import { createC2000ToolInvoker, definitionsForSafetyProfile } from "../src/mcp/tools.js";
import { parseOfdLines, parseOfdFunctions } from "../src/hardware/outSymbols.js";

test("trip capture reads only the requested core's status words and retains partial evidence", async () => {
  const adapter = new MockDebugAdapter();
  const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
  const { sessionId } = await manager.createDebugSession({});
  try {
    await manager.connectTarget(sessionId, 2);
    const read = vi.spyOn(adapter, "readMemory").mockImplementation(async (_s, core, page, addr, bits) => {
      expect([core, page, bits]).toEqual([2, "DATA", 16]);
      if (addr === 0x2c94) throw new Error("read unavailable");
      return addr === 0x2c93 ? 0x85 : addr === 0x2c95 ? 0x40 : 0x202;
    });
    const invoke = (device: string, boardId = "bench", epwm = 17) =>
      createC2000ToolInvoker(manager, { tripBoard: { boardId: "bench", device } })
        .invokeTool("c2000_readEpwmTrip", { sessionId, coreId: 2, boardId, epwm, routes: [
          { source: "DCAEVT1", cmpss: 11, comparator: "high" }, { source: "CBC3", cmpss: 11, comparator: "low" }] });
    expect(await invoke("F28374S")).toMatchObject({ success: false, error: { code: "EpwmTripDeviceUnsupported" } });
    expect(await invoke("F28P65x", "another")).toMatchObject({ success: false, error: { code: "SessionBoardMismatch" } });
    expect(await invoke("F28P65x", "bench", 19)).toMatchObject({ success: false });
    expect(read).not.toHaveBeenCalled();
    expect(await invoke("TMS320F28P650DK9")).toMatchObject({ success: false, partial: true, coreId: 2, firstSource: null,
      registers: [{ raw: 0x85, fields: { INT: true, OST: true, CAPEVT: true, CBC: false } },
        { raw: 0x40, fields: { DCAEVT1: true } }, { raw: null, fields: null }, { raw: 0x202 }],
      routes: [{ latchSet: true, ostFlagSet: true }, { latchSet: true, cbcFlagSet: null }] });
    expect(read.mock.calls.map(call => call[3])).toEqual([0x2c93, 0x2c95, 0x2c94, 0x5b82]);
    read.mockResolvedValue(0);
    expect(await invoke("F28P65x", "bench", 1)).toMatchObject({ success: true, partial: false, registers: [
      { address: 0x3093 }, { address: 0x3095 }, { address: 0x3094 }, { address: 0x5b82 }] });
    expect(definitionsForSafetyProfile("readonly").some(t => t.name === "c2000_readEpwmTrip")).toBe(true);
  } finally { await manager.disposeAllSessions(); }
});

test("OFD attributes lines only inside each sequence, including paths with spaces and repeated PCs", () => {
  expect(parseOfdLines(`
Line Number Program at Offset 00000000
Include Directories
0 /original build
Files
1 control loop.c 0 (unknown) (unknown)
Line Number Program
0x0000f000 1 11 3 Y N N N 0 .text
0x0000f000 1 12 3 Y N N N 0 .text
0x0000f005 1 13 3 Y N N N 0 .text
0x0000f00a 1 13 3 N N N N 0 .text (end)
0x0000ff00 1 90 1 Y N N N 0 .text
0x0000ff01 1 90 1 N N N N 0 .text (end)
`)).toEqual([[0xf000, 0xf005, 12], [0xf005, 0xf00a, 13], [0xff00, 0xff01, 90]]
    .map(([start, end, line]) => ({ start, end, line, sourceFile: "/original build/control loop.c" })));
  expect(parseOfdFunctions('"ISR","C:/source, backup/main.c",0x0000f000,0x0000f00a,10'))
    .toEqual([{ start: 0xf000, end: 0xf00a, name: "ISR", sourceFile: "C:/source, backup/main.c" }]);
});

test("a mismatched symbol load cannot attribute another build's code to a programmed core", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "c2000-image-test-"));
  const manager = new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry());
  try {
    const { sessionId } = await manager.createDebugSession({});
    await manager.connectTarget(sessionId, 0);
    const image = path.join(dir, "image.out");
    const other = path.join(dir, "other.out");
    await writeFile(image, "1");
    await writeFile(other, "2");
    await manager.loadProgram(sessionId, 0, image);
    await manager.loadSymbols(sessionId, 0, other);
    expect(await manager.resolveAddress(sessionId, 0, "0x8000")).toMatchObject({ success: false, partial: true, error: { code: "TargetImageMismatch" } });
    expect(await manager.resolvePc(sessionId, 0)).toMatchObject({ success: true, partial: true, error: { code: "TargetImageMismatch" } });
  } finally { await manager.disposeAllSessions(); await rm(dir, { recursive: true, force: true }); }
});


test("an on-disk rebuild before indexing cannot substitute source lines or a linker map", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "c2000-rebuilt-image-"));
  const manager = new DebugSessionManager(new MockDebugAdapter(), new LoadedProgramRegistry(), undefined, { ccsInstallPath: dir });
  try {
    await mkdir(path.join(dir, "tools/compiler/ti-cgt-c2000_25.11"), { recursive: true });
    const { sessionId } = await manager.createDebugSession({});
    await manager.connectTarget(sessionId, 0);
    const image = path.join(dir, "cpu1.out");
    await writeFile(image, "image A");
    await manager.loadProgramWithMap(sessionId, 0, image, path.join(dir, "cpu1.map"));
    await writeFile(image, "image B");
    expect(await manager.resolveAddress(sessionId, 0, "0x8000")).toMatchObject({
      success: false, partial: true, error: { code: "TargetImageMismatch" }
    });
  } finally { await manager.disposeAllSessions(); await rm(dir, { recursive: true, force: true }); }
});
