import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const BRIDGE = join(ROOT, "dist", "pi-bridge.mjs");
export const FAKE_PI = join(ROOT, "test", "fixtures", "fake-pi.mjs");

export function tempDir(prefix = "pi-delegate-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Pid of the daemon serving `home`, if one runs. */
export function daemonPid(home) {
  try {
    return Number(readFileSync(join(home, "daemon.lock", "pid"), "utf8").trim()) || undefined;
  } catch {
    return undefined;
  }
}

export function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Stop the daemon serving `home` and wait for it to exit. */
export async function stopDaemon(home) {
  const pid = daemonPid(home);
  if (!alive(pid)) return;
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 50));
}

/** Start the bundled bridge as an MCP server over stdio and connect a client. */
export async function startBridge({ home, env = {}, keepDaemon = false } = {}) {
  const dir = home ?? tempDir();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BRIDGE],
    cwd: ROOT,
    env: {
      ...process.env,
      PI_DELEGATE_HOME: dir,
      PI_DELEGATE_STOP_GRACE_MS: "1500",
      PI_DELEGATE_DAEMON_IDLE_S: "30",
      PI_DELEGATE_NOTIFY: "0",
      PI_DELEGATE_KEEP_AWAKE: "0",
      ...env,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "pi-delegate-test", version: "0.0.0" });
  await client.connect(transport);
  return {
    client,
    home: dir,
    async call(name, args = {}, options) {
      const result = await client.callTool({ name, arguments: args }, undefined, options);
      const text = result.content.map((block) => block.text ?? "").join("\n");
      return { text, isError: result.isError === true, raw: result };
    },
    /** Disconnect; unless keepDaemon, also stop the daemon (and with it any running jobs). */
    async close() {
      await client.close();
      if (!keepDaemon) await stopDaemon(dir);
    },
  };
}

export function readLog(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function jobIdFrom(text) {
  const match = /\b(pi-[a-z0-9]{6})\b/.exec(text);
  if (!match) throw new Error(`no job id in:\n${text}`);
  return match[1];
}
