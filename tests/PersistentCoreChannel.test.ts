import net from "node:net";
import { describe, expect, test } from "vitest";
import { PersistentCoreChannel } from "../src/adapters/PersistentCoreChannel.js";

describe("persistent DSS command delivery", () => {
  test.each(["close", "partial", "malformed", "timeout"])("does not replay writes after %s; next explicit command can reconnect", async mode => {
    let executions = 0;
    const sockets = new Set<net.Socket>();
    const server = net.createServer(socket => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.on("error", () => undefined);
      socket.on("data", chunk => {
        const command = JSON.parse(chunk.toString().trim());
        executions++;
        if (executions === 1) {
          if (mode === "close") socket.destroy();
          if (mode === "partial") socket.end('{"status":');
          if (mode === "malformed") socket.write('invalid\n');
          return;
        }
        socket.write(`${JSON.stringify({ requestId: command.requestId, coreId: 0, coreName: "CPU1", status: "OK" })}\n`);
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const channel = new PersistentCoreChannel({ host: "127.0.0.1", port: (server.address() as net.AddressInfo).port, coreId: 0, coreName: "CPU1" });
    try {
      await expect(channel.execute({ name: "writeMemory" }, 100)).rejects.toMatchObject({
        code: mode === "timeout" ? "DssCommandTimeout" : "PersistentChannelDisconnected",
        details: { requestSent: true }
      });
      expect(executions).toBe(1);
      expect(channel.connectionCount).toBe(1);
      await expect(channel.execute({ name: "readMemory" }, 1000)).resolves.toMatchObject({ status: "OK" });
      expect(executions).toBe(2);
      expect(channel.connectionCount).toBe(2);
    } finally {
      await channel.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test("distinguishes a refused connection before command transmission", async () => {
    const server = net.createServer();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    await new Promise<void>(resolve => server.close(() => resolve()));
    const channel = new PersistentCoreChannel({ host: "127.0.0.1", port, coreId: 0, coreName: "CPU1" });
    try {
      await expect(channel.execute({ name: "reset" }, 1000)).rejects.toMatchObject({ details: { requestSent: false } });
    } finally { await channel.close(); }
  });
});
