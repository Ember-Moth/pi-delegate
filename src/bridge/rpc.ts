import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/** One JSON record received from pi's stdout. */
export type RpcRecord = { type: string; [key: string]: unknown };

export interface PiRpcOptions {
  bin: string;
  /** Arguments after `--mode rpc`. */
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Session events and extension UI requests (everything that is not a correlated response). */
  onRecord: (record: RpcRecord) => void;
  onStderr?: (chunk: string) => void;
  onExit?: (info: ExitInfo) => void;
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the process could not be spawned at all. */
  spawnError?: string;
}

interface Pending {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const STDERR_KEEP = 64 * 1024;

/**
 * Split a stream into records on LF only. Node's readline also splits on
 * U+2028/U+2029, which are valid inside JSON strings, so it cannot be used
 * for pi's strict JSONL framing.
 */
export function readJsonl(stream: Readable, onLine: (line: string) => void): void {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const emit = (line: string) => {
    const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (trimmed.length > 0) onLine(trimmed);
  };
  stream.on("data", (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    let start = 0;
    for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", start)) {
      emit(buffer + text.slice(start, nl));
      buffer = "";
      start = nl + 1;
    }
    buffer += text.slice(start);
  });
  stream.on("end", () => {
    emit(buffer + decoder.end());
    buffer = "";
  });
}

export class RpcError extends Error {
  readonly command: string;

  constructor(command: string, message: string) {
    super(message);
    this.name = "RpcError";
    this.command = command;
  }
}

/**
 * A pi process in RPC mode: correlates command responses by id, forwards all
 * other records, and owns the process lifetime (orderly stop, then signals
 * to the whole process group).
 */
export class PiRpcProcess {
  private child: ChildProcessWithoutNullStreams | undefined;
  private readonly pending = new Map<string, Pending>();
  private nextId = 0;
  private stderrBuf = "";
  private exitInfo: ExitInfo | undefined;
  private readonly exitWaiters: Array<(info: ExitInfo) => void> = [];

  private readonly options: PiRpcOptions;

  constructor(options: PiRpcOptions) {
    this.options = options;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get exited(): ExitInfo | undefined {
    return this.exitInfo;
  }

  start(): void {
    if (this.child) throw new Error("pi process already started");
    const child = spawn(this.options.bin, ["--mode", "rpc", ...this.options.args], {
      cwd: this.options.cwd,
      env: this.options.env,
      stdio: ["pipe", "pipe", "pipe"],
      // Own process group, so a forced stop also reaches commands pi started.
      detached: process.platform !== "win32",
    });
    this.child = child;

    readJsonl(child.stdout, (line) => this.handleLine(line));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrBuf = (this.stderrBuf + chunk).slice(-STDERR_KEEP);
      this.options.onStderr?.(chunk);
    });
    child.stdin.on("error", () => {
      // EPIPE after pi exits; the exit handler reports the failure.
    });
    child.once("error", (error) => this.markExited({ code: null, signal: null, spawnError: error.message }));
    // "close" waits for stdout to drain, so final records are processed first.
    // A command pi started can keep the pipes open after pi itself exits, so
    // fall back to "exit" shortly afterwards.
    child.once("close", (code, signal) => this.markExited({ code, signal }));
    child.once("exit", (code, signal) => {
      setTimeout(() => this.markExited({ code, signal }), 1000).unref();
    });
  }

  /** Last part of pi's stderr, for diagnostics. */
  stderrTail(maxChars = 4000): string {
    return this.stderrBuf.slice(-maxChars).trim();
  }

  /** Send a command and resolve with its `data`; rejects on `success: false`, exit, or timeout. */
  request<T = unknown>(command: { type: string; [key: string]: unknown }, timeoutMs = 30_000): Promise<T> {
    if (this.exitInfo) return Promise.reject(this.exitError());
    const id = `bridge-${++this.nextId}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError(command.type, `pi did not answer ${command.type} within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (data: unknown) => void, reject, timer });
      if (!this.write({ ...command, id })) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(this.exitError());
      }
    });
  }

  /** Write a record that has no response, such as `extension_ui_response`. */
  write(record: object): boolean {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable || this.exitInfo) return false;
    stdin.write(`${JSON.stringify(record)}\n`);
    return true;
  }

  waitForExit(timeoutMs: number): Promise<ExitInfo | undefined> {
    if (this.exitInfo) return Promise.resolve(this.exitInfo);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(undefined), timeoutMs);
      this.exitWaiters.push((info) => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  }

  /**
   * Orderly shutdown: close stdin (pi disposes the runtime and waits for
   * pending work), then SIGTERM, then SIGKILL to the process group.
   */
  async stop(graceMs: number): Promise<ExitInfo | undefined> {
    const child = this.child;
    if (!child || this.exitInfo) return this.exitInfo;
    child.stdin.end();
    if (await this.waitForExit(graceMs)) return this.exitInfo;
    this.signal("SIGTERM");
    if (await this.waitForExit(Math.min(graceMs, 3000))) return this.exitInfo;
    this.signal("SIGKILL");
    return this.waitForExit(2000);
  }

  /** Immediate termination, for bridge shutdown. */
  kill(): void {
    if (!this.child || this.exitInfo) return;
    this.child.stdin.end();
    this.signal("SIGTERM");
  }

  private signal(signal: NodeJS.Signals): void {
    const pid = this.child?.pid;
    if (pid === undefined) return;
    try {
      if (process.platform !== "win32") process.kill(-pid, signal);
      else this.child?.kill(signal);
    } catch {
      try {
        this.child?.kill(signal);
      } catch {
        // Already gone.
      }
    }
  }

  private handleLine(line: string): void {
    let record: RpcRecord;
    try {
      record = JSON.parse(line) as RpcRecord;
    } catch {
      return; // stdout is reserved for protocol records; ignore anything else
    }
    if (record.type === "response" && typeof record.id === "string") {
      const pending = this.pending.get(record.id);
      if (pending) {
        this.pending.delete(record.id);
        clearTimeout(pending.timer);
        if (record.success === false) {
          pending.reject(new RpcError(String(record.command ?? "?"), String(record.error ?? "command failed")));
        } else {
          pending.resolve(record.data);
        }
        return;
      }
    }
    this.options.onRecord(record);
  }

  private exitError(): Error {
    const info = this.exitInfo;
    if (info?.spawnError) return new Error(`could not start pi: ${info.spawnError}`);
    const how = info ? `code=${info.code ?? "null"} signal=${info.signal ?? "null"}` : "not running";
    const tail = this.stderrTail(1500);
    return new Error(`pi exited (${how})${tail ? `\n${tail}` : ""}`);
  }

  private markExited(info: ExitInfo): void {
    if (this.exitInfo) return;
    this.exitInfo = info;
    const error = this.exitError();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.exitWaiters.splice(0)) waiter(info);
    this.options.onExit?.(info);
  }
}
