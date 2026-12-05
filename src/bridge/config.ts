import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Read-only tools a delegated pi gets when neither the caller nor a profile chooses. */
export const DEFAULT_TOOLS = ["read", "grep", "find", "ls"] as const;

/** Name of the structured-result tool registered by pi/extensions/claude-bridge.ts. */
export const REPORT_TOOL = "report_result";

/** Prefix of tool errors produced by the policy in pi/extensions/claude-bridge.ts. */
export const POLICY_PREFIX = "Blocked by pi-delegate policy:";

export const DEFAULT_SCRUB_ENV = ["ANTHROPIC_*", "CLAUDECODE", "CLAUDE_CODE_*", "CLAUDE_PLUGIN_*"];
export const DEFAULT_WORKTREE_DEP_DIRS = ["node_modules", ".venv", "venv"];

export type WriteIsolation = "prefer" | "require" | "off";
/**
 * How ignored dependency directories reach a new worktree: "clone" makes a
 * copy-on-write clone (APFS clonefile / reflink; skipped where unsupported),
 * "link" symlinks them (fast, but the job then shares and can modify the
 * repository's copy), "none" leaves them out.
 */
export type WorktreeDeps = "clone" | "link" | "none";
export type UiMode = "lead" | "cancel";

export interface BridgeConfig {
  /** Command used to start pi. */
  piBin: string;
  /** Plugin root (profiles/, pi/extensions/). */
  pluginRoot: string;
  /** Root for job records, pi sessions, worktrees, and user profiles. */
  home: string;
  jobsDir: string;
  sessionsDir: string;
  worktreesDir: string;
  /** pi extension loaded into every delegated process with `-e`. */
  extensionPath: string;
  /** Profile directories, lowest precedence first (project profiles are added per job). */
  builtinProfilesDir: string;
  userProfilesDir: string;
  /** Load `.pi-delegate/profiles` from the project. Off by default: repo content would choose tools and prompts. */
  projectProfiles: boolean;
  /** Jobs allowed to run at once; further jobs wait in a queue. */
  maxConcurrent: number;
  defaultTimeoutS: number;
  defaultTools: string[];
  defaultModel: string | undefined;
  /** How long pi may take to start and answer its first RPC command. */
  startupTimeoutMs: number;
  /** Grace period for an orderly pi shutdown before signals are sent. */
  stopGraceMs: number;
  /**
   * Environment variable patterns removed before starting pi. Claude Code
   * passes its own provider settings (ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN,
   * ...) to MCP servers; pi must use its own credentials instead.
   */
  scrubEnv: string[];
  /**
   * Isolation for jobs that can edit files: "prefer" uses a git worktree when
   * cwd is in a repository unless the caller asks for "none"; "require" refuses
   * non-isolated write jobs; "off" never isolates unless asked.
   */
  writeIsolation: WriteIsolation;
  /** Ignored dependency directories (relative names) provided to new worktrees. */
  worktreeDepDirs: string[];
  worktreeDeps: WorktreeDeps;
  /** "lead": dialogs from pi wait for pi_respond; "cancel": cancel them at once. */
  uiMode: UiMode;
  /** Unanswered dialogs are cancelled after this long. */
  uiTimeoutMs: number;
  /** Block reading or writing secrets such as .env files and private keys. */
  protectSecrets: boolean;
  /**
   * Which of your own pi extensions delegated pi loads: "none" (default; a
   * clean, predictable environment), "all" (everything pi would normally
   * load), or "list" (only `piExtensionList`). Profiles can add more.
   */
  piExtensions: "none" | "all" | "list";
  piExtensionList: string[];
  /** "auto": run pi's bash in an OS sandbox (Seatbelt on macOS, bubblewrap on Linux) when usable. */
  sandbox: "auto" | "off";
  /**
   * "auto": jobs run in a shared background daemon that outlives Claude Code
   * sessions; "off": jobs run inside the MCP bridge and stop with it.
   */
  daemon: "auto" | "off";
  /** The daemon exits after this long without jobs, active teams, or clients. */
  daemonIdleS: number;
  /** Unix socket of the daemon (also used by team members' tools) and the file with its client token. */
  socketPath: string;
  tokenPath: string;
  /** Per-conversation progress files. */
  threadsDir: string;
  teamsDir: string;
  /** Commit running worktree jobs this often, so a crash loses little. 0 disables. */
  checkpointMinutes: number;
  /** Desktop notifications when long jobs, autopilot chains, or teams need attention. */
  notify: boolean;
  /** Only notify about jobs that ran at least this long. */
  notifyAfterS: number;
  /** Keep the machine from idle-sleeping while jobs run (macOS caffeinate). */
  keepAwake: boolean;
}

/** Upper limits for time budgets (seconds). */
export const MAX_ROUND_TIMEOUT_S = 24 * 3600;
export const MAX_TOTAL_TIMEOUT_S = 7 * 24 * 3600;

function positiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function list(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const items = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T): T {
  return value !== undefined && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function flag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return !["0", "false", "no", "off"].includes(value.toLowerCase());
}

function resolvePiBin(env: NodeJS.ProcessEnv): string {
  if (env.PI_DELEGATE_PI_BIN) return env.PI_DELEGATE_PI_BIN;
  // The managed installer puts pi here; Claude Code may start MCP servers
  // with a PATH that does not include it.
  const managed = join(homedir(), ".pi", "agent", "bin", "pi");
  if (existsSync(managed)) return managed;
  return "pi";
}

/** Copy of `env` without variables matching `patterns` (`*` is a wildcard). */
export function scrubEnvironment(env: NodeJS.ProcessEnv, patterns: string[]): NodeJS.ProcessEnv {
  const matchers = patterns.map(
    (pattern) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`),
  );
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (!matchers.some((matcher) => matcher.test(key))) result[key] = value;
  }
  return result;
}

/** Unix socket paths are limited to ~104 bytes; fall back to a short path in the temp directory. */
function socketPathFor(home: string): string {
  const preferred = join(home, "daemon.sock");
  if (Buffer.byteLength(preferred) < 100) return preferred;
  const hash = createHash("sha1").update(home).digest("hex").slice(0, 12);
  return join(tmpdir(), `pi-delegate-${hash}.sock`);
}

function nonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function piExtensions(value: string | undefined): Pick<BridgeConfig, "piExtensions" | "piExtensionList"> {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "" || trimmed === "none") return { piExtensions: "none", piExtensionList: [] };
  if (trimmed === "all") return { piExtensions: "all", piExtensionList: [] };
  return { piExtensions: "list", piExtensionList: list(trimmed) ?? [] };
}

/** The directory holding .claude-plugin/, found by walking up from this module (dist/ or dist/hooks/). */
function findPluginRoot(env: NodeJS.ProcessEnv): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    if (existsSync(join(dir, ".claude-plugin", "plugin.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return env.CLAUDE_PLUGIN_ROOT ?? fileURLToPath(new URL("..", import.meta.url));
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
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
    defaultModel: env.PI_DELEGATE_DEFAULT_MODEL || undefined,
    startupTimeoutMs: positiveInt(env.PI_DELEGATE_STARTUP_TIMEOUT_MS, 90_000),
    stopGraceMs: positiveInt(env.PI_DELEGATE_STOP_GRACE_MS, 5_000),
    scrubEnv: env.PI_DELEGATE_SCRUB_ENV !== undefined ? (list(env.PI_DELEGATE_SCRUB_ENV) ?? []) : DEFAULT_SCRUB_ENV,
    writeIsolation: oneOf(env.PI_DELEGATE_WRITE_ISOLATION, ["prefer", "require", "off"] as const, "prefer"),
    worktreeDepDirs:
      env.PI_DELEGATE_WORKTREE_DEP_DIRS !== undefined
        ? (list(env.PI_DELEGATE_WORKTREE_DEP_DIRS) ?? [])
        : DEFAULT_WORKTREE_DEP_DIRS,
    worktreeDeps: oneOf(env.PI_DELEGATE_WORKTREE_DEPS, ["clone", "link", "none"] as const, "clone"),
    uiMode: oneOf(env.PI_DELEGATE_UI_MODE, ["lead", "cancel"] as const, "lead"),
    uiTimeoutMs: positiveInt(env.PI_DELEGATE_UI_TIMEOUT_S, 600) * 1000,
    protectSecrets: flag(env.PI_DELEGATE_PROTECT_SECRETS, true),
    ...piExtensions(env.PI_DELEGATE_PI_EXTENSIONS),
    sandbox: oneOf(env.PI_DELEGATE_SANDBOX, ["auto", "off"] as const, "auto"),
    daemon: flag(env.PI_DELEGATE_DAEMON, true) ? "auto" : "off",
    daemonIdleS: positiveInt(env.PI_DELEGATE_DAEMON_IDLE_S, 900),
    socketPath: env.PI_DELEGATE_SOCKET_PATH ?? socketPathFor(home),
    tokenPath: join(home, "daemon.token"),
    threadsDir: join(home, "threads"),
    teamsDir: join(home, "teams"),
    checkpointMinutes: nonNegativeInt(env.PI_DELEGATE_CHECKPOINT_MIN, 10),
    notify: flag(env.PI_DELEGATE_NOTIFY, true),
    notifyAfterS: nonNegativeInt(env.PI_DELEGATE_NOTIFY_AFTER_S, 120),
    keepAwake: flag(env.PI_DELEGATE_KEEP_AWAKE, true),
  };
}

/**
 * Hash of the settings that change how the host behaves, so a bridge can tell
 * whether a running daemon was started with different settings.
 */
export function configFingerprint(env: NodeJS.ProcessEnv = process.env): string {
  const relevant = Object.keys(env)
    .filter((key) => key.startsWith("PI_DELEGATE_"))
    .sort()
    .map((key) => `${key}=${env[key]}`);
  return createHash("sha1").update(relevant.join("\n")).digest("hex").slice(0, 16);
}
