import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative } from "node:path";
import type { CleanupReport } from "./cleanup.ts";
import { REPORT_TOOL } from "./config.ts";
import type { MergeOutcome } from "./manager.ts";
import type { Profile } from "./profiles.ts";
import type { ActivityItem, JobSnapshot, PendingInput, Report, TeamRecord, WorktreeRecord } from "./types.ts";

export type ResultDetail = "summary" | "full";

const HOME = homedir();
const MAX_LISTED_FILES = 60;

export function tildify(path: string): string {
  return path.startsWith(`${HOME}/`) ? `~${path.slice(HOME.length)}` : path;
}

/** Path relative to one of `roots` when inside it (also via real paths), else tildified. */
function displayPath(file: string, roots: string[]): string {
  const candidates: string[] = [];
  for (const root of roots) {
    candidates.push(root);
    try {
      candidates.push(realpathSync(root));
    } catch {
      // root may be gone by now
    }
  }
  for (const root of candidates) {
    const rel = relative(root, file);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel;
  }
  return tildify(file);
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

function truncate(text: string, max: number, hint: string): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… [${text.length - max} more characters; ${hint}]`;
}

function firstLine(text: string, max = 100): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function elapsed(s: JobSnapshot): number {
  return (s.endedAt ?? Date.now()) - (s.startedAt ?? s.createdAt);
}

/** `pi-ab12cd [reviewer] · running · 2m10s · 5 turns · 12 tool calls · $0.08 · provider/model` */
export function headerLine(s: JobSnapshot): string {
  const id = s.spec.profile ? `${s.id} [${s.spec.profile}]` : s.id;
  const parts = [id, s.state.replace("_", " ")];
  if ((s.pendingInput?.length ?? 0) > 0) parts.push("⏸ needs your answer");
  if (s.startedAt) parts.push(formatDuration(elapsed(s)));
  if (s.turns) parts.push(`${s.turns} turn${s.turns === 1 ? "" : "s"}`);
  if (s.toolCalls) parts.push(`${s.toolCalls} tool call${s.toolCalls === 1 ? "" : "s"}`);
  if (s.usage.costUsd > 0) parts.push(`$${s.usage.costUsd.toFixed(s.usage.costUsd < 1 ? 3 : 2)}`);
  if (s.model ?? s.spec.model) parts.push(String(s.model ?? s.spec.model));
  return parts.join(" · ");
}

function activityLine(item: ActivityItem): string {
  const mark = item.kind === "warning" ? "⚠" : item.kind === "notice" ? "•" : item.ok === false ? "✗" : "✓";
  const time = item.durationMs !== undefined && item.durationMs >= 1000 ? ` (${formatDuration(item.durationMs)})` : "";
  return `  ${mark} ${item.text}${time}`;
}

function contextLines(s: JobSnapshot): string[] {
  const ap = s.spec.autopilot;
  const lines = [`task: ${firstLine(ap?.goal ?? s.spec.task)}`];
  if (ap) {
    lines.push(
      `autopilot round ${ap.round}/${ap.maxRounds}${ap.round > 1 ? ` (chain ${s.spec.rootId})` : ""} · ends by ${new Date(ap.deadline).toISOString().slice(0, 16).replace("T", " ")} UTC${ap.freshContext ? " · fresh context per round" : ""}`,
    );
  } else if (s.spec.parentId && !s.spec.retryOf) {
    lines.push(`follow-up of ${s.spec.parentId} (conversation ${s.spec.rootId ?? s.spec.parentId})`);
  }
  if (s.spec.team)
    lines.push(
      `team ${s.spec.team.teamId} · member ${s.spec.team.member}${s.spec.team.taskId ? ` · task ${s.spec.team.taskId}` : ""}`,
    );
  if (s.spec.retryOf) {
    lines.push(
      `retry of ${s.spec.retryOf.jobId} with ${s.spec.model ?? "another model"}: ${s.spec.retryOf.model ?? "the previous model"} was unavailable (${s.spec.retryOf.error})`,
    );
  }
  return lines;
}

/** Autopilot rounds of a chain, oldest first. */
export function formatChain(rounds: JobSnapshot[], progressFile: string | undefined): string[] {
  if (rounds.length === 0 || !rounds[0]?.spec.autopilot) return [];
  const last = rounds.at(-1);
  const cost = rounds.reduce((sum, round) => sum + round.usage.costUsd, 0);
  const lines = [
    "",
    `## Autopilot: ${rounds.length} round${rounds.length === 1 ? "" : "s"}, $${cost.toFixed(3)} in total`,
  ];
  for (const round of rounds) {
    const status = round.report?.status ?? round.state;
    lines.push(
      `- ${round.spec.autopilot?.round}. ${round.id} · ${status} · ${firstLine(round.report?.summary ?? round.stopReason ?? round.error ?? "", 120)}`,
    );
  }
  if (last?.chainEnd) lines.push(`Chain ended: ${last.chainEnd}.`);
  else if (last && !["succeeded", "failed", "aborted", "timed_out"].includes(last.state))
    lines.push("The chain is still running.");
  if (progressFile) lines.push(`Progress log: ${tildify(progressFile)}`);
  return lines;
}

export function formatStarted(s: JobSnapshot, queuePosition: number | undefined): string {
  const lines = [headerLine(s), ...contextLines(s)];
  const isolation = s.spec.isolation === "worktree" ? `worktree (branch pi-delegate/${s.spec.rootId ?? s.id})` : "none";
  lines.push(
    `cwd: ${tildify(s.spec.cwd)} · tools: ${s.spec.tools.join(",")} · isolation: ${isolation} · timeout: ${formatDuration(s.spec.timeoutS * 1000)}`,
  );
  if (queuePosition !== undefined)
    lines.push(`queued at position ${queuePosition}; it starts when a running job finishes.`);
  lines.push("", `Call pi_wait with job_id "${s.id}" to wait for the result, or pi_abort to stop it.`);
  return lines.join("\n");
}

export function formatPendingInput(jobId: string, inputs: PendingInput[]): string[] {
  if (inputs.length === 0) return [];
  const lines = ["", `⏸ pi is waiting for your answer (${inputs.length}):`];
  for (const input of inputs) {
    const left = Math.max(0, Math.round((input.expiresAt - Date.now()) / 1000));
    lines.push(
      `- request_id "${input.id}" (${input.method}, cancelled automatically in ${formatDuration(left * 1000)}): ${input.title}`,
    );
    if (input.message) lines.push(`  ${input.message.replace(/\n/g, "\n  ")}`);
    if (input.options?.length)
      lines.push(`  options: ${input.options.map((option) => JSON.stringify(option)).join(", ")}`);
  }
  const first = inputs[0];
  const how =
    first?.method === "confirm"
      ? `confirmed: true or false`
      : first?.method === "select"
        ? "value: one of the options"
        : "value: your text";
  lines.push(`Answer with pi_respond (job_id "${jobId}", request_id, ${how}; or cancel: true).`);
  return lines;
}

/** Status of a job that has not finished yet. */
export function formatProgress(s: JobSnapshot, queuePosition?: number): string {
  const lines = [headerLine(s), ...contextLines(s)];
  if (queuePosition !== undefined) lines.push(`queued at position ${queuePosition}`);
  if (s.worktree) lines.push(`worktree: ${tildify(s.worktree.path)} (${s.worktree.branch})`);
  if (s.activity) lines.push(`now: ${s.activity}`);
  const recent = s.recent.slice(-8);
  if (recent.length > 0) lines.push("recent:", ...recent.map(activityLine));
  lines.push(...formatPendingInput(s.id, s.pendingInput ?? []));
  if ((s.pendingInput?.length ?? 0) === 0) {
    lines.push(
      "",
      `Still running. Call pi_wait again with job_id "${s.id}" to keep waiting, pi_steer to redirect it, or pi_abort to stop it.`,
    );
  }
  return lines.join("\n");
}

function list(title: string, items: string[] | undefined): string[] {
  if (!items || items.length === 0) return [];
  return ["", `## ${title}`, ...items.map((item) => `- ${item}`)];
}

function reportSection(report: Report, detail: ResultDetail, recordPath: string): string[] {
  const lines: string[] = [];
  const confidence = report.confidence ? ` · confidence: ${report.confidence}` : "";
  lines.push(`report: ${report.status}${confidence}`, "", "## Summary", report.summary.trim());
  if (report.details?.trim()) {
    const max = detail === "full" ? 40_000 : 6_000;
    lines.push(
      "",
      "## Details",
      truncate(report.details.trim(), max, `pi_result detail="full" or ${tildify(recordPath)}`),
    );
  }
  if (report.findings?.length) {
    lines.push("", `## Findings (${report.findings.length})`);
    for (const finding of report.findings) {
      const where = finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ""} — ` : "";
      lines.push(`- ${finding.severity ? `[${finding.severity}] ` : ""}${where}${finding.message}`);
    }
  }
  lines.push(...list("Changed files (reported by pi)", report.changed_files));
  if (report.tests) {
    const state = !report.tests.ran
      ? "not run"
      : report.tests.passed === false
        ? "FAILED"
        : report.tests.passed
          ? "passed"
          : "ran";
    lines.push("", "## Tests", `${state}${report.tests.summary ? ` — ${report.tests.summary}` : ""}`);
  }
  lines.push(...list("Commands run", report.commands_run));
  lines.push(...list("Open questions", report.open_questions));
  lines.push(...list("Next steps", report.next_steps));
  return lines;
}

function worktreeSection(w: WorktreeRecord): string[] {
  const lines = ["", `## Worktree: ${w.branch} (${w.status})`];
  const changes = w.changes;
  if (w.status === "active") {
    if (!changes || changes.files.length === 0) {
      lines.push("No changes yet.", `Discard with pi_merge action "discard".`);
      return lines;
    }
    lines.push(
      `${changes.files.length} file${changes.files.length === 1 ? "" : "s"} changed, +${changes.insertions} −${changes.deletions} (since ${w.base.slice(0, 10)}):`,
      ...changes.files.slice(0, MAX_LISTED_FILES).map((file) => `- ${file.status} ${file.path}`),
    );
    if (changes.files.length > MAX_LISTED_FILES) lines.push(`- … ${changes.files.length - MAX_LISTED_FILES} more`);
    lines.push(
      "",
      `Review: git -C ${tildify(w.repoRoot)} diff ${w.base.slice(0, 10)} ${w.branch}`,
      `Files: ${tildify(w.path)}`,
      'Then pi_merge with action "apply" (patch your working tree), "keep_branch", or "discard". Use pi_follow_up to ask pi for changes first.',
    );
  } else if (changes) {
    lines.push(`${changes.files.length} files, +${changes.insertions} −${changes.deletions}.`);
  }
  if (w.deps.mode === "link" && w.deps.dirs.length > 0) {
    lines.push(
      `⚠ ${w.deps.dirs.join(", ")} ${w.deps.dirs.length === 1 ? "is" : "are"} symlinked: changes there affect your repository.`,
    );
  }
  if (w.snapshot.trackedChanges || w.snapshot.untrackedFiles > 0) {
    lines.push(
      `Started from HEAD ${w.origin.slice(0, 10)} plus your uncommitted changes${w.snapshot.untrackedFiles ? ` and ${w.snapshot.untrackedFiles} untracked files` : ""}; they are not part of the diff.`,
    );
  }
  return lines;
}

/** Final result of a finished job (for autopilot chains: the latest round plus the chain). */
export function formatResult(
  s: JobSnapshot,
  detail: ResultDetail = "summary",
  chain?: { rounds: JobSnapshot[]; progressFile?: string },
): string {
  const lines = [headerLine(s), ...contextLines(s)];
  if (s.stopReason) lines.push(`stopped: ${s.stopReason}`);
  if (s.error) lines.push(`error: ${truncate(s.error, detail === "full" ? 8_000 : 1_500, "see stderr.log")}`);

  if (s.report) {
    lines.push(...reportSection(s.report, detail, s.paths.record));
  } else if (s.lastAssistantText) {
    lines.push(
      "",
      `⚠ pi did not call ${REPORT_TOOL}. Its last message:`,
      "",
      truncate(s.lastAssistantText, detail === "full" ? 40_000 : 6_000, `pi_result detail="full"`),
    );
  } else if (s.state === "succeeded") {
    lines.push("", "pi produced no report and no text.");
  }

  if (s.worktree) {
    lines.push(...worktreeSection(s.worktree));
  } else if (s.filesWritten.length > 0) {
    const claimed = s.report?.changed_files ?? [];
    const shown = s.filesWritten.map((file) => displayPath(file, [s.spec.cwd]));
    const unreported = shown.filter(
      (file) => !claimed.some((path) => file === path || file.endsWith(`/${path}`) || path.endsWith(`/${file}`)),
    );
    lines.push(
      "",
      `## Files pi wrote or edited (observed)${s.report && unreported.length ? ` — not in its report: ${unreported.join(", ")}` : ""}`,
      ...shown.map((file) => `- ${file}`),
    );
  }

  // Without a report, the activity trail is the best clue to what happened.
  if (detail === "summary" && !s.report && s.state !== "succeeded" && s.recent.length > 0) {
    lines.push("", "## Last activity", ...s.recent.slice(-8).map(activityLine));
  }

  if (chain) lines.push(...formatChain(chain.rounds, chain.progressFile));

  if (s.warnings.length > 0) lines.push(...list("Warnings", s.warnings));

  if (detail === "full") {
    if (s.report && s.lastAssistantText) {
      lines.push("", "## Last assistant message", truncate(s.lastAssistantText, 10_000, "see the session file"));
    }
    if (s.recent.length > 0) lines.push("", "## Activity (most recent last)", ...s.recent.map(activityLine));
    if (s.stderrTail)
      lines.push("", "## pi stderr (tail)", "```", truncate(s.stderrTail, 4_000, "see stderr.log"), "```");
    const u = s.usage;
    lines.push(
      "",
      "## Usage",
      `input ${u.input} · output ${u.output} · cache read ${u.cacheRead} · cache write ${u.cacheWrite} tokens · $${u.costUsd.toFixed(4)}`,
    );
  }

  lines.push("", "---");
  if (s.sessionFile) lines.push(`session: ${tildify(s.sessionFile)} (continue with pi_follow_up)`);
  lines.push(`job dir: ${tildify(s.paths.dir)} (job.json, events.jsonl, stderr.log)`);
  return lines.join("\n");
}

export function formatJobList(jobs: JobSnapshot[]): string {
  if (jobs.length === 0) return "No pi jobs.";
  return jobs
    .map((s) => {
      const outcome = s.report ? ` · report: ${s.report.status}` : s.error ? ` · ${firstLine(s.error, 60)}` : "";
      const extra: string[] = [];
      if (s.spec.parentId) extra.push(`follow-up of ${s.spec.parentId}`);
      if (s.worktree)
        extra.push(
          `worktree ${s.worktree.status}${s.worktree.changes ? `, ${s.worktree.changes.files.length} files` : ""}`,
        );
      return `${headerLine(s)}${outcome}\n  ${firstLine(s.spec.name ?? s.spec.task)}${extra.length ? ` (${extra.join("; ")})` : ""}`;
    })
    .join("\n");
}

export function formatProfiles(profiles: Profile[], errors: string[]): string {
  const lines: string[] = [];
  if (profiles.length === 0) lines.push("No profiles.");
  for (const profile of profiles) {
    const settings = [
      profile.models?.length ? `model ${profile.models.join(" → ")}` : "default model",
      profile.thinking ? `thinking ${profile.thinking}` : undefined,
      `tools ${(profile.tools ?? ["(default)"]).join(",")}`,
      profile.extensions ? `extensions ${profile.extensions.join(",")}` : undefined,
      profile.isolation ? `isolation ${profile.isolation}` : undefined,
      profile.timeoutS ? `timeout ${formatDuration(profile.timeoutS * 1000)}` : undefined,
      profile.maxTurns ? `max ${profile.maxTurns} turns` : undefined,
      profile.maxCostUsd ? `max $${profile.maxCostUsd}` : undefined,
    ].filter(Boolean);
    lines.push(
      `${profile.name} (${profile.source}) — ${profile.description || "no description"}`,
      `  ${settings.join(" · ")}`,
    );
  }
  if (errors.length > 0) lines.push("", "Profiles that failed to load:", ...errors.map((error) => `- ${error}`));
  return lines.join("\n");
}

export function formatMerge(outcome: MergeOutcome): string {
  const lines = [`${outcome.record.id}: ${outcome.action.replace("_", " ")}`, outcome.message];
  const apply = outcome.apply;
  if (apply && apply.files.length > 0 && apply.outcome !== "failed") {
    lines.push("", "Files:", ...apply.files.slice(0, MAX_LISTED_FILES).map((file) => `- ${file.status} ${file.path}`));
  }
  if (apply?.conflicts.length) lines.push("", "Conflicts:", ...apply.conflicts.map((file) => `- ${file}`));
  if (apply?.outcome === "applied")
    lines.push("", "Review the changes (git diff) and run the tests before relying on them.");
  return lines.join("\n");
}

function bytes(count: number): string {
  if (count < 1024) return `${count} B`;
  if (count < 1024 * 1024) return `${(count / 1024).toFixed(1)} KB`;
  return `${(count / 1024 / 1024).toFixed(1)} MB`;
}

export function formatCleanup(report: CleanupReport, olderThanDays: number): string {
  const verb = report.dryRun ? "Would remove" : "Removed";
  const lines = [
    `${verb} (finished more than ${olderThanDays} days ago): ${report.jobs.length} jobs, ${report.sessions} pi sessions, ${report.progressLogs} progress logs, ${report.teams.length} teams, ${report.worktreeRecords.length} worktree records, ${report.branches.length} kept branches, ${report.hookState} hook state files — ${bytes(report.bytes)}.`,
  ];
  if (report.jobs.length > 0) lines.push(`jobs: ${report.jobs.join(", ")}`);
  if (report.branches.length > 0) lines.push(`branches: ${report.branches.join(", ")}`);
  if (report.kept.length > 0) lines.push("", "Left alone:", ...report.kept.map((item) => `- ${item}`));
  if (report.dryRun) lines.push("", "This was a dry run. Call pi_cleanup with dry_run: false to delete.");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Teams

function teamHeader(team: TeamRecord): string {
  const done = team.tasks.filter((t) => t.status === "done").length;
  const working = team.members.filter((m) => m.currentJob).length;
  const parts = [
    team.name ? `${team.id} "${team.name}"` : team.id,
    team.status,
    formatDuration(Date.now() - team.createdAt),
    `$${team.spentUsd.toFixed(team.spentUsd < 1 ? 3 : 2)}`,
    `${team.members.length} members (${working} working)`,
    `${done}/${team.tasks.length} tasks done`,
  ];
  if (team.merged) parts.push(`work ${team.merged}`);
  return parts.join(" · ");
}

export interface TeamView {
  /** Pending questions of member jobs: member, job id, question. */
  questions: Array<{ member: string; jobId: string; input: PendingInput }>;
  /** Activity of working members' jobs. */
  activity: Map<string, string>;
  changes?: { files: number; insertions: number; deletions: number };
  /** Ids of new lead messages to show (a snapshot taken before rendering). */
  shownMessages?: string[];
}

export function formatTeam(team: TeamRecord, view: TeamView, detail: ResultDetail = "summary"): string {
  const lines = [teamHeader(team), `goal: ${firstLine(team.goal, 200)}`];
  if (team.statusReason) lines.push(`status: ${team.statusReason}`);
  lines.push("", "Members:");
  for (const member of team.members) {
    const activity = member.currentJob ? view.activity.get(member.currentJob) : undefined;
    const doing = member.currentJob
      ? `working on ${member.currentTask ?? "messages"} (${member.currentJob}${activity ? `, ${activity}` : ""})`
      : member.status;
    lines.push(
      `- ${member.name}${member.profile ? ` [${member.profile}]` : ""}${member.model ? ` ${member.model}` : ""}: ${doing} · $${member.spentUsd.toFixed(3)}`,
    );
  }
  lines.push("", "Tasks:");
  if (team.tasks.length === 0) lines.push("- (none yet; add tasks with pi_team_tasks)");
  for (const task of team.tasks) {
    const who = task.owner ? ` · ${task.owner}` : task.assignee ? ` · for ${task.assignee}` : "";
    const deps = task.dependsOn.length ? ` · after ${task.dependsOn.join(",")}` : "";
    const tries = task.attempts > 0 ? ` · attempt ${task.attempts + (task.status === "in_progress" ? 1 : 0)}` : "";
    lines.push(`- ${task.id} ${task.status}${who}${deps}${tries}: ${firstLine(task.title, 100)}`);
    if (task.result && (detail === "full" || task.status !== "done")) {
      lines.push(
        `  last result (${task.result.status}, ${task.result.jobId}): ${firstLine(task.result.summary, detail === "full" ? 600 : 200)}`,
      );
    } else if (task.result && task.status === "done") {
      lines.push(`  ${firstLine(task.result.summary, 160)}`);
    }
    const lastNote = task.notes.at(-1);
    if (lastNote && task.status !== "done") lines.push(`  note (${lastNote.by}): ${firstLine(lastNote.text, 200)}`);
  }
  const forLead = team.messages.filter((m) => m.to === "lead");
  const fresh = forLead.filter(
    (m) => !m.seen && (view.shownMessages === undefined || view.shownMessages.includes(m.id)),
  );
  if (fresh.length > 0) {
    lines.push("", `Messages for you (${fresh.length} new):`);
    for (const message of fresh) lines.push(`- ${message.from}: ${message.text}`);
  } else if (detail === "full" && forLead.length > 0) {
    lines.push("", "Messages for you:");
    for (const message of forLead.slice(-10)) lines.push(`- ${message.from}: ${message.text}`);
  }
  if (view.questions.length > 0) {
    lines.push("", "⏸ Questions waiting for your answer (pi_respond):");
    for (const { member, jobId, input } of view.questions) {
      lines.push(`- ${member}: job_id "${jobId}", request_id "${input.id}" (${input.method}): ${input.title}`);
      if (input.message) lines.push(`  ${input.message}`);
    }
  }
  const changes = view.changes;
  lines.push(
    "",
    `Team branch ${team.branch}: ${changes ? `${changes.files} files changed, +${changes.insertions} −${changes.deletions}` : "no changes yet"} (review: git -C ${tildify(team.repoRoot)} diff ${team.base.slice(0, 10)} ${team.branch})`,
  );
  if (detail === "full") {
    lines.push(
      "",
      "Recent events:",
      ...team.log.slice(-20).map((entry) => `- ${new Date(entry.at).toISOString().slice(11, 19)} ${entry.text}`),
    );
  }
  const next: string[] = [];
  if (view.questions.length) next.push("answer the questions with pi_respond");
  if (fresh.length) next.push("reply with pi_team_message if needed");
  if (team.status === "completed" && !team.merged)
    next.push('review the team branch, then pi_team_merge with "apply", "keep_branch", or "discard"');
  if (team.status === "active" && team.members.some((m) => m.currentJob))
    next.push("pi_team_status with wait_s to wait for the next change");
  if (team.status === "paused" || team.status === "stopped")
    next.push("pi_team_resume to continue, or pi_team_merge to finish");
  if (team.statusReason?.startsWith("stalled"))
    next.push("unblock with pi_team_tasks (add, reassign, or reopen tasks)");
  if (next.length) lines.push("", `Next: ${next.join("; ")}.`);
  return lines.join("\n");
}

export function formatTeamList(teams: TeamRecord[]): string {
  if (teams.length === 0) return "No teams.";
  return teams.map((team) => `${teamHeader(team)}\n  ${firstLine(team.goal, 120)}`).join("\n");
}
