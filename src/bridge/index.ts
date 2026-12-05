import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { CallToolResult, ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { cleanup } from "./cleanup.ts";
import { loadConfig } from "./config.ts";
import {
  formatCleanup,
  formatJobList,
  formatMerge,
  formatProfiles,
  formatProgress,
  formatResult,
  formatStarted,
  headerLine,
} from "./format.ts";
import type { Attention, InputAnswer, Job } from "./job.ts";
import { JobManager } from "./manager.ts";
import { checkPiVersion, type PiVersion } from "./pi-version.ts";
import { buildSpec, profilesFor, resolveCwd } from "./spec.ts";
import { ISOLATION_MODES, TERMINAL_STATES, THINKING_LEVELS } from "./types.ts";

const VERSION = "0.3.0";

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

const config = loadConfig();
mkdirSync(config.home, { recursive: true });
const logFile = join(config.home, "bridge.log");

function log(message: string): void {
  try {
    appendFileSync(logFile, `${new Date().toISOString()} [${process.pid}] ${message}\n`);
  } catch {
    // Logging must never break the MCP channel (stdout is reserved for it).
  }
}

// Checked once in the background; problems are reported with the first job results.
let piVersion: PiVersion = {};
const piVersionReady = checkPiVersion(config.piBin, config.scrubEnv).then((result) => {
  piVersion = result;
  log(result.problem ? `pi version check: ${result.problem}` : `pi ${result.version}`);
});

/** Refuse what cannot work at all; returns a reason, or undefined. */
async function unsupported(): Promise<string | undefined> {
  if (process.platform === "win32") return "pi-delegate supports macOS and Linux; Windows is not supported.";
  await piVersionReady;
  return piVersion.problem && !piVersion.version ? piVersion.problem : undefined;
}

/** Version warnings that do not block jobs (for example an older pi). */
function versionNotes(): string[] {
  return piVersion.problem && piVersion.version ? [piVersion.problem] : [];
}

const manager = new JobManager(config, log, {
  bridgePid: process.pid,
  claudePid: process.ppid,
  claudeSession: process.env.CLAUDE_CODE_SESSION_ID || undefined,
});

function text(body: string): CallToolResult {
  return { content: [{ type: "text", text: body }] };
}

function failure(body: string): CallToolResult {
  return { content: [{ type: "text", text: body }], isError: true };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Wait until the job finishes or needs an answer, sending MCP progress
 * notifications when the client asked for them so long waits show activity.
 */
async function waitWithProgress(job: Job, timeoutMs: number, extra: Extra): Promise<Attention> {
  const token = extra._meta?.progressToken;
  if (token === undefined) return job.waitForAttention(timeoutMs, extra.signal);
  let progress = 0;
  let lastSent = 0;
  const send = () => {
    lastSent = Date.now();
    progress += 1;
    const snapshot = job.snapshot();
    const status = snapshot.activity ? `${headerLine(snapshot)} — ${snapshot.activity}` : headerLine(snapshot);
    extra
      .sendNotification({
        method: "notifications/progress",
        params: { progressToken: token, progress, message: status },
      })
      .catch(() => {});
  };
  const off = job.onChange(() => {
    if (Date.now() - lastSent >= 3000) send();
  });
  const heartbeat = setInterval(send, 15_000);
  try {
    return await job.waitForAttention(timeoutMs, extra.signal);
  } finally {
    off();
    clearInterval(heartbeat);
  }
}

/** Result text for a job after waiting: final result, pending question, or progress. */
function statusText(job: Job): string {
  const snapshot = job.snapshot();
  return job.isTerminal ? formatResult(snapshot) : formatProgress(snapshot, manager.queuePosition(job));
}

async function startAndMaybeWait(
  job: Job,
  waitS: number | undefined,
  extra: Extra,
  notes: string[] = [],
): Promise<CallToolResult> {
  const prefix = notes.length > 0 ? `${notes.map((note) => `Note: ${note}`).join("\n")}\n\n` : "";
  if (waitS && waitS > 0) {
    const attention = await waitWithProgress(job, waitS * 1000, extra);
    if (attention !== "timeout") return text(prefix + statusText(job));
  }
  return text(prefix + formatStarted(job.snapshot(), manager.queuePosition(job)));
}

const budgetSchema = {
  timeout_s: z
    .number()
    .int()
    .min(5)
    .max(14_400)
    .optional()
    .describe(
      `Hard time limit in seconds; pi is aborted when it expires. Default: profile, else ${config.defaultTimeoutS}.`,
    ),
  max_turns: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .optional()
    .describe("Turn budget. When reached, pi is told to wrap up and report; it is aborted 3 turns later."),
  max_cost_usd: z.number().positive().optional().describe("Cost budget in USD, enforced like max_turns."),
  wait_s: z
    .number()
    .int()
    .min(0)
    .max(600)
    .optional()
    .describe("Wait up to this many seconds for the result before returning. Default: 0 (return at once)."),
};

const server = new McpServer(
  { name: "pi-delegate", version: VERSION },
  {
    instructions: [
      "pi-delegate runs tasks on pi sub-agents: separate coding agents with their own context window and model, started as child processes.",
      "Workflow: pi_run starts a job → pi_wait blocks until it finishes or pi asks something (answer with pi_respond) → read the structured report → pi_follow_up to continue the same pi session.",
      "pi cannot ask open questions while it works, so give pi_run a self-contained task: goal, context (paths, constraints), what done looks like, and what to report.",
      "Profiles (pi_profiles) bundle model, tools, isolation, and a role: scout (fast read-only recon), reviewer (independent review), planner (implementation plan), worker (implements changes in a git worktree).",
      "Write-capable jobs run in an isolated git worktree by default; review the diff, then pi_merge applies, keeps, or discards it.",
      "Several jobs can run in parallel. Treat a report as a claim: spot-check findings and rerun tests before relying on them.",
    ].join("\n"),
  },
);

server.registerTool(
  "pi_run",
  {
    title: "Start a pi sub-agent job",
    description: [
      "Delegate a self-contained task to a pi sub-agent (its own context window and model). Asynchronous: returns a job id at once, or the result if the job finishes within wait_s.",
      "pi cannot ask open questions while it works, so the task must stand alone: goal, relevant context (paths, constraints, prior findings), what done looks like, and what to report back.",
      "pi always ends with a structured report: status, summary, details, findings with file:line, changed files, commands run, tests, open questions, next steps.",
      "Pick a profile (see pi_profiles): scout, reviewer, planner, worker, or a user profile. Explicit arguments override the profile.",
      'Without edit/write tools the job is read-only (bash limited to read-only commands). With them, the job runs in an isolated git worktree by default; review and merge its diff with pi_merge. isolation "none" edits cwd directly.',
    ].join("\n"),
    inputSchema: {
      task: z.string().min(1).describe("Complete, self-contained task description for pi."),
      profile: z.string().optional().describe("Profile name, such as scout, reviewer, planner, or worker."),
      cwd: z
        .string()
        .optional()
        .describe("Working directory for pi (absolute, or relative to the project root). Default: the project root."),
      model: z
        .string()
        .optional()
        .describe(
          'pi model pattern, for example "sonnet", "anthropic/claude-haiku-4-5", or "openai/gpt-5.4:high" (":level" sets thinking). Default: profile, else pi\'s default model.',
        ),
      thinking: z.enum(THINKING_LEVELS).optional().describe("Thinking level; clamped to what the model supports."),
      tools: z
        .array(z.string().min(1))
        .min(1)
        .optional()
        .describe(
          "pi tool allowlist. Default: profile, else read, grep, find, ls. Built-in tools: read, bash, edit, write, grep, find, ls.",
        ),
      isolation: z
        .enum(ISOLATION_MODES)
        .optional()
        .describe(
          '"worktree": work in a new git worktree and branch; "none": work in cwd. Default: profile, else worktree for write-capable jobs in a git repository.',
        ),
      include_uncommitted: z
        .boolean()
        .optional()
        .describe("Copy your uncommitted and untracked changes into the new worktree. Default: true."),
      system_prompt: z
        .string()
        .optional()
        .describe("Extra instructions appended to pi's system prompt, after the profile's role."),
      name: z.string().max(80).optional().describe("Short label shown in job lists."),
      fork_session: z
        .string()
        .optional()
        .describe("Path of an existing pi session file to start from (a copy; the original is not changed)."),
      ...budgetSchema,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async (args, extra) => {
    try {
      const blocked = await unsupported();
      if (blocked) return failure(blocked);
      const { spec, notes } = await buildSpec(args, config);
      const job = await manager.create(spec);
      return await startAndMaybeWait(job, args.wait_s, extra, [...versionNotes(), ...notes]);
    } catch (error) {
      return failure(message(error));
    }
  },
);

server.registerTool(
  "pi_wait",
  {
    title: "Wait for a pi job",
    description:
      "Wait until a pi job finishes, pi asks a question (answer with pi_respond), or timeout_s passes. Returns the final result when finished, otherwise progress; call again to keep waiting.",
    inputSchema: {
      job_id: z.string().min(1),
      timeout_s: z.number().int().min(1).max(1800).optional().describe("Maximum seconds to wait. Default: 120."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async (args, extra) => {
    const job = manager.get(args.job_id);
    if (!job) {
      const record = await manager.find(args.job_id);
      if (!record) return failure(`unknown job: ${args.job_id}`);
      return text(formatResult(record));
    }
    await waitWithProgress(job, (args.timeout_s ?? 120) * 1000, extra);
    return text(statusText(job));
  },
);

server.registerTool(
  "pi_result",
  {
    title: "Get a pi job's result",
    description:
      "Return a job's result without waiting. detail=\"full\" adds untruncated report details, pi's last message, the activity log, stderr, and token usage. Also works for jobs from earlier sessions.",
    inputSchema: {
      job_id: z.string().min(1),
      detail: z.enum(["summary", "full"]).optional().describe('Default: "summary".'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async (args) => {
    const live = manager.get(args.job_id);
    const snapshot = live?.snapshot() ?? (await manager.find(args.job_id));
    if (!snapshot) return failure(`unknown job: ${args.job_id}`);
    if (!TERMINAL_STATES.has(snapshot.state)) {
      if (live) return text(formatProgress(snapshot, manager.queuePosition(live)));
      return text(
        `${formatResult(snapshot, args.detail)}\n\n⚠ This job is running in another session, or its bridge process ended before it finished.`,
      );
    }
    return text(formatResult(snapshot, args.detail ?? "summary"));
  },
);

server.registerTool(
  "pi_steer",
  {
    title: "Steer a running pi job",
    description:
      "Send a short message to a running pi job: a correction, extra context, or a change of focus. pi reads it after its current turn and continues. With interrupt: true, pi stops what it is doing right now (including a long-running command) and continues with the message at once.",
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
  async (args) => {
    try {
      const snapshot = await manager.steer(args.job_id, args.message, args.interrupt ?? false);
      const when = args.interrupt
        ? "pi was interrupted and continues with your message now"
        : "pi reads it after its current turn";
      return text(`Sent to ${args.job_id}; ${when}.\n\n${formatProgress(snapshot)}`);
    } catch (error) {
      return failure(message(error));
    }
  },
);

server.registerTool(
  "pi_respond",
  {
    title: "Answer a question from a pi job",
    description:
      "Answer a pending question from a pi job, such as a request to run a risky command. pi_wait and pi_result list pending questions with their request_id. Give confirmed for yes/no questions, value for choices and text, or cancel.",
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
  async (args, extra) => {
    const given = [args.confirmed !== undefined, args.value !== undefined, args.cancel === true].filter(Boolean).length;
    if (given !== 1) return failure("give exactly one of confirmed, value, or cancel: true");
    const answer: InputAnswer =
      args.cancel === true
        ? { cancel: true }
        : args.confirmed !== undefined
          ? { confirmed: args.confirmed }
          : { value: args.value ?? "" };
    try {
      const { job, input } = manager.respond(args.job_id, args.request_id, answer);
      if (args.wait_s && args.wait_s > 0) await waitWithProgress(job, args.wait_s * 1000, extra);
      return text(`Answered "${input.title}".\n\n${statusText(job)}`);
    } catch (error) {
      return failure(message(error));
    }
  },
);

server.registerTool(
  "pi_follow_up",
  {
    title: "Continue a finished pi job",
    description:
      "Send a new message to a finished pi job's session, for example to fix review findings, answer its open questions, or extend the work. pi keeps its full context (and its worktree, for isolated jobs). Starts a new job id in the same conversation.",
    inputSchema: {
      job_id: z.string().min(1).describe("Any finished job of the conversation (usually the latest)."),
      message: z.string().min(1).describe("The next instruction for pi."),
      ...budgetSchema,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async (args, extra) => {
    try {
      const blocked = await unsupported();
      if (blocked) return failure(blocked);
      const job = await manager.followUp(args.job_id, args.message, {
        timeoutS: args.timeout_s,
        maxTurns: args.max_turns,
        maxCostUsd: args.max_cost_usd,
      });
      return await startAndMaybeWait(job, args.wait_s, extra);
    } catch (error) {
      return failure(message(error));
    }
  },
);

server.registerTool(
  "pi_merge",
  {
    title: "Merge, keep, or discard a worktree job's changes",
    description: [
      "Act on the git worktree of an isolated job conversation (all its follow-ups share one worktree):",
      '"apply": patch the changes into your working tree (unstaged; a 3-way merge when needed) and remove the worktree and branch.',
      '"keep_branch": remove the worktree directory but keep branch pi-delegate/<id> for a manual merge.',
      '"discard": delete the worktree and branch.',
      "Review the diff first (the job result shows the git command).",
    ].join("\n"),
    inputSchema: {
      job_id: z.string().min(1),
      action: z.enum(["apply", "keep_branch", "discard"]),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async (args) => {
    try {
      return text(formatMerge(await manager.merge(args.job_id, args.action)));
    } catch (error) {
      return failure(message(error));
    }
  },
);

server.registerTool(
  "pi_abort",
  {
    title: "Abort a pi job",
    description:
      "Stop a queued or running pi job. pi is interrupted, and whatever it produced so far (report, last message, changes in its worktree) is kept.",
    inputSchema: {
      job_id: z.string().min(1),
      reason: z.string().max(300).optional().describe("Recorded in the job result."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  async (args) => {
    const job = manager.get(args.job_id);
    if (!job) {
      const record = await manager.find(args.job_id);
      if (!record) return failure(`unknown job: ${args.job_id}`);
      return text(`Job ${args.job_id} is not running in this session (${record.state}).`);
    }
    if (job.isTerminal) {
      return text(`Job ${args.job_id} already finished (${job.currentState}).\n\n${formatResult(job.snapshot())}`);
    }
    const snapshot = await manager.abort(
      args.job_id,
      args.reason ? `aborted: ${args.reason}` : "aborted by the lead agent",
    );
    return text(snapshot ? formatResult(snapshot) : `Job ${args.job_id} not found.`);
  },
);

server.registerTool(
  "pi_jobs",
  {
    title: "List pi jobs",
    description: "List pi jobs, newest first: state, duration, cost, model, outcome, follow-ups, and worktree status.",
    inputSchema: {
      include_history: z
        .boolean()
        .optional()
        .describe("Include finished jobs from earlier sessions (stored on disk). Default: true."),
      limit: z.number().int().min(1).max(200).optional().describe("Default: 20."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async (args) => text(formatJobList(await manager.list(args.include_history ?? true, args.limit ?? 20))),
);

server.registerTool(
  "pi_profiles",
  {
    title: "List pi job profiles",
    description:
      "List the profiles pi_run accepts: built-in (scout, reviewer, planner, worker), user profiles from ~/.pi-delegate/profiles, and project profiles when enabled.",
    inputSchema: {
      cwd: z.string().optional().describe("Project directory for project profiles. Default: the project root."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async (args) => {
    try {
      const { profiles, errors } = await profilesFor(config, resolveCwd(args.cwd));
      const sorted = [...profiles.values()].sort((a, b) => a.name.localeCompare(b.name));
      return text(formatProfiles(sorted, errors));
    } catch (error) {
      return failure(message(error));
    }
  },
);

server.registerTool(
  "pi_cleanup",
  {
    title: "Clean up old pi jobs",
    description:
      "Delete records of pi jobs that finished more than older_than_days ago, their pi sessions, and records of merged or discarded worktrees. Never touches running jobs or active worktrees. Dry run by default.",
    inputSchema: {
      older_than_days: z.number().min(0).max(3650).optional().describe("Default: 14."),
      dry_run: z.boolean().optional().describe("Only report what would be deleted. Default: true."),
      delete_kept_branches: z
        .boolean()
        .optional()
        .describe("Also delete pi-delegate branches kept with pi_merge keep_branch. Default: false."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  async (args) => {
    try {
      const olderThanDays = args.older_than_days ?? 14;
      const report = await cleanup(config, {
        olderThanDays,
        dryRun: args.dry_run ?? true,
        deleteKeptBranches: args.delete_kept_branches ?? false,
        liveJobs: manager.liveJobIds(),
      });
      return text(formatCleanup(report, olderThanDays));
    } catch (error) {
      return failure(message(error));
    }
  },
);

let shuttingDown = false;
async function shutdown(reason: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`shutting down (${reason})`);
  await manager.shutdown();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGHUP", () => void shutdown("SIGHUP"));
process.stdin.on("end", () => void shutdown("stdin closed"));
process.on("uncaughtException", (error) => log(`uncaught exception: ${error.stack ?? String(error)}`));
process.on("unhandledRejection", (error) => log(`unhandled rejection: ${String(error)}`));

const transport = new StdioServerTransport();
transport.onclose = () => void shutdown("transport closed");
await server.connect(transport);
log(
  `pi-delegate ${VERSION} ready (pi: ${config.piBin}, home: ${config.home}, max jobs: ${config.maxConcurrent}, session: ${process.env.CLAUDE_CODE_SESSION_ID ?? "-"})`,
);
