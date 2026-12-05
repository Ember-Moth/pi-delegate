import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { startAutopilot } from "./autopilot.ts";
import type { BridgeConfig } from "./config.ts";
import { loadProfiles, type Profile, type ProfileSet, type ProfileSource } from "./profiles.ts";
import { canWrite, type Isolation, type JobSpec, type ThinkingLevel } from "./types.ts";
import { repoRootOf } from "./worktree.ts";

/** pi_run arguments as received from the MCP client. */
export interface RunArgs {
  task: string;
  cwd?: string;
  profile?: string;
  model?: string;
  thinking?: ThinkingLevel;
  tools?: string[];
  system_prompt?: string;
  name?: string;
  isolation?: Isolation;
  include_uncommitted?: boolean;
  fork_session?: string;
  timeout_s?: number;
  max_turns?: number;
  max_cost_usd?: number;
  max_rounds?: number;
  fresh_context?: boolean;
  total_timeout_s?: number;
}

/** The calling Claude Code session's project directory (the daemon serves several). */
export function defaultCwd(projectDir?: string): string {
  return projectDir || process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

export function resolveCwd(input: string | undefined, projectDir?: string): string {
  const base = defaultCwd(projectDir);
  const cwd = input ? (isAbsolute(input) ? input : resolve(base, input)) : base;
  let isDir = false;
  try {
    isDir = statSync(cwd).isDirectory();
  } catch {
    // reported below
  }
  if (!isDir) throw new Error(`cwd is not a directory: ${cwd}`);
  return cwd;
}

/** Profiles visible from `cwd`: built-in, then user, then (if enabled) the project's. */
export async function profilesFor(config: BridgeConfig, cwd: string): Promise<ProfileSet> {
  const dirs: Array<{ dir: string; source: ProfileSource }> = [
    { dir: config.builtinProfilesDir, source: "builtin" },
    { dir: config.userProfilesDir, source: "user" },
  ];
  if (config.projectProfiles) {
    const root = (await repoRootOf(cwd)) ?? cwd;
    dirs.push({ dir: join(root, ".pi-delegate", "profiles"), source: "project" });
  }
  return loadProfiles(dirs);
}

/** Combine pi_run arguments, the chosen profile, and bridge defaults into a job spec. */
export async function buildSpec(
  args: RunArgs,
  config: BridgeConfig,
  projectDir?: string,
): Promise<{ spec: JobSpec; notes: string[] }> {
  const cwd = resolveCwd(args.cwd, projectDir);
  const notes: string[] = [];
  let profile: Profile | undefined;
  const { profiles } = await profilesFor(config, cwd);
  if (args.profile) {
    profile = profiles.get(args.profile);
    if (!profile) {
      const names = [...profiles.keys()].sort().join(", ") || "none";
      throw new Error(`unknown profile "${args.profile}". Available: ${names}`);
    }
  } else {
    // A user's "default" profile applies to jobs that name none (for example to set cheaper models).
    profile = profiles.get("default");
  }

  const tools = args.tools ?? profile?.tools ?? config.defaultTools;
  const writable = canWrite(tools);
  const repo = await repoRootOf(cwd);
  let isolation: Isolation = args.isolation ?? profile?.isolation ?? "none";
  if (args.isolation === undefined && profile?.isolation === undefined && writable && config.writeIsolation !== "off") {
    if (repo) isolation = "worktree";
    else notes.push("cwd is not in a git repository, so this write-capable job changes files in place.");
  }
  if (isolation === "worktree" && !repo)
    throw new Error(`isolation "worktree" needs cwd inside a git repository: ${cwd}`);
  if (writable && isolation === "none" && config.writeIsolation === "require") {
    throw new Error(
      'this job can edit files, and PI_DELEGATE_WRITE_ISOLATION=require: use isolation "worktree" in a git repository',
    );
  }

  let forkSession: string | undefined;
  if (args.fork_session) {
    forkSession = resolve(cwd, args.fork_session);
    if (!existsSync(forkSession)) throw new Error(`fork_session file not found: ${forkSession}`);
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
    maxCostUsd: args.max_cost_usd ?? profile?.maxCostUsd,
  });
  const spec: JobSpec = {
    task: args.task,
    cwd,
    name: args.name,
    profile: profile && profile.name !== "default" ? profile.name : undefined,
    model: args.model ?? profile?.model ?? config.defaultModel,
    fallbackModels: args.model ? undefined : profile?.models?.slice(1),
    thinking: args.thinking ?? profile?.thinking,
    tools,
    extensions: profile?.extensions,
    systemPrompt: systemPrompt || undefined,
    timeoutS: autopilot ? Math.min(timeoutS, Math.ceil((autopilot.deadline - Date.now()) / 1000)) : timeoutS,
    maxTurns: args.max_turns ?? profile?.maxTurns,
    maxCostUsd: args.max_cost_usd ?? profile?.maxCostUsd,
    autopilot,
    isolation,
    includeUncommitted: args.include_uncommitted ?? true,
    forkSession,
  };
  return { spec, notes };
}
