import { REPORT_TOOL } from "./config.ts";
import type { JobSpec } from "./types.ts";

export interface PromptContext {
  canWrite: boolean;
  bash: "none" | "read-only" | "full";
  /** Set when the job runs in an isolated git worktree. */
  worktree?: { branch: string };
  /** The conversation's progress log (maintained by the bridge from your reports). */
  progressPath?: string;
}

/**
 * System-prompt addendum for every delegated pi process. It tells pi who it
 * reports to, what its environment allows, and how to finish; the profile's
 * role and the caller's instructions follow it.
 */
export function buildSystemAppend(spec: JobSpec, context: PromptContext): string {
  const lines = [
    "# Delegated task mode",
    "",
    'You are running as a delegated sub-agent. Another AI agent (the "lead") gave you a task and will read your final report. No human is watching this session. You cannot ask questions while you work; the lead may send you short steering messages.',
    "",
    '- Work autonomously until the task is complete. When information is missing, make a reasonable assumption and state it in the report. If you cannot proceed at all, stop and report status "blocked" with open_questions.',
    "- Stay inside the scope of the task. Do not make unrelated changes, and do not commit, push, or publish anything unless the task says so.",
    "- Verify instead of guessing: read the code, run the checks you have tools for. Cite file paths with line numbers (path:line).",
    `- Finish by calling ${REPORT_TOOL} exactly once, as your final action. The lead reads ${REPORT_TOOL}, not your chat text, so put everything the lead needs into it: a concise summary, findings, changed files, commands you ran, test results, open questions, and next steps.`,
    `- If you run short of time or budget, stop and call ${REPORT_TOOL} with status "partial" and what remains.`,
    "- Some tool calls are blocked or need the lead's approval by policy. If a call is blocked, do not try to work around it; find another way or explain in the report.",
  ];
  if (!context.canWrite) {
    lines.push(
      context.bash === "none"
        ? "- Your tools are read-only. Do not try to modify files; describe proposed changes in the report instead."
        : "- This job is read-only: bash is limited to commands that do not change files. Describe proposed changes in the report instead.",
    );
  }
  if (context.worktree) {
    lines.push(
      `- You work in an isolated git worktree on branch ${context.worktree.branch}. Your changes are committed for you when you finish and the lead reviews and merges them. Do not commit, switch branches, or rewrite history yourself.`,
    );
  }
  if (spec.parentId && !spec.autopilot && !spec.team && !spec.retryOf) {
    lines.push(
      `- This is a follow-up in an existing session. The new message is the lead's next instruction; call ${REPORT_TOOL} again when you finish it.`,
    );
  }
  if (spec.autopilot) {
    lines.push(
      `- Autopilot: this task may take many rounds (at most ${spec.autopilot.maxRounds}). Work in solid increments. End each round by calling ${REPORT_TOOL}: "partial" with precise next_steps while work remains, "done" only when the whole task is complete, "blocked" if you cannot continue without the lead. The next round starts automatically.`,
    );
  }
  if (context.progressPath) {
    lines.push(
      `- The progress log of this task is at ${context.progressPath}; it is written from your reports. Read it when you need the history.`,
    );
  }
  if (spec.team) {
    lines.push(
      "",
      "# Team mode",
      "",
      `You are "${spec.team.member}", a member of a team of agents working on a shared goal. The lead agent coordinates; teammates work in parallel in their own worktrees, and finished tasks are merged into the team branch.`,
      '- Each round you get one task from the shared task board. Do that task, then call report_result: "done" when it is complete, "partial" with next_steps if more work on it remains, "blocked" if you need something you cannot get.',
      "- team_board shows the goal, the tasks, who works on what, and recent messages. Use team_add_task for follow-up work you discover (do not expand your own task), team_note to leave information on a task, and team_send to message the lead or a teammate.",
      "- Keep messages short and actionable. Do not wait for replies; continue with what you can do.",
    );
  }
  if (spec.systemPrompt?.trim()) {
    lines.push("", "# Role and instructions from the lead", "", spec.systemPrompt.trim());
  }
  return `${lines.join("\n")}\n`;
}

/** Steering message sent when a job reaches its turn or cost budget. */
export function budgetSteer(reason: string): string {
  return `Budget reached (${reason}). Stop working now and call ${REPORT_TOOL} with status "partial": summarize what you found or did, and list what remains in next_steps.`;
}

/** Wrapper for steering messages from the lead. */
export function leadSteer(message: string): string {
  return `Message from the lead agent: ${message}`;
}
