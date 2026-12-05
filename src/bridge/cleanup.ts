import { existsSync } from "node:fs";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { BridgeConfig } from "./config.ts";
import { git } from "./git.ts";
import { type JobSnapshot, TERMINAL_STATES, type TeamRecord, type WorktreeRecord } from "./types.ts";

export interface CleanupOptions {
  olderThanDays: number;
  dryRun: boolean;
  deleteKeptBranches: boolean;
  /** Jobs running in this bridge (never touched). */
  liveJobs: Set<string>;
}

export interface CleanupReport {
  dryRun: boolean;
  jobs: string[];
  sessions: number;
  worktreeRecords: string[];
  branches: string[];
  teams: string[];
  progressLogs: number;
  hookState: number;
  bytes: number;
  /** Things left alone that may need attention. */
  kept: string[];
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

async function sizeOf(path: string): Promise<number> {
  try {
    const info = await stat(path);
    if (!info.isDirectory()) return info.size;
    let total = 0;
    for (const entry of await readdir(path)) total += await sizeOf(join(path, entry));
    return total;
  } catch {
    return 0;
  }
}

async function listJson(dir: string): Promise<string[]> {
  return existsSync(dir) ? (await readdir(dir)).filter((name) => name.endsWith(".json")) : [];
}

/**
 * Remove old job records, their pi sessions, finished worktree records, and
 * (optionally) kept branches. Never touches running jobs, active worktrees,
 * or jobs whose conversation still has an active worktree.
 */
export async function cleanup(config: BridgeConfig, options: CleanupOptions): Promise<CleanupReport> {
  const cutoff = Date.now() - options.olderThanDays * 24 * 3600 * 1000;
  const report: CleanupReport = {
    dryRun: options.dryRun,
    jobs: [],
    sessions: 0,
    worktreeRecords: [],
    branches: [],
    teams: [],
    progressLogs: 0,
    hookState: 0,
    bytes: 0,
    kept: [],
  };
  const remove = async (path: string) => {
    report.bytes += await sizeOf(path);
    if (!options.dryRun) await rm(path, { recursive: true, force: true });
  };

  // Worktrees first: they decide which jobs must stay.
  const activeRoots = new Set<string>();
  for (const file of await listJson(config.worktreesDir)) {
    const record = await readJson<WorktreeRecord>(join(config.worktreesDir, file));
    if (!record) continue;
    const old = record.updatedAt < cutoff;
    if (record.status === "active") {
      activeRoots.add(record.rootId);
      if (old)
        report.kept.push(
          `active worktree ${record.branch} (unchanged for ${options.olderThanDays}+ days; pi_merge to finish it)`,
        );
      continue;
    }
    if (!old) continue;
    if (record.status === "kept") {
      if (!options.deleteKeptBranches) {
        report.kept.push(`branch ${record.branch} in ${record.repoRoot} (kept; pass delete_kept_branches to remove)`);
        continue;
      }
      if (!options.dryRun && existsSync(record.repoRoot)) {
        await git(record.repoRoot, ["branch", "-D", record.branch], { allowFail: true });
      }
      report.branches.push(record.branch);
    }
    await remove(join(config.worktreesDir, file));
    report.worktreeRecords.push(record.rootId);
  }

  // Teams: finished (merged) ones go; jobs of the others stay.
  const keptTeams = new Set<string>();
  if (existsSync(config.teamsDir)) {
    for (const id of await readdir(config.teamsDir)) {
      const team = await readJson<TeamRecord>(join(config.teamsDir, id, "team.json"));
      if (!team) continue;
      if (team.merged && team.updatedAt < cutoff) {
        await remove(join(config.teamsDir, id));
        report.teams.push(id);
      } else {
        keptTeams.add(id);
        if (!team.merged && team.updatedAt < cutoff) {
          report.kept.push(`team ${id} (${team.status}, work not merged; pi_team_merge to finish it)`);
        }
      }
    }
  }

  // Jobs, and the sessions only they refer to.
  const jobIds = existsSync(config.jobsDir)
    ? (await readdir(config.jobsDir)).filter((id) => /^pi-[a-z0-9]{6,}$/.test(id))
    : [];
  const keptSessions = new Set<string>();
  const doomedSessions = new Set<string>();
  const keptRoots = new Set<string>();
  const removedRoots = new Set<string>();
  for (const id of jobIds) {
    const record = await readJson<JobSnapshot>(join(config.jobsDir, id, "job.json"));
    const finishedAt = record?.endedAt ?? record?.createdAt ?? 0;
    const removable =
      record !== undefined &&
      !options.liveJobs.has(id) &&
      TERMINAL_STATES.has(record.state) &&
      finishedAt < cutoff &&
      !activeRoots.has(record.spec.rootId ?? id) &&
      !(record.spec.team && keptTeams.has(record.spec.team.teamId));
    const session = record?.sessionFile;
    const rootId = record?.spec.rootId ?? id;
    if (!removable) {
      if (session) keptSessions.add(session);
      keptRoots.add(rootId);
      continue;
    }
    removedRoots.add(rootId);
    if (session?.startsWith(config.sessionsDir)) doomedSessions.add(session);
    await remove(join(config.jobsDir, id));
    report.jobs.push(id);
  }
  for (const session of doomedSessions) {
    // Follow-ups share their conversation's session file.
    if (keptSessions.has(session) || !existsSync(session)) continue;
    await remove(session);
    report.sessions += 1;
  }

  // Progress logs of conversations with no jobs left.
  for (const rootId of removedRoots) {
    const dir = join(config.threadsDir, rootId);
    if (keptRoots.has(rootId) || !existsSync(dir)) continue;
    await remove(dir);
    report.progressLogs += 1;
  }

  // Reminder bookkeeping of the Stop hook.
  const hookDir = join(config.home, "hook-state");
  for (const file of await listJson(hookDir)) {
    const path = join(hookDir, file);
    if ((await stat(path)).mtimeMs < cutoff) {
      await remove(path);
      report.hookState += 1;
    }
  }
  return report;
}
