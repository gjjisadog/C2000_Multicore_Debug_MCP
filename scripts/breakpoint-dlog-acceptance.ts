import assert from "node:assert/strict";
import { assertCoreIsolation, type MulticoreSnapshotLike } from "../src/debug/isolationAssertions.js";
import { dlogCaptureSchema } from "../src/observability/DlogSchemas.js";

export function checkFixtureDlog(raw: unknown, boardId: string, sessionId: string) {
  const capture = dlogCaptureSchema.parse(raw);
  assert.equal(capture.evidenceClassification, "HARDWARE_TARGET");
  assert.equal(capture.sessionId, sessionId);
  assert.equal(capture.boardId, boardId);
  assert.equal(capture.coreId, 0);
  assert.equal(capture.coreName, "C28xx_CPU1");
  assert.equal(capture.captureCompleteness, "COMPLETE");
  assert.equal(capture.consistency.status, "CONSISTENT");
  assert.equal(capture.sampleCount, 4);
  assert.equal(capture.rawIndices.writeIndex, 2);
  assert.equal(capture.rawIndices.triggerIndex, 0);
  assert.deepEqual(capture.normalizedOrder, [2, 3, 0, 1]);
  assert.deepEqual(capture.channels.map(({ name, values }) => ({ name, values })), [
    { name: "A", values: [2, 3, 4, 5] }, { name: "B", values: [102, 103, 104, 105] }
  ]);
  return capture;
}

type Reply = Record<string, any>;
type Call = (name: string, args: Record<string, unknown>) => Promise<Reply>;

export async function verifyBreakpointDlog(call: Call, boardId: string, sessionId: string, expectedPc: number, before: MulticoreSnapshotLike) {
  const core = { sessionId, coreId: 0 };
  const cpu1 = before.cores.find(c => c.coreId === 0);
  assert(cpu1?.pc && Number(cpu1.pc) !== expectedPc, "CPU1 must start before the fixture breakpoint");
  assert(before.cores.some(c => c.coreId === 2 && c.connected && c.state === "Halted" && c.pc));
  const added = await call("c2000_addBreakpoint", { ...core, location: { kind: "function", symbol: "fixtureStop" } });
  const breakpointId = added.breakpoint.breakpointId;
  assert.equal(added.breakpoint.hardware, true);
  assert.match(added.breakpoint.address, /^0x[0-9a-f]+$/i);
  assert.equal(Number(added.breakpoint.address), expectedPc, "DSS and the CPU1 linker map disagree on fixtureStop");
  const stopped = await call("c2000_runToBreakpoint", { ...core, breakpointId, expressions: ["fixtureReady"], timeoutMs: 10000 });
  assert.equal(stopped.sessionId, sessionId);
  assert.equal(stopped.coreId, 0);
  assert.equal(stopped.coreName, "C28xx_CPU1");
  assert.equal(stopped.state, "Halted");
  assert.equal(stopped.expectedBreakpointId, breakpointId);
  assert.equal(stopped.breakpointHit, true);
  assert.equal(stopped.hitVerification, "pc-match");
  assert.equal(Number(stopped.pc), expectedPc);
  assert.equal(stopped.captureComplete, true);
  assert.equal(stopped.results.length, 1);
  const [sentinel] = stopped.results;
  assert(sentinel.success && sentinel.expression === "fixtureReady" && Number(sentinel.value) === 0x5a3c,
    "The fixture must publish its sentinel before entering fixtureStop");

  const after = await call("c2000_getMulticoreSnapshot", { sessionId });
  assert.equal(after.sessionId, sessionId);
  assert.equal(Number(after.cores.find((c: { coreId: number }) => c.coreId === 0)?.pc), expectedPc);
  const isolation = assertCoreIsolation({ label: "CPU1 fixture breakpoint", before, after: { cores: after.cores },
    targetCoreId: 0, expectedTargetState: "Halted" });
  assert.deepEqual(isolation.peerCoreIds, [2]);
  const dlog = await call("c2000_readDlogBuffer", {
    ...core, boardId, bufferSymbol: "fixtureA", stateSymbol: "fixtureReady", writeIndexSymbol: "fixtureNext",
    triggerIndexSymbol: "fixtureTrigger", sampleCount: 4, sampleRateHz: 1, layout: "structure-of-arrays",
    channels: [{ name: "A", symbol: "fixtureA", type: "uint16" }, { name: "B", symbol: "fixtureB", type: "uint16" }]
  });
  const capture = checkFixtureDlog(dlog.capture, boardId, sessionId);
  assert.equal(capture.adapterSessionId, stopped.adapterSessionId);
  await call("c2000_removeBreakpoint", { ...core, breakpointId });
  return { expectedPc, stopped, after, isolation, capture };
}
