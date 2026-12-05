import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { progressPath, startAutopilot } from "./autopilot.ts";
import { cleanup } from "./cleanup.ts";
import type { BridgeConfig } from "./config.ts";
import {
  formatCleanup,
  formatJobList,
  formatMerge,
  formatProfiles,
  formatProgress,
  formatResult,
  formatStarted,
  formatTeam,
  formatTeamList,
  headerLine,
  type ResultDetail,
  type TeamView,
} from "./format.ts";
import type { Attention, InputAnswer, Job } from "./job.ts";
import { JobManager } from "./manager.ts";
import { KeepAwake, Notifier } from "./notify.ts";
import { checkPiVersion, type PiVersion } from "./pi-version.ts";
import { buildSpec, profilesFor, type RunArgs, resolveCwd } from "./spec.ts";
import { type MemberInput, type TaskInput, type TaskUpdate, TeamManager } from "./team.ts";
import { type JobOwner, type JobSnapshot, TERMINAL_STATES, type TeamRecord } from "./types.ts";
import { summarize } from "./worktree.ts";

/** Who is calling: the Claude Code session behind the bridge. */
export interface CallContext {
  projectDir?: string;
  claudeSession?: string;
  claudePid?: number;
}

export interface CallHooks {
  /** Progress text for long waits (relayed as MCP progress notifications). */
  progress?: (message: string) => void;
  signal?: AbortSignal;
}

type Args = Record<string, unknown>;

/** What a watcher (the asyncRewake hook) reports. */
export interface WatchResult {
  /** done/input/team: wake Claude. delivered: Claude already has it. superseded/timeout/gone: nothing to do. */
  kind: "done" | "input" | "team" | "delivered" | "superseded" | "timeout" | "gone";
  summary?: string;
  text?: string;
}

/** Time to let a concurrent tool call deliver an event before a watcher reports it. */
const WATCH_GRACE_MS = 2000;

const sleepFor = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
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
 * Everything behind the MCP tools: jobs, autopilot chains, teams,
 * notifications. Runs inside the daemon (shared by all Claude Code sessions)
 * or inside a bridge.
 */
export class Service {
  readonly config: BridgeConfig;
  readonly manager: JobManager;
  readonly teams: TeamManager;
  private readonly log: (message: string) => void;
  private readonly notifier: Notifier;
  private readonly awake: KeepAwake;
  private piVersion: PiVersion = {};
  private piVersionReady: Promise<void> = Promise.resolve();
  /** Events Claude has already seen through a tool result: done:<job>, input:<job>:<request>, team:<id>:<status>. */
  private readonly delivered = new Set<string>();
  /** Running watchers by session and target; a newer watcher replaces the older one. */
  private readonly watchers = new Map<string, AbortController>();

  constructor(config: BridgeConfig, log: (message: string) => void, socketPath: string) {
    this.config = config;
    this.log = log;
    this.manager = new JobManager(config, log);
    this.teams = new TeamManager(config, log, this.manager, socketPath);
    this.notifier = new Notifier(config, log);
    this.awake = new KeepAwake(config);
  }

  async start(): Promise<void> {
    const jobs = await this.manager.recoverInterrupted();
    const teams = await this.teams.recoverInterrupted();
    if (jobs.length || teams.length) {
      this.log(`recovered after an interruption: jobs ${jobs.join(", ") || "-"}; teams ${teams.join(", ") || "-"}`);
    }
    this.piVersionReady = checkPiVersion(this.config.piBin, this.config.scrubEnv).then((result) => {
      this.piVersion = result;
      this.log(result.problem ? `pi version check: ${result.problem}` : `pi ${result.version}`);
    });
    this.manager.onLiveCount((live) => this.awake.set(live > 0));
    this.manager.onFinish((job) => this.notifyFinished(job));
    this.teams.onAttention((team, reason) => this.notifier.send(`pi team ${team.name ?? team.id}`, reason));
  }

  /** Whether stopping now would interrupt work. */
  get busy(): boolean {
    return this.manager.liveCount > 0;
  }

  async shutdown(): Promise<void> {
    this.awake.set(false);
    await this.manager.shutdown();
  }

  memberOp(teamId: string, member: string, token: string, op: string, args: Args): Promise<string> {
    return this.teams.memberOp(teamId, member, token, op, args);
  }

  async call(name: string, args: Args, ctx: CallContext, hooks: CallHooks = {}): Promise<CallToolResult> {
    try {
      switch (name) {
        case "pi_run":
          return await this.run(args as unknown as RunArgs & { wait_s?: number }, ctx, hooks);
        case "pi_wait":
          return await this.wait(String(args.job_id), Number(args.timeout_s ?? 120), hooks);
        case "pi_result":
          return await this.result(String(args.job_id), (args.detail as ResultDetail) ?? "summary");
        case "pi_steer":
          return await this.steer(args);
        case "pi_respond":
          return await this.respond(args, hooks);
        case "pi_follow_up":
          return await this.followUp(args, ctx, hooks);
        case "pi_merge":
          return text(
            formatMerge(
              await this.manager.merge(await this.manager.latestId(String(args.job_id)), args.action as "apply"),
            ),
          );
        case "pi_abort":
          return await this.abort(String(args.job_id), args.reason as string | undefined);
        case "pi_jobs":
          return text(
            formatJobList(await this.manager.list((args.include_history as boolean) ?? true, Number(args.limit ?? 20))),
          );
        case "pi_profiles": {
          const { profiles, errors } = await profilesFor(
            this.config,
            resolveCwd(args.cwd as string | undefined, ctx.projectDir),
          );
          return text(
            formatProfiles(
              [...profiles.values()].sort((a, b) => a.name.localeCompare(b.name)),
              errors,
            ),
          );
        }
        case "pi_cleanup": {
          const olderThanDays = Number(args.older_than_days ?? 14);
          const report = await cleanup(this.config, {
            olderThanDays,
            dryRun: (args.dry_run as boolean) ?? true,
            deleteKeptBranches: (args.delete_kept_branches as boolean) ?? false,
            liveJobs: this.manager.liveJobIds(),
          });
          return text(formatCleanup(report, olderThanDays));
        }
        case "pi_team_create":
          return await this.teamCreate(args, ctx);
        case "pi_team_status":
          return await this.teamStatus(args, hooks);
        case "pi_team_tasks":
          return await this.teamTasks(args);
        case "pi_team_message": {
          const outcome = await this.teams.message(
            String(args.team_id),
            "lead",
            String(args.to),
            String(args.message),
            {
              wake: args.wake as boolean | undefined,
              interrupt: args.interrupt as boolean | undefined,
            },
          );
          return text(`Sent: ${outcome}.`);
        }
        case "pi_team_stop": {
          const team = await this.teams.stop(
            String(args.team_id),
            String(args.reason ?? "stopped by the lead"),
            (args.now as boolean) ?? false,
          );
          return text(await this.renderTeam(team));
        }
        case "pi_team_resume": {
          const blocked = await this.unsupported();
          if (blocked) return failure(blocked);
          const team = await this.teams.resume(
            String(args.team_id),
            this.owner(ctx),
            args.extra_time_s as number | undefined,
          );
          return text(await this.renderTeam(team));
        }
        case "pi_team_merge": {
          const outcome = await this.teams.merge(String(args.team_id), args.action as "apply");
          const apply = outcome.apply;
          const files = apply?.files.length
            ? `\n\nFiles:\n${apply.files.map((f) => `- ${f.status} ${f.path}`).join("\n")}`
            : "";
          const conflicts = apply?.conflicts.length
            ? `\n\nConflicts:\n${apply.conflicts.map((f) => `- ${f}`).join("\n")}`
            : "";
          return text(
            `${outcome.team.id}: ${outcome.action.replace("_", " ")}\n${outcome.message}${files}${conflicts}`,
          );
        }
        default:
          return failure(`unknown tool ${name}`);
      }
    } catch (error) {
      return failure(message(error));
    }
  }

  // ---------------------------------------------------------------------------
  // Jobs

  private owner(ctx: CallContext): JobOwner {
    return { hostPid: process.pid, claudePid: ctx.claudePid, claudeSession: ctx.claudeSession };
  }

  /** Refuse what cannot work at all; returns a reason, or undefined. */
  private async unsupported(): Promise<string | undefined> {
    if (process.platform === "win32") return "pi-delegate supports macOS and Linux; Windows is not supported.";
    await this.piVersionReady;
    return this.piVersion.problem && !this.piVersion.version ? this.piVersion.problem : undefined;
  }

  private versionNotes(): string[] {
    return this.piVersion.problem && this.piVersion.version ? [this.piVersion.problem] : [];
  }

  private async run(args: RunArgs & { wait_s?: number }, ctx: CallContext, hooks: CallHooks): Promise<CallToolResult> {
    const blocked = await this.unsupported();
    if (blocked) return failure(blocked);
    const { spec, notes } = await buildSpec(args, this.config, ctx.projectDir);
    const job = await this.manager.create(spec, this.owner(ctx));
    return this.startAndMaybeWait(job, args.wait_s, hooks, [...this.versionNotes(), ...notes]);
  }

  private async followUp(args: Args, ctx: CallContext, hooks: CallHooks): Promise<CallToolResult> {
    const blocked = await this.unsupported();
    if (blocked) return failure(blocked);
    let autopilot: ReturnType<typeof startAutopilot>;
    if (typeof args.max_rounds === "number") {
      const parent = await this.manager.find(await this.manager.latestId(String(args.job_id)));
      const goal = parent?.spec.autopilot?.goal;
      autopilot = startAutopilot({
        task: goal ? `${goal}\n\nLatest instruction from the lead: ${String(args.message)}` : String(args.message),
        maxRounds: args.max_rounds,
        roundTimeoutS: Number(
          args.timeout_s ??
            parent?.spec.autopilot?.roundTimeoutS ??
            parent?.spec.timeoutS ??
            this.config.defaultTimeoutS,
        ),
        totalTimeoutS: args.total_timeout_s as number | undefined,
        freshContext: args.fresh_context as boolean | undefined,
        maxTurns: args.max_turns as number | undefined,
        maxCostUsd: args.max_cost_usd as number | undefined,
      });
    }
    const job = await this.manager.followUp(
      String(args.job_id),
      String(args.message),
      {
        timeoutS: args.timeout_s as number | undefined,
        maxTurns: args.max_turns as number | undefined,
        maxCostUsd: args.max_cost_usd as number | undefined,
        autopilot,
      },
      this.owner(ctx),
    );
    return this.startAndMaybeWait(job, args.wait_s as number | undefined, hooks);
  }

  private async startAndMaybeWait(
    job: Job,
    waitS: number | undefined,
    hooks: CallHooks,
    notes: string[] = [],
  ): Promise<CallToolResult> {
    const prefix = notes.length > 0 ? `${notes.map((note) => `Note: ${note}`).join("\n")}\n\n` : "";
    if (waitS && waitS > 0) {
      const latest = await this.waitChain(job.id, waitS * 1000, hooks);
      if (latest.isSettled && !latest.snapshot().next) return text(prefix + (await this.render(latest.snapshot())));
      if (latest.hasPendingInput)
        return text(prefix + this.progress(latest.snapshot(), this.manager.queuePosition(latest)));
    }
    return text(prefix + formatStarted(job.snapshot(), this.manager.queuePosition(job)));
  }

  /** Wait on a job, following autopilot rounds; returns the job that ended the wait. */
  private async waitChain(id: string, timeoutMs: number, hooks: CallHooks): Promise<Job> {
    const deadline = Date.now() + timeoutMs;
    const first = this.manager.get(await this.manager.latestId(id));
    if (!first) throw new Error(`job ${id} is not running here`);
    let current: Job = first;
    for (;;) {
      const attention = await this.waitWithProgress(current, Math.max(0, deadline - Date.now()), hooks);
      if (attention !== "done") return current;
      const nextId: string | undefined = current.snapshot().next;
      const nextJob: Job | undefined = nextId ? this.manager.get(nextId) : undefined;
      if (!nextJob || Date.now() >= deadline) return current;
      current = nextJob;
    }
  }

  private async waitWithProgress(job: Job, timeoutMs: number, hooks: CallHooks): Promise<Attention> {
    if (!hooks.progress) return job.waitForAttention(timeoutMs, hooks.signal);
    let lastSent = 0;
    const send = () => {
      lastSent = Date.now();
      const s = job.snapshot();
      hooks.progress?.(s.activity ? `${headerLine(s)} — ${s.activity}` : headerLine(s));
    };
    const off = job.onChange(() => {
      if (Date.now() - lastSent >= 3000) send();
    });
    const heartbeat = setInterval(send, 15_000);
    try {
      return await job.waitForAttention(timeoutMs, hooks.signal);
    } finally {
      off();
      clearInterval(heartbeat);
    }
  }

  private async wait(id: string, timeoutS: number, hooks: CallHooks): Promise<CallToolResult> {
    const latestId = await this.manager.latestId(id);
    if (!this.manager.get(latestId)) {
      const record = await this.manager.find(latestId);
      if (!record) return failure(`unknown job: ${id}`);
      return text(await this.render(record));
    }
    const job = await this.waitChain(latestId, timeoutS * 1000, hooks);
    const s = job.snapshot();
    return text(job.isSettled && !s.next ? await this.render(s) : this.progress(s, this.manager.queuePosition(job)));
  }

  private async result(id: string, detail: ResultDetail): Promise<CallToolResult> {
    const latestId = await this.manager.latestId(id);
    const live = this.manager.get(latestId);
    const s = live?.snapshot() ?? (await this.manager.find(latestId));
    if (!s) return failure(`unknown job: ${id}`);
    if (!TERMINAL_STATES.has(s.state)) {
      if (live) return text(this.progress(s, this.manager.queuePosition(live)));
      return text(`${await this.render(s, detail)}\n\n⚠ This job's host process ended before it finished.`);
    }
    return text(await this.render(s, detail));
  }

  /** Progress text, remembering that Claude has seen the questions in it. */
  private progress(s: JobSnapshot, queuePosition?: number): string {
    for (const input of s.pendingInput ?? []) this.delivered.add(`input:${s.id}:${input.id}`);
    return formatProgress(s, queuePosition);
  }

  /** Format a result, with the autopilot chain when there is one. */
  private async render(s: JobSnapshot, detail: ResultDetail = "summary"): Promise<string> {
    if (TERMINAL_STATES.has(s.state) && !s.next) this.delivered.add(`done:${s.id}`);
    if (!s.spec.autopilot) return formatResult(s, detail);
    // A chain is the run of rounds linked by `next`; it may start at a follow-up, not the conversation root.
    const rounds: JobSnapshot[] = [s];
    let back = s;
    while (back.spec.parentId && rounds.length < 1000) {
      const parent = await this.manager.find(back.spec.parentId);
      if (!parent?.spec.autopilot || parent.next !== back.id) break;
      rounds.unshift(parent);
      back = parent;
    }
    let forward = s.next;
    while (forward && rounds.length < 1000) {
      const round = await this.manager.find(forward);
      if (!round) break;
      rounds.push(round);
      forward = round.next;
    }
    return formatResult(s, detail, { rounds, progressFile: progressPath(this.config, s.spec.rootId ?? s.id) });
  }

  private async steer(args: Args): Promise<CallToolResult> {
    const id = await this.manager.latestId(String(args.job_id));
    const snapshot = await this.manager.steer(id, String(args.message), (args.interrupt as boolean) ?? false);
    const when = args.interrupt
      ? "pi was interrupted and continues with your message now"
      : "pi reads it after its current turn";
    return text(`Sent to ${id}; ${when}.\n\n${this.progress(snapshot)}`);
  }

  private async respond(args: Args, hooks: CallHooks): Promise<CallToolResult> {
    const given = [args.confirmed !== undefined, args.value !== undefined, args.cancel === true].filter(Boolean).length;
    if (given !== 1) return failure("give exactly one of confirmed, value, or cancel: true");
    const answer: InputAnswer =
      args.cancel === true
        ? { cancel: true }
        : args.confirmed !== undefined
          ? { confirmed: Boolean(args.confirmed) }
          : { value: String(args.value) };
    const { job, input } = this.manager.respond(String(args.job_id), args.request_id as string | undefined, answer);
    const waitS = Number(args.wait_s ?? 0);
    if (waitS > 0) await this.waitWithProgress(job, waitS * 1000, hooks);
    const s = job.snapshot();
    return text(
      `Answered "${input.title}".\n\n${job.isTerminal ? await this.render(s) : this.progress(s, this.manager.queuePosition(job))}`,
    );
  }

  private async abort(id: string, reason: string | undefined): Promise<CallToolResult> {
    const latestId = await this.manager.latestId(id);
    const job = this.manager.get(latestId);
    if (!job) {
      const record = await this.manager.find(latestId);
      if (!record) return failure(`unknown job: ${id}`);
      return text(`Job ${latestId} is not running (${record.state}).`);
    }
    if (job.isTerminal)
      return text(`Job ${latestId} already finished (${job.currentState}).\n\n${await this.render(job.snapshot())}`);
    const snapshot = await this.manager.abort(latestId, reason ? `aborted: ${reason}` : "aborted by the lead agent");
    return text(snapshot ? await this.render(snapshot) : `Job ${latestId} not found.`);
  }

  private notifyFinished(job: Job): void {
    const s = job.snapshot();
    if (s.spec.team || s.next) return; // teams notify on milestones; chains when they end
    const ranS = ((s.endedAt ?? Date.now()) - (s.startedAt ?? s.createdAt)) / 1000;
    if (!s.spec.autopilot && ranS < this.config.notifyAfterS) return;
    const what = s.report ? `${s.report.status}: ${s.report.summary}` : (s.error ?? s.stopReason ?? s.state);
    const title = s.spec.autopilot
      ? `pi autopilot ${s.spec.rootId ?? s.id} ended`
      : `pi job ${s.id} ${s.state.replace("_", " ")}`;
    this.notifier.send(title, s.chainEnd ? `${s.chainEnd} — ${what}` : what);
  }

  // ---------------------------------------------------------------------------
  // Teams

  private async teamCreate(args: Args, ctx: CallContext): Promise<CallToolResult> {
    const blocked = await this.unsupported();
    if (blocked) return failure(blocked);
    const team = await this.teams.create(
      {
        goal: String(args.goal),
        cwd: resolveCwd(args.cwd as string | undefined, ctx.projectDir),
        name: args.name as string | undefined,
        members: args.members as MemberInput[],
        tasks: args.tasks as TaskInput[] | undefined,
        plan: args.plan as boolean | undefined,
        planner: args.planner as string | undefined,
        taskTimeoutS: Number(args.task_timeout_s ?? 3600),
        totalTimeoutS: Number(args.total_timeout_s ?? 8 * 3600),
        maxCostUsd: args.max_cost_usd as number | undefined,
        includeUncommitted: (args.include_uncommitted as boolean) ?? true,
        freshPerTask: (args.fresh_per_task as boolean) ?? false,
        maxAttempts: Number(args.max_attempts ?? 3),
      },
      this.owner(ctx),
    );
    const hint =
      team.tasks.length === 0
        ? "\n\nThe board is empty: add tasks with pi_team_tasks, or create the team with plan: true."
        : "\n\nMembers are picking up tasks. Use pi_team_status with wait_s to follow along.";
    return text(`${await this.renderTeam(team)}${hint}`);
  }

  private async teamStatus(args: Args, hooks: CallHooks): Promise<CallToolResult> {
    if (!args.team_id) return text(formatTeamList(await this.teams.list()));
    const id = String(args.team_id);
    let team = await this.teams.get(id);
    if (!team) return failure(`unknown team: ${id}`);
    const waitS = Number(args.wait_s ?? 0);
    const view = this.teamView(team);
    const unseen = team.messages.some((m) => m.to === "lead" && !m.seen) || view.questions.length > 0;
    if (waitS > 0 && !unseen && team.status === "active") {
      const deadline = Date.now() + waitS * 1000;
      const heartbeat = hooks.progress
        ? setInterval(() => {
            const current = this.teams.get(id);
            void current.then(
              (t) =>
                t &&
                hooks.progress?.(
                  `${t.id} · ${t.status} · ${t.tasks.filter((x) => x.status === "done").length}/${t.tasks.length} tasks done`,
                ),
            );
          }, 15_000)
        : undefined;
      try {
        await this.teams.waitForChange(id, Math.max(0, deadline - Date.now()), hooks.signal);
      } finally {
        clearInterval(heartbeat);
      }
      team = (await this.teams.get(id)) ?? team;
    }
    // Only what this report shows counts as seen; messages may arrive while it renders.
    const shown = team.messages.filter((m) => m.to === "lead" && !m.seen).map((m) => m.id);
    const rendered = await this.renderTeam(team, (args.detail as ResultDetail) ?? "summary", shown);
    await this.teams.markSeen(team, shown);
    return text(rendered);
  }

  private async teamTasks(args: Args): Promise<CallToolResult> {
    const id = String(args.team_id);
    const parts: string[] = [];
    if (Array.isArray(args.add) && args.add.length > 0) {
      const added = await this.teams.addTasks(id, args.add as TaskInput[]);
      parts.push(`Added ${added.map((t) => `${t.id} (${t.title})`).join(", ")}.`);
    }
    if (Array.isArray(args.update) && args.update.length > 0) {
      await this.teams.updateTasks(id, args.update as TaskUpdate[]);
      parts.push(`Updated ${(args.update as TaskUpdate[]).map((u) => u.id).join(", ")}.`);
    }
    if (parts.length === 0) return failure("pass add and/or update");
    const team = await this.teams.get(id);
    return text(`${parts.join(" ")}\n\n${team ? await this.renderTeam(team) : ""}`);
  }

  private teamView(team: TeamRecord): TeamView {
    const view: TeamView = { questions: [], activity: new Map() };
    for (const member of team.members) {
      const job = member.currentJob ? this.manager.get(member.currentJob) : undefined;
      if (!job) continue;
      const s = job.snapshot();
      if (s.activity) view.activity.set(job.id, s.activity);
      for (const input of s.pendingInput) view.questions.push({ member: member.name, jobId: job.id, input });
    }
    return view;
  }

  private async renderTeam(
    team: TeamRecord,
    detail: ResultDetail = "summary",
    shownMessages?: string[],
  ): Promise<string> {
    const view = this.teamView(team);
    this.delivered.add(this.teamStateKey(team));
    for (const { jobId, input } of view.questions) this.delivered.add(`input:${jobId}:${input.id}`);
    view.shownMessages = shownMessages;
    if (team.head !== team.base && !team.merged) {
      try {
        const changes = await summarize(team.repoRoot, team.base, team.head);
        view.changes = { files: changes.files.length, insertions: changes.insertions, deletions: changes.deletions };
      } catch {
        // branch may be gone
      }
    }
    return formatTeam(team, view, detail);
  }

  // ---------------------------------------------------------------------------
  // Watching (for the asyncRewake hook)

  private teamStateKey(team: TeamRecord): string {
    const blocked = team.tasks.filter((t) => t.status === "blocked").map((t) => t.id);
    return `team:${team.id}:${team.status}:${team.statusReason ?? ""}:${blocked.join(",")}`;
  }

  /**
   * Wait until a job (or autopilot chain) or team has news Claude has not
   * seen: a final result, a question, or (teams) completion, a stall, a
   * blocked task, a message for the lead. Used by the asyncRewake hook to wake
   * Claude. One watcher per session and target; a newer one replaces it.
   */
  async watch(target: string, sessionKey: string, timeoutMs: number, signal?: AbortSignal): Promise<WatchResult> {
    const key = `${sessionKey}:${target}`;
    this.watchers.get(key)?.abort();
    const controller = new AbortController();
    this.watchers.set(key, controller);
    let timedOut = false;
    const onOuterAbort = () => controller.abort();
    signal?.addEventListener("abort", onOuterAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const result = target.startsWith("team-")
        ? await this.watchTeam(target, controller.signal)
        : await this.watchJob(target, controller.signal);
      if (controller.signal.aborted && result.kind !== "done" && result.kind !== "input" && result.kind !== "team") {
        return { kind: timedOut ? "timeout" : this.watchers.get(key) === controller ? "gone" : "superseded" };
      }
      return result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onOuterAbort);
      if (this.watchers.get(key) === controller) this.watchers.delete(key);
    }
  }

  private async watchJob(id: string, signal: AbortSignal): Promise<WatchResult> {
    for (;;) {
      if (signal.aborted) return { kind: "gone" };
      const latestId = await this.manager.latestId(id);
      const job = this.manager.get(latestId);
      if (!job) {
        const record = await this.manager.find(latestId);
        if (!record || !TERMINAL_STATES.has(record.state)) return { kind: "gone" };
        if (this.delivered.has(`done:${latestId}`)) return { kind: "delivered" };
        return this.jobDone(record);
      }
      const s = job.snapshot();
      if (job.isSettled && !s.next) {
        if (this.delivered.has(`done:${s.id}`)) return { kind: "delivered" };
        await sleepFor(WATCH_GRACE_MS, signal);
        if (signal.aborted) return { kind: "gone" };
        if (this.delivered.has(`done:${s.id}`)) return { kind: "delivered" };
        return this.jobDone(job.snapshot());
      }
      if (job.isSettled) continue; // the next autopilot round exists; follow it
      const unseen = s.pendingInput.filter((input) => !this.delivered.has(`input:${s.id}:${input.id}`));
      if (unseen.length > 0) {
        await sleepFor(WATCH_GRACE_MS, signal);
        if (signal.aborted) return { kind: "gone" };
        const now = job.snapshot();
        const still = now.pendingInput.filter((input) => !this.delivered.has(`input:${now.id}:${input.id}`));
        if (still.length > 0) {
          return {
            kind: "input",
            summary: `pi job ${now.id} asks: ${still[0]?.title ?? "a question"}`,
            text: `pi job ${now.id} is waiting for your answer.\n\n${this.progress(now, this.manager.queuePosition(job))}`,
          };
        }
        continue;
      }
      // Wait for the next relevant change: the job (round) ends, or a new question appears.
      await new Promise<void>((resolve) => {
        const relevant = () => {
          const now = job.snapshot();
          return job.isSettled || now.pendingInput.some((input) => !this.delivered.has(`input:${now.id}:${input.id}`));
        };
        const finish = () => {
          off();
          signal.removeEventListener("abort", finish);
          resolve();
        };
        const off = job.onChange(() => {
          if (relevant()) finish();
        });
        signal.addEventListener("abort", finish, { once: true });
        if (relevant()) finish();
      });
    }
  }

  private async jobDone(s: JobSnapshot): Promise<WatchResult> {
    const outcome = s.report
      ? `${s.report.status}: ${(s.report.summary.split("\n")[0] ?? "").slice(0, 140)}`
      : s.state.replace("_", " ");
    const what = s.spec.autopilot
      ? `pi autopilot chain ${s.spec.rootId ?? s.id} ended`
      : `pi job ${s.id} ${s.state.replace("_", " ")}`;
    const body = await this.render(s);
    return { kind: "done", summary: `${what} — ${outcome}`, text: `${what}.\n\n${body}` };
  }

  private async watchTeam(id: string, signal: AbortSignal): Promise<WatchResult> {
    for (;;) {
      if (signal.aborted) return { kind: "gone" };
      const team = await this.teams.get(id);
      if (!team || team.merged) return { kind: "gone" };
      if (this.teamNews(team)) {
        await sleepFor(WATCH_GRACE_MS, signal);
        if (signal.aborted) return { kind: "gone" };
        const now = (await this.teams.get(id)) ?? team;
        const news = this.teamNews(now);
        if (news) {
          const shown = now.messages.filter((m) => m.to === "lead" && !m.seen).map((m) => m.id);
          const body = await this.renderTeam(now, "summary", shown);
          await this.teams.markSeen(now, shown);
          return {
            kind: "team",
            summary: `pi team ${now.name ?? now.id}: ${news}`,
            text: `pi team ${now.id}: ${news}.\n\n${body}`,
          };
        }
        continue;
      }
      if (team.status !== "active") return { kind: "gone" };
      await this.teams.waitForChange(id, 24 * 3600 * 1000, signal);
    }
  }

  /** What about a team Claude has not seen yet, or undefined. */
  private teamNews(team: TeamRecord): string | undefined {
    const unseen = team.messages.filter((m) => m.to === "lead" && !m.seen);
    if (unseen.length > 0) return `${unseen.length} new message${unseen.length === 1 ? "" : "s"} for you`;
    for (const member of team.members) {
      const job = member.currentJob ? this.manager.get(member.currentJob) : undefined;
      const question = job?.snapshot().pendingInput.find((input) => !this.delivered.has(`input:${job.id}:${input.id}`));
      if (job && question) return `${member.name} asks: ${question.title}`;
    }
    const interesting =
      team.status !== "active" ||
      team.statusReason?.startsWith("stalled") === true ||
      team.tasks.some((t) => t.status === "blocked");
    if (interesting && !this.delivered.has(this.teamStateKey(team))) {
      return team.status === "completed" ? "all tasks are done" : (team.statusReason ?? team.status);
    }
    return undefined;
  }
}
