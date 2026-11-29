import { randomUUID, timingSafeEqual } from "node:crypto";
import net from "node:net";
import { DebugMcpError, toStructuredError } from "../utils/errors.js";
import { rpcRequestSchema, stringifyRpcMessage, type DaemonRpcMethod, type RpcFailureResponse, type RpcRequest, type RpcResponse } from "./RpcProtocol.js";

export interface LocalRpcServerOptions {
  host: "127.0.0.1";
  port: number;
  authToken: string;
  limits?: Partial<LocalRpcLimits>;
  handle(method: DaemonRpcMethod, params: unknown, request: RpcRequest): Promise<unknown>;
}

export interface LocalRpcLimits {
  maxMessageBytes: number;
  maxConnections: number;
  maxInFlightRequests: number;
  maxInFlightPerConnection: number;
  idleTimeoutMs: number;
}

const DEFAULT_LIMITS: LocalRpcLimits = {
  maxMessageBytes: 4 * 1024 * 1024,
  maxConnections: 64,
  maxInFlightRequests: 64,
  maxInFlightPerConnection: 8,
  idleTimeoutMs: 30_000
};
const MAX_RESPONSE_BYTES = 128 * 1024 * 1024;

/**
 * Small newline-delimited local RPC server. It intentionally never listens on
 * a public interface and authenticates every request, including health checks.
 */
export class LocalRpcServer {
  private readonly sockets = new Set<net.Socket>();
  private server?: net.Server;
  private inFlight = 0;
  private readonly limits: LocalRpcLimits;

  constructor(private readonly options: LocalRpcServerOptions) {
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    for (const value of Object.values(this.limits)) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError("RPC limits must be positive safe integers");
    }
  }

  async listen(): Promise<{ host: "127.0.0.1"; port: number }> {
    if (this.server) {
      const address = this.server.address();
      if (address && typeof address !== "string") {
        return { host: "127.0.0.1", port: address.port };
      }
      throw new DebugMcpError("DaemonProtocolError", "Local RPC server is already listening without a TCP address");
    }
    const server = net.createServer(socket => this.attach(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen({ host: this.options.host, port: this.options.port, exclusive: true });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      await this.close();
      throw new DebugMcpError("DaemonProtocolError", "Local RPC server did not receive a TCP address");
    }
    return { host: "127.0.0.1", port: address.port };
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }

  private attach(socket: net.Socket): void {
    if (this.sockets.size >= this.limits.maxConnections) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    socket.setEncoding("utf8");
    socket.setNoDelay(true);
    let inFlight = 0;
    let buffer = "";
    let bufferBytes = 0;
    const armIdleTimeout = () => socket.setTimeout(this.limits.idleTimeoutMs);
    armIdleTimeout();
    socket.on("timeout", () => { if (inFlight === 0) socket.destroy(); });
    socket.on("data", chunk => {
      buffer += chunk;
      bufferBytes += Buffer.byteLength(chunk);
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        const lineBytes = Buffer.byteLength(line);
        if (lineBytes > this.limits.maxMessageBytes) { socket.destroy(); return; }
        buffer = buffer.slice(newline + 1);
        bufferBytes -= lineBytes + 1;
        if (line.trim()) {
          if (inFlight >= this.limits.maxInFlightPerConnection || this.inFlight >= this.limits.maxInFlightRequests) {
            socket.destroy();
            return;
          }
          inFlight++;
          this.inFlight++;
          // Count disconnected requests until their handlers actually finish.
          void this.handleLine(socket, line).catch(() => socket.destroy()).finally(() => {
            inFlight--;
            this.inFlight--;
            if (!socket.destroyed && inFlight === 0) armIdleTimeout();
          });
        }
      }
      if (bufferBytes > this.limits.maxMessageBytes) socket.destroy();
    });
    socket.once("close", () => this.sockets.delete(socket));
    socket.once("error", () => undefined);
  }

  private async handleLine(socket: net.Socket, line: string): Promise<void> {
    let requestId: string = randomUUID();
    let response: RpcResponse;
    try {
      const request = rpcRequestSchema.parse(JSON.parse(line));
      requestId = request.id;
      if (!tokensMatch(this.options.authToken, request.authToken)) {
        throw new DebugMcpError("DaemonAuthenticationFailed", "Local daemon authentication failed");
      }
      response = {
        type: "response",
        id: request.id,
        ok: true,
        result: await this.options.handle(request.method, request.params, request)
      };
    } catch (error) {
      response = failureResponse(requestId, error);
    }
    if (!socket.destroyed) {
      const message = stringifyRpcMessage(response);
      if (Buffer.byteLength(message) > MAX_RESPONSE_BYTES) { socket.destroy(); return; }
      // Retain the request slot until the transport flushes or closes.
      await new Promise<void>(resolve => {
        const done = () => { socket.off("close", done); resolve(); };
        socket.once("close", done);
        socket.write(message, done);
      });
    }
  }
}

export class LocalRpcClient {
  constructor(
    private readonly options: { host: "127.0.0.1"; port: number; authToken: string; timeoutMs?: number; maxResponseBytes?: number }
  ) {}

  async request(method: DaemonRpcMethod, params: unknown, timeoutOverrideMs?: number): Promise<unknown> {
    const id = randomUUID();
    const timeoutMs = timeoutOverrideMs ?? this.options.timeoutMs ?? 5000;
    return new Promise<unknown>((resolve, reject) => {
      const socket = net.createConnection({ host: this.options.host, port: this.options.port });
      let buffer = "";
      let responseBytes = 0;
      let settled = false;
      let connected = false;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        callback();
      };
      socket.setEncoding("utf8");
      socket.setNoDelay(true);
      // An absolute deadline must not be extended by partial response data.
      const timer = setTimeout(() => finish(() => reject(new DebugMcpError(
        connected ? "DaemonRequestTimeout" : "DaemonUnavailable",
        connected
          ? `Timed out waiting for c2000-debugd response after ${timeoutMs}ms`
          : `Timed out connecting to c2000-debugd after ${timeoutMs}ms`,
        { host: this.options.host, port: this.options.port, method, timeoutMs, requestSent: connected }
      ))), timeoutMs);
      const interrupted = (cause: string) => finish(() => reject(new DebugMcpError(
        connected ? "DaemonRequestInterrupted" : "DaemonUnavailable",
        connected
          ? `c2000-debugd connection ended before a complete response; execution outcome is unknown: ${cause}`
          : `Unable to connect to c2000-debugd: ${cause}`,
        { host: this.options.host, port: this.options.port, method, requestSent: connected }
      )));
      socket.once("error", error => interrupted(error.message));
      socket.once("end", () => interrupted("end of stream"));
      socket.once("close", () => interrupted("socket closed"));
      socket.on("data", chunk => {
        responseBytes += Buffer.byteLength(chunk);
        if (responseBytes > (this.options.maxResponseBytes ?? MAX_RESPONSE_BYTES)) {
          finish(() => reject(new DebugMcpError("DaemonProtocolError", "Local RPC response exceeds the size limit", { requestSent: connected })));
          return;
        }
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        const line = buffer.slice(0, newline);
        try {
          const response = JSON.parse(line) as RpcResponse;
          if (response.type !== "response" || response.id !== id || typeof response.ok !== "boolean") {
            throw new DebugMcpError("DaemonProtocolError", "Received an invalid local daemon RPC response");
          }
          if (!response.ok) {
            throw new DebugMcpError(response.error.code as DebugMcpError["code"], response.error.message, response.error.details);
          }
          finish(() => resolve(response.result));
        } catch (error) {
          finish(() => reject(error));
        }
      });
      socket.once("connect", () => {
        connected = true;
        socket.write(stringifyRpcMessage({
          type: "request",
          id,
          method,
          authToken: this.options.authToken,
          params
        }));
      });
    });
  }
}

function failureResponse(id: string, error: unknown): RpcFailureResponse {
  return { type: "response", id, ok: false, error: toStructuredError(error) };
}

function tokensMatch(expected: string, actual: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(actual, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}
