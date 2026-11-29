import net from "node:net";
import { DebugMcpError, type DebugErrorCode } from "../utils/errors.js";

interface PendingRequest {
  resolve(value: Record<string, any>): void;
  reject(error: unknown): void;
  timer: NodeJS.Timeout;
}

export interface PersistentCoreChannelOptions {
  host: string;
  port: number;
  coreId: number;
  coreName: string;
  context?: () => Record<string, unknown>;
}

/** A request-correlated, reconnectable channel bound to one explicit DSS core. */
export class PersistentCoreChannel {
  private socket?: net.Socket;
  private connecting?: Promise<void>;
  private buffer = "";
  private requestId = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private queue: Promise<unknown> = Promise.resolve();
  private closing = false;
  private connections = 0;

  constructor(private readonly options: PersistentCoreChannelOptions) {}

  get connectionCount(): number { return this.connections; }

  execute(command: Record<string, unknown>, timeoutMs: number): Promise<Record<string, any>> {
    if (this.closing) return Promise.reject(this.error("PersistentChannelDisconnected", "DSS channel is closing"));
    const operation = async () => this.executeOnce(command, timeoutMs);
    const result = this.queue.then(operation, operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.queue.catch(() => undefined);
    this.destroy(this.error("PersistentChannelDisconnected", "DSS channel closed"));
  }

  private async executeOnce(command: Record<string, unknown>, timeoutMs: number) {
    try {
      return await this.send(command, timeoutMs);
    } catch (error) {
      // Once bytes may have reached DSS, the hardware outcome is unknown.
      // Drop the transport; only a subsequent explicit command may reconnect.
      this.destroy(error);
      throw error;
    }
  }

  private async send(command: Record<string, unknown>, timeoutMs: number): Promise<Record<string, any>> {
    const deadline = Date.now() + timeoutMs;
    await this.connect(timeoutMs);
    const requestId = ++this.requestId;
    const payload = JSON.stringify({ ...command, requestId, coreId: this.options.coreId, coreName: this.options.coreName });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(this.error("DssCommandTimeout", "Timed out waiting for DSS response; execution outcome is unknown", {
          requestId, timeoutMs, operation: command.name, requestSent: true
        }));
      }, Math.max(1, deadline - Date.now()));
      this.pending.set(requestId, { resolve, reject, timer });
      this.socket!.write(`${payload}\n`, error => {
        if (error) this.destroy(this.error("PersistentChannelDisconnected", "DSS write failed; execution outcome is unknown", {
          requestSent: true, cause: String(error)
        }));
      });
    });
  }

  private async connect(timeoutMs: number): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<void>((resolve, reject) => {
      const socket = net.createConnection({ host: this.options.host, port: this.options.port });
      const fail = (cause: unknown) => {
        clearTimeout(timer);
        socket.destroy();
        reject(this.error("PersistentChannelDisconnected", "Unable to connect to DSS", { requestSent: false, cause: String(cause) }));
      };
      const timer = setTimeout(() => fail("connection deadline exceeded"), timeoutMs);
      socket.once("error", fail);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.off("error", fail);
        this.socket = socket;
        this.buffer = "";
        this.connections++;
        socket.setEncoding("utf8");
        socket.setNoDelay(true);
        socket.on("data", chunk => { if (this.socket === socket) this.onData(String(chunk)); });
        const disconnected = () => {
          if (this.socket === socket) this.destroy(this.error("PersistentChannelDisconnected", "DSS socket disconnected; execution outcome is unknown", {
            requestSent: this.pending.size > 0
          }));
        };
        socket.on("error", disconnected);
        socket.on("end", disconnected);
        socket.on("close", disconnected);
        resolve();
      });
    }).finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (let index = this.buffer.indexOf("\n"); index >= 0; index = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      try {
        const response = JSON.parse(line) as Record<string, any>;
        const requestId = response.requestId;
        const pending = typeof requestId === "number"
          ? this.pending.get(requestId)
          : this.pending.size === 1 ? this.pending.values().next().value as PendingRequest : undefined;
        if (!pending) continue;
        if (typeof requestId === "number") this.pending.delete(requestId);
        else this.pending.clear();
        clearTimeout(pending.timer);
        if (response.coreId !== undefined && (response.coreId !== this.options.coreId || response.coreName !== this.options.coreName)) {
          pending.reject(this.error("CoreIdentityMismatch", "Persistent channel response core identity mismatch", { response, requestSent: true }));
        } else pending.resolve(response);
      } catch (error) {
        this.destroy(this.error("PersistentChannelDisconnected", "Invalid DSS response; execution outcome is unknown", {
          requestSent: true, cause: String(error)
        }));
      }
    }
  }

  private destroy(error: unknown): void {
    const socket = this.socket;
    this.socket = undefined;
    this.buffer = "";
    socket?.destroy();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private error(code: DebugErrorCode, message: string, details: Record<string, unknown> = {}) {
    return new DebugMcpError(code, message, { host: this.options.host, port: this.options.port, coreId: this.options.coreId, coreName: this.options.coreName, ...this.options.context?.(), ...details });
  }
}
