import { expect, test, vi } from "vitest";
import { MockDebugAdapter } from "../src/adapters/MockDebugAdapter.js";
import { DebugSessionManager } from "../src/debug/DebugSessionManager.js";
import { LoadedProgramRegistry } from "../src/debug/LoadedProgramRegistry.js";

test("sidebar clients share timestamped captures, filtered by session, core and expression", async () => {
  const adapter = new MockDebugAdapter();
  const manager = new DebugSessionManager(adapter, new LoadedProgramRegistry());
  const { sessionId } = await manager.createDebugSession({});
  const peer = await manager.createDebugSession({});
  let endpoint: URL;
  try {
    await manager.connectCores(sessionId, [0, 2]);
    const watch = await manager.openWatchView(sessionId, ["speed", "missing"]);
    const view = new URL(watch.url);
    endpoint = new URL("/snapshot", view);
    const options = { headers: { authorization: "Bearer " + view.hash.slice(1) } };
    const snapshot = async () => {
      const res = await fetch(endpoint, options);
      expect(res.status).toBe(200);
      return await res.json() as { cores: Array<{ rows: unknown[] }> };
    };
    expect((await manager.openWatchView(sessionId)).url).toBe(watch.url);
    const other = new URL((await manager.openWatchView(peer.sessionId)).url);
    expect((await fetch(new URL("/snapshot", other), options)).status).toBe(404);
    expect((await fetch(endpoint)).status).toBe(404);
    expect((await fetch(endpoint, { ...options, method: "POST" })).status).toBe(403);
    expect((await snapshot()).cores[0].rows).toEqual([{ name: "PC" }, { name: "speed" }, { name: "missing" }]);
    for (const [coreId, speed] of [[0, 42], [2, 87]]) {
      await manager.assignExpression(sessionId, coreId, "speed", speed);
      await manager.evaluateMany(sessionId, coreId, ["speed", "missing", "excluded"]);
    }
    await manager.resolvePc(sessionId, 0);
    const evaluate = vi.spyOn(adapter, "evaluateExpression");
    const pc = vi.spyOn(adapter, "readPc");
    const [first, second] = await Promise.all([snapshot(), snapshot()]);
    expect(second).toEqual(first);
    expect(evaluate).not.toHaveBeenCalled();
    expect(pc).not.toHaveBeenCalled();
    expect(first.cores[0].rows).toEqual([
      { name: "PC", observedAt: expect.any(String), value: expect.any(String) },
      { name: "speed", observedAt: expect.any(String), value: "42" },
      { name: "missing", observedAt: expect.any(String), error: expect.any(String) }
    ]);
    expect(first.cores[1].rows[1]).toMatchObject({ name: "speed", value: "87" });
    pc.mockRejectedValueOnce(new Error("Core unavailable"));
    await expect(manager.resolvePc(sessionId, 0)).rejects.toThrow("Core unavailable");
    expect((await snapshot()).cores[0].rows[0]).toEqual({
      name: "PC", observedAt: expect.any(String), error: "Core unavailable"
    });
    await manager.resetCore(sessionId, 0, "system");
    expect((await snapshot()).cores[1].rows[1]).toEqual({ name: "speed" });
    await manager.openWatchView(sessionId, []);
    expect((await snapshot()).cores[0].rows).toEqual([{ name: "PC" }]);
  } finally {
    await manager.closeDebugSession(sessionId);
    await manager.closeDebugSession(peer.sessionId);
  }
  await expect(fetch(endpoint!)).rejects.toThrow();
});
