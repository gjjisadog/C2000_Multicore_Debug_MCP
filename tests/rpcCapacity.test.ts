import { randomUUID } from "node:crypto";
import net from "node:net";
import { describe, expect, test, vi } from "vitest";
import { LocalRpcClient, LocalRpcServer, type LocalRpcLimits } from "../src/rpc/RpcServer.js";

const request = () => JSON.stringify({ type: "request", id: randomUUID(), authToken: "test", method: "health", params: {} }) + "\n";
async function connect(port: number) {
  const socket = net.createConnection({ host: "127.0.0.1", port });
  socket.on("error", () => undefined);
  await new Promise<void>(resolve => socket.once("connect", resolve));
  return socket;
}
const closed = (socket: net.Socket) => new Promise<void>(resolve => socket.once("close", () => resolve()));
function makeServer(limits: Partial<LocalRpcLimits>, handle = async () => ({})) {
  return new LocalRpcServer({ host: "127.0.0.1", port: 0, authToken: "test", limits, handle });
}

describe("local RPC capacity", () => {
  test.each([false, true])("rejects oversized UTF-8 frames, newline=%s", async newline => {
    const handle = vi.fn(async () => ({}));
    const server = makeServer({ maxMessageBytes: 256 }, handle);
    const { port } = await server.listen();
    const socket = await connect(port);
    try {
      const ended = closed(socket);
      socket.write("中".repeat(100) + (newline ? "\n" : ""));
      await ended;
      expect(handle).not.toHaveBeenCalled();
    } finally { socket.destroy(); await server.close(); }
  });

  test("accepts multiple valid frames even when their combined size exceeds the frame limit", async () => {
    const handle = vi.fn(async () => ({}));
    const server = makeServer({ maxMessageBytes: 160 }, handle);
    const { port } = await server.listen();
    const socket = await connect(port);
    try {
      socket.write(request().repeat(3));
      await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(3));
    } finally { socket.destroy(); await server.close(); }
  });

  test.each(["connection", "global"])("bounds %s requests and retains disconnected active work", async scope => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const handle = vi.fn(async () => { await gate; return {}; });
    const server = makeServer(scope === "connection" ? { maxInFlightPerConnection: 1 } : { maxInFlightRequests: 1 }, handle);
    const { port } = await server.listen();
    const first = await connect(port);
    let second: net.Socket | undefined;
    try {
      first.write(request());
      await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(1));
      if (scope === "global") { first.destroy(); second = await connect(port); }
      const target = second ?? first;
      const ended = closed(target);
      target.write(request());
      await ended;
      expect(handle).toHaveBeenCalledTimes(1);
    } finally { release(); first.destroy(); second?.destroy(); await server.close(); }
  });

  test("limits open connections", async () => {
    const server = makeServer({ maxConnections: 1 });
    const { port } = await server.listen();
    const first = await connect(port);
    const second = await connect(port);
    try { await closed(second); } finally { first.destroy(); second.destroy(); await server.close(); }
  });

  test("expires idle sockets without interrupting active long requests", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const handle = vi.fn(async () => { await gate; return {}; });
    const server = makeServer({ idleTimeoutMs: 30 }, handle);
    const endpoint = await server.listen();
    const idle = await connect(endpoint.port);
    try {
      const ended = closed(idle);
      const client = new LocalRpcClient({ ...endpoint, authToken: "test" });
      const active = client.request("health", {});
      await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(1));
      await ended;
      release();
      await expect(active).resolves.toEqual({});
    } finally { release(); idle.destroy(); await server.close(); }
  });

  test("bounds partial responses on the client", async () => {
    const server = net.createServer(socket => {
      socket.on("error", () => undefined);
      socket.once("data", () => socket.end("x".repeat(300)));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const client = new LocalRpcClient({ host: "127.0.0.1", port: (server.address() as net.AddressInfo).port, authToken: "test", maxResponseBytes: 256 });
      await expect(client.request("health", {})).rejects.toMatchObject({ code: "DaemonProtocolError", details: { requestSent: true } });
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });
});
