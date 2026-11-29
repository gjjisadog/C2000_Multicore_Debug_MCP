import net from "node:net";
import { performance } from "node:perf_hooks";
import { PersistentCoreChannel } from "../src/adapters/PersistentCoreChannel.js";

const iterations = Number(process.env.C2000_BENCHMARK_ITERATIONS ?? 200);
if (!Number.isSafeInteger(iterations) || iterations < 10 || iterations > 100_000) {
  throw new RangeError("C2000_BENCHMARK_ITERATIONS must be an integer between 10 and 100000");
}
let connections = 0;
let commands = 0;
const sockets = new Set<net.Socket>();
const server = net.createServer(socket => {
  connections++;
  sockets.add(socket);
  socket.setEncoding("utf8");
  socket.setNoDelay(true);
  socket.once("close", () => sockets.delete(socket));
  socket.on("error", () => undefined);
  let buffer = "";
  socket.on("data", chunk => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const command = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      commands++;
      socket.write(`${JSON.stringify({ requestId: command.requestId, coreId: 0, coreName: "CPU1", value: 42 })}\n`);
    }
  });
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const endpoint = { host: "127.0.0.1", port: (server.address() as net.AddressInfo).port, coreId: 0, coreName: "CPU1" };
const makeChannel = () => new PersistentCoreChannel(endpoint);
const read = (channel: PersistentCoreChannel) => channel.execute({ name: "readPc" }, 5000);

async function measure(persistent: boolean) {
  const beforeConnections = connections;
  const beforeCommands = commands;
  const latency: number[] = [];
  const rssBefore = process.memoryUsage().rss;
  let maxObservedRss = rssBefore;
  const shared = persistent ? makeChannel() : undefined;
  const started = performance.now();
  try {
    for (let index = 0; index < iterations; index++) {
      const channel = shared ?? makeChannel();
      const requestStarted = performance.now();
      try { await read(channel); } finally { if (!shared) await channel.close(); }
      latency.push(performance.now() - requestStarted);
      maxObservedRss = Math.max(maxObservedRss, process.memoryUsage().rss);
    }
  } finally {
    await shared?.close();
  }
  const durationMs = performance.now() - started;
  latency.sort((a, b) => a - b);
  const percentile = (fraction: number) => latency[Math.ceil(latency.length * fraction) - 1]!;
  return {
    commandCount: commands - beforeCommands,
    tcpConnections: connections - beforeConnections,
    durationMs,
    latencyMs: { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: latency[latency.length - 1] },
    rssBytes: { before: rssBefore, after: process.memoryUsage().rss, maxObserved: maxObservedRss }
  };
}

try {
  const warmup = makeChannel();
  try { for (let index = 0; index < 20; index++) await read(warmup); } finally { await warmup.close(); }
  const baseline = await measure(false);
  const optimized = await measure(true);
  process.stdout.write(`${JSON.stringify({
    evidenceLevel: "MOCK", transport: "loopback TCP", iterations,
    notes: "Same commands in both modes; compares fresh connections with a persistent channel. RSS includes the mock server; sequential runs are not isolated hardware measurements.",
    baseline, optimized
  }, null, 2)}\n`);
} finally {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
