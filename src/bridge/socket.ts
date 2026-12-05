import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { readJsonl } from "./rpc.ts";

/**
 * JSONL request/response over a unix socket, with progress messages and
 * cancellation:
 *   → {"id":"1","method":"call","params":{...}}
 *   ← {"id":"1","progress":"..."}         (any number)
 *   ← {"id":"1","result":...} | {"id":"1","error":"..."}
 *   → {"id":"2","method":"cancel","params":{"target":"1"}}
 */

export interface RequestContext {
  progress: (message: string) => void;
  signal: AbortSignal;
  /** Per-connection state (for example whether the client authenticated). */
  session: Record<string, unknown>;
}

export type RequestHandler = (
  method: string,
  params: Record<string, unknown>,
  context: RequestContext,
) => Promise<unknown>;

function send(socket: Socket, record: object): void {
  if (!socket.destroyed) socket.write(`${JSON.stringify(record)}\n`);
}

/** Listen on `path` (replacing a stale socket file), readable only by this user. */
export async function serveSocket(
  path: string,
  handler: RequestHandler,
  onConnections?: (count: number) => void,
): Promise<Server> {
  if (existsSync(path)) unlinkSync(path);
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    onConnections?.(connections);
    const controllers = new Map<string, AbortController>();
    const session: Record<string, unknown> = {};
    readJsonl(socket, (line) => {
      let request: { id?: unknown; method?: unknown; params?: unknown };
      try {
        request = JSON.parse(line);
      } catch {
        return;
      }
      const id = String(request.id ?? "");
      const method = String(request.method ?? "");
      const params = (request.params ?? {}) as Record<string, unknown>;
      if (method === "cancel") {
        controllers.get(String(params.target))?.abort();
        return;
      }
      const controller = new AbortController();
      controllers.set(id, controller);
      handler(method, params, {
        progress: (message) => send(socket, { id, progress: message }),
        signal: controller.signal,
        session,
      })
        .then((result) => send(socket, { id, result: result ?? null }))
        .catch((error: unknown) => send(socket, { id, error: error instanceof Error ? error.message : String(error) }))
        .finally(() => controllers.delete(id));
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      for (const controller of controllers.values()) controller.abort();
      connections -= 1;
      onConnections?.(connections);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
  chmodSync(path, 0o600);
  return server;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onProgress?: (message: string) => void;
}

/** A persistent client connection with multiplexed requests. */
export class SocketClient {
  private socket: Socket | undefined;
  private readonly pending = new Map<string, Pending>();
  private nextId = 0;
  private closedHandlers: Array<() => void> = [];

  static async connect(path: string, timeoutMs = 3000): Promise<SocketClient> {
    const client = new SocketClient();
    await new Promise<void>((resolve, reject) => {
      const socket = connect(path);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`timed out connecting to ${path}`));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        client.attach(socket);
        resolve();
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    return client;
  }

  get connected(): boolean {
    return this.socket !== undefined && !this.socket.destroyed;
  }

  onClose(handler: () => void): void {
    this.closedHandlers.push(handler);
  }

  request<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    options: { onProgress?: (message: string) => void; signal?: AbortSignal } = {},
  ): Promise<T> {
    const socket = this.socket;
    if (!socket || socket.destroyed) return Promise.reject(new Error("not connected to pi-delegate"));
    const id = String(++this.nextId);
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, onProgress: options.onProgress });
      const onAbort = () => send(socket, { id: `${id}-cancel`, method: "cancel", params: { target: id } });
      options.signal?.addEventListener("abort", onAbort, { once: true });
      send(socket, { id, method, params });
    });
  }

  close(): void {
    this.socket?.end();
  }

  private attach(socket: Socket): void {
    this.socket = socket;
    readJsonl(socket, (line) => {
      let record: { id?: unknown; result?: unknown; error?: unknown; progress?: unknown };
      try {
        record = JSON.parse(line);
      } catch {
        return;
      }
      const pending = this.pending.get(String(record.id));
      if (!pending) return;
      if ("progress" in record) {
        pending.onProgress?.(String(record.progress));
        return;
      }
      this.pending.delete(String(record.id));
      if ("error" in record && record.error !== undefined) pending.reject(new Error(String(record.error)));
      else pending.resolve(record.result);
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      for (const pending of this.pending.values()) pending.reject(new Error("the connection to pi-delegate was lost"));
      this.pending.clear();
      for (const handler of this.closedHandlers) handler();
    });
  }
}
