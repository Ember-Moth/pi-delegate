import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { MAX_ROUND_TIMEOUT_S, MAX_TOTAL_TIMEOUT_S } from "./config.ts";
import { ISOLATION_MODES, THINKING_LEVELS } from "./types.ts";

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodRawShape;
  annotations: ToolAnnotations;
}

const readOnly: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };

const budget = {
  timeout_s: z
    .number()
    .int()
    .min(5)
    .max(MAX_ROUND_TIMEOUT_S)
    .optional()
    .describe(
      "Time limit in seconds (per round with autopilot); pi is aborted when it expires. Default: profile, else 1800.",
    ),
  max_turns: z
    .number()
    .int()
    .min(1)
    .max(100_000)
    .optional()
    .describe(
      "Turn budget (for the whole chain with autopilot). At the limit pi is told to wrap up; aborted 3 turns later.",
    ),
  max_cost_usd: z.number().positive().optional().describe("Cost budget in USD (for the whole chain with autopilot)."),
  wait_s: z
    .number()
    .int()
    .min(0)
    .max(600)
    .optional()
    .describe("Wait up to this many seconds for the result before returning. Default: 0 (return at once)."),
};

const autopilot = {
  max_rounds: z
    .number()
    .int()
    .min(2)
    .max(500)
    .optional()
    .describe(
      'Autopilot for long tasks: while pi reports "partial", start the next round automatically (same worktree, progress log as memory), up to this many rounds. Stops on done, blocked, no progress in 2 rounds, or a budget.',
    ),
  fresh_context: z
    .boolean()
    .optional()
    .describe(
      "Autopilot: start every round in a fresh pi session that reads the progress log, instead of continuing the session (better for very long tasks). Default: false.",
    ),
  total_timeout_s: z
    .number()
    .int()
    .min(60)
    .max(MAX_TOTAL_TIMEOUT_S)
    .optional()
    .describe("Autopilot: time limit for the whole chain. Default: timeout_s × max_rounds."),
};

const memberSchema = z.object({
  name: z.string().describe("Lowercase name, e.g. alice, impl-1."),
  profile: z.string().optional().describe("Profile (scout, reviewer, planner, worker, or a user profile)."),
  model: z.string().optional(),
  thinking: z.enum(THINKING_LEVELS).optional(),
  tools: z.array(z.string()).optional().describe("Default: profile, else read, bash, edit, write, grep, find, ls."),
  instructions: z.string().optional().describe("Extra role instructions for this member."),
});

const taskSchema = z.object({
  title: z.string().min(1),
  description: z.string().optional().describe("What to do and when it is done; self-contained."),
  depends_on: z.array(z.string()).optional().describe('Task ids that must be done first, e.g. ["T1"].'),
  assignee: z.string().optional().describe("Member name or profile; unassigned tasks go to write-capable members."),
});

export const TOOLS: ToolDefinition[] = [
  {
    name: "pi_run",
    title: "Start a pi sub-agent job",
    description: [
      "Delegate a self-contained task to a pi sub-agent (its own context window and model). Asynchronous: returns a job id at once, or the result if the job finishes within wait_s.",
      "pi cannot ask open questions while it works, so the task must stand alone: goal, relevant context (paths, constraints, prior findings), what done looks like, and what to report back.",
      "pi always ends with a structured report: status, summary, details, findings with file:line, changed files, commands run, tests, open questions, next steps.",
      "Pick a profile (see pi_profiles): scout, reviewer, planner, worker, or a user profile. Explicit arguments override the profile.",
      "Without edit/write tools the job is read-only. With them, it runs in an isolated git worktree by default; review and merge with pi_merge. For long tasks set max_rounds (autopilot). Jobs run in a background daemon and keep running when Claude Code closes.",
    ].join("\n"),
    inputSchema: {
      task: z.string().min(1).describe("Complete, self-contained task description for pi."),
      profile: z.string().optional().describe("Profile name, such as scout, reviewer, planner, or worker."),
      cwd: z
        .string()
        .optional()
        .describe("Working directory (absolute, or relative to the project root). Default: the project root."),
      model: z
        .string()
        .optional()
        .describe(
          'pi model pattern, e.g. "sonnet", "anthropic/claude-haiku-4-5", "openai/gpt-5.4:high". Default: profile, else pi\'s default.',
        ),
      thinking: z.enum(THINKING_LEVELS).optional().describe("Thinking level; clamped to what the model supports."),
      tools: z
        .array(z.string().min(1))
        .min(1)
        .optional()
        .describe(
          "pi tool allowlist. Default: profile, else read, grep, find, ls. Built-in: read, bash, edit, write, grep, find, ls.",
        ),
      isolation: z
        .enum(ISOLATION_MODES)
        .optional()
        .describe(
          '"worktree": new git worktree and branch; "none": work in cwd. Default: profile, else worktree for write-capable jobs in a git repo.',
        ),
      include_uncommitted: z
        .boolean()
        .optional()
        .describe("Copy uncommitted and untracked changes into the new worktree. Default: true."),
      system_prompt: z.string().optional().describe("Extra instructions appended after the profile's role."),
      name: z.string().max(80).optional().describe("Short label shown in job lists."),
      fork_session: z.string().optional().describe("Path of an existing pi session file to start from (a copy)."),
      ...budget,
      ...autopilot,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "pi_wait",
    title: "Wait for a pi job",
    description:
      "Wait until a pi job (or autopilot chain) finishes, pi asks a question (answer with pi_respond), or timeout_s passes. Returns the final result when finished, otherwise progress; call again to keep waiting.",
    inputSchema: {
      job_id: z.string().min(1),
      timeout_s: z.number().int().min(1).max(1800).optional().describe("Maximum seconds to wait. Default: 120."),
    },
    annotations: readOnly,
  },
  {
    name: "pi_result",
    title: "Get a pi job's result",
    description:
      "Return a job's result without waiting (for autopilot chains, the latest round plus the chain). detail=\"full\" adds untruncated details, pi's last message, the activity log, stderr, and token usage.",
    inputSchema: {
      job_id: z.string().min(1),
      detail: z.enum(["summary", "full"]).optional().describe('Default: "summary".'),
    },
    annotations: readOnly,
  },
  {
    name: "pi_steer",
    title: "Steer a running pi job",
    description:
      "Send a short message to a running pi job: a correction, extra context, or a change of focus. pi reads it after its current turn. With interrupt: true, pi stops what it is doing right now (including a long-running command) and continues with the message at once.",
    inputSchema: {
      job_id: z.string().min(1),
      message: z.string().min(1).max(4000),
      interrupt: z
        .boolean()
        .optional()
        .describe("Abort pi's current step and deliver the message immediately. Default: false."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "pi_respond",
    title: "Answer a question from a pi job",
    description:
      "Answer a pending question from a pi job (also team members), such as a request to run a risky command. pi_wait, pi_result, and pi_team_status list pending questions with their request_id.",
    inputSchema: {
      job_id: z.string().min(1),
      request_id: z.string().optional().describe("Question id; optional when only one question is pending."),
      confirmed: z.boolean().optional().describe("Answer to a yes/no (confirm) question."),
      value: z.string().optional().describe("Answer to a select (one of the options), input, or editor question."),
      cancel: z.boolean().optional().describe("Dismiss the question; pi treats it as no."),
      wait_s: z
        .number()
        .int()
        .min(0)
        .max(600)
        .optional()
        .describe("Then wait up to this long, like pi_wait. Default: 0."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "pi_follow_up",
    title: "Continue a finished pi job",
    description:
      "Send a new message to a finished job's session (also jobs interrupted by a crash or reboot): fix review findings, answer its open questions, extend the work, or resume. pi keeps its context and worktree. Set max_rounds to continue in autopilot.",
    inputSchema: {
      job_id: z.string().min(1).describe("Any finished job of the conversation (usually the latest)."),
      message: z.string().min(1).describe("The next instruction for pi."),
      ...budget,
      ...autopilot,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "pi_merge",
    title: "Merge, keep, or discard a worktree job's changes",
    description: [
      "Act on the git worktree of an isolated job conversation (follow-ups and autopilot rounds share one worktree):",
      '"apply": patch the changes into your working tree (unstaged; 3-way merge when needed) and remove the worktree and branch.',
      '"keep_branch": remove the worktree directory, keep branch pi-delegate/<id>. "discard": delete both.',
    ].join("\n"),
    inputSchema: { job_id: z.string().min(1), action: z.enum(["apply", "keep_branch", "discard"]) },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "pi_abort",
    title: "Abort a pi job",
    description:
      "Stop a queued or running pi job (or the running round of an autopilot chain; the chain ends). Whatever pi produced so far is kept.",
    inputSchema: {
      job_id: z.string().min(1),
      reason: z.string().max(300).optional().describe("Recorded in the job result."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "pi_jobs",
    title: "List pi jobs",
    description:
      "List pi jobs, newest first: state, duration, cost, model, outcome, follow-ups, autopilot rounds, team, and worktree status.",
    inputSchema: {
      include_history: z.boolean().optional().describe("Include finished jobs from earlier sessions. Default: true."),
      limit: z.number().int().min(1).max(200).optional().describe("Default: 20."),
    },
    annotations: readOnly,
  },
  {
    name: "pi_profiles",
    title: "List pi job profiles",
    description:
      "List the profiles pi_run and teams accept: built-in (scout, reviewer, planner, worker), user profiles from ~/.pi-delegate/profiles, and project profiles when enabled.",
    inputSchema: {
      cwd: z.string().optional().describe("Project directory for project profiles. Default: the project root."),
    },
    annotations: readOnly,
  },
  {
    name: "pi_cleanup",
    title: "Clean up old pi jobs",
    description:
      "Delete records of pi jobs that finished more than older_than_days ago, their pi sessions and progress logs, and records of merged or discarded worktrees. Never touches running jobs or active worktrees. Dry run by default.",
    inputSchema: {
      older_than_days: z.number().min(0).max(3650).optional().describe("Default: 14."),
      dry_run: z.boolean().optional().describe("Only report what would be deleted. Default: true."),
      delete_kept_branches: z
        .boolean()
        .optional()
        .describe("Also delete branches kept with keep_branch. Default: false."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "pi_team_create",
    title: "Start a team of pi agents",
    description: [
      "Start a team: several pi members (each with a profile/model) work in parallel on a shared task board toward one goal, in their own git worktrees. Finished tasks are merged into the team branch pi-team/<id>/integration; you review and apply it with pi_team_merge.",
      "Members pick tasks automatically (assignee = member name or profile; unassigned tasks go to write-capable members), can add tasks, leave notes, and message you or each other. Give tasks, or plan: true to have a member break the goal into tasks first.",
      "Requires cwd in a git repository. Runs in the background daemon; check progress with pi_team_status.",
    ].join("\n"),
    inputSchema: {
      goal: z.string().min(1).describe("The shared goal, self-contained."),
      members: z.array(memberSchema).min(1).max(12),
      tasks: z.array(taskSchema).optional().describe("Initial tasks (ids T1, T2, ... in this order)."),
      plan: z
        .boolean()
        .optional()
        .describe("No tasks given: let a member break the goal into tasks first. Default: false."),
      planner: z.string().optional().describe("Member that plans (default: the first member)."),
      cwd: z.string().optional().describe("Project directory (in a git repo). Default: the project root."),
      name: z.string().max(60).optional(),
      task_timeout_s: z
        .number()
        .int()
        .min(60)
        .max(MAX_ROUND_TIMEOUT_S)
        .optional()
        .describe("Time limit per task. Default: 3600."),
      total_timeout_s: z
        .number()
        .int()
        .min(300)
        .max(MAX_TOTAL_TIMEOUT_S)
        .optional()
        .describe("Time limit for the team. Default: 8 hours."),
      max_cost_usd: z.number().positive().optional().describe("Cost budget for the whole team."),
      max_attempts: z
        .number()
        .int()
        .min(1)
        .max(10)
        .optional()
        .describe("Attempts per task before it is blocked. Default: 3."),
      include_uncommitted: z.boolean().optional().describe("Start from your uncommitted changes too. Default: true."),
      fresh_per_task: z
        .boolean()
        .optional()
        .describe("Fresh pi session for every task instead of each member continuing its own. Default: false."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "pi_team_status",
    title: "Team status",
    description:
      "Show a team: members and what they do, the task board, messages for you, questions waiting for pi_respond, and the team branch. With wait_s, first wait until something changes (a task finishes, a message or question arrives, the team completes or stalls). Without team_id, list teams.",
    inputSchema: {
      team_id: z.string().optional(),
      wait_s: z.number().int().min(0).max(1800).optional().describe("Wait up to this long for a change. Default: 0."),
      detail: z.enum(["summary", "full"]).optional(),
    },
    annotations: readOnly,
  },
  {
    name: "pi_team_tasks",
    title: "Manage a team's tasks",
    description:
      'Add tasks to a team\'s board, or update tasks: reassign (assignee, null to unassign), reopen ("pending"), cancel ("cancelled"), mark "done", edit the description, or add a note. Adding tasks to a completed team reactivates it.',
    inputSchema: {
      team_id: z.string().min(1),
      add: z.array(taskSchema).optional(),
      update: z
        .array(
          z.object({
            id: z.string(),
            status: z.enum(["pending", "cancelled", "done"]).optional(),
            assignee: z.string().nullable().optional(),
            description: z.string().optional(),
            note: z.string().optional(),
          }),
        )
        .optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "pi_team_message",
    title: "Message team members",
    description:
      'Message a member or "all". Working members get it after their current turn (or at once with interrupt: true); idle members get it with their next task, or right away with wake: true.',
    inputSchema: {
      team_id: z.string().min(1),
      to: z.string().min(1).describe('Member name or "all".'),
      message: z.string().min(1).max(4000),
      wake: z.boolean().optional().describe("Start a round for idle members to read and act on it. Default: false."),
      interrupt: z.boolean().optional().describe("Interrupt working members. Default: false."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "pi_team_stop",
    title: "Stop a team",
    description:
      "Stop assigning tasks. With now: true, running member jobs are aborted too (their tasks go back to pending); otherwise they finish their current task (call again with now: true to abort them after all). Resume later with pi_team_resume.",
    inputSchema: {
      team_id: z.string().min(1),
      now: z.boolean().optional().describe("Abort running member jobs. Default: false."),
      reason: z.string().max(300).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "pi_team_resume",
    title: "Resume a team",
    description: "Resume a stopped or paused team (for example after a reboot): members pick up pending tasks again.",
    inputSchema: {
      team_id: z.string().min(1),
      extra_time_s: z
        .number()
        .int()
        .min(60)
        .max(MAX_TOTAL_TIMEOUT_S)
        .optional()
        .describe("Extend the team's time limit."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "pi_team_merge",
    title: "Merge, keep, or discard a team's work",
    description:
      '"apply": patch the team branch into your working tree (unstaged; 3-way merge when needed). "keep_branch": keep branch pi-team/<id>/integration for a manual merge. "discard": delete it. Removes all team worktrees. Members must not be working.',
    inputSchema: { team_id: z.string().min(1), action: z.enum(["apply", "keep_branch", "discard"]) },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
];
