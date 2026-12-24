import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { type BridgeConfig, configFingerprint } from "./config.ts";
import { ensureToken } from "./daemon.ts";
import { daemonArgs } from "./lock.ts";
import type { CallContext } from "./service.ts";
import { SocketClient } from "./socket.ts";

interface Hello {
  version: string;
  pid: number;
  fingerprint: string;
  busy: boolean;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The bridge's connection to the daemon. Starts the daemon when it is not
 * running, and replaces an idle daemon that runs another version or other
 * settings.
 */
export class DaemonClient {
  private readonly config: BridgeConfig;
  private readonly version: string;
  private readonly log: (message: string) => void;
  private client: SocketClient | undefined;
  private connecting: Promise<SocketClient> | undefined;
  /** A note for the next tool result (for example a version mismatch), shown once. */
  private note: string | undefined;

  constructor(config: BridgeConfig, version: string, log: (message: string) => void) {
    this.config = config;
    this.version = version;
    this.log = log;
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    ctx: CallContext,
    onProgress: ((message: string) => void) | undefined,
    signal: AbortSignal | undefined,
  ): Promise<CallToolResult> {
    const client = await this.ensure();
    const result = await client.request<CallToolResult>("call", { tool, args, ctx }, { onProgress, signal });
    if (this.note && result.content[0]?.type === "text") {
      result.content[0] = { type: "text", text: `Note: ${this.note}\n\n${result.content[0].text}` };
      this.note = undefined;
    }
    return result;
  }

  close(): void {
    this.client?.close();
  }

  private ensure(): Promise<SocketClient> {
    if (this.client?.connected) return Promise.resolve(this.client);
    this.connecting ??= this.connect().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async connect(): Promise<SocketClient> {
    const token = ensureToken(this.config.tokenPath);
    let { client, hello } = await this.open(token);
    const fingerprint = configFingerprint(process.env);
    if (hello.version !== this.version || hello.fingerprint !== fingerprint) {
      const what =
        hello.version !== this.version
          ? `version ${hello.version} (this bridge is ${this.version})`
          : "with other PI_DELEGATE_* settings";
      if (!hello.busy) {
        this.log(`replacing idle daemon ${hello.pid} running ${what}`);
        await client.request("shutdown", {}).catch(() => {});
        client.close();
        for (let i = 0; i < 50 && existsSync(this.config.socketPath); i++) await sleep(100);
        ({ client, hello } = await this.open(token));
      } else {
        this.note = `the pi-delegate daemon (pid ${hello.pid}) runs ${what} and has active work; it keeps serving until that work is done, then restarts with your version and settings.`;
      }
    }
    client.onClose(() => {
      if (this.client === client) this.client = undefined;
    });
    this.client = client;
    return client;
  }

  /** Connect to the daemon, starting it if needed, and say hello. */
  private async open(token: string): Promise<{ client: SocketClient; hello: Hello }> {
    let client: SocketClient | undefined;
    try {
      client = await SocketClient.connect(this.config.socketPath, 2000);
    } catch {
      this.spawnDaemon();
      for (let i = 0; i < 100 && !client; i++) {
        await sleep(100);
        client = await SocketClient.connect(this.config.socketPath, 1000).catch(() => undefined);
      }
      if (!client) {
        throw new Error(
          `could not start the pi-delegate daemon (see ${join(this.config.home, "daemon.log")}); set PI_DELEGATE_DAEMON=0 to run jobs inside the bridge instead`,
        );
      }
    }
    let hello: Hello;
    try {
      hello = await client.request<Hello>("hello", { token, version: this.version });
    } catch {
      // The token file may have been settled by a concurrent start after we read it.
      hello = await client.request<Hello>("hello", {
        token: ensureToken(this.config.tokenPath),
        version: this.version,
      });
    }
    return { client, hello };
  }

  private spawnDaemon(): void {
    mkdirSync(this.config.home, { recursive: true });
    const out = openSync(join(this.config.home, "daemon.log"), "a");
    // The daemon serves every Claude Code session: drop this session's variables.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("CLAUDE_") && key !== "CLAUDECODE"),
    );
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...daemonArgs(this.config.home)], {
      detached: true,
      stdio: ["ignore", out, out],
      env,
      cwd: this.config.home,
    });
    child.unref();
    this.log(`started daemon ${child.pid}`);
  }
}
