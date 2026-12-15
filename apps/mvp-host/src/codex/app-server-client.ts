import type { SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { ManagedProcessRegistry, type ProcessStopResult } from "../lifecycle/managed-process-registry.js";
import type { ManagedChildHandle } from "../lifecycle/managed-child-handle.js";
import { PRODUCER_STOP_DEADLINE_MS } from "../lifecycle/host-lifecycle.js";
import { JsonlDecoder } from "./jsonl-decoder.js";

export type JsonRpcId = string | number;
export type JsonObject = Record<string, unknown>;

export type AppServerNotification = {
  method: string;
  params: JsonObject;
};

export type AppServerRequest = AppServerNotification & {
  id: JsonRpcId;
};

export type AppServerClientHandlers = {
  onNotification(notification: AppServerNotification): void;
  onRequest(request: AppServerRequest): void;
  onExit(error: Error): void;
};

export interface AppServerClient {
  start(): Promise<void>;
  reportedRuntimeVersion?(): string | undefined;
  request<T = JsonObject>(method: string, params?: JsonObject, timeoutMs?: number): Promise<T>;
  /** Writes on the existing peer and checks the target immediately before sending. */
  requestExisting?<T = JsonObject>(method: string, params: JsonObject, timeoutMs: number, beforeWrite: (id: JsonRpcId) => void): Promise<T>;
  notify(method: string, params?: JsonObject): void;
  respond(id: JsonRpcId, result: JsonObject): boolean;
  respondError(id: JsonRpcId, code: number, message: string): boolean;
  close(): void;
  closeAndWait?(deadlineMs?: number): Promise<ProcessStopResult>;
}

export type AppServerClientFactory = (handlers: AppServerClientHandlers, context?: import("../provider/types.js").DispatchContext) => AppServerClient;

type PendingRequest = {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
};

type RpcErrorShape = { code?: unknown; message?: unknown; data?: unknown };
const MAX_RPC_LINE_BYTES = 2 * 1024 * 1024;

export class CodexAppServerRpcError extends Error {
  readonly code: number | undefined;
  readonly rpcMessage: string;

  constructor(method: string, error: RpcErrorShape) {
    const rpcMessage = String(error.message ?? "unknown error");
    super(`Codex ${method} failed (${String(error.code ?? "unknown")}): ${rpcMessage}`);
    this.code = typeof error.code === "number" ? error.code : undefined;
    this.rpcMessage = rpcMessage;
  }
}

/** The first product token belongs to app-server; the suffix can echo OS and client versions. */
export function codexHandshakeVersion(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 512) return undefined;
  return /^[A-Za-z][A-Za-z0-9_. -]{0,127}\/(\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?)(?: \(|$)/.exec(value)?.[1];
}

/**
 * Minimal bidirectional JSON-RPC peer for `codex app-server`'s default stdio
 * transport. The app-server intentionally omits the `jsonrpc` field and uses
 * exactly one JSON object per line.
 */
export class StdioAppServerClient implements AppServerClient {
  private process: ManagedChildHandle | undefined;
  private decoder: JsonlDecoder | undefined;
  private readonly processes: ManagedProcessRegistry;
  private startPromise: Promise<void> | undefined;
  private closePromise: Promise<ProcessStopResult> | undefined;
  private nextId = 1;
  private readonly pending = new Map<string, PendingRequest>();
  private closed = false;
  private closing = false;
  private runtimeVersion: string | undefined;

  constructor(
    private readonly options: {
      executable: string;
      cwd: string;
      env: NodeJS.ProcessEnv;
      args?: readonly string[];
      handlers: AppServerClientHandlers;
      /** Managed helper revalidation, synchronously at the actual RPC write boundary. */
      beforeRequest?: (method:string,params:JsonObject)=>void;
      processes?: ManagedProcessRegistry;
      spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ManagedChildHandle;
    },
  ) {
    // Direct adapter contract tests can use an isolated registry. Production
    // supplies the Host-owned durable journal before constructing this peer.
    this.processes = options.processes ?? new ManagedProcessRegistry({
      journal: { save() {} },
      context: () => ({ hostOwnerId: "standalone", hostOwnerGeneration: 0,
        runtimeId: "standalone", runtimeGeneration: 0, attemptId: randomUUID() }),
    });
  }

  start(): Promise<void> {
    if (this.closed || this.closing) return Promise.reject(new Error("CODEX_APP_SERVER_CLOSED"));
    if (!this.startPromise) this.startPromise = this.startInternal();
    return this.startPromise;
  }

  reportedRuntimeVersion(): string | undefined { return this.runtimeVersion; }

  async request<T = JsonObject>(method: string, params: JsonObject = {}, timeoutMs = 30_000): Promise<T> {
    await this.start();
    return this.sendRequest<T>(method, params, timeoutMs);
  }

  requestExisting<T = JsonObject>(method: string, params: JsonObject, timeoutMs: number, beforeWrite: (id: JsonRpcId) => void): Promise<T> {
    return this.sendRequest<T>(method, params, timeoutMs, beforeWrite);
  }

  notify(method: string, params: JsonObject = {}): void {
    this.write({ method, params });
  }

  respond(id: JsonRpcId, result: JsonObject): boolean {
    return this.write({ id, result });
  }

  respondError(id: JsonRpcId, code: number, message: string): boolean {
    return this.write({ id, error: { code, message } });
  }

  close(): void {
    void this.closeAndWait().catch(() => {});
  }

  closeAndWait(deadlineMs = PRODUCER_STOP_DEADLINE_MS): Promise<ProcessStopResult> {
    this.closing = true;
    this.rejectPending(new Error("CODEX_APP_SERVER_CLOSED"));
    this.closePromise ??= this.processes.closeAndWait(deadlineMs).then((result) => {
      this.closed = true;
      if (result.stopped) this.process = undefined;
      return result;
    });
    return this.closePromise;
  }

  private async startInternal(): Promise<void> {
    const child = (this.options.spawn ?? this.processes.spawn.bind(this.processes))(this.options.executable, this.options.args ?? ["app-server", "--listen", "stdio://"], {
      cwd: this.options.cwd,
      env: this.options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    // A launch that did not deliver its stdio pipes has no usable RPC channel;
    // fail the start and stop the exact root instead of inventing a peer.
    if (!child.stdin || !child.stdout || !child.stderr) {
      child.kill("SIGKILL");
      throw new Error("CODEX_APP_SERVER_STDIO_UNAVAILABLE");
    }
    this.process = child;
    this.decoder = new JsonlDecoder(MAX_RPC_LINE_BYTES, (line) => this.handleLine(line), (error) => {
      this.handleExit(error);
      void this.closeAndWait().catch(() => {});
    });
    child.stdout.on("data", (chunk: Buffer) => this.decoder?.write(chunk));
    child.stdout.once("end", () => this.decoder?.end());
    child.stderr.setEncoding("utf8");
    // Always drain stderr so a noisy runtime cannot block. Provider logs may
    // contain local paths, URLs or account metadata, so they are deliberately
    // not copied into remotely visible errors.
    child.stderr.on("data", (_chunk: string) => {});
    child.once("error", (error) => this.handleExit(error));
    child.once("exit", (exit) => {
      this.handleExit(new Error(`Codex app-server exited (${exit.signal ?? exit.code ?? "unknown"})`));
    });

    const initialized = await this.sendRequest<JsonObject>("initialize", {
      clientInfo: { name: "flyx", title: "Flyx Mobile Host", version: "0.0.1" },
      capabilities: { experimentalApi: false },
    }, 30_000);
    this.runtimeVersion = codexHandshakeVersion(initialized?.userAgent);
    this.notify("initialized", {});
  }

  private sendRequest<T>(method: string, params: JsonObject, timeoutMs: number, beforeWrite?: (id: JsonRpcId) => void): Promise<T> {
    if (this.closed || this.closing || !this.process) return Promise.reject(new Error("CODEX_APP_SERVER_UNAVAILABLE"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`Codex app-server request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(String(id), {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.options.beforeRequest?.(method,params);
        if (!this.write({ method, id, params }, beforeWrite && (() => beforeWrite(id)))) throw new Error(`Could not write Codex app-server request: ${method}`);
      } catch(error) {
        clearTimeout(timer); this.pending.delete(String(id)); reject(error);
      }
    });
  }

  private write(message: JsonObject, beforeWrite?: () => void): boolean {
    const stdin = this.process?.stdin;
    if (this.closed || this.closing || !stdin?.writable) return false;
    let frame: string;
    try {
      frame = `${JSON.stringify(message)}\n`;
      if (Buffer.byteLength(frame, "utf8") > MAX_RPC_LINE_BYTES) return false;
    } catch {
      return false;
    }
    beforeWrite?.();
    try {
      // Node's false return signals stream backpressure: the frame is queued.
      stdin.write(frame);
      return true;
    } catch {
      return false;
    }
  }

  private handleLine(line: string): void {
    if (this.closed) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.handleExit(new Error("Codex app-server emitted invalid JSONL"));
      void this.closeAndWait().catch(() => {});
      return;
    }
    if (!isRecord(message)) return;
    if ((typeof message.id === "string" || typeof message.id === "number") && ("result" in message || "error" in message) && typeof message.method !== "string") {
      const pending = this.pending.get(String(message.id));
      if (!pending) return;
      this.pending.delete(String(message.id));
      clearTimeout(pending.timer);
      if (isRecord(message.error)) {
        pending.reject(new CodexAppServerRpcError(pending.method, message.error));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (typeof message.method !== "string") return;
    const params = isRecord(message.params) ? message.params : {};
    if (typeof message.id === "string" || typeof message.id === "number") {
      this.options.handlers.onRequest({ id: message.id, method: message.method, params });
    } else {
      this.options.handlers.onNotification({ method: message.method, params });
    }
  }

  private handleExit(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectPending(error);
    this.options.handlers.onExit(error);
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
