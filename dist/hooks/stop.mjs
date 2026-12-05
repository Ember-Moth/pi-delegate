#!/usr/bin/env node
import { createRequire as __pdCreateRequire } from 'node:module';
const require = __pdCreateRequire(import.meta.url);

// src/hooks/stop.ts
import { existsSync as existsSync2 } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join as join3 } from "node:path";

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

// src/bridge/types.ts
var TERMINAL_STATES = /* @__PURE__ */ new Set(["succeeded", "failed", "aborted", "timed_out"]);

// src/hooks/common.ts
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join as join2 } from "node:path";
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
function processAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return void 0;
  }
}
function readJob(jobsDir, id) {
  if (!/^pi-[a-z0-9]{6,}$/.test(id)) return Promise.resolve(void 0);
  return readJson(join2(jobsDir, id, "job.json"));
}
function readWorktree(worktreesDir, rootId) {
  return readJson(join2(worktreesDir, `${rootId}.json`));
}
function ancestorPids(limit = 6) {
  const pids = [];
  let pid = process.ppid;
  for (let i = 0; i < limit && pid > 1; i++) {
    pids.push(pid);
    try {
      pid = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim());
    } catch {
      break;
    }
  }
  return pids;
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

// src/hooks/stop.ts
var RECENT_MS = 48 * 3600 * 1e3;
function minutes(ms) {
  const m = Math.max(1, Math.round(ms / 6e4));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}
await runHook(async (input) => {
  if (input.stop_hook_active) return;
  const config = loadConfig();
  const ancestors = new Set(ancestorPids());
  const ownedHere = (job) => input.session_id !== void 0 && job.owner?.claudeSession === input.session_id || job.owner?.claudePid !== void 0 && ancestors.has(job.owner.claudePid);
  const now = Date.now();
  const ids = existsSync2(config.jobsDir) ? (await readdir(config.jobsDir)).filter((id) => /^pi-[a-z0-9]{6,}$/.test(id)) : [];
  const jobs = [];
  for (const id of ids) {
    try {
      if (now - (await stat(join3(config.jobsDir, id, "job.json"))).mtimeMs > RECENT_MS) continue;
    } catch {
      continue;
    }
    const job = await readJob(config.jobsDir, id);
    if (job && ownedHere(job)) jobs.push(job);
  }
  const sessionKey = (input.session_id ?? `pid-${[...ancestors][0] ?? "unknown"}`).replace(/[^\w-]/g, "_");
  const statePath = join3(config.home, "hook-state", `${sessionKey}.json`);
  const reminded = new Set((await readJson(statePath))?.reminded ?? []);
  const fresh = (key) => {
    if (reminded.has(key)) return false;
    reminded.add(key);
    return true;
  };
  const running = [];
  const waiting = [];
  const unmerged = [];
  const seenRoots = /* @__PURE__ */ new Set();
  for (const job of jobs.sort((a, b) => a.createdAt - b.createdAt)) {
    if (!TERMINAL_STATES.has(job.state)) {
      if (!processAlive(job.owner?.hostPid)) continue;
      if (job.spec.team) continue;
      const age = minutes(now - (job.startedAt ?? job.createdAt));
      const pending = job.pendingInput?.[0];
      if (pending) {
        if (fresh(`waiting:${job.id}:${pending.id}`)) {
          waiting.push(`${job.id} asks: "${pending.title}" (request_id ${pending.id})`);
        }
      } else if (fresh(`running:${job.id}`)) {
        running.push(`${job.id} (${job.state} for ${age}${job.activity ? `, now: ${job.activity}` : ""})`);
      }
      continue;
    }
    const rootId = job.spec.rootId ?? job.id;
    if (job.spec.isolation !== "worktree" || seenRoots.has(rootId)) continue;
    seenRoots.add(rootId);
    const worktree = await readWorktree(config.worktreesDir, rootId);
    const files = worktree?.changes?.files.length ?? 0;
    if (worktree?.status === "active" && !worktree.activeJob && files > 0 && fresh(`unmerged:${rootId}:${worktree.head ?? ""}`)) {
      unmerged.push(`${job.id} (${files} changed file${files === 1 ? "" : "s"} on ${worktree.branch})`);
    }
  }
  const teamNotes = [];
  if (existsSync2(config.teamsDir)) {
    for (const id of (await readdir(config.teamsDir)).filter((name) => /^team-[a-z0-9]{6,}$/.test(name))) {
      const path = join3(config.teamsDir, id, "team.json");
      try {
        if (now - (await stat(path)).mtimeMs > RECENT_MS) continue;
      } catch {
        continue;
      }
      const team = await readJson(path);
      if (!team || team.merged) continue;
      const mine = input.session_id !== void 0 && team.owner.claudeSession === input.session_id || team.owner.claudePid !== void 0 && ancestors.has(team.owner.claudePid);
      if (!mine) continue;
      const working = team.members.filter((m) => m.currentJob).length;
      const unseen = team.messages.filter((m) => m.to === "lead" && !m.seen).length;
      const done = team.tasks.filter((t) => t.status === "done").length;
      const state = `${team.status}, ${done}/${team.tasks.length} tasks done${working ? `, ${working} working` : ""}${unseen ? `, ${unseen} new message(s) for you` : ""}`;
      if (!fresh(`team:${id}:${team.status}:${done}:${unseen}`)) continue;
      teamNotes.push(`${id} (${state})`);
    }
  }
  if (running.length + waiting.length + unmerged.length + teamNotes.length === 0) return;
  await mkdir(join3(config.home, "hook-state"), { recursive: true });
  await writeFile(statePath, `${JSON.stringify({ reminded: [...reminded].slice(-500) })}
`);
  const parts = ["pi-delegate: before you finish, deal with the pi jobs you started in this session (reminded once)."];
  if (waiting.length) parts.push(`Waiting for your answer (pi_respond): ${waiting.join("; ")}.`);
  if (running.length) {
    parts.push(
      `Still running: ${running.join("; ")}. Collect results with pi_wait, stop jobs you no longer need with pi_abort, or tell the user they keep running in the background.`
    );
  }
  if (unmerged.length) {
    parts.push(
      `Finished with unmerged worktree changes: ${unmerged.join("; ")}. Review them, then pi_merge with "apply", "keep_branch", or "discard", or tell the user they are waiting.`
    );
  }
  if (teamNotes.length) {
    parts.push(
      `Teams: ${teamNotes.join("; ")}. Check them with pi_team_status, answer messages, and when a team is completed review its branch and pi_team_merge \u2014 or tell the user the team keeps working in the background.`
    );
  }
  emit({ decision: "block", reason: parts.join("\n") });
});
