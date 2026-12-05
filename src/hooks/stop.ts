/**
 * Stop hook: before Claude ends its turn, remind it about pi jobs it started
 * in this session that are still running, waiting for an answer, or finished
 * with worktree changes nobody merged or discarded.
 *
 * Each job is mentioned once per situation (running, waiting, unmerged), so
 * jobs deliberately left in the background do not trigger a reminder at the
 * end of every turn. State: <home>/hook-state/<session>.json.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../bridge/config.ts";
import { type JobSnapshot, TERMINAL_STATES, type TeamRecord } from "../bridge/types.ts";
import { ancestorPids, emit, processAlive, readJob, readJson, readWorktree, runHook } from "./common.ts";

const RECENT_MS = 48 * 3600 * 1000;

function minutes(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

await runHook(async (input) => {
  if (input.stop_hook_active) return; // already reminded once in this stop sequence
  const config = loadConfig();

  const ancestors = new Set(ancestorPids());
  const ownedHere = (job: JobSnapshot) =>
    (input.session_id !== undefined && job.owner?.claudeSession === input.session_id) ||
    (job.owner?.claudePid !== undefined && ancestors.has(job.owner.claudePid));

  const now = Date.now();
  const ids = existsSync(config.jobsDir)
    ? (await readdir(config.jobsDir)).filter((id) => /^pi-[a-z0-9]{6,}$/.test(id))
    : [];
  const jobs: JobSnapshot[] = [];
  for (const id of ids) {
    try {
      if (now - (await stat(join(config.jobsDir, id, "job.json"))).mtimeMs > RECENT_MS) continue;
    } catch {
      continue;
    }
    const job = await readJob(config.jobsDir, id);
    if (job && ownedHere(job)) jobs.push(job);
  }

  const sessionKey = (input.session_id ?? `pid-${[...ancestors][0] ?? "unknown"}`).replace(/[^\w-]/g, "_");
  const statePath = join(config.home, "hook-state", `${sessionKey}.json`);
  const reminded = new Set((await readJson<{ reminded?: string[] }>(statePath))?.reminded ?? []);
  const fresh = (key: string) => {
    if (reminded.has(key)) return false;
    reminded.add(key);
    return true;
  };

  const running: string[] = [];
  const waiting: string[] = [];
  const unmerged: string[] = [];
  const seenRoots = new Set<string>();
  for (const job of jobs.sort((a, b) => a.createdAt - b.createdAt)) {
    if (!TERMINAL_STATES.has(job.state)) {
      if (!processAlive(job.owner?.hostPid)) continue;
      if (job.spec.team) continue; // reported per team below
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
    if (
      worktree?.status === "active" &&
      !worktree.activeJob &&
      files > 0 &&
      fresh(`unmerged:${rootId}:${worktree.head ?? ""}`)
    ) {
      unmerged.push(`${job.id} (${files} changed file${files === 1 ? "" : "s"} on ${worktree.branch})`);
    }
  }
  // Teams this session started.
  const teamNotes: string[] = [];
  if (existsSync(config.teamsDir)) {
    for (const id of (await readdir(config.teamsDir)).filter((name) => /^team-[a-z0-9]{6,}$/.test(name))) {
      const path = join(config.teamsDir, id, "team.json");
      try {
        if (now - (await stat(path)).mtimeMs > RECENT_MS) continue;
      } catch {
        continue;
      }
      const team = await readJson<TeamRecord>(path);
      if (!team || team.merged) continue;
      const mine =
        (input.session_id !== undefined && team.owner.claudeSession === input.session_id) ||
        (team.owner.claudePid !== undefined && ancestors.has(team.owner.claudePid));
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
  await mkdir(join(config.home, "hook-state"), { recursive: true });
  await writeFile(statePath, `${JSON.stringify({ reminded: [...reminded].slice(-500) })}\n`);

  const parts = ["pi-delegate: before you finish, deal with the pi jobs you started in this session (reminded once)."];
  if (waiting.length) parts.push(`Waiting for your answer (pi_respond): ${waiting.join("; ")}.`);
  if (running.length) {
    parts.push(
      `Still running: ${running.join("; ")}. Collect results with pi_wait, stop jobs you no longer need with pi_abort, or tell the user they keep running in the background.`,
    );
  }
  if (unmerged.length) {
    parts.push(
      `Finished with unmerged worktree changes: ${unmerged.join("; ")}. Review them, then pi_merge with "apply", "keep_branch", or "discard", or tell the user they are waiting.`,
    );
  }
  if (teamNotes.length) {
    parts.push(
      `Teams: ${teamNotes.join("; ")}. Check them with pi_team_status, answer messages, and when a team is completed review its branch and pi_team_merge — or tell the user the team keeps working in the background.`,
    );
  }
  emit({ decision: "block", reason: parts.join("\n") });
});
