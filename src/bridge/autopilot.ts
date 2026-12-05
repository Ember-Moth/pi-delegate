import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type BridgeConfig, REPORT_TOOL } from "./config.ts";
import type { AutopilotState, JobSnapshot, JobSpec } from "./types.ts";

/** Rounds in a row without visible progress before the chain stops. */
const MAX_STALLED_ROUNDS = 2;
/** A round needs at least this much time left before the deadline to be worth starting. */
const MIN_ROUND_S = 120;
const PROGRESS_IN_PROMPT = 8_000;

export function progressPath(config: BridgeConfig, rootId: string): string {
  return join(config.threadsDir, rootId, "progress.md");
}

function bullets(items: string[] | undefined): string[] {
  return (items ?? []).map((item) => `- ${item}`);
}

/**
 * Append a job's outcome to its conversation's progress log. The log is the
 * conversation's memory across rounds (essential with fresh contexts) and a
 * readable history for the lead. It lives outside the repository.
 */
export async function appendProgress(config: BridgeConfig, s: JobSnapshot): Promise<string> {
  const rootId = s.spec.rootId ?? s.id;
  const path = progressPath(config, rootId);
  await mkdir(join(config.threadsDir, rootId), { recursive: true });
  const round = s.spec.autopilot ? `Round ${s.spec.autopilot.round}` : s.spec.parentId ? "Follow-up" : "Start";
  const when = new Date(s.endedAt ?? Date.now()).toISOString().replace("T", " ").slice(0, 16);
  const lines = [
    `## ${round} · ${s.id} · ${s.state} · ${when} UTC · ${s.turns} turns · $${s.usage.costUsd.toFixed(3)}`,
    "",
  ];
  if (!s.spec.parentId || !s.spec.autopilot) lines.push(`Task: ${s.spec.task.split("\n")[0]?.slice(0, 300) ?? ""}`, "");
  if (s.report) {
    lines.push(`Status: ${s.report.status}`, "", s.report.summary.trim(), "");
    const changed = s.worktree?.changes?.files.map((file) => file.path) ?? s.report.changed_files;
    if (changed?.length) lines.push(`Changed so far: ${changed.slice(0, 40).join(", ")}`, "");
    if (s.report.findings?.length) {
      lines.push(
        "Findings:",
        ...s.report.findings
          .slice(0, 20)
          .map((f) => `- ${f.file ? `${f.file}${f.line ? `:${f.line}` : ""}: ` : ""}${f.message}`),
        "",
      );
    }
    if (s.report.next_steps?.length) lines.push("Next steps:", ...bullets(s.report.next_steps), "");
    if (s.report.open_questions?.length) lines.push("Open questions:", ...bullets(s.report.open_questions), "");
  } else {
    if (s.stopReason) lines.push(`Stopped: ${s.stopReason}`, "");
    if (s.error) lines.push(`Error: ${s.error.split("\n")[0]}`, "");
    if (s.lastAssistantText) lines.push("Last message:", s.lastAssistantText.slice(0, 1500), "");
  }
  if (!existsSync(path)) lines.unshift("# Progress log", "");
  await appendFile(path, `${lines.join("\n")}\n`);
  return path;
}

export async function readProgress(
  config: BridgeConfig,
  rootId: string,
  maxChars = PROGRESS_IN_PROMPT,
): Promise<string> {
  try {
    const text = await readFile(progressPath(config, rootId), "utf8");
    return text.length > maxChars ? `…(earlier rounds omitted)\n${text.slice(-maxChars)}` : text;
  } catch {
    return "";
  }
}

/** Initial autopilot state for a new job, or undefined when autopilot is off. */
export function startAutopilot(options: {
  task: string;
  maxRounds?: number;
  roundTimeoutS: number;
  totalTimeoutS?: number;
  freshContext?: boolean;
  maxTurns?: number;
  maxCostUsd?: number;
}): AutopilotState | undefined {
  if (!options.maxRounds || options.maxRounds < 2) return undefined;
  const total = options.totalTimeoutS ?? options.roundTimeoutS * options.maxRounds;
  return {
    goal: options.task,
    round: 1,
    maxRounds: options.maxRounds,
    deadline: Date.now() + total * 1000,
    roundTimeoutS: options.roundTimeoutS,
    freshContext: options.freshContext ?? false,
    spentUsd: 0,
    spentTurns: 0,
    stalledRounds: 0,
    maxTurns: options.maxTurns,
    maxCostUsd: options.maxCostUsd,
  };
}

export type RoundDecision = { next: JobSpec } | { end: string };

function sameList(a: string[] | undefined, b: string[] | undefined): boolean {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

/** Whether a round changed anything: files, or what pi says is left to do. */
function madeProgress(s: JobSnapshot, previous: JobSnapshot | undefined): boolean {
  if (!previous) return true;
  if (s.worktree?.head && s.worktree.head !== previous.worktree?.head) return true;
  if (s.filesWritten.length > 0) return true;
  if (!s.report || !previous.report) return Boolean(s.report);
  return !sameList(s.report.next_steps, previous.report.next_steps) || s.report.summary !== previous.report.summary;
}

/** Decide whether an autopilot chain continues after round `s`, and with what. */
export async function decideNextRound(
  config: BridgeConfig,
  s: JobSnapshot,
  previous: JobSnapshot | undefined,
): Promise<RoundDecision | undefined> {
  const ap = s.spec.autopilot;
  if (!ap) return undefined;
  const roundTimedOut = s.state === "timed_out" && s.stopReason?.startsWith("timed out") === true;
  if (s.state === "aborted") return { end: `round ${ap.round} was aborted${s.stopReason ? ` (${s.stopReason})` : ""}` };
  if (s.state === "failed") return { end: `round ${ap.round} failed${s.error ? `: ${s.error.split("\n")[0]}` : ""}` };
  if (s.report?.status === "done") return { end: `done after ${ap.round} round${ap.round === 1 ? "" : "s"}` };
  if (s.report?.status === "blocked") return { end: "pi reported the task as blocked; it needs the lead" };
  if (ap.round >= ap.maxRounds) return { end: `reached the limit of ${ap.maxRounds} rounds` };
  const remainingS = Math.floor((ap.deadline - Date.now()) / 1000);
  if (remainingS < MIN_ROUND_S) return { end: "reached the time limit" };
  const spentUsd = ap.spentUsd + s.usage.costUsd;
  const spentTurns = ap.spentTurns + s.turns;
  if (ap.maxCostUsd !== undefined && spentUsd >= ap.maxCostUsd)
    return { end: `reached the cost limit ($${spentUsd.toFixed(2)})` };
  if (ap.maxTurns !== undefined && spentTurns >= ap.maxTurns) return { end: `reached the turn limit (${spentTurns})` };
  const stalledRounds = madeProgress(s, previous) || roundTimedOut ? 0 : ap.stalledRounds + 1;
  if (stalledRounds >= MAX_STALLED_ROUNDS) return { end: `no progress in the last ${stalledRounds} rounds` };

  const rootId = s.spec.rootId ?? s.id;
  const state: AutopilotState = { ...ap, round: ap.round + 1, spentUsd, spentTurns, stalledRounds };
  const progress = ap.freshContext ? await readProgress(config, rootId) : "";
  const next: JobSpec = {
    ...s.spec,
    task: continuePrompt(state, s, progressPath(config, rootId), progress, roundTimedOut),
    parentId: s.id,
    rootId,
    resumeSession: ap.freshContext ? undefined : s.sessionFile,
    forkSession: undefined,
    model: s.spec.model ?? s.model,
    timeoutS: Math.max(MIN_ROUND_S, Math.min(ap.roundTimeoutS, remainingS)),
    maxTurns: ap.maxTurns !== undefined ? ap.maxTurns - spentTurns : undefined,
    maxCostUsd: ap.maxCostUsd !== undefined ? ap.maxCostUsd - spentUsd : undefined,
    autopilot: state,
  };
  return { next };
}

function continuePrompt(
  state: AutopilotState,
  s: JobSnapshot,
  path: string,
  progress: string,
  roundTimedOut: boolean,
): string {
  const lines = [`Autopilot round ${state.round} of at most ${state.maxRounds}.`];
  if (roundTimedOut)
    lines.push("The previous round ran out of time before you reported; check the current state first.");
  if (state.freshContext) {
    lines.push(
      "You start with a fresh context. Everything known so far is in the progress log below; the files on disk (and git log) show the work done.",
      "",
      "Original task:",
      state.goal,
      "",
      progress ? `Progress log (${path}):\n${progress}` : `There is no progress log yet (${path}).`,
    );
  } else {
    lines.push(`Continue the original task. The full progress log is at ${path}.`);
    if (s.report?.next_steps?.length)
      lines.push("", "Your next steps from the last report:", ...bullets(s.report.next_steps));
  }
  lines.push(
    "",
    `Work through the next steps now. Stop at a good checkpoint (a finished step) before your context or time runs low, then call ${REPORT_TOOL}: status "done" only when the whole original task is complete, otherwise "partial" with precise next_steps for the next round.`,
  );
  return lines.join("\n");
}
