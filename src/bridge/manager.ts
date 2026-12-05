import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { BridgeConfig } from "./config.ts";
import { type InputAnswer, Job } from "./job.ts";
import { type JobOwner, type JobSnapshot, type JobSpec, type PendingInput, TERMINAL_STATES } from "./types.ts";
import { type ApplyResult, Worktrees } from "./worktree.ts";

const ID_PATTERN = /^pi-[a-z0-9]{6,}$/;

export type MergeAction = "apply" | "discard" | "keep_branch";

export interface FollowUpOptions {
  timeoutS?: number;
  maxTurns?: number;
  maxCostUsd?: number;
}

export interface MergeOutcome {
  record: JobSnapshot;
  action: MergeAction;
  apply?: ApplyResult;
  message: string;
}

function processAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates jobs, enforces the concurrency limit, links follow-ups to their
 * conversation, merges worktree results, and finds old job records on disk.
 */
export class JobManager {
  readonly worktrees: Worktrees;
  private readonly config: BridgeConfig;
  private readonly log: (message: string) => void;
  private readonly owner: JobOwner;
  private readonly jobs = new Map<string, Job>();
  private readonly queue: Job[] = [];
  private readonly running = new Set<Job>();
  private shuttingDown = false;

  constructor(config: BridgeConfig, log: (message: string) => void, owner: JobOwner) {
    this.config = config;
    this.log = log;
    this.owner = owner;
    this.worktrees = new Worktrees(config, log);
  }

  async create(spec: JobSpec): Promise<Job> {
    if (this.shuttingDown) throw new Error("the pi bridge is shutting down");
    const id = this.newId();
    const job = new Job(id, spec, {
      config: this.config,
      worktrees: this.worktrees,
      owner: this.owner,
      log: this.log,
      onSettled: (settled) => this.onSettled(settled),
    });
    this.jobs.set(id, job);
    await job.init();
    this.queue.push(job);
    this.log(`job ${id}: created in ${spec.cwd}${spec.parentId ? ` (follow-up of ${spec.parentId})` : ""}`);
    this.pump();
    return job;
  }

  /** Continue a finished job's pi session with a new message, as a new job in the same conversation. */
  async followUp(parentId: string, message: string, options: FollowUpOptions): Promise<Job> {
    const parent = await this.find(parentId);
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
    };
    // Re-check synchronously: another follow-up may have been created while we awaited.
    const raced = [...this.jobs.values()].find((job) => job.rootId === rootId && !job.isTerminal);
    if (raced) throw new Error(`job ${raced.id} in the same conversation is still running; wait for it first`);
    return this.create(spec);
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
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
        if (!TERMINAL_STATES.has(record.state) && !processAlive(record.owner?.bridgePid)) {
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
    if (!worktree.head) await this.worktrees.commitRun(worktree, record.id, "uncommitted changes");

    if (action === "discard") {
      await this.worktrees.remove(worktree, false, "discarded");
      return { record, action, message: `Discarded the worktree and branch ${worktree.branch}.` };
    }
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
      if (other && !TERMINAL_STATES.has(other.state) && processAlive(other.owner?.bridgePid)) return other.id;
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
