import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import type { BridgeConfig } from "./config.ts";
import { git, gitText } from "./git.ts";
import type { Job } from "./job.ts";
import { isProviderFailure, type JobManager } from "./manager.ts";
import { hostAlive } from "./process.ts";
import { profilesFor } from "./spec.ts";
import {
  canWrite,
  type JobOwner,
  type JobSnapshot,
  type JobSpec,
  type TaskStatus,
  type TeamMember,
  type TeamMessage,
  type TeamRecord,
  type TeamTask,
  type ThinkingLevel,
  type WorktreeRecord,
} from "./types.ts";
import { type ApplyResult, real, repoRootOf, unmergedFiles, type Worktrees } from "./worktree.ts";

const TEAM_ID = /^team-[a-z0-9]{6,}$/;
const MEMBER_NAME = /^[a-z][a-z0-9-]{0,23}$/;
const DEFAULT_MEMBER_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const LOG_LIMIT = 300;
/** Upper bound on a team's tasks, so members adding tasks cannot run away. */
const MAX_TASKS = 200;
const MESSAGE_LIMIT = 500;

export interface MemberInput {
  name: string;
  profile?: string;
  model?: string;
  thinking?: ThinkingLevel;
  tools?: string[];
  instructions?: string;
}

export interface TaskInput {
  title: string;
  description?: string;
  depends_on?: string[];
  assignee?: string;
}

export interface TeamCreateInput {
  goal: string;
  cwd: string;
  name?: string;
  members: MemberInput[];
  tasks?: TaskInput[];
  /** Give the first member (or `planner`) a task to break the goal into tasks. */
  plan?: boolean;
  planner?: string;
  taskTimeoutS: number;
  totalTimeoutS: number;
  maxCostUsd?: number;
  includeUncommitted: boolean;
  freshPerTask: boolean;
  maxAttempts: number;
}

export interface TaskUpdate {
  id: string;
  status?: "pending" | "cancelled" | "done";
  assignee?: string | null;
  description?: string;
  note?: string;
}

export interface TeamMergeOutcome {
  team: TeamRecord;
  action: "apply" | "keep_branch" | "discard";
  apply?: ApplyResult;
  message: string;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Teams of pi members on a shared task board. Each member works in its own
 * worktree on its own branch; finished tasks are merged into the team's
 * integration branch, which the lead applies at the end. A member runs one
 * job per task, resuming its own pi session, so members need no long-lived
 * processes and survive restarts of the host.
 */
export class TeamManager {
  private readonly config: BridgeConfig;
  private readonly log: (message: string) => void;
  private readonly manager: JobManager;
  private readonly worktrees: Worktrees;
  private readonly socketPath: string;
  private readonly teams = new Map<string, TeamRecord>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly deadlineTimers = new Map<string, NodeJS.Timeout>();
  private readonly attentionListeners = new Set<(team: TeamRecord, reason: string) => void>();
  private readonly persistChains = new Map<string, Promise<void>>();
  /** Members whose next round is being prepared: claimed for it, but without a job yet. */
  private readonly starting = new Map<TeamMember, Promise<void>>();

  constructor(config: BridgeConfig, log: (message: string) => void, manager: JobManager, socketPath: string) {
    this.config = config;
    this.log = log;
    this.manager = manager;
    this.worktrees = manager.worktrees;
    this.socketPath = socketPath;
    manager.teamHook = (job) => this.onJobFinished(job);
  }

  /** Notified when a team needs the lead: completed, stalled, stopped, message or question for the lead. */
  onAttention(listener: (team: TeamRecord, reason: string) => void): () => void {
    this.attentionListeners.add(listener);
    return () => this.attentionListeners.delete(listener);
  }

  get activeCount(): number {
    return [...this.teams.values()].filter((team) => team.status === "active").length;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle

  async create(input: TeamCreateInput, owner: JobOwner): Promise<TeamRecord> {
    const top = await repoRootOf(input.cwd);
    if (!top) throw new Error(`a team needs cwd inside a git repository: ${input.cwd}`);
    if (input.members.length === 0) throw new Error("a team needs at least one member");
    const names = new Set<string>();
    for (const member of input.members) {
      if (
        !MEMBER_NAME.test(member.name) ||
        member.name === "integration" ||
        member.name === "lead" ||
        member.name === "all"
      ) {
        throw new Error(
          `invalid member name "${member.name}" (lowercase letters, digits, dashes; not lead, all, or integration)`,
        );
      }
      if (names.has(member.name)) throw new Error(`duplicate member name "${member.name}"`);
      names.add(member.name);
    }
    const { profiles } = await profilesFor(this.config, input.cwd);
    const fallbackProfile = profiles.get("default");
    const resolved = input.members.map((member) => {
      const profile = member.profile ? profiles.get(member.profile) : undefined;
      if (member.profile && !profile) {
        throw new Error(
          `unknown profile "${member.profile}" for ${member.name}. Available: ${[...profiles.keys()].sort().join(", ")}`,
        );
      }
      const tools = member.tools ?? profile?.tools ?? DEFAULT_MEMBER_TOOLS;
      const prompt = [profile?.prompt, member.instructions].filter((part) => part?.trim()).join("\n\n");
      // Members without a profile take their models (only) from the user's "default" profile.
      const models = member.model
        ? [member.model]
        : (profile?.models ?? (member.profile ? undefined : fallbackProfile?.models));
      return { member, profile, tools, prompt, models };
    });

    const id = this.newId();
    const subdir = relative(real(top), real(input.cwd));
    const prefix = `pi-team/${id}`;
    const integrationPath = join(this.config.worktreesDir, `${basename(top)}-${id}`);
    const now = Date.now();
    const team = await this.worktrees.withRepoLock(top, async () => {
      const integration = await this.worktrees.prepare({
        top,
        path: integrationPath,
        branch: `${prefix}/integration`,
        subdir,
        includeUncommitted: input.includeUncommitted,
      });
      const members: TeamMember[] = [];
      for (const { member, profile, tools, prompt, models } of resolved) {
        const path = join(this.config.worktreesDir, `${basename(top)}-${id}-${member.name}`);
        const branch = `${prefix}/${member.name}`;
        const prepared = await this.worktrees.prepare({
          top,
          path,
          branch,
          subdir,
          from: integration.base,
          includeUncommitted: false,
        });
        for (const failed of prepared.deps.failed) this.log(`team ${id}: ${member.name}: could not clone ${failed}`);
        members.push({
          name: member.name,
          profile: profile?.name,
          model: models?.[0],
          models,
          modelIndex: 0,
          thinking: member.thinking ?? profile?.thinking,
          tools,
          systemPrompt: prompt || undefined,
          writable: canWrite(tools),
          worktree: path,
          branch,
          status: "idle",
          jobs: [],
          spentUsd: 0,
          token: randomBytes(18).toString("base64url"),
          inbox: [],
        });
      }
      const record: TeamRecord = {
        id,
        goal: input.goal,
        name: input.name,
        cwd: input.cwd,
        repoRoot: top,
        subdir,
        status: "active",
        owner,
        branch: `${prefix}/integration`,
        worktree: integrationPath,
        base: integration.base,
        head: integration.base,
        members,
        tasks: [],
        messages: [],
        settings: {
          taskTimeoutS: input.taskTimeoutS,
          deadline: now + input.totalTimeoutS * 1000,
          maxCostUsd: input.maxCostUsd,
          maxAttempts: input.maxAttempts,
          freshPerTask: input.freshPerTask,
        },
        spentUsd: 0,
        log: [],
        createdAt: now,
        updatedAt: now,
      };
      return record;
    });
    this.teams.set(id, team);
    this.addLog(
      team,
      `created with ${team.members.map((m) => `${m.name}${m.profile ? ` (${m.profile})` : ""}`).join(", ")}`,
    );
    if (input.plan && (input.tasks?.length ?? 0) === 0) {
      const planner = input.planner ?? team.members[0]?.name;
      this.addTaskRecords(team, "lead", [
        {
          title: "Plan the work",
          description:
            "Break the team goal into concrete tasks on the task board with team_add_task: one coherent change or investigation per task, a clear done condition, depends_on where order matters, and an assignee (member name or profile) when a task needs a particular role. Do not do the work yourself. Report the plan in your summary.",
          assignee: planner,
        },
      ]);
    }
    if (input.tasks?.length) this.addTaskRecords(team, "lead", input.tasks);
    this.armDeadline(team);
    await this.persist(team);
    await this.schedule(team);
    return team;
  }

  async get(id: string): Promise<TeamRecord | undefined> {
    const live = this.teams.get(id);
    if (live) return live;
    if (!TEAM_ID.test(id)) return undefined;
    try {
      return JSON.parse(await readFile(join(this.config.teamsDir, id, "team.json"), "utf8")) as TeamRecord;
    } catch {
      return undefined;
    }
  }

  async list(): Promise<TeamRecord[]> {
    const byId = new Map(this.teams);
    if (existsSync(this.config.teamsDir)) {
      for (const id of await readdir(this.config.teamsDir)) {
        if (byId.has(id) || !TEAM_ID.test(id)) continue;
        const team = await this.get(id);
        if (team) byId.set(id, team);
      }
    }
    return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  /** A team this host can change (loaded into memory, owned by this host). */
  private async mutable(id: string): Promise<TeamRecord> {
    const live = this.teams.get(id);
    if (live) return live;
    const stored = await this.get(id);
    if (!stored) throw new Error(`unknown team: ${id}`);
    if (stored.owner.hostPid !== process.pid && hostAlive(stored.owner.hostPid)) {
      throw new Error(`team ${id} is run by another pi-delegate process (pid ${stored.owner.hostPid})`);
    }
    // Another call may have loaded it meanwhile; two copies would each start members.
    const raced = this.teams.get(id);
    if (raced) return raced;
    this.teams.set(id, stored);
    return stored;
  }

  async addTasks(id: string, tasks: TaskInput[], by = "lead"): Promise<TeamTask[]> {
    const team = await this.mutable(id);
    const added = this.addTaskRecords(team, by, tasks);
    if (team.status === "completed") this.setStatus(team, "active", "new tasks were added");
    await this.persist(team);
    await this.schedule(team);
    return added;
  }

  async updateTasks(id: string, updates: TaskUpdate[]): Promise<void> {
    const team = await this.mutable(id);
    const aborted: TeamTask[] = [];
    try {
      for (const update of updates) {
        const task = team.tasks.find((t) => t.id === update.id);
        if (!task) throw new Error(`unknown task ${update.id}`);
        if (update.assignee !== undefined) {
          if (update.assignee !== null) this.checkAssignee(team, update.assignee);
          task.assignee = update.assignee ?? undefined;
        }
        if (update.description !== undefined) task.description = update.description;
        if (update.note) task.notes.push({ at: Date.now(), by: "lead", text: update.note });
        if (update.status) {
          if (task.status === "in_progress") {
            if (update.status !== "cancelled") throw new Error(`task ${task.id} is in progress; cancel it or wait`);
            aborted.push(task);
          }
          task.status = update.status;
          if (update.status === "pending") task.attempts = 0;
        }
        task.updatedAt = Date.now();
        this.addLog(team, `lead updated ${task.id}${update.status ? ` → ${update.status}` : ""}`);
      }
    } finally {
      // Only after all updates: the end of a job makes its member take the next task on the board.
      await Promise.all(aborted.map((task) => this.abortTaskJob(team, task, "the lead cancelled the task")));
    }
    if (team.status === "completed" && team.tasks.some((task) => task.status === "pending"))
      this.setStatus(team, "active", "tasks were reopened");
    await this.persist(team);
    await this.schedule(team);
  }

  /** Deliver a message. Working members get it at once (steer); idle ones at their next round, or now with wake. */
  async message(
    id: string,
    from: string,
    to: string,
    text: string,
    options: { wake?: boolean; interrupt?: boolean } = {},
  ): Promise<string> {
    const team = await this.mutable(id);
    if (to !== "lead" && to !== "all" && !team.members.some((m) => m.name === to)) {
      throw new Error(
        `unknown recipient "${to}" (lead, all, or a member: ${team.members.map((m) => m.name).join(", ")})`,
      );
    }
    const message: TeamMessage = { id: `m${team.messages.length + 1}`, from, to, text, at: Date.now() };
    team.messages.push(message);
    if (team.messages.length > MESSAGE_LIMIT) team.messages.splice(0, team.messages.length - MESSAGE_LIMIT);
    const outcomes: string[] = [];
    if (to === "lead") {
      outcomes.push("stored for the lead");
      this.attention(team, `message from ${from}: ${oneLine(text, 120)}`);
    } else {
      const recipients = team.members.filter((m) => (to === "all" ? m.name !== from : m.name === to));
      for (const member of recipients) outcomes.push(await this.deliver(team, member, message, options));
    }
    this.addLog(team, `${from} → ${to}: ${oneLine(text, 100)}`);
    await this.persist(team);
    this.changed(team);
    return outcomes.join("; ");
  }

  /** Stop assigning tasks. With `now`, also abort running jobs, even if the team was stopped before without it. */
  async stop(id: string, reason: string, now: boolean): Promise<TeamRecord> {
    const team = await this.mutable(id);
    if (team.status !== "stopped") {
      this.setStatus(team, "stopped", reason);
      clearTimeout(this.deadlineTimers.get(team.id));
    } else if (now && team.members.some((m) => this.isBusy(m))) {
      this.addLog(team, `stopping the members still working: ${reason}`);
    } else {
      return team;
    }
    if (now) {
      for (const member of team.members) {
        // A round being prepared gives up, because the team is no longer active.
        await this.starting.get(member)?.catch(() => {});
        if (member.currentJob) await this.manager.abort(member.currentJob, `team stopped: ${reason}`);
      }
    }
    for (const member of team.members) if (!this.isBusy(member)) member.status = "stopped";
    await this.persist(team);
    this.attention(team, `stopped: ${reason}`);
    return team;
  }

  async resume(id: string, owner: JobOwner, extraTimeS?: number): Promise<TeamRecord> {
    const team = await this.mutable(id);
    if (team.merged) throw new Error(`team ${id} was already ${team.merged}`);
    team.owner = owner;
    if (extraTimeS) team.settings.deadline = Math.max(team.settings.deadline, Date.now()) + extraTimeS * 1000;
    if (Date.now() >= team.settings.deadline) throw new Error(`team ${id} is past its time limit; pass extra_time_s`);
    for (const member of team.members) if (!this.isBusy(member)) member.status = "idle";
    this.setStatus(team, "active", "resumed by the lead");
    this.armDeadline(team);
    await this.persist(team);
    await this.schedule(team);
    return team;
  }

  /** Apply, keep, or discard the team's integration branch; removes all team worktrees. */
  async merge(id: string, action: "apply" | "keep_branch" | "discard"): Promise<TeamMergeOutcome> {
    const team = await this.mutable(id);
    if (team.merged) throw new Error(`team ${id} was already ${team.merged}`);
    const working = team.members.filter((m) => this.isBusy(m));
    if (working.length > 0) {
      const names = working.map((m) => m.name).join(", ");
      throw new Error(`members are still working (${names}); wait, or stop them: pi_team_stop with now: true`);
    }
    const record: WorktreeRecord = {
      rootId: team.id,
      repoRoot: team.repoRoot,
      path: team.worktree,
      branch: team.branch,
      base: team.base,
      origin: team.base,
      subdir: team.subdir,
      deps: { mode: this.config.worktreeDeps, dirs: this.linkedDependencies(team, team.worktree), failed: [] },
      status: "active",
      head: team.head,
      snapshot: { trackedChanges: false, untrackedFiles: 0, skipped: [] },
      createdAt: team.createdAt,
      updatedAt: Date.now(),
    };
    if (action !== "discard") {
      // The lead may have edited or committed in the integration worktree.
      await this.worktrees.refresh(record, `${team.id}: changes made by the lead`);
      team.head = record.head ?? team.head;
    }
    let apply: ApplyResult | undefined;
    let message: string;
    if (action === "apply") {
      apply = await this.worktrees.apply(record);
      message = apply.message;
      if (apply.outcome === "failed") return { team, action, apply, message };
      team.merged = apply.outcome === "conflicts" ? "kept" : "applied";
    } else {
      await this.worktrees.remove(record, action === "keep_branch", action === "keep_branch" ? "kept" : "discarded");
      team.merged = action === "keep_branch" ? "kept" : "discarded";
      message =
        action === "keep_branch"
          ? `Kept branch ${team.branch}; merge it with git, or delete it with: git branch -D ${team.branch}`
          : `Discarded the team's work and branches.`;
    }
    await this.removeMemberWorktrees(team);
    if (team.merged === "discarded" || team.merged === "applied") {
      await git(team.repoRoot, ["branch", "-D", team.branch], { allowFail: true });
    }
    if (team.status === "active") this.setStatus(team, "completed", `work ${team.merged}`);
    clearTimeout(this.deadlineTimers.get(team.id));
    await this.persist(team);
    return { team, action, apply, message };
  }

  /** Resolves when something worth reporting changes in the team, or after the timeout. */
  waitForChange(id: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const listeners = this.listeners.get(id) ?? new Set();
      this.listeners.set(id, listeners);
      const finish = (changed: boolean) => {
        clearTimeout(timer);
        listeners.delete(onChange);
        signal?.removeEventListener("abort", onAbort);
        resolve(changed);
      };
      const onChange = () => finish(true);
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(false), timeoutMs);
      listeners.add(onChange);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Mark these messages to the lead as seen (after a status report showed them). */
  async markSeen(team: TeamRecord, ids: string[]): Promise<void> {
    let changed = false;
    for (const message of team.messages) {
      if (message.to === "lead" && !message.seen && ids.includes(message.id)) {
        message.seen = true;
        changed = true;
      }
    }
    if (changed && this.teams.has(team.id)) await this.persist(team);
  }

  /** Teams whose host died: pause them so the lead can resume. */
  async recoverInterrupted(): Promise<string[]> {
    const recovered: string[] = [];
    for (const team of await this.list()) {
      if (team.status !== "active" || this.teams.has(team.id)) continue;
      if (team.owner.hostPid !== process.pid && hostAlive(team.owner.hostPid)) continue;
      for (const member of team.members) {
        if (member.currentTask) {
          const task = team.tasks.find((t) => t.id === member.currentTask);
          if (task?.status === "in_progress") {
            task.status = "pending";
            task.notes.push({
              at: Date.now(),
              by: "pi-delegate",
              text: "interrupted when pi-delegate stopped; work so far is in the member's worktree",
            });
          }
        }
        member.currentJob = undefined;
        member.currentTask = undefined;
        member.status = "idle";
      }
      team.status = "paused";
      team.statusReason =
        "pi-delegate stopped while the team was working (crash, reboot, or daemon exit); resume it with pi_team_resume";
      team.updatedAt = Date.now();
      await mkdir(join(this.config.teamsDir, team.id), { recursive: true });
      await writeFile(join(this.config.teamsDir, team.id, "team.json"), `${JSON.stringify(team, null, 2)}\n`);
      recovered.push(team.id);
    }
    return recovered;
  }

  // ---------------------------------------------------------------------------
  // Member operations (from the pi extension over the socket)

  async memberOp(
    teamId: string,
    memberName: string,
    token: string,
    op: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    const team = this.teams.get(teamId);
    const member = team?.members.find((m) => m.name === memberName);
    if (!team || !member || member.token !== token) throw new Error("not a member of an active team");
    switch (op) {
      case "board":
        return formatBoard(team, member.name);
      case "add_task": {
        const [task] = await this.addTasks(
          team.id,
          [
            {
              title: String(args.title ?? ""),
              description: typeof args.description === "string" ? args.description : "",
              depends_on: Array.isArray(args.depends_on) ? args.depends_on.map(String) : [],
              assignee: typeof args.assignee === "string" && args.assignee ? args.assignee : undefined,
            },
          ],
          member.name,
        );
        return `Added ${task?.id}: ${task?.title}`;
      }
      case "send": {
        const outcome = await this.message(team.id, member.name, String(args.to ?? "lead"), String(args.message ?? ""));
        return `Sent (${outcome}).`;
      }
      case "note": {
        const task = team.tasks.find((t) => t.id === args.task_id);
        if (!task) throw new Error(`unknown task ${String(args.task_id)}`);
        task.notes.push({ at: Date.now(), by: member.name, text: String(args.note ?? "") });
        task.updatedAt = Date.now();
        await this.persist(team);
        this.changed(team);
        return `Noted on ${task.id}.`;
      }
      default:
        throw new Error(`unknown team operation ${op}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Scheduling

  /**
   * Give idle members their next round, and notice when the team is done or
   * stalled. Runs concurrently with itself (every change calls it): members
   * and tasks are claimed before anything asynchronous happens.
   */
  private async schedule(team: TeamRecord): Promise<void> {
    if (team.status !== "active") return;
    if (Date.now() >= team.settings.deadline) {
      await this.stop(team.id, "reached the time limit", true);
      return;
    }
    if (team.settings.maxCostUsd !== undefined && team.spentUsd >= team.settings.maxCostUsd) {
      await this.stop(team.id, `reached the cost limit ($${team.spentUsd.toFixed(2)})`, false);
      return;
    }
    for (const member of team.members) {
      if (this.isBusy(member) || member.status === "stopped") continue;
      const task = this.pickTask(team, member);
      if (task) await this.startRound(team, member, task);
      else if (member.inbox.length > 0 && member.inbox.some((text) => text.startsWith("[wake]"))) {
        await this.startRound(team, member, undefined);
      }
      if (team.status !== "active") return; // stopped while the round was prepared
    }
    if (team.members.some((m) => this.isBusy(m))) return;
    const open = team.tasks.filter((t) => t.status !== "done" && t.status !== "cancelled");
    if (team.tasks.length > 0 && open.length === 0) {
      this.setStatus(team, "completed", "all tasks are done");
      await this.persist(team);
      this.attention(team, "all tasks are done; review the team branch and pi_team_merge");
    } else if (open.length > 0) {
      const reason = `stalled: ${open.length} open task(s) but nobody can take one (${open
        .slice(0, 5)
        .map(
          (t) =>
            `${t.id} ${t.status}${t.dependsOn.length ? ` after ${t.dependsOn.join(",")}` : ""}${t.assignee ? ` for ${t.assignee}` : ""}`,
        )
        .join("; ")})`;
      if (team.statusReason !== reason) {
        team.statusReason = reason;
        this.addLog(team, reason);
        await this.persist(team);
        this.attention(team, reason);
      }
    }
  }

  private pickTask(team: TeamRecord, member: TeamMember): TeamTask | undefined {
    const done = new Set(team.tasks.filter((t) => t.status === "done").map((t) => t.id));
    const runnable = team.tasks.filter((t) => t.status === "pending" && t.dependsOn.every((dep) => done.has(dep)));
    return (
      runnable.find((t) => t.assignee === member.name) ??
      runnable.find((t) => !t.assignee && t.owner === member.name && t.attempts > 0) ??
      runnable.find((t) => member.profile !== undefined && t.assignee === member.profile) ??
      (member.writable ? runnable.find((t) => !t.assignee) : undefined)
    );
  }

  /** Whether a member has a job, or a round that is being prepared. */
  private isBusy(member: TeamMember): boolean {
    return member.currentJob !== undefined || this.starting.has(member);
  }

  /** Claim the member and the task at once, then prepare and start the round. */
  private startRound(team: TeamRecord, member: TeamMember, task: TeamTask | undefined): Promise<void> {
    const previousOwner = task?.owner;
    member.status = "working";
    member.currentTask = task?.id;
    if (task) {
      task.status = "in_progress";
      task.owner = member.name;
      task.updatedAt = Date.now();
    }
    const round = (async () => {
      let started = false;
      try {
        started = await this.launch(team, member, task);
      } finally {
        this.starting.delete(member);
        if (!started) {
          member.status = team.status === "active" ? "idle" : "stopped";
          member.currentTask = undefined;
          if (task && isWorkingOn(member, task)) {
            task.status = "pending";
            task.owner = previousOwner;
          }
        }
      }
      await this.persist(team);
      this.changed(team);
    })();
    this.starting.set(member, round);
    return round;
  }

  /** Create the job of a claimed round. Returns false when the round is no longer wanted. */
  private async launch(team: TeamRecord, member: TeamMember, task: TeamTask | undefined): Promise<boolean> {
    let conflicts: string[] = [];
    try {
      conflicts = await this.syncMember(team, member, task);
    } catch (error) {
      this.addLog(team, `${member.name}: could not update the worktree: ${String(error)}`);
    }
    const gitDir = await gitPathOf(member.worktree, "--git-dir");
    const common = await gitPathOf(member.worktree, "--git-common-dir");
    // The team may have been stopped, or the task cancelled, while the worktree was prepared.
    if (team.status !== "active" || (task && !isWorkingOn(member, task))) return false;
    const messages = member.inbox;
    member.inbox = [];
    const inbox = messages.map((text) => text.replace(/^\[wake\] /, ""));
    const remainingS = Math.floor((team.settings.deadline - Date.now()) / 1000);
    // Skip models that recently failed as unavailable.
    if (member.models) {
      let index = member.modelIndex ?? 0;
      while (index < member.models.length - 1 && this.manager.isCooling(member.models[index])) index += 1;
      member.modelIndex = index;
      member.model = member.models[index];
    }
    const spec: JobSpec = {
      task: task ? taskPrompt(team, member, task, conflicts, inbox) : messagePrompt(team, member, inbox),
      cwd: join(member.worktree, team.subdir),
      name: `${team.name ?? team.id} · ${member.name}${task ? ` · ${task.id}` : " · messages"}`,
      profile: member.profile,
      model: member.model,
      thinking: member.thinking,
      tools: member.tools,
      systemPrompt: member.systemPrompt,
      timeoutS: Math.max(60, Math.min(team.settings.taskTimeoutS, remainingS)),
      maxCostUsd:
        team.settings.maxCostUsd !== undefined ? Math.max(0.01, team.settings.maxCostUsd - team.spentUsd) : undefined,
      isolation: "none",
      includeUncommitted: false,
      resumeSession:
        team.settings.freshPerTask || !member.sessionFile || !existsSync(member.sessionFile)
          ? undefined
          : member.sessionFile,
      team: {
        teamId: team.id,
        member: member.name,
        taskId: task?.id,
        writeRoots: member.writable ? [member.worktree] : [],
        extraWritable: member.writable
          ? [
              gitDir,
              common && join(common, "objects"),
              common && join(common, "refs", "heads", "pi-team", team.id),
              common && join(common, "logs", "refs", "heads", "pi-team", team.id),
            ].filter((path): path is string => Boolean(path))
          : [],
        socket: this.socketPath,
        token: member.token,
      },
    };
    let job: Job;
    try {
      job = await this.manager.create(spec, team.owner);
    } catch (error) {
      member.inbox.unshift(...messages);
      throw error;
    }
    member.currentJob = job.id;
    member.jobs.push(job.id);
    job.onChange(() => {
      if (job.hasPendingInput)
        this.attention(team, `${member.name} (${job.id}) asks a question; answer with pi_respond`);
    });
    this.addLog(
      team,
      `${member.name} started ${task ? `${task.id} ${oneLine(task.title, 60)}` : "a message round"} (${job.id})`,
    );
    return true;
  }

  /**
   * Bring the member's branch up to date with the integration branch for its
   * next round, on `task` or on messages. Returns files left in conflict.
   */
  private async syncMember(team: TeamRecord, member: TeamMember, task: TeamTask | undefined): Promise<string[]> {
    return this.worktrees.withRepoLock(team.repoRoot, async () => {
      if (!member.writable) {
        await git(member.worktree, ["reset", "--quiet", "--hard", team.head]);
        return [];
      }
      const previous = team.tasks.find((t) => t.id === member.unmerged?.task);
      if (previous && !belongsTo(member, previous)) await this.setAside(team, member);
      // A conflict belongs to the task whose work caused it; it must not hold up another one.
      const otherTask = task !== undefined && member.unmerged !== undefined && member.unmerged.task !== task.id;
      const open = await this.openConflicts(member);
      if (open.length > 0) {
        // Not committed: that would conclude the merge with the conflict markers in the files.
        if (!otherTask) return open;
        await this.setAside(team, member);
      }
      member.conflict = undefined;
      await this.commitMember(team, member, "work in progress");
      let conflicts = await this.mergeTeamBranch(team, member);
      if (conflicts.length > 0 && (otherTask || !task)) {
        await git(member.worktree, ["merge", "--abort"], { allowFail: true });
        member.conflict = undefined;
        if (!task) return []; // a message round is not for resolving conflicts
        await this.setAside(team, member);
        conflicts = await this.mergeTeamBranch(team, member);
      }
      if (task && member.unmerged?.task !== task.id)
        member.unmerged = { task: task.id, base: await gitText(member.worktree, ["rev-parse", "HEAD"]) };
      return conflicts;
    });
  }

  /** Merge the team branch into the member's; conflicts stay in the worktree, for the member to resolve. */
  private async mergeTeamBranch(team: TeamRecord, member: TeamMember): Promise<string[]> {
    const merged = await git(member.worktree, ["merge", "--quiet", "--no-edit", team.branch], { allowFail: true });
    if (merged.code === 0) return [];
    const paths = await unmergedFiles(member.worktree);
    if (paths.length === 0) {
      await git(member.worktree, ["merge", "--abort"], { allowFail: true });
      return [];
    }
    const files = paths.map((path) => ({
      path,
      markers: markerLines(readText(join(member.worktree, path))).length > 0,
    }));
    member.conflict = { ours: await gitText(member.worktree, ["rev-parse", "HEAD"]), theirs: team.head, files };
    return paths;
  }

  /**
   * Files whose merge conflict the member has not resolved: conflict markers
   * are left in a file that was in conflict, even if it was committed that
   * way, or git still lists a conflict that shows no markers (a binary file,
   * or one side deleted it), so only git add or git rm can tell.
   */
  private async openConflicts(member: TeamMember): Promise<string[]> {
    const { conflict } = member;
    const unmerged = new Set(await unmergedFiles(member.worktree));
    const open: string[] = [];
    for (const path of new Set([...(conflict?.files.map((file) => file.path) ?? []), ...unmerged])) {
      let markers = markerLines(readText(join(member.worktree, path)));
      if (markers.length > 0 && conflict) {
        // Lines either side had before are the file's own text.
        for (const side of [conflict.ours, conflict.theirs]) {
          const before = await git(member.worktree, ["show", `${side}:${path}`], { allowFail: true });
          const own = new Set(before.code === 0 ? markerLines(before.stdout) : []);
          markers = markers.filter((line) => !own.has(line));
        }
      }
      const hadMarkers = conflict?.files.some((file) => file.path === path && file.markers) ?? false;
      if (markers.length > 0 || (unmerged.has(path) && !hadMarkers)) open.push(path);
    }
    return open;
  }

  /**
   * Take a task's unmerged work out of the member's worktree, so it does not
   * reach the team branch with the next task. It stays available as a commit
   * named in the task's notes.
   */
  private async setAside(team: TeamRecord, member: TeamMember): Promise<void> {
    if (!member.unmerged) return;
    const { task: taskId, base } = member.unmerged;
    await this.commitMember(team, member, `unfinished work on ${taskId}`);
    const commit = await gitText(member.worktree, ["rev-parse", "HEAD"]);
    const changed = (await git(member.worktree, ["diff", "--quiet", base, commit], { allowFail: true })).code !== 0;
    await git(member.worktree, ["reset", "--quiet", "--hard", base]);
    member.unmerged = undefined;
    member.conflict = undefined;
    if (!changed) return;
    const text = `unfinished changes in ${member.name}'s worktree were set aside as commit ${commit.slice(0, 12)}; they are not in the team branch`;
    team.tasks.find((t) => t.id === taskId)?.notes.push({ at: Date.now(), by: "pi-delegate", text });
    this.addLog(team, `${taskId}: ${text}`);
  }

  private async commitMember(team: TeamRecord, member: TeamMember, message: string): Promise<boolean> {
    await git(member.worktree, ["add", "-A"]);
    // "dir/" ignore patterns do not match symlinked dependency directories; the member may even have committed
    // them. In the team branch they would clash with the integration worktree's own links.
    const links = this.linkedDependencies(team, member.worktree);
    if (links.length > 0)
      await git(member.worktree, ["rm", "-r", "--cached", "--force", "--quiet", "--ignore-unmatch", "--", ...links]);
    const staged = await git(member.worktree, ["diff", "--cached", "--quiet"], { allowFail: true });
    // A merge resolved with the member's own version changes nothing, but still has to be concluded.
    const merging = await git(member.worktree, ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"], { allowFail: true });
    if (staged.code === 0 && merging.code !== 0) return false;
    await git(member.worktree, ["commit", "--quiet", "--no-verify", "-m", `${team.id} ${member.name}: ${message}`]);
    return true;
  }

  /**
   * Merge the member's branch into the integration branch. Returns conflicting
   * files, or [] on success; `unresolved` when the member left them behind.
   */
  private async integrate(
    team: TeamRecord,
    member: TeamMember,
    task: TeamTask,
  ): Promise<{ conflicts: string[]; files: string[]; unresolved?: boolean }> {
    return this.worktrees.withRepoLock(team.repoRoot, async () => {
      const open = await this.openConflicts(member);
      if (open.length > 0) return { conflicts: open, files: [], unresolved: true };
      member.conflict = undefined;
      await this.commitMember(team, member, `${task.id} ${oneLine(task.title, 60)}`);
      const before = team.head;
      const merged = await git(
        team.worktree,
        [
          "merge",
          "--no-ff",
          "--no-edit",
          "-m",
          `${task.id} ${oneLine(task.title, 60)} (${member.name})`,
          member.branch,
        ],
        { allowFail: true },
      );
      if (merged.code !== 0) {
        const unmerged = await unmergedFiles(team.worktree);
        await git(team.worktree, ["merge", "--abort"], { allowFail: true });
        return { conflicts: unmerged.length ? unmerged : ["(merge failed)"], files: [] };
      }
      team.head = await gitText(team.worktree, ["rev-parse", "HEAD"]);
      const files =
        before === team.head
          ? []
          : (await gitText(team.worktree, ["diff", "--name-only", before, team.head])).split("\n").filter(Boolean);
      return { conflicts: [], files };
    });
  }

  private async onJobFinished(job: Job): Promise<void> {
    const s = job.snapshot();
    const info = s.spec.team;
    if (!info) return;
    const team = this.teams.get(info.teamId) ?? (await this.mutable(info.teamId).catch(() => undefined));
    const member = team?.members.find((m) => m.name === info.member);
    if (!team || !member) return;
    try {
      await this.recordRound(team, member, s);
    } finally {
      // Not earlier: the member's worktree was in use until its work was merged.
      member.currentJob = undefined;
      member.currentTask = undefined;
      member.status = team.status === "active" ? "idle" : "stopped";
      await this.persist(team);
      this.changed(team);
    }
    if (team.status === "active") await this.schedule(team);
  }

  /** Take over the outcome of a member's finished job: usage, merged work, and the task's new status. */
  private async recordRound(team: TeamRecord, member: TeamMember, s: JobSnapshot): Promise<void> {
    const info = s.spec.team;
    if (s.sessionFile) member.sessionFile = s.sessionFile;
    member.spentUsd += s.usage.costUsd;
    team.spentUsd += s.usage.costUsd;

    const task = info?.taskId ? team.tasks.find((t) => t.id === info.taskId) : undefined;
    // An unavailable model is not the task's fault: switch the member to its next model and try again.
    if (isProviderFailure(s) && member.models && (member.modelIndex ?? 0) < member.models.length - 1) {
      const from = member.models[member.modelIndex ?? 0];
      member.modelIndex = (member.modelIndex ?? 0) + 1;
      member.model = member.models[member.modelIndex];
      const note = `${from} unavailable (${(s.error ?? "").split("\n")[0]?.slice(0, 160)}); ${member.name} switches to ${member.model}`;
      if (task && isWorkingOn(member, task)) {
        task.status = "pending";
        task.notes.push({ at: Date.now(), by: "pi-delegate", text: note });
      }
      this.addLog(team, note);
      return;
    }
    if (task && isWorkingOn(member, task)) {
      const report = s.report;
      let conflicts: string[] = [];
      let files: string[] = [];
      let unresolved: boolean | undefined;
      if (member.writable && s.state === "succeeded") {
        try {
          ({ conflicts, files, unresolved } = await this.integrate(team, member, task));
          if (conflicts.length === 0) member.unmerged = undefined;
        } catch (error) {
          conflicts = [`(${String(error)})`];
        }
      }
      if (!isWorkingOn(member, task)) {
        // The lead took the task off the board while its work was being merged.
        if (files.length > 0) {
          const text = `${member.name}'s work on it was already merged into the team branch (${files.join(", ")})`;
          task.notes.push({ at: Date.now(), by: "pi-delegate", text });
        }
        this.addLog(team, `${member.name} left ${task.id} (${s.state})`);
        return;
      }
      const failed = s.state !== "succeeded";
      const outcome: TaskStatus = failed
        ? "pending"
        : conflicts.length > 0
          ? "pending"
          : report?.status === "done"
            ? "done"
            : report?.status === "blocked"
              ? "blocked"
              : "pending";
      task.result = {
        status: failed ? "failed" : (report?.status ?? "partial"),
        summary: report?.summary ?? s.error ?? s.stopReason ?? s.lastAssistantText?.slice(0, 500) ?? "",
        jobId: s.id,
        at: Date.now(),
        files,
      };
      if (outcome === "pending") {
        task.attempts += 1;
        const why = failed
          ? `attempt ${task.attempts} ${s.state}${s.stopReason ? ` (${s.stopReason})` : s.error ? ` (${oneLine(s.error, 160)})` : ""}`
          : conflicts.length > 0
            ? unresolved
              ? `unresolved merge conflicts in ${conflicts.join(", ")}; nothing was merged into the team branch`
              : `merging into the team branch conflicted in ${conflicts.join(", ")}; resolve on the next attempt`
            : `attempt ${task.attempts} partial${report?.next_steps?.length ? `; next: ${report.next_steps.join("; ")}` : ""}`;
        task.notes.push({ at: Date.now(), by: "pi-delegate", text: why });
        task.status = task.attempts >= team.settings.maxAttempts ? "blocked" : "pending";
        if (task.status === "blocked") this.attention(team, `${task.id} is blocked after ${task.attempts} attempts`);
      } else {
        task.status = outcome;
        if (outcome === "blocked") {
          const questions = report?.open_questions?.length ? ` Questions: ${report.open_questions.join(" ")}` : "";
          await this.message(
            team.id,
            member.name,
            "lead",
            `${task.id} is blocked: ${report?.summary ?? ""}${questions}`,
          );
        }
      }
      task.updatedAt = Date.now();
      this.addLog(
        team,
        `${member.name} finished ${task.id}: ${task.status}${files.length ? ` (${files.length} files merged)` : ""}`,
      );
    } else {
      this.addLog(team, `${member.name} ${task ? `left ${task.id}` : "finished a message round"} (${s.state})`);
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers

  private addTaskRecords(team: TeamRecord, by: string, inputs: TaskInput[]): TeamTask[] {
    const added: TeamTask[] = [];
    if (team.tasks.length + inputs.length > MAX_TASKS) {
      throw new Error(
        `the team already has ${team.tasks.length} tasks (limit ${MAX_TASKS}); finish or cancel some first`,
      );
    }
    for (const input of inputs) {
      if (!input.title?.trim()) throw new Error("a task needs a title");
      if (input.assignee) this.checkAssignee(team, input.assignee);
      const id = `T${team.tasks.length + 1}`;
      for (const dep of input.depends_on ?? []) {
        if (!team.tasks.some((t) => t.id === dep) && !added.some((t) => t.id === dep))
          throw new Error(`unknown dependency ${dep} for "${input.title}"`);
      }
      const task: TeamTask = {
        id,
        title: input.title.trim(),
        description: input.description?.trim() ?? "",
        status: "pending",
        assignee: input.assignee,
        dependsOn: input.depends_on ?? [],
        createdBy: by,
        attempts: 0,
        notes: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      team.tasks.push(task);
      added.push(task);
      this.addLog(team, `${by} added ${id}: ${oneLine(task.title, 80)}`);
    }
    team.statusReason = team.status === "active" ? undefined : team.statusReason;
    return added;
  }

  private checkAssignee(team: TeamRecord, assignee: string): void {
    if (!team.members.some((m) => m.name === assignee || m.profile === assignee)) {
      throw new Error(`assignee "${assignee}" is neither a member nor a member's profile`);
    }
  }

  private async deliver(
    team: TeamRecord,
    member: TeamMember,
    message: TeamMessage,
    options: { wake?: boolean; interrupt?: boolean },
  ): Promise<string> {
    const text = `Message from ${message.from}: ${message.text}`;
    const job = member.currentJob ? this.manager.get(member.currentJob) : undefined;
    if (job && !job.isTerminal) {
      try {
        await job.steer(text, options.interrupt ?? false);
        return `delivered to ${member.name} now`;
      } catch {
        // falls through to the inbox
      }
    }
    member.inbox.push(options.wake ? `[wake] ${text}` : text);
    // Waking a member of a finished team reopens it for a message round; stopped or paused teams need pi_team_resume.
    if (options.wake && team.status === "completed" && !team.merged)
      this.setStatus(team, "active", `${member.name} was woken by a message`);
    if (options.wake && team.status === "active") {
      await this.schedule(team);
      return `${member.name} was woken to read it`;
    }
    return `queued for ${member.name}'s next task`;
  }

  /** Stop whoever works on a task that was taken off the board. */
  private async abortTaskJob(team: TeamRecord, task: TeamTask, reason: string): Promise<void> {
    const members = team.members.filter((m) => m.currentTask === task.id);
    for (const member of members) {
      // A round being prepared gives up, because the task is no longer in progress.
      await this.starting.get(member)?.catch(() => {});
      if (member.currentTask === task.id && member.currentJob) await this.manager.abort(member.currentJob, reason);
    }
  }

  /** Dependency directories that are symlinks to the repository's own in a team worktree (PI_DELEGATE_WORKTREE_DEPS=link). */
  private linkedDependencies(team: TeamRecord, worktree: string): string[] {
    return ["", team.subdir]
      .flatMap((dir) => this.config.worktreeDepDirs.map((name) => join(dir, name)))
      .filter((path) => {
        try {
          return readlinkSync(join(worktree, path)) === join(team.repoRoot, path);
        } catch {
          return false; // missing, or not a symlink
        }
      });
  }

  private async removeMemberWorktrees(team: TeamRecord): Promise<void> {
    for (const member of team.members) {
      await git(team.repoRoot, ["worktree", "remove", "--force", member.worktree], { allowFail: true });
      if (existsSync(member.worktree)) await rm(member.worktree, { recursive: true, force: true });
      await git(team.repoRoot, ["branch", "-D", member.branch], { allowFail: true });
    }
    await git(team.repoRoot, ["worktree", "prune"], { allowFail: true });
  }

  private armDeadline(team: TeamRecord): void {
    clearTimeout(this.deadlineTimers.get(team.id));
    const delay = team.settings.deadline - Date.now();
    if (delay <= 0) return;
    const timer = setTimeout(
      () => {
        void this.stop(team.id, "reached the time limit", true).catch(() => {});
      },
      Math.min(delay, 2 ** 31 - 1),
    );
    timer.unref();
    this.deadlineTimers.set(team.id, timer);
  }

  private setStatus(team: TeamRecord, status: TeamRecord["status"], reason: string): void {
    team.status = status;
    team.statusReason = reason;
    this.addLog(team, `status ${status}: ${reason}`);
  }

  private addLog(team: TeamRecord, text: string): void {
    team.log.push({ at: Date.now(), text });
    if (team.log.length > LOG_LIMIT) team.log.splice(0, team.log.length - LOG_LIMIT);
    team.updatedAt = Date.now();
    this.log(`team ${team.id}: ${text}`);
  }

  private attention(team: TeamRecord, reason: string): void {
    for (const listener of this.attentionListeners) listener(team, reason);
    this.changed(team);
  }

  private changed(team: TeamRecord): void {
    for (const listener of [...(this.listeners.get(team.id) ?? [])]) listener();
  }

  private persist(team: TeamRecord): Promise<void> {
    const data = `${JSON.stringify(team, null, 2)}\n`;
    const dir = join(this.config.teamsDir, team.id);
    const chain = (this.persistChains.get(team.id) ?? Promise.resolve())
      .then(async () => {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "team.json"), data);
      })
      .catch((error: unknown) => this.log(`team ${team.id}: persist failed: ${String(error)}`));
    this.persistChains.set(team.id, chain);
    return chain;
  }

  private newId(): string {
    for (;;) {
      const id = `team-${randomBytes(4).readUInt32BE(0).toString(36).padStart(6, "0").slice(-6)}`;
      if (!this.teams.has(id) && !existsSync(join(this.config.teamsDir, id))) return id;
    }
  }
}

/** Whether the task is still this member's: not cancelled, nor passed on to another member. */
function isWorkingOn(member: TeamMember, task: TeamTask): boolean {
  return task.status === "in_progress" && task.owner === member.name;
}

/** Lines that open or close a conflict, as git writes them. */
function markerLines(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => /^(<{7,}|>{7,})( |$)/.test(line));
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return ""; // deleted, or not a file
  }
}

/** Whether unfinished work on the task is still this member's: not cancelled, nor given to another member. */
function belongsTo(member: TeamMember, task: TeamTask): boolean {
  const forOthers = task.assignee !== undefined && task.assignee !== member.name && task.assignee !== member.profile;
  return task.status !== "cancelled" && task.owner === member.name && !forOthers;
}

async function gitPathOf(cwd: string, flag: "--git-dir" | "--git-common-dir"): Promise<string | undefined> {
  const result = await git(cwd, ["rev-parse", "--path-format=absolute", flag], { allowFail: true }).catch(
    () => undefined,
  );
  return result?.code === 0 ? result.stdout.trim() : undefined;
}

// ---------------------------------------------------------------------------
// Prompts and the board as members see it

/** Compact task board for prompts and the team_board tool. */
export function formatBoard(team: TeamRecord, viewer?: string): string {
  const lines = [`Team goal: ${team.goal}`, "", "Members:"];
  for (const member of team.members) {
    const doing = member.currentTask ? `working on ${member.currentTask}` : member.status;
    lines.push(
      `- ${member.name}${member.name === viewer ? " (you)" : ""}${member.profile ? ` [${member.profile}]` : ""}: ${doing}`,
    );
  }
  lines.push("", "Tasks:");
  for (const task of team.tasks) {
    const who = task.owner ? ` · ${task.owner}` : task.assignee ? ` · for ${task.assignee}` : "";
    const deps = task.dependsOn.length ? ` · after ${task.dependsOn.join(", ")}` : "";
    lines.push(`- ${task.id} [${task.status}]${who}${deps}: ${task.title}`);
    if (task.result && task.status === "done") lines.push(`  result: ${oneLine(task.result.summary, 200)}`);
  }
  const recent = team.messages
    .filter((m) => viewer === undefined || m.to === viewer || m.to === "all" || m.from === viewer)
    .slice(-8);
  if (recent.length) {
    lines.push("", "Recent messages:");
    for (const message of recent) lines.push(`- ${message.from} → ${message.to}: ${oneLine(message.text, 200)}`);
  }
  return lines.join("\n");
}

function taskPrompt(
  team: TeamRecord,
  member: TeamMember,
  task: TeamTask,
  conflicts: string[],
  inbox: string[],
): string {
  const lines = [`Team goal: ${team.goal}`, "", `Your task ${task.id}: ${task.title}`];
  if (task.description) lines.push("", task.description);
  const deps = task.dependsOn.map((id) => team.tasks.find((t) => t.id === id)).filter((t): t is TeamTask => Boolean(t));
  if (deps.length) {
    lines.push("", "It builds on:");
    for (const dep of deps)
      lines.push(`- ${dep.id} ${dep.title} (${dep.owner ?? "?"}): ${oneLine(dep.result?.summary ?? "", 400)}`);
  }
  if (task.notes.length) {
    lines.push("", "Notes on this task:");
    for (const note of task.notes.slice(-8)) lines.push(`- ${note.by}: ${note.text}`);
  }
  if (conflicts.length) {
    lines.push(
      "",
      `⚠ Your worktree has merge conflicts with the latest team branch in: ${conflicts.join(", ")}. Resolve them first: edit the files until no conflict markers (<<<<<<<, =======, >>>>>>>) are left, then git add and git commit. Then do the task.`,
    );
  }
  if (inbox.length) lines.push("", "Messages for you:", ...inbox.map((text) => `- ${text}`));
  lines.push(
    "",
    member.writable
      ? "Your worktree already contains the team's merged work so far. Your changes are committed and merged into the team branch when you report."
      : "Your worktree shows the team's merged work so far. You cannot change files; report what you find.",
    "",
    "Current board:",
    formatBoard(team, member.name),
    "",
    'When the task is complete, call report_result with status "done". Use "partial" with next_steps if more work on this task remains, "blocked" if you cannot proceed.',
  );
  return lines.join("\n");
}

function messagePrompt(team: TeamRecord, member: TeamMember, inbox: string[]): string {
  return [
    `Team goal: ${team.goal}`,
    "",
    "You have messages:",
    ...inbox.map((text) => `- ${text}`),
    "",
    "Act on them: reply with team_send, add tasks with team_add_task, or leave notes with team_note. Do not start large work outside the task board.",
    "",
    "Current board:",
    formatBoard(team, member.name),
    "",
    'Then call report_result with status "done" and a one-line summary of what you did.',
  ].join("\n");
}
