import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { BoardWorkerClient } from "../src/boards/BoardWorkerClient.js";
import { BoardWorkerSupervisor } from "../src/boards/BoardWorkerSupervisor.js";
import { BoardRegistry } from "../src/boards/BoardRegistry.js";
import { c2000McpConfigSchema, type C2000McpConfig } from "../src/config/config.schema.js";
import type { BoardWorkerLaunchOptions } from "../src/worker/BoardWorkerRuntime.js";
import type { WorkerHeartbeat } from "../src/worker/WorkerHeartbeat.js";
import { DebugMcpError } from "../src/utils/errors.js";
import { EventRepository } from "../src/storage/repositories/EventRepository.js";
import { BoardRepository } from "../src/storage/repositories/BoardRepository.js";
import { LeaseRepository } from "../src/storage/repositories/LeaseRepository.js";
import { WorkerRepository } from "../src/storage/repositories/WorkerRepository.js";
import { SqliteStore } from "../src/storage/SqliteStore.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

describe("board worker supervisor", () => {
  test("opening a sidebar watch leaves the running variable stream in place", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "c2000-watch-stream-"));
    directories.push(directory);
    const store = await SqliteStore.open(path.join(directory, "state.sqlite"));
    const events = new EventRepository(store);
    const registry = new BoardRegistry(new BoardRepository(store), events, store, new LeaseRepository(store));
    registry.register({ boardId: "board-a", probeSerial: "A", device: "F28P65x", ccxmlPath: "a.ccxml", tags: [] });
    const supervisor = new BoardWorkerSupervisor({
      config: configFor(directory), daemonInstanceId: "daemon-test", registry,
      workers: new WorkerRepository(store), events, factory: options => new FakeWorker(options, false)
    });
    const preempted: string[] = [];
    supervisor.setLowPriorityPreemptor(async (_boardId, tool) => { preempted.push(tool); });
    try {
      const worker = await supervisor.startBoard("board-a");
      const lease = registry.leases.acquire({
        boardId: "board-a", ownerJobId: "session", workerInstanceId: worker.workerInstanceId, ttlMs: 30_000
      });
      const input = { sessionId: "session", __leaseContext: lease.context };
      await supervisor.invokeBoard("board-a", "c2000_openWatchView", input);
      await supervisor.invokeBoard("board-a", "c2000_pause", { ...input, coreId: 0 });
      expect(preempted).toEqual(["c2000_pause"]);
    } finally {
      await supervisor.stopAll();
      store.close();
    }
  });

  test("keeps the daemon startup available when a persisted board CCXML is missing", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "c2000-worker-missing-ccxml-"));
    directories.push(directory);
    const store = await SqliteStore.open(path.join(directory, "state.sqlite"));
    const events = new EventRepository(store);
    const registry = new BoardRegistry(new BoardRepository(store), events, store, new LeaseRepository(store));
    const validCcxml = path.join(directory, "valid.ccxml");
    await writeFile(validCcxml, '<property id="-- Enter the serial number" Value="B"/>');
    registry.register({ boardId: "board-a", probeSerial: "A", device: "F28P65x", ccxmlPath: path.join(directory, "missing.ccxml"), tags: [] });
    registry.register({ boardId: "board-b", probeSerial: "B", device: "F28P65x", ccxmlPath: validCcxml, tags: [] });
    registry.setWorker("board-a", "worker-from-previous-daemon");
    const config = configFor(directory);
    config.adapter = "ccs";
    config.ccs.scriptingMode = "ccs";
    const starts: string[] = [];
    const supervisor = new BoardWorkerSupervisor({
      config, daemonInstanceId: "daemon-test", registry, workers: new WorkerRepository(store), events,
      factory: options => {
        starts.push(options.boardId);
        return new FakeWorker(options, false);
      }
    });
    try {
      await expect(supervisor.startAll()).resolves.toBeUndefined();
      expect(starts).toEqual(["board-b"]);
      expect(registry.get("board-a")).toMatchObject({
        status: "FAILED",
        lastError: { code: "CcxmlProbeBindingFailed", ccxmlPath: path.join(directory, "missing.ccxml") }
      });
      expect(registry.get("board-a").currentWorkerInstanceId).toBeUndefined();
      expect(registry.get("board-b").status).toBe("READY");
      await expect(supervisor.startBoard("board-a")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await supervisor.stopAll();
      store.close();
    }
  });

  test("fenced cleanup cannot clear an isolation quarantine", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "c2000-worker-quarantine-"));
    directories.push(directory);
    const store = await SqliteStore.open(path.join(directory, "state.sqlite"));
    const events = new EventRepository(store);
    const registry = new BoardRegistry(new BoardRepository(store), events, store, new LeaseRepository(store));
    registry.register({ boardId: "board-a", probeSerial: "A", device: "F28P65x", ccxmlPath: "a.ccxml", tags: [] });
    const supervisor = new BoardWorkerSupervisor({ config: configFor(directory),
      daemonInstanceId: "daemon-test", registry, workers: new WorkerRepository(store), events,
      factory: options => new FakeWorker(options, false) });
    try {
      const worker = await supervisor.startBoard("board-a");
      const lease = registry.leases.acquire({ boardId: "board-a", ownerJobId: "job-isolation",
        workerInstanceId: worker.workerInstanceId, ttlMs: 1000 });
      const reason = { code: "DurableSafetyIsolationFailed", jobId: "job-isolation" };
      registry.transition("board-a", "QUARANTINED", reason);
      await supervisor.invokeBoard("board-a", "c2000_closeDebugSession", { __leaseContext: lease.context });
      registry.leases.release(lease.lease.leaseId, lease.leaseToken);
      expect(registry.get("board-a")).toMatchObject({ status: "QUARANTINED", lastError: reason });
      expect(() => registry.leases.acquire({ boardId: "board-a", ownerJobId: "job-next",
        workerInstanceId: worker.workerInstanceId, ttlMs: 1000 })).toThrow();
    } finally {
      await supervisor.stopAll();
      store.close();
    }
  });

  test("coalesces concurrent worker startup into one live route", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "c2000-worker-start-race-"));
    directories.push(directory);
    const store = await SqliteStore.open(path.join(directory, "state.sqlite"));
    const events = new EventRepository(store);
    const registry = new BoardRegistry(new BoardRepository(store), events, store, new LeaseRepository(store));
    registry.register({ boardId: "board-a", probeSerial: "A", device: "F28P65x", ccxmlPath: "a.ccxml", tags: [] });
    let releaseStart!: () => void;
    let workerCreated!: () => void;
    const startGate = new Promise<void>(resolve => { releaseStart = resolve; });
    const created = new Promise<void>(resolve => { workerCreated = resolve; });
    let starts = 0;
    const supervisor = new BoardWorkerSupervisor({
      config: configFor(directory),
      daemonInstanceId: "daemon-test",
      registry,
      workers: new WorkerRepository(store),
      events,
      factory: options => {
        starts += 1;
        workerCreated();
        return new FakeWorker(options, false, startGate);
      }
    });
    try {
      const first = supervisor.startBoard("board-a");
      await created;
      const second = supervisor.startBoard("board-a");
      expect(starts).toBe(1);
      releaseStart();
      const [firstWorker, secondWorker] = await Promise.all([first, second]);
      expect(firstWorker.workerInstanceId).toBe(secondWorker.workerInstanceId);
      expect(supervisor.currentWorker("board-a")?.workerInstanceId).toBe(firstWorker.workerInstanceId);
    } finally {
      await supervisor.stopAll();
      store.close();
    }
  });

  test("preserves resident image identity when a new worker starts", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "c2000-worker-identity-start-"));
    directories.push(directory);
    const store = await SqliteStore.open(path.join(directory, "state.sqlite"));
    const events = new EventRepository(store);
    const registry = new BoardRegistry(new BoardRepository(store), events, store, new LeaseRepository(store));
    registry.register({ boardId: "board-a", probeSerial: "A", device: "F28P65x", ccxmlPath: "a.ccxml", tags: [] });
    registry.recordTargetPrograms("board-a", [{
      coreId: 0,
      programUri: "cpu1.out",
      sha256: "a".repeat(64)
    }]);
    const supervisor = new BoardWorkerSupervisor({
      config: configFor(directory),
      daemonInstanceId: "daemon-test",
      registry,
      workers: new WorkerRepository(store),
      events,
      factory: options => new FakeWorker(options, false)
    });
    try {
      await supervisor.startBoard("board-a");
      expect(registry.targetIdentity("board-a")).toEqual(expect.objectContaining({
        status: "KNOWN",
        reason: "mcp-program-load",
        programs: { "0": expect.objectContaining({ sha256: "a".repeat(64) }) }
      }));
    } finally {
      await supervisor.stopAll();
      store.close();
    }
  });

  test("reconciles a persisted lease before publishing a replacement worker route", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "c2000-worker-stale-lease-reconcile-"));
    directories.push(directory);
    const store = await SqliteStore.open(path.join(directory, "test.sqlite"));
    const events = new EventRepository(store);
    const registry = new BoardRegistry(new BoardRepository(store), events, store, new LeaseRepository(store));
    registry.register({ boardId: "board-a", probeSerial: "A", device: "F28P65x", ccxmlPath: "a.ccxml", tags: [] });
    registry.setWorker("board-a", "worker-old");
    const oldLease = registry.leases.acquire({ boardId: "board-a", ownerJobId: "job-old", workerInstanceId: "worker-old", ttlMs: 60_000 });
    const supervisor = new BoardWorkerSupervisor({
      config: configFor(directory),
      daemonInstanceId: "daemon-test",
      registry,
      workers: new WorkerRepository(store),
      events,
      reconcileWorkerLease: (boardId, workerInstanceId) => registry.reconcileWorkerChange(boardId, workerInstanceId),
      factory: options => new FakeWorker(options, false)
    });

    try {
      const worker = await supervisor.startBoard("board-a");
      expect(worker.workerInstanceId).not.toBe("worker-old");
      expect(registry.get("board-a").currentWorkerInstanceId).toBe(worker.workerInstanceId);
      expect(registry.leases.active("board-a")).toBeUndefined();
      expect(registry.get("board-a").currentLeaseId).toBeUndefined();
      expect(() => registry.leases.validate(oldLease.context)).toThrowError(expect.objectContaining({ code: "LeaseInvalidated" }));
      expect(events.list({ boardId: "board-a" })).toEqual(expect.arrayContaining([
        expect.objectContaining({
          eventType: "BOARD_LEASE_RECONCILED",
          payload: expect.objectContaining({ action: "RECLAIMED_STALE", status: "INVALIDATED" })
        })
      ]));
    } finally {
      await supervisor.stopAll();
      store.close();
    }
  });

  test("command timeout restarts only the affected board worker", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "c2000-worker-supervisor-"));
    directories.push(directory);
    const store = await SqliteStore.open(path.join(directory, "state.sqlite"));
    const events = new EventRepository(store);
    const registry = new BoardRegistry(new BoardRepository(store), events, store, new LeaseRepository(store));
    registry.register({ boardId: "board-a", probeSerial: "A", device: "F28P65x", ccxmlPath: "a.ccxml", tags: [] });
    registry.register({ boardId: "board-b", probeSerial: "B", device: "F28P65x", ccxmlPath: "b.ccxml", tags: [] });
    const starts = new Map<string, number>();
    const clients: FakeWorker[] = [];
    const supervisor = new BoardWorkerSupervisor({
      config: configFor(directory),
      daemonInstanceId: "daemon-test",
      registry,
      workers: new WorkerRepository(store),
      events,
      factory: (options: BoardWorkerLaunchOptions) => {
        starts.set(options.boardId, (starts.get(options.boardId) ?? 0) + 1);
        const client = new FakeWorker(options, options.boardId === "board-a");
        clients.push(client);
        return client;
      }
    });
    try {
      await supervisor.startAll();
      const leaseA = registry.leases.acquire({ boardId: "board-a", ownerJobId: "job-a", workerInstanceId: registry.get("board-a").currentWorkerInstanceId!, ttlMs: 1000 });
      const leaseB = registry.leases.acquire({ boardId: "board-b", ownerJobId: "job-b", workerInstanceId: registry.get("board-b").currentWorkerInstanceId!, ttlMs: 1000 });
      const oldWorkerA = registry.get("board-a").currentWorkerInstanceId!;
      await expect(supervisor.invokeBoard("board-a", "c2000_getTargetState", { __leaseContext: leaseA.context }, 5)).rejects.toMatchObject({ code: "WorkerCommandTimeout" });
      expect(starts.get("board-a")).toBe(2);
      expect(starts.get("board-b")).toBe(1);
      expect(registry.leases.active("board-a")).toBeUndefined();
      expect(registry.get("board-a").currentLeaseId).toBeUndefined();
      expect(() => registry.leases.validate(leaseA.context)).toThrowError(
        expect.objectContaining({ code: "LeaseInvalidated" })
      );
      expect(registry.leases.active("board-b")?.leaseId).toBe(leaseB.lease.leaseId);
      expect(new WorkerRepository(store).get(oldWorkerA)?.status).toBe("STOPPED");
      await expect(supervisor.invokeBoard("board-b", "c2000_getTargetState", { __leaseContext: leaseB.context }, 5)).resolves.toEqual(expect.objectContaining({ success: true, boardId: "board-b" }));
      await expect(supervisor.invokeBoard("board-b", "c2000_launchMulticoreDebugSafe", {
        __leaseContext: leaseB.context,
        cores: [
          { coreId: 0, coreName: "C28xx_CPU1", load: true },
          { coreId: 2, coreName: "C28xx_CPU2", load: true }
        ]
      })).resolves.toEqual(expect.objectContaining({ success: true, boardId: "board-b" }));
      expect(clients.find(client => client.boardId === "board-b")?.invokedTimeouts.at(-1)).toBe(750000);
      expect(clients.filter(client => client.boardId === "board-b" && client.stopped).length).toBe(0);
      expect(events.list({ boardId: "board-a" })).toEqual(expect.arrayContaining([
        expect.objectContaining({ eventType: "WORKER_RESTARTING" })
      ]));
    } finally {
      await supervisor.stopAll();
      store.close();
    }
  });

  test("includes CCS host preparation and resident reconnection in worker timeout budgets", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "c2000-worker-startup-budget-"));
    directories.push(directory);
    const store = await SqliteStore.open(path.join(directory, "state.sqlite"));
    const events = new EventRepository(store);
    const registry = new BoardRegistry(new BoardRepository(store), events, store, new LeaseRepository(store));
    const config = configFor(directory);
    Object.assign(config, {
      adapter: "ccs",
      ccs: { scriptingMode: "ccs", timeouts: { startupMs: 1000 } },
      debugProbe: { startupPreparationMs: 7000 }
    });
    const supervisor = new BoardWorkerSupervisor({
      config,
      daemonInstanceId: "daemon-test",
      registry,
      workers: new WorkerRepository(store),
      events,
      factory: options => new FakeWorker(options, false)
    });

    try {
      expect(supervisor.commandTimeoutMs("c2000_createDebugSession", {})).toBe(38000);
      expect(supervisor.commandTimeoutMs("c2000_runResidentIpcDebug", { timeoutMs: 20 }))
        .toBe(supervisor.commandTimeoutMs("c2000_runIpcAcceptance", { timeoutMs: 20 }) + 60000);
    } finally {
      await supervisor.stopAll();
      store.close();
    }
  });

  test("reports a stale lease route before invoking the worker", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "c2000-worker-lease-route-"));
    directories.push(directory);
    const store = await SqliteStore.open(path.join(directory, "state.sqlite"));
    const events = new EventRepository(store);
    const registry = new BoardRegistry(new BoardRepository(store), events, store, new LeaseRepository(store));
    registry.register({ boardId: "board-a", probeSerial: "A", device: "F28P65x", ccxmlPath: "a.ccxml", tags: [] });
    const clients: FakeWorker[] = [];
    const supervisor = new BoardWorkerSupervisor({
      config: configFor(directory),
      daemonInstanceId: "daemon-test",
      registry,
      workers: new WorkerRepository(store),
      events,
      factory: options => {
        const client = new FakeWorker(options, false);
        clients.push(client);
        return client;
      }
    });
    try {
      await supervisor.startAll();
      const lease = registry.leases.acquire({ boardId: "board-a", ownerJobId: "job-stale", workerInstanceId: "worker-stale", ttlMs: 1000 });
      await expect(supervisor.invokeBoard("board-a", "c2000_getTargetState", { __leaseContext: lease.context })).rejects.toMatchObject({
        code: "LeaseWorkerMismatch",
        details: expect.objectContaining({
          stage: "lease-fence",
          targetAccessAttempted: false,
          expectedWorkerInstanceId: clients[0]?.workerInstanceId,
          receivedWorkerInstanceId: "worker-stale"
        })
      });
      expect(clients[0]?.invocationCount).toBe(0);
    } finally {
      await supervisor.stopAll();
      store.close();
    }
  });
});

class FakeWorker implements BoardWorkerClient {
  readonly processStartTime = new Date().toISOString();
  readonly workerInstanceId: string;
  readonly boardId: string;
  readonly probeSerial: string;
  readonly pid = 1000;
  lastHeartbeatAt?: number;
  onHeartbeat?: (heartbeat: WorkerHeartbeat) => void;
  stopped = false;
  readonly invokedTimeouts: number[] = [];

  invocationCount = 0;

  constructor(options: BoardWorkerLaunchOptions, private readonly shouldTimeout: boolean, private readonly startGate?: Promise<void>) {
    this.workerInstanceId = options.workerInstanceId;
    this.boardId = options.boardId;
    this.probeSerial = options.probeSerial;
  }

  async start(): Promise<void> {
    await this.startGate;
    this.lastHeartbeatAt = Date.now();
  }

  async invokeTool(_toolName: string, _input: unknown, _timeoutMs: number): Promise<Record<string, unknown>> {
    this.invocationCount += 1;
    this.invokedTimeouts.push(_timeoutMs);
    if (this.shouldTimeout) {
      throw new DebugMcpError("WorkerCommandTimeout", "simulated stuck command", { boardId: this.boardId });
    }
    return { success: true, boardId: this.boardId, probeSerial: this.probeSerial, workerInstanceId: this.workerInstanceId };
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }
}

function configFor(directory: string): C2000McpConfig {
  return c2000McpConfigSchema.parse({
    adapter: "mock", ccs: { scriptingMode: "mock" }, target: { name: "F28P65x", coreMap: [{ coreId: 0, coreName: "C28xx_CPU1" }] }, diagnostics: {}, logging: { level: "error" },
    daemon: { enabled: true, host: "127.0.0.1", port: 0, runtimeDir: directory, autoStart: false, startupTimeoutMs: 1000 },
    workers: { heartbeatIntervalMs: 1000, heartbeatTimeoutMs: 5000, defaultCommandTimeoutMs: 5, restartLimit: 5, restartWindowMs: 60000 }
  });
}
