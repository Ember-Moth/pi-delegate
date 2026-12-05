#!/usr/bin/env node
import { createRequire as __pdCreateRequire } from 'node:module';
const require = __pdCreateRequire(import.meta.url);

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

// src/bridge/spec.ts
import { existsSync as existsSync3, statSync } from "node:fs";
import { isAbsolute, join as join3, resolve as resolve2 } from "node:path";

// src/bridge/autopilot.ts
function startAutopilot(options) {
  if (!options.maxRounds || options.maxRounds < 2) return void 0;
  const total = options.totalTimeoutS ?? options.roundTimeoutS * options.maxRounds;
  return {
    goal: options.task,
    round: 1,
    maxRounds: options.maxRounds,
    deadline: Date.now() + total * 1e3,
    roundTimeoutS: options.roundTimeoutS,
    freshContext: options.freshContext ?? false,
    spentUsd: 0,
    spentTurns: 0,
    stalledRounds: 0,
    maxTurns: options.maxTurns,
    maxCostUsd: options.maxCostUsd
  };
}

// src/bridge/profiles.ts
import { existsSync as existsSync2 } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, join as join2 } from "node:path";

// src/bridge/types.ts
var THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
var ISOLATION_MODES = ["none", "worktree"];
function canWrite(tools) {
  return tools.includes("edit") || tools.includes("write");
}

// src/bridge/profiles.ts
var NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
var KEYS = /* @__PURE__ */ new Set([
  "name",
  "description",
  "extends",
  "model",
  "thinking",
  "tools",
  "extensions",
  "isolation",
  "timeout_s",
  "max_turns",
  "max_cost_usd"
]);
function unquote(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'") && trimmed.at(-1) === trimmed[0]) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}
function parseFrontmatter(text) {
  const fields = /* @__PURE__ */ new Map();
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return { fields, body: normalized.trim() };
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) throw new Error("frontmatter is not closed with ---");
  const header = normalized.slice(4, end).split("\n");
  const body = normalized.slice(normalized.indexOf("\n", end + 1) + 1).trim();
  let listKey;
  for (const raw of header) {
    const line = raw.replace(/\s+#.*$/, "");
    if (!line.trim()) continue;
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && listKey) {
      const current = fields.get(listKey);
      fields.set(listKey, [...Array.isArray(current) ? current : [], unquote(item[1] ?? "")]);
      continue;
    }
    const pair = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (!pair) throw new Error(`cannot parse frontmatter line: ${raw}`);
    const key = pair[1] ?? "";
    const value = (pair[2] ?? "").trim();
    listKey = void 0;
    if (value === "") {
      listKey = key;
      fields.set(key, []);
    } else if (value.startsWith("[") && value.endsWith("]")) {
      fields.set(key, value.slice(1, -1).split(",").map(unquote).filter(Boolean));
    } else {
      fields.set(key, unquote(value));
    }
  }
  return { fields, body };
}
function asString(fields, key) {
  const value = fields.get(key);
  if (value === void 0) return void 0;
  if (Array.isArray(value)) throw new Error(`${key} must be a single value`);
  return value || void 0;
}
function asNumber(fields, key, integer) {
  const value = asString(fields, key);
  if (value === void 0) return void 0;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || integer && !Number.isInteger(parsed)) {
    throw new Error(`${key} must be a positive ${integer ? "integer" : "number"}`);
  }
  return parsed;
}
function parseProfile(text, path, source) {
  const { fields, body } = parseFrontmatter(text);
  for (const key of fields.keys()) {
    if (!KEYS.has(key)) throw new Error(`unknown field "${key}"`);
  }
  const name = asString(fields, "name") ?? basename(path, ".md");
  if (!NAME_PATTERN.test(name)) throw new Error(`invalid profile name "${name}"`);
  const thinking = asString(fields, "thinking");
  if (thinking !== void 0 && !THINKING_LEVELS.includes(thinking)) {
    throw new Error(`thinking must be one of ${THINKING_LEVELS.join(", ")}`);
  }
  const isolation = asString(fields, "isolation");
  if (isolation !== void 0 && !ISOLATION_MODES.includes(isolation)) {
    throw new Error(`isolation must be one of ${ISOLATION_MODES.join(", ")}`);
  }
  const modelValue = fields.get("model");
  const models = modelValue === void 0 ? void 0 : (Array.isArray(modelValue) ? modelValue : modelValue.split(",")).map((entry) => entry.trim()).filter(Boolean);
  const parent = asString(fields, "extends");
  if (parent !== void 0 && !NAME_PATTERN.test(parent)) throw new Error(`invalid extends "${parent}"`);
  const toolsValue = fields.get("tools");
  const tools = toolsValue === void 0 ? void 0 : (Array.isArray(toolsValue) ? toolsValue : toolsValue.split(",")).map((tool) => tool.trim()).filter(Boolean);
  if (tools?.length === 0) throw new Error("tools must not be empty");
  const extensionsValue = fields.get("extensions");
  const extensions = extensionsValue === void 0 ? void 0 : (Array.isArray(extensionsValue) ? extensionsValue : extensionsValue.split(",")).map((entry) => entry.trim()).filter(Boolean);
  return {
    name,
    description: asString(fields, "description") ?? "",
    source,
    path,
    extends: parent,
    models: models?.length ? models : void 0,
    model: models?.[0],
    thinking,
    tools,
    extensions: extensions?.length ? extensions : void 0,
    isolation,
    timeoutS: asNumber(fields, "timeout_s", true),
    maxTurns: asNumber(fields, "max_turns", true),
    maxCostUsd: asNumber(fields, "max_cost_usd", false),
    prompt: body
  };
}
function inherit(profile, base) {
  return {
    ...base,
    ...Object.fromEntries(Object.entries(profile).filter(([, value]) => value !== void 0)),
    name: profile.name,
    source: profile.source,
    path: profile.path,
    description: profile.description || base.description,
    prompt: profile.prompt ? base.prompt ? `${base.prompt}

${profile.prompt}` : profile.prompt : base.prompt
  };
}
async function loadProfiles(dirs) {
  const profiles = /* @__PURE__ */ new Map();
  const errors = [];
  for (const { dir, source } of dirs) {
    if (!existsSync2(dir)) continue;
    const files = (await readdir(dir)).filter((file) => file.endsWith(".md")).sort();
    const layer = [];
    for (const file of files) {
      const path = join2(dir, file);
      try {
        layer.push(parseProfile(await readFile(path, "utf8"), path, source));
      } catch (error) {
        errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const below = new Map(profiles);
    for (const profile of layer) if (!profile.extends) profiles.set(profile.name, profile);
    let pending = layer.filter((profile) => profile.extends);
    while (pending.length > 0) {
      const waiting = [];
      for (const profile of pending) {
        const parent = profile.extends ?? "";
        if (parent !== profile.name && pending.some((other) => other !== profile && other.name === parent)) {
          waiting.push(profile);
          continue;
        }
        const base = parent === profile.name ? below.get(parent) : profiles.get(parent);
        if (base) profiles.set(profile.name, inherit(profile, base));
        else errors.push(`${profile.path}: extends unknown profile "${parent}"`);
      }
      if (waiting.length === pending.length) {
        for (const profile of waiting) errors.push(`${profile.path}: extends forms a cycle`);
        break;
      }
      pending = waiting;
    }
  }
  return { profiles, errors };
}

// src/bridge/worktree.ts
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// src/bridge/git.ts
import { spawn } from "node:child_process";
var GitError = class extends Error {
  result;
  constructor(args, result) {
    super(`git ${args.join(" ")} failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 1e3)}`);
    this.name = "GitError";
    this.result = result;
  }
};
var GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "pi-delegate",
  GIT_AUTHOR_EMAIL: "pi-delegate@localhost",
  GIT_COMMITTER_NAME: "pi-delegate",
  GIT_COMMITTER_EMAIL: "pi-delegate@localhost",
  LC_ALL: "C"
};
function git(cwd, args, options = {}) {
  const fullArgs = [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.quotePath=false",
    ...args
  ];
  return new Promise((resolve3, reject) => {
    const child = spawn("git", fullArgs, { cwd, env: { ...process.env, ...GIT_ENV }, stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.stdin.on("error", () => {
    });
    child.once("error", (error) => reject(error));
    child.once("close", (code) => {
      const stdoutBuffer = Buffer.concat(out);
      const result = {
        stdout: stdoutBuffer.toString("utf8"),
        stdoutBuffer,
        stderr: Buffer.concat(err).toString("utf8"),
        code: code ?? 1
      };
      if (result.code !== 0 && !options.allowFail) reject(new GitError(args, result));
      else resolve3(result);
    });
    child.stdin.end(options.input);
  });
}

// src/bridge/worktree.ts
var execFileAsync = promisify(execFile);
var MAX_UNTRACKED_FILE = 5 * 1024 * 1024;
var MAX_UNTRACKED_TOTAL = 100 * 1024 * 1024;
var LOCK_STALE_MS = 5 * 60 * 1e3;
var LOCK_WAIT_MS = 120 * 1e3;
async function repoRootOf(cwd) {
  const result = await git(cwd, ["rev-parse", "--show-toplevel"], { allowFail: true }).catch(() => void 0);
  return result && result.code === 0 ? result.stdout.trim() : void 0;
}

// src/bridge/spec.ts
function defaultCwd(projectDir) {
  return projectDir || process.env.CLAUDE_PROJECT_DIR || process.cwd();
}
function resolveCwd(input, projectDir) {
  const base = defaultCwd(projectDir);
  const cwd = input ? isAbsolute(input) ? input : resolve2(base, input) : base;
  let isDir = false;
  try {
    isDir = statSync(cwd).isDirectory();
  } catch {
  }
  if (!isDir) throw new Error(`cwd is not a directory: ${cwd}`);
  return cwd;
}
async function profilesFor(config, cwd) {
  const dirs = [
    { dir: config.builtinProfilesDir, source: "builtin" },
    { dir: config.userProfilesDir, source: "user" }
  ];
  if (config.projectProfiles) {
    const root = await repoRootOf(cwd) ?? cwd;
    dirs.push({ dir: join3(root, ".pi-delegate", "profiles"), source: "project" });
  }
  return loadProfiles(dirs);
}
async function buildSpec(args, config, projectDir) {
  const cwd = resolveCwd(args.cwd, projectDir);
  const notes = [];
  let profile;
  const { profiles } = await profilesFor(config, cwd);
  if (args.profile) {
    profile = profiles.get(args.profile);
    if (!profile) {
      const names = [...profiles.keys()].sort().join(", ") || "none";
      throw new Error(`unknown profile "${args.profile}". Available: ${names}`);
    }
  } else {
    profile = profiles.get("default");
  }
  const tools = args.tools ?? profile?.tools ?? config.defaultTools;
  const writable = canWrite(tools);
  const repo = await repoRootOf(cwd);
  let isolation = args.isolation ?? profile?.isolation ?? "none";
  if (args.isolation === void 0 && profile?.isolation === void 0 && writable && config.writeIsolation !== "off") {
    if (repo) isolation = "worktree";
    else notes.push("cwd is not in a git repository, so this write-capable job changes files in place.");
  }
  if (isolation === "worktree" && !repo)
    throw new Error(`isolation "worktree" needs cwd inside a git repository: ${cwd}`);
  if (writable && isolation === "none" && config.writeIsolation === "require") {
    throw new Error(
      'this job can edit files, and PI_DELEGATE_WRITE_ISOLATION=require: use isolation "worktree" in a git repository'
    );
  }
  let forkSession;
  if (args.fork_session) {
    forkSession = resolve2(cwd, args.fork_session);
    if (!existsSync3(forkSession)) throw new Error(`fork_session file not found: ${forkSession}`);
  }
  const systemPrompt = [profile?.prompt, args.system_prompt].filter((part) => part?.trim()).join("\n\n");
  const timeoutS = args.timeout_s ?? profile?.timeoutS ?? config.defaultTimeoutS;
  const autopilot = startAutopilot({
    task: args.task,
    maxRounds: args.max_rounds,
    roundTimeoutS: timeoutS,
    totalTimeoutS: args.total_timeout_s,
    freshContext: args.fresh_context,
    maxTurns: args.max_turns ?? profile?.maxTurns,
    maxCostUsd: args.max_cost_usd ?? profile?.maxCostUsd
  });
  const spec = {
    task: args.task,
    cwd,
    name: args.name,
    profile: profile && profile.name !== "default" ? profile.name : void 0,
    model: args.model ?? profile?.model ?? config.defaultModel,
    fallbackModels: args.model ? void 0 : profile?.models?.slice(1),
    thinking: args.thinking ?? profile?.thinking,
    tools,
    extensions: profile?.extensions,
    systemPrompt: systemPrompt || void 0,
    timeoutS: autopilot ? Math.min(timeoutS, Math.ceil((autopilot.deadline - Date.now()) / 1e3)) : timeoutS,
    maxTurns: args.max_turns ?? profile?.maxTurns,
    maxCostUsd: args.max_cost_usd ?? profile?.maxCostUsd,
    autopilot,
    isolation,
    includeUncommitted: args.include_uncommitted ?? true,
    forkSession
  };
  return { spec, notes };
}

// src/hooks/common.ts
import { readFile as readFile2 } from "node:fs/promises";
import { join as join4 } from "node:path";
async function readInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return {};
  }
}
function emit(output) {
  process.stdout.write(`${JSON.stringify(output)}
`);
}
async function readJson(path) {
  try {
    return JSON.parse(await readFile2(path, "utf8"));
  } catch {
    return void 0;
  }
}
function readJob(jobsDir, id) {
  if (!/^pi-[a-z0-9]{6,}$/.test(id)) return Promise.resolve(void 0);
  return readJson(join4(jobsDir, id, "job.json"));
}
async function runHook(body) {
  try {
    await body(await readInput());
  } catch (error) {
    process.stderr.write(`pi-delegate hook: ${error instanceof Error ? error.message : String(error)}
`);
  }
  process.exit(0);
}

// src/hooks/pre-tool-use.ts
var STATUS_TOOLS = /* @__PURE__ */ new Set(["pi_wait", "pi_result", "pi_jobs", "pi_profiles", "pi_team_status"]);
var SAFE_TEAM_TOOLS = /* @__PURE__ */ new Set(["pi_team_message", "pi_team_tasks", "pi_team_stop"]);
function decide(permissionDecision, permissionDecisionReason) {
  emit({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision, permissionDecisionReason } });
}
await runHook(async (input) => {
  const name = /__(pi_[a-z_]+)$/.exec(input.tool_name ?? "")?.[1];
  if (!name) return;
  const args = input.tool_input ?? {};
  const config = loadConfig();
  const setting = process.env.PI_DELEGATE_AUTO_ALLOW;
  const auto = setting === "off" || setting === "safe" ? setting : "status";
  if (STATUS_TOOLS.has(name)) {
    if (auto !== "off") decide("allow", "pi-delegate: read-only status tool");
    return;
  }
  if (name === "pi_run") {
    let spec;
    try {
      ({ spec } = await buildSpec(args, config));
    } catch {
      return;
    }
    if (canWrite(spec.tools) && spec.isolation === "none") {
      decide(
        "ask",
        `pi-delegate: this job lets pi edit files directly in ${spec.cwd}, without a git worktree (tools: ${spec.tools.join(", ")}).`
      );
    } else if (auto === "safe") {
      decide("allow", canWrite(spec.tools) ? "pi-delegate: isolated job" : "pi-delegate: read-only job");
    }
    return;
  }
  if (name === "pi_follow_up") {
    const job = await readJob(config.jobsDir, String(args.job_id ?? ""));
    if (!job) return;
    if (canWrite(job.spec.tools) && job.spec.isolation === "none") {
      decide(
        "ask",
        `pi-delegate: this follow-up lets pi edit files directly in ${job.spec.cwd}, without a git worktree.`
      );
    } else if (auto === "safe") {
      decide("allow", "pi-delegate: follow-up of a read-only or isolated job");
    }
    return;
  }
  if (name === "pi_respond") {
    if (args.confirmed !== true) return;
    const job = await readJob(config.jobsDir, String(args.job_id ?? ""));
    const pending = job?.pendingInput ?? [];
    const request = args.request_id ? pending.find((item) => item.id === args.request_id) : pending[0];
    const what = request ? `"${request.title}"${request.message ? ` (${request.message})` : ""}` : "a request from pi";
    decide(
      "ask",
      `pi-delegate: Claude wants to approve ${what} in job ${String(args.job_id)}, working in ${job?.spec.cwd ?? "?"}.`
    );
    return;
  }
  if ((name === "pi_steer" || name === "pi_abort") && auto === "safe") {
    decide("allow", "pi-delegate: steering or stopping a job");
    return;
  }
  if (SAFE_TEAM_TOOLS.has(name) && auto === "safe") decide("allow", "pi-delegate: coordinating a team");
});
