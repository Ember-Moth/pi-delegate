import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { appendProgress, decideNextRound } from "./autopilot.ts";
import type { BridgeConfig } from "./config.ts";
import { type InputAnswer, Job } from "./job.ts";
import { hostAlive } from "./process.ts";
import {
  type AutopilotState,
  type JobOwner,
  type JobSnapshot,
  type JobSpec,
  type PendingInput,
  TERMINAL_STATES,
} from "./types.ts";
import { type ApplyResult, Worktrees } from "./worktree.ts";

const ID_PATTERN = /^pi-[a-z0-9]{6,}$/;

/** Errors that mean "this model cannot be used right now", not "the task went wrong". */
const PROVIDER_FAILURE =
  /usage limit|rate.?limit|quota|insufficient|expired|unauthori[sz]ed|authenticat|forbidden|\b40[13]\b|\b429\b|overloaded|not available|no api key|credential|model not found|subscription|billing/i;
/** How long a model that failed this way is skipped when a job has fallbacks. */
const MODEL_COOLDOWN_MS = 30 * 60 * 1000;

/** Whether a job failed because its model was unavailable, before doing any work. */
export function isProviderFailure(s: JobSnapshot): boolean {
  return s.state === "failed" && s.toolCalls === 0 && PROVIDER_FAILURE.test(s.error ?? "");
}

export type MergeAction = "apply" | "discard" | "keep_branch";

export interface FollowUpOptions {
  timeoutS?: number;
  maxTurns?: number;
  maxCostUsd?: number;
  /** Continue in autopilot from this follow-up. */
  autopilot?: AutopilotState;
}

export interface MergeOutcome {
  record: JobSnapshot;
  action: MergeAction;
  apply?: ApplyResult;
  message: string;
}

/**
 * Creates jobs, enforces the concurrency limit, links follow-ups to their
 * conversation, merges worktree results, and finds old job records on disk.
 */
export class JobManager {
  readonly worktrees: Worktrees;
  /** Called (before waiters wake) for jobs a team started; set by the TeamManager. */
  teamHook: ((job: Job) => Promise<void>) | undefined;
  private readonly config: BridgeConfig;
  private readonly log: (message: string) => void;
  private readonly jobs = new Map<string, Job>();
  private readonly queue: Job[] = [];
  private readonly running = new Set<Job>();
  private readonly finishListeners = new Set<(job: Job) => void>();
  private readonly countListeners = new Set<(live: number) => void>();
  /** Models that recently failed as unavailable, with the time until they are tried again. */
  private readonly cooldown = new Map<string, number>();
  private shuttingDown = false;

  constructor(config: BridgeConfig, log: (message: string) => void) {
    this.config = config;
    this.log = log;
    this.worktrees = new Worktrees(config, log);
  }

  /** Notified after a job finished and its follow-up work (next round, team update) was started. */
  onFinish(listener: (job: Job) => void): () => void {
    this.finishListeners.add(listener);
    return () => this.finishListeners.delete(listener);
  }

  /** Notified whenever the number of live (queued or running) jobs changes. */
  onLiveCount(listener: (live: number) => void): () => void {
    this.countListeners.add(listener);
    return () => this.countListeners.delete(listener);
  }

  get liveCount(): number {
    return [...this.jobs.values()].filter((job) => !job.isTerminal).length;
  }

  async create(requested: JobSpec, owner: JobOwner): Promise<Job> {
    if (this.shuttingDown) throw new Error("pi-delegate is shutting down");
    const spec = this.skipCoolingModels(requested);
    const id = this.newId();
    const job = new Job(id, spec, {
      config: this.config,
      worktrees: this.worktrees,
      owner,
      log: this.log,
      onFinished: (finished) => this.onFinished(finished),
      onSettled: (settled) => this.onSettled(settled),
    });
    this.jobs.set(id, job);
    await job.init();
    this.queue.push(job);
    this.log(`job ${id}: created in ${spec.cwd}${spec.parentId ? ` (follow-up of ${spec.parentId})` : ""}`);
    this.pump();
    this.emitCount();
    return job;
  }

  /** Continue a finished job's pi session with a new message, as a new job in the same conversation. */
  async followUp(parentId: string, message: string, options: FollowUpOptions, owner: JobOwner): Promise<Job> {
    const parent = await this.find(await this.latestId(parentId));
    if (!parent) throw new Error(`unknown job: ${parentId}`);
    if (!TERMINAL_STATES.has(parent.state)) {
      throw new Error(`job ${parentId} is still ${parent.state}; use pi_steer to redirect it or pi_wait for it first`);
    }
    if (!parent.sessionFile || !existsSync(parent.sessionFile)) {
      throw new Error(`job ${parentId} has no pi session to continue`);
    }
    const rootId = parent.spec.rootId ?? parent.id;
    const busy = await this.activeInThread(rootId);
    if (busy) throw new Error(`job ${busy} in the same conversation is still running; wait for it first`);
    const spec: JobSpec = {
      ...parent.spec,
      task: message,
      name: parent.spec.name,
      timeoutS: options.timeoutS ?? parent.spec.timeoutS,
      maxTurns: options.maxTurns ?? parent.spec.maxTurns,
      maxCostUsd: options.maxCostUsd ?? parent.spec.maxCostUsd,
      parentId,
      rootId,
      resumeSession: parent.sessionFile,
      forkSession: undefined,
      // Keep using the model the parent actually ran with.
      model: parent.spec.model ?? parent.model,
      autopilot: options.autopilot,
      team: undefined,
    };
    if (parent.spec.team)
      throw new Error(
        `job ${parentId} belongs to team ${parent.spec.team.teamId}; message the member with pi_team_message`,
      );
    // Re-check synchronously: another follow-up may have been created while we awaited.
    const raced = [...this.jobs.values()].find((job) => job.rootId === rootId && !job.isTerminal);
    if (raced) throw new Error(`job ${raced.id} in the same conversation is still running; wait for it first`);
    return this.create(spec, owner);
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  /** The latest round of an autopilot chain starting at (or passing through) `id`. */
  async latestId(id: string): Promise<string> {
    let current = id;
    for (let i = 0; i < 1000; i++) {
      const record = await this.find(current);
      if (!record?.next) return current;
      current = record.next;
    }
    return current;
  }

  /** Position in the queue (1-based), or undefined when not queued. */
  queuePosition(job: Job): number | undefined {
    const index = this.queue.indexOf(job);
    return index === -1 ? undefined : index + 1;
  }

  /** A live job's snapshot, or the record a previous bridge process left on disk. */
  async find(id: string): Promise<JobSnapshot | undefined> {
    const live = this.jobs.get(id);
    if (live) return live.snapshot();
    if (!ID_PATTERN.test(id)) return undefined;
    return readRecord(join(this.config.jobsDir, id, "job.json"));
  }

  /** Live jobs plus, optionally, recent records from disk. Newest first. */
  async list(includeDisk: boolean, limit: number): Promise<JobSnapshot[]> {
    const byId = new Map<string, JobSnapshot>();
    for (const job of this.jobs.values()) byId.set(job.id, job.snapshot());
    if (includeDisk && existsSync(this.config.jobsDir)) {
      const ids = (await readdir(this.config.jobsDir)).filter((id) => ID_PATTERN.test(id) && !byId.has(id));
      const records = await Promise.all(ids.map((id) => readRecord(join(this.config.jobsDir, id, "job.json"))));
      for (const record of records) {
        if (!record) continue;
        if (!TERMINAL_STATES.has(record.state) && !hostAlive(record.owner?.hostPid)) {
          record.warnings = [...record.warnings, "this job's bridge process ended before the job finished"];
        }
        byId.set(record.id, record);
      }
    }
    return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  async steer(id: string, message: string, interrupt = false): Promise<JobSnapshot> {
    const job = this.jobs.get(id);
    if (!job) throw new Error(await this.notHereMessage(id));
    await job.steer(message, interrupt);
    return job.snapshot();
  }

  respond(id: string, requestId: string | undefined, answer: InputAnswer): { job: Job; input: PendingInput } {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`job ${id} is not running in this session`);
    return { job, input: job.respond(requestId, answer) };
  }

  /** Abort a job (queued or running). */
  async abort(id: string, reason: string): Promise<JobSnapshot | undefined> {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    const index = this.queue.indexOf(job);
    if (index !== -1) this.queue.splice(index, 1);
    await job.requestStop("user", reason);
    return job.snapshot();
  }

  /** Apply, discard, or keep (as a branch) the worktree of a job's conversation. */
  async merge(id: string, action: MergeAction): Promise<MergeOutcome> {
    const record = await this.find(id);
    if (!record) throw new Error(`unknown job: ${id}`);
    const rootId = record.spec.rootId ?? record.id;
    if (record.spec.isolation !== "worktree")
      throw new Error(`job ${id} did not run in a worktree; its changes are already in ${record.spec.cwd}`);
    const busy = await this.activeInThread(rootId);
    if (busy) throw new Error(`job ${busy} is still running in this worktree; wait for it or abort it first`);
    const worktree = await this.worktrees.load(rootId);
    if (!worktree) throw new Error(`the worktree of job ${rootId} was not found`);
    if (worktree.status !== "active") throw new Error(`the worktree of job ${rootId} was already ${worktree.status}`);
    if (action === "discard") {
      await this.worktrees.remove(worktree, false, "discarded");
      return { record, action, message: `Discarded the worktree and branch ${worktree.branch}.` };
    }
    // The lead may have edited or committed in the worktree since the job ended.
    await this.worktrees.refresh(worktree, `pi-delegate ${record.id}: changes made after the job`);
    await this.worktrees.save(worktree);
    if (action === "keep_branch") {
      await this.worktrees.remove(worktree, true, "kept");
      return {
        record,
        action,
        message: `Removed the worktree and kept branch ${worktree.branch}. Merge it with git (base ${worktree.base.slice(0, 10)}), or delete it with: git branch -D ${worktree.branch}`,
      };
    }
    const apply = await this.worktrees.apply(worktree);
    return { record, action, apply, message: apply.message };
  }

  /** Ids of jobs this bridge is running or queueing. */
  liveJobIds(): Set<string> {
    return new Set([...this.jobs.values()].filter((job) => !job.isTerminal).map((job) => job.id));
  }

  /** Stop every job quickly; used when the MCP client disconnects. */
  async shutdown(timeoutMs = 4000): Promise<void> {
    this.shuttingDown = true;
    this.queue.length = 0;
    const live = [...this.jobs.values()].filter((job) => !job.isTerminal);
    for (const job of live) job.kill();
    await Promise.race([
      Promise.all(live.map((job) => job.waitUntilDone(timeoutMs))),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  /** Id of a running (or queued) job in the conversation, here or in another bridge process. */
  private async activeInThread(rootId: string): Promise<string | undefined> {
    for (const job of this.jobs.values()) {
      if (job.rootId === rootId && !job.isTerminal) return job.id;
    }
    const worktree = await this.worktrees.load(rootId);
    if (worktree?.activeJob && !this.jobs.has(worktree.activeJob)) {
      const other = await this.find(worktree.activeJob);
      if (other && !TERMINAL_STATES.has(other.state) && hostAlive(other.owner?.hostPid)) return other.id;
    }
    return undefined;
  }

  private async notHereMessage(id: string): Promise<string> {
    const record = await this.find(id);
    if (!record) return `unknown job: ${id}`;
    if (TERMINAL_STATES.has(record.state))
      return `job ${id} already finished (${record.state}); use pi_follow_up to continue it`;
    return `job ${id} is not running in this session`;
  }

  /**
   * Mark jobs whose host process died (crash, reboot, daemon stop) as aborted,
   * commit what their worktrees hold, and release the worktrees, so they can
   * be continued with pi_follow_up.
   */
  async recoverInterrupted(): Promise<string[]> {
    if (!existsSync(this.config.jobsDir)) return [];
    const recovered: string[] = [];
    for (const id of await readdir(this.config.jobsDir)) {
      if (!ID_PATTERN.test(id) || this.jobs.has(id)) continue;
      const path = join(this.config.jobsDir, id, "job.json");
      const record = await readRecord(path);
      if (!record || TERMINAL_STATES.has(record.state)) continue;
      // Our own pid in a job we do not know: an earlier host had the same pid.
      if (record.owner?.hostPid !== process.pid && hostAlive(record.owner?.hostPid)) continue;
      record.state = "aborted";
      record.stopReason =
        "interrupted: pi-delegate stopped while the job ran (crash, reboot, or daemon exit); continue it with pi_follow_up";
      record.endedAt = Date.now();
      record.pendingInput = [];
      record.activity = undefined;
      const rootId = record.spec.rootId ?? record.id;
      const worktree = record.spec.isolation === "worktree" ? await this.worktrees.load(rootId) : undefined;
      if (worktree?.status === "active" && worktree.activeJob === id) {
        try {
          record.worktree = await this.worktrees.commitRun(worktree, id, "work saved after an interruption");
        } catch (error) {
          record.warnings = [
            ...record.warnings,
            `could not commit the worktree after the interruption: ${String(error)}`,
          ];
        }
        worktree.activeJob = undefined;
        await this.worktrees.save(worktree);
      }
      await writeFile(path, `${JSON.stringify(record, null, 2)}\n`);
      recovered.push(id);
      this.log(`job ${id}: marked interrupted`);
    }
    return recovered;
  }

  /** Whether `model` recently failed as unavailable. */
  isCooling(model: string | undefined): boolean {
    return model !== undefined && (this.cooldown.get(model) ?? 0) > Date.now();
  }

  /** Remember that a model is unavailable for a while. */
  coolDown(model: string | undefined): void {
    if (model) this.cooldown.set(model, Date.now() + MODEL_COOLDOWN_MS);
  }

  /** Start on the first model of the list that is not cooling down. */
  private skipCoolingModels(spec: JobSpec): JobSpec {
    if (!spec.fallbackModels?.length || !this.isCooling(spec.model)) return spec;
    const chain = [spec.model, ...spec.fallbackModels].filter((model): model is string => Boolean(model));
    const index = chain.findIndex((model) => !this.isCooling(model));
    if (index <= 0) return spec;
    this.log(`skipping cooling model(s) ${chain.slice(0, index).join(", ")}; using ${chain[index]}`);
    return { ...spec, model: chain[index], fallbackModels: chain.slice(index + 1) };
  }

  private async onFinished(job: Job): Promise<void> {
    const snapshot = job.snapshot();
    if (!snapshot.spec.team) {
      await appendProgress(this.config, snapshot).catch((error: unknown) => {
        this.log(`job ${job.id}: progress log failed: ${String(error)}`);
      });
    }
    if (isProviderFailure(snapshot)) {
      this.coolDown(snapshot.spec.model ?? snapshot.model);
      if (!snapshot.spec.team && snapshot.spec.fallbackModels?.length) {
        await this.retryWithFallback(job);
        return;
      }
    }
    if (snapshot.spec.autopilot) await this.continueChain(job);
    if (snapshot.spec.team && this.teamHook) await this.teamHook(job);
  }

  /** Run the same job again on the next fallback model (same worktree, same autopilot round). */
  private async retryWithFallback(job: Job): Promise<void> {
    const s = job.snapshot();
    const [model, ...rest] = s.spec.fallbackModels ?? [];
    const error = (s.error ?? "").split("\n")[0]?.slice(0, 200) ?? "";
    try {
      const next = await this.create(
        {
          ...s.spec,
          model,
          fallbackModels: rest,
          parentId: s.id,
          rootId: s.spec.rootId ?? s.id,
          retryOf: { jobId: s.id, model: s.spec.model ?? s.model, error },
        },
        job.owner,
      );
      await job.setChain(next.id, undefined);
      this.log(
        `job ${job.id}: ${s.spec.model ?? "model"} unavailable (${error}); retrying as ${next.id} with ${model}`,
      );
    } catch (failure) {
      await job.setChain(undefined, `could not retry with ${model}: ${String(failure)}`);
    }
  }

  /** Start the next autopilot round, or record why the chain ends. */
  private async continueChain(job: Job): Promise<void> {
    const snapshot = job.snapshot();
    const previous = snapshot.spec.parentId ? await this.find(snapshot.spec.parentId) : undefined;
    const decision = await decideNextRound(this.config, snapshot, previous?.spec.autopilot ? previous : undefined);
    if (!decision) return;
    if ("end" in decision || this.shuttingDown) {
      const reason = "end" in decision ? decision.end : "pi-delegate is shutting down";
      await job.setChain(undefined, reason);
      this.log(`job ${job.id}: autopilot chain ended (${reason})`);
      return;
    }
    try {
      const next = await this.create(decision.next, job.owner);
      await job.setChain(next.id, undefined);
      this.log(`job ${job.id}: autopilot round ${decision.next.autopilot?.round} is ${next.id}`);
    } catch (error) {
      await job.setChain(undefined, `could not start the next round: ${String(error)}`);
    }
  }

  private emitCount(): void {
    const live = this.liveCount;
    for (const listener of this.countListeners) listener(live);
  }

  private pump(): void {
    while (!this.shuttingDown && this.running.size < this.config.maxConcurrent && this.queue.length > 0) {
      const job = this.queue.shift();
      if (!job || job.isTerminal) continue;
      this.running.add(job);
      void job.start();
    }
  }

  private onSettled(job: Job): void {
    const index = this.queue.indexOf(job);
    if (index !== -1) this.queue.splice(index, 1); // aborted while queued
    this.running.delete(job);
    this.pump();
    for (const listener of this.finishListeners) listener(job);
    this.emitCount();
  }

  private newId(): string {
    for (;;) {
      const id = `pi-${randomBytes(4).readUInt32BE(0).toString(36).padStart(6, "0").slice(-6)}`;
      if (!this.jobs.has(id) && !existsSync(join(this.config.jobsDir, id))) return id;
    }
  }
}

async function readRecord(path: string): Promise<JobSnapshot | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as JobSnapshot;
  } catch {
    return undefined;
  }
}
