import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { EvaluateResult } from "../debug/types.js";
import type { CoreSession } from "../debug/CoreSession.js";
import { watchPage } from "./watchPage.js";

interface Reading {
  value?: string;
  error?: string;
  observedAt: string;
}

/** One loopback viewer per logical session. HTTP requests only see captured values. */
export class DebugWatchView {
  private readonly token = randomBytes(32).toString("hex");
  private names = new Set(["PC"]);
  private readonly readings = new Map<number, Map<string, Reading>>();
  private readonly server = createServer((request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    if (request.headers.host !== this.authority || request.method !== "GET") {
      response.writeHead(403).end();
    } else if (request.url === "/") {
      response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'");
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(watchPage);
    } else if (request.url === "/snapshot" && request.headers.authorization === `Bearer ${this.token}`) {
      const cores = Array.from(this.cores.values(), core => ({
        coreId: core.coreId, coreName: core.coreName, state: core.state,
        rows: Array.from(this.names, name => ({ name, ...this.readings.get(core.coreId)?.get(name) }))
      }));
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        sessionId: this.sessionId, adapter: this.adapter, cores
      }));
    } else {
      response.writeHead(404).end();
    }
  });
  private authority = "";

  constructor(
    private readonly sessionId: string,
    private readonly adapter: string,
    private readonly cores: ReadonlyMap<number, CoreSession>
  ) {}

  async open(expressions?: string[]): Promise<string> {
    if (!this.server.listening) {
      await new Promise<void>((resolve, reject) => {
        this.server.once("error", reject);
        this.server.listen(0, "127.0.0.1", () => {
          this.server.off("error", reject);
          resolve();
        });
      });
      this.authority = `127.0.0.1:${(this.server.address() as AddressInfo).port}`;
      this.server.unref();
    }
    if (expressions !== undefined) {
      this.names = new Set(["PC", ...expressions]);
      for (const rows of this.readings.values()) {
        for (const name of rows.keys()) if (!this.names.has(name)) rows.delete(name);
      }
    }
    return `http://${this.authority}/#${this.token}`;
  }

  capture(coreId: number, results: EvaluateResult[]): void {
    const observedAt = new Date().toISOString();
    for (const { expression, success, value, error } of results) {
      if (!this.names.has(expression)) continue;
      let rows = this.readings.get(coreId);
      if (!rows) {
        rows = new Map();
        this.readings.set(coreId, rows);
      }
      rows.set(expression, success ? { value, observedAt } : { error: error?.message ?? "Read failed", observedAt });
    }
  }

  clear(coreId?: number): void {
    if (coreId === undefined) this.readings.clear();
    else this.readings.delete(coreId);
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
    this.readings.clear();
  }
}
