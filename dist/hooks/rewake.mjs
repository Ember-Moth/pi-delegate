#!/usr/bin/env node
import { createRequire as __pdCreateRequire } from 'node:module';
const require = __pdCreateRequire(import.meta.url);

// src/hooks/rewake.ts
import { existsSync as existsSync2, readFileSync } from "node:fs";

// src/bridge/config.ts
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
var DEFAULT_TOOLS = ["read", "grep", "find", "ls"];
var DEFAULT_SCRUB_ENV = ["ANTHROPIC_*", "CLAUDECODE", "CLAUDE_CODE_*", "CLAUDE_PLUGIN_*"];
var DEFAULT_WORKTREE_DEP_DIRS = ["node_modules", ".venv", "venv"];
var MAX_ROUND_TIMEOUT_S = 24 * 3600;
var MAX_TOTAL_TIMEOUT_S = 7 * 24 * 3600;
function positiveInt(value, fallback) {
  if (value === void 0 || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
function list(value) {
  if (value === void 0) return void 0;
  const items = value.split(",").map((item) => item.trim()).filter(Boolean);
  return items.length > 0 ? items : void 0;
}
function oneOf(value, allowed, fallback) {
  return value !== void 0 && allowed.includes(value) ? value : fallback;
}
function flag(value, fallback) {
  if (value === void 0 || value === "") return fallback;
  return !["0", "false", "no", "off"].includes(value.toLowerCase());
}
function resolvePiBin(env) {
  if (env.PI_DELEGATE_PI_BIN) return env.PI_DELEGATE_PI_BIN;
  const managed = join(homedir(), ".pi", "agent", "bin", "pi");
  if (existsSync(managed)) return managed;
  return "pi";
}
function socketPathFor(home) {
  const preferred = join(home, "daemon.sock");
  if (Buffer.byteLength(preferred) < 100) return preferred;
  const hash = createHash("sha1").update(home).digest("hex").slice(0, 12);
  return join(tmpdir(), `pi-delegate-${hash}.sock`);
}
function nonNegativeInt(value, fallback) {
  if (value === void 0 || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}
function piExtensions(value) {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "" || trimmed === "none") return { piExtensions: "none", piExtensionList: [] };
  if (trimmed === "all") return { piExtensions: "all", piExtensionList: [] };
  return { piExtensions: "list", piExtensionList: list(trimmed) ?? [] };
}
function findPluginRoot(env) {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    if (existsSync(join(dir, ".claude-plugin", "plugin.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return env.CLAUDE_PLUGIN_ROOT ?? fileURLToPath(new URL("..", import.meta.url));
}
function loadConfig(env = process.env) {
  const home = resolve(env.PI_DELEGATE_HOME ?? join(homedir(), ".pi-delegate"));
  const pluginRoot = findPluginRoot(env);
  return {
    piBin: resolvePiBin(env),
    pluginRoot,
    home,
    jobsDir: join(home, "jobs"),
    sessionsDir: join(home, "sessions"),
    worktreesDir: join(home, "worktrees"),
    extensionPath: env.PI_DELEGATE_EXTENSION ?? join(pluginRoot, "pi", "extensions", "claude-bridge.ts"),
    builtinProfilesDir: join(pluginRoot, "profiles"),
    userProfilesDir: join(home, "profiles"),
    projectProfiles: flag(env.PI_DELEGATE_PROJECT_PROFILES, false),
    maxConcurrent: positiveInt(env.PI_DELEGATE_MAX_JOBS, 4),
    defaultTimeoutS: positiveInt(env.PI_DELEGATE_TIMEOUT_S, 1800),
    defaultTools: list(env.PI_DELEGATE_DEFAULT_TOOLS) ?? [...DEFAULT_TOOLS],
    defaultModel: env.PI_DELEGATE_DEFAULT_MODEL || void 0,
    startupTimeoutMs: positiveInt(env.PI_DELEGATE_STARTUP_TIMEOUT_MS, 9e4),
    stopGraceMs: positiveInt(env.PI_DELEGATE_STOP_GRACE_MS, 5e3),
    scrubEnv: env.PI_DELEGATE_SCRUB_ENV !== void 0 ? list(env.PI_DELEGATE_SCRUB_ENV) ?? [] : DEFAULT_SCRUB_ENV,
    writeIsolation: oneOf(env.PI_DELEGATE_WRITE_ISOLATION, ["prefer", "require", "off"], "prefer"),
    worktreeDepDirs: env.PI_DELEGATE_WORKTREE_DEP_DIRS !== void 0 ? list(env.PI_DELEGATE_WORKTREE_DEP_DIRS) ?? [] : DEFAULT_WORKTREE_DEP_DIRS,
    worktreeDeps: oneOf(env.PI_DELEGATE_WORKTREE_DEPS, ["clone", "link", "none"], "clone"),
    uiMode: oneOf(env.PI_DELEGATE_UI_MODE, ["lead", "cancel"], "lead"),
    uiTimeoutMs: positiveInt(env.PI_DELEGATE_UI_TIMEOUT_S, 600) * 1e3,
    protectSecrets: flag(env.PI_DELEGATE_PROTECT_SECRETS, true),
    ...piExtensions(env.PI_DELEGATE_PI_EXTENSIONS),
    sandbox: oneOf(env.PI_DELEGATE_SANDBOX, ["auto", "off"], "auto"),
    daemon: flag(env.PI_DELEGATE_DAEMON, true) ? "auto" : "off",
    daemonIdleS: positiveInt(env.PI_DELEGATE_DAEMON_IDLE_S, 900),
    socketPath: env.PI_DELEGATE_SOCKET_PATH ?? socketPathFor(home),
    tokenPath: join(home, "daemon.token"),
    threadsDir: join(home, "threads"),
    teamsDir: join(home, "teams"),
    checkpointMinutes: nonNegativeInt(env.PI_DELEGATE_CHECKPOINT_MIN, 10),
    notify: flag(env.PI_DELEGATE_NOTIFY, true),
    notifyAfterS: nonNegativeInt(env.PI_DELEGATE_NOTIFY_AFTER_S, 120),
    keepAwake: flag(env.PI_DELEGATE_KEEP_AWAKE, true)
  };
}

// src/bridge/socket.ts
import { connect, createServer } from "node:net";

// src/bridge/rpc.ts
import { StringDecoder } from "node:string_decoder";
var STDERR_KEEP = 64 * 1024;
function readJsonl(stream, onLine) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const emit = (line) => {
    const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (trimmed.length > 0) onLine(trimmed);
  };
  stream.on("data", (chunk) => {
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

// src/bridge/socket.ts
function send(socket, record) {
  if (!socket.destroyed) socket.write(`${JSON.stringify(record)}
`);
}
var SocketClient = class _SocketClient {
  socket;
  pending = /* @__PURE__ */ new Map();
  nextId = 0;
  closedHandlers = [];
  static async connect(path, timeoutMs = 3e3) {
    const client = new _SocketClient();
    await new Promise((resolve2, reject) => {
      const socket = connect(path);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`timed out connecting to ${path}`));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        client.attach(socket);
        resolve2();
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    return client;
  }
  get connected() {
    return this.socket !== void 0 && !this.socket.destroyed;
  }
  onClose(handler) {
    this.closedHandlers.push(handler);
  }
  request(method, params, options = {}) {
    const socket = this.socket;
    if (!socket || socket.destroyed) return Promise.reject(new Error("not connected to pi-delegate"));
    const id = String(++this.nextId);
    return new Promise((resolve2, reject) => {
      this.pending.set(id, { resolve: resolve2, reject, onProgress: options.onProgress });
      const onAbort = () => send(socket, { id: `${id}-cancel`, method: "cancel", params: { target: id } });
      options.signal?.addEventListener("abort", onAbort, { once: true });
      send(socket, { id, method, params });
    });
  }
  close() {
    this.socket?.end();
  }
  attach(socket) {
    this.socket = socket;
    readJsonl(socket, (line) => {
      let record;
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
      if ("error" in record && record.error !== void 0) pending.reject(new Error(String(record.error)));
      else pending.resolve(record.result);
    });
    socket.on("error", () => {
    });
    socket.on("close", () => {
      for (const pending of this.pending.values()) pending.reject(new Error("the connection to pi-delegate was lost"));
      this.pending.clear();
      for (const handler of this.closedHandlers) handler();
    });
  }
};

// src/hooks/common.ts
async function readInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return {};
  }
}

// src/hooks/rewake.ts
var JOB_FROM_INPUT = /* @__PURE__ */ new Set(["pi_wait", "pi_respond", "pi_steer"]);
var JOB_FROM_RESULT = /* @__PURE__ */ new Set(["pi_run", "pi_follow_up"]);
var TEAM_FROM_INPUT = /* @__PURE__ */ new Set(["pi_team_resume", "pi_team_status", "pi_team_tasks", "pi_team_message"]);
var TEAM_FROM_RESULT = /* @__PURE__ */ new Set(["pi_team_create"]);
function resultText(response) {
  if (typeof response === "string") return { text: response, isError: false };
  const value = response;
  const blocks = Array.isArray(value) ? value : Array.isArray(value?.content) ? value.content : [];
  const text = blocks.map(
    (block) => block && typeof block === "object" && "text" in block ? String(block.text) : ""
  ).join("\n");
  const isError = !Array.isArray(value) && value?.isError === true;
  return { text: text || JSON.stringify(response ?? ""), isError };
}
function watchTarget(input) {
  const name = /__(pi_[a-z_]+)$/.exec(input.tool_name ?? "")?.[1];
  if (!name) return void 0;
  const args = input.tool_input ?? {};
  const { text, isError } = resultText(input.tool_response);
  if (isError || text.startsWith("unknown ")) return void 0;
  if (JOB_FROM_INPUT.has(name) && typeof args.job_id === "string") return args.job_id;
  if (JOB_FROM_RESULT.has(name)) return /\b(pi-[a-z0-9]{6,})\b/.exec(text.replace(/^Note:.*\n/gm, ""))?.[1];
  if (TEAM_FROM_INPUT.has(name) && typeof args.team_id === "string") return args.team_id;
  if (TEAM_FROM_RESULT.has(name)) return /\b(team-[a-z0-9]{6,})\b/.exec(text)?.[1];
  return void 0;
}
async function main() {
  if (process.env.CLAUDE_CODE_SESSION_ATTENDED === "0" || process.env.PI_DELEGATE_REWAKE === "0") return 0;
  const input = await readInput();
  const target = watchTarget(input);
  if (!target) return 0;
  const config = loadConfig();
  if (config.daemon !== "auto" || !existsSync2(config.socketPath) || !existsSync2(config.tokenPath)) return 0;
  const client = await SocketClient.connect(config.socketPath, 3e3).catch(() => void 0);
  if (!client) return 0;
  try {
    await client.request("hello", { token: readFileSync(config.tokenPath, "utf8").trim() });
    const timeoutS = Number(process.env.PI_DELEGATE_REWAKE_TIMEOUT_S ?? 86e3);
    const result = await client.request("watch", {
      target,
      session: input.session_id ?? "",
      timeoutMs: timeoutS * 1e3
    });
    if (!["done", "input", "team"].includes(result.kind) || !result.text) return 0;
    process.stdout.write(`${JSON.stringify({ rewakeSummary: result.summary ?? "pi-delegate update" })}
`);
    process.stderr.write(result.text);
    return 2;
  } catch {
    return 0;
  } finally {
    client.close();
  }
}
process.exitCode = await main().catch(() => 0);
export {
  watchTarget
};
