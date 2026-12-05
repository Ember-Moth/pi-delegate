import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { progressPath } from "./autopilot.ts";
import { type BridgeConfig, POLICY_PREFIX, REPORT_TOOL, scrubEnvironment } from "./config.ts";
import { git } from "./git.ts";
import { budgetSteer, buildSystemAppend, leadSteer, type PromptContext } from "./prompt.ts";
import { type ExitInfo, PiRpcProcess, type RpcRecord } from "./rpc.ts";
import {
  type ActivityItem,
  canWrite,
  type JobOwner,
  type JobSnapshot,
  type JobSpec,
  type JobState,
  type PendingInput,
  type Report,
  TERMINAL_STATES,
  type Usage,
  type WorktreeRecord,
} from "./types.ts";
import { repoRootOf, type Worktrees } from "./worktree.ts";

const RECENT_LIMIT = 30;
/** Turns pi may take after the budget steer before it is aborted. */
const BUDGET_GRACE_TURNS = 3;
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
/** Tools registered by the pi extension for team members (always allowed in team jobs). */
export const TEAM_TOOLS = ["team_board", "team_add_task", "team_send", "team_note"];

type StopKind = "user" | "timeout" | "budget";

/** What waitForAttention resolved with. */
export type Attention = "done" | "input" | "timeout";

/** Answer to a pending pi dialog. */
export type InputAnswer = { cancel: true } | { confirmed: boolean } | { value: string };

export interface JobDeps {
  config: BridgeConfig;
  worktrees: Worktrees;
  owner: JobOwner;
  log: (message: string) => void;
  /**
   * Called once when the job's outcome is final, before waiters are woken, so
   * follow-up work (an autopilot round, a team update) is visible to them.
   */
  onFinished: (job: Job) => Promise<void>;
  /** Called once after the job reached a terminal state and waiters were woken. */
  onSettled: (job: Job) => void;
}

interface RunningTool {
  name: string;
  summary: string;
  args: unknown;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function summarizeArgs(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  for (const key of ["command", "path", "pattern", "query", "url", "status"]) {
    const value = record[key];
    if (typeof value === "string" && value) return oneLine(value, 120);
  }
  return oneLine(JSON.stringify(record), 120);
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string",
    )
    .map((block) => block.text)
    .join("\n")
    .trim();
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function asReport(value: unknown): Report | undefined {
  if (!value || typeof value !== "object") return undefined;
  const report = value as Partial<Report>;
  if (typeof report.status !== "string" || typeof report.summary !== "string") return undefined;
  return report as Report;
}

/**
 * One delegated pi run: prepares the worktree, spawns pi in RPC mode, sends
 * the task, tracks progress from the event stream, forwards dialogs to the
 * lead, enforces timeout and budget, and records the outcome under jobs/<id>/.
 */
export class Job {
  readonly id: string;
  readonly spec: JobSpec;
  readonly createdAt = Date.now();
  readonly paths: JobSnapshot["paths"];
  private readonly deps: JobDeps;

  private state: JobState = "queued";
  private proc: PiRpcProcess | undefined;
  private startedAt: number | undefined;
  private endedAt: number | undefined;
  private model: string | undefined;
  private sessionId: string | undefined;
  private sessionFile: string | undefined;
  private turns = 0;
  private toolCalls = 0;
  private policyBlocks = 0;
  private activity: string | undefined;
  private readonly recent: ActivityItem[] = [];
  private readonly warnings: string[] = [];
  private readonly filesWritten = new Set<string>();
  private readonly pending = new Map<string, { input: PendingInput; timer: NodeJS.Timeout }>();
  private usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
  private report: Report | undefined;
  private lastAssistantText: string | undefined;
  private lastStop: { reason: string; error?: string } | undefined;
  private fatalError: string | undefined;
  private error: string | undefined;
  private stderrTail: string | undefined;
  private worktree: WorktreeRecord | undefined;
  private next: string | undefined;
  private chainEnd: string | undefined;
  private checkpointTimer: NodeJS.Timeout | undefined;
  private stopRequest: { kind: StopKind; reason: string } | undefined;
  private budgetSteeredAtTurn: number | undefined;
  private costUnknownWarned = false;
  /** Set while an interrupting steer aborts the current run; its aborted settle is not the end of the job. */
  private interrupting = false;
  private readonly runningTools = new Map<string, RunningTool>();
  private readonly listeners = new Set<() => void>();
  private timeoutTimer: NodeJS.Timeout | undefined;
  private finishing: Promise<void> | undefined;
  /** Terminal and its follow-up work (next autopilot round, team update) is in place. */
  private settledFlag = false;
  private events: WriteStream | undefined;
  private stderr: WriteStream | undefined;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(id: string, spec: JobSpec, deps: JobDeps) {
    this.id = id;
    this.spec = { ...spec, rootId: spec.rootId ?? id };
    this.deps = deps;
    const dir = join(deps.config.jobsDir, id);
    this.paths = {
      dir,
      events: join(dir, "events.jsonl"),
      stderr: join(dir, "stderr.log"),
      record: join(dir, "job.json"),
    };
  }

  get rootId(): string {
    return this.spec.rootId ?? this.id;
  }

  get isTerminal(): boolean {
    return TERMINAL_STATES.has(this.state);
  }

  /**
   * Finished for waiters: terminal, and any next autopilot round is linked.
   * (A job turns terminal a moment before onFinished links the next round.)
   */
  get isSettled(): boolean {
    return this.settledFlag;
  }

  get currentState(): JobState {
    return this.state;
  }

  get hasPendingInput(): boolean {
    return this.pending.size > 0;
  }

  /** Subscribe to any visible change (state, activity, progress, dialogs). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Resolves when the job finishes, a dialog needs an answer, the timeout passes, or `signal` aborts. */
  waitForAttention(timeoutMs: number, signal?: AbortSignal): Promise<Attention> {
    const check = (): Attention | undefined => (this.settledFlag ? "done" : this.hasPendingInput ? "input" : undefined);
    const now = check();
    if (now) return Promise.resolve(now);
    return new Promise((resolvePromise) => {
      const finish = (value: Attention) => {
        clearTimeout(timer);
        off();
        signal?.removeEventListener("abort", onAbort);
        resolvePromise(value);
      };
      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      const off = this.onChange(() => {
        const value = check();
        if (value) finish(value);
      });
      const onAbort = () => finish("timeout");
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Resolves true once terminal, false on timeout. */
  async waitUntilDone(timeoutMs: number): Promise<boolean> {
    if (this.settledFlag) return true;
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        off();
        resolvePromise(false);
      }, timeoutMs);
      const off = this.onChange(() => {
        if (!this.settledFlag) return;
        clearTimeout(timer);
        off();
        resolvePromise(true);
      });
    });
  }

  snapshot(): JobSnapshot {
    return {
      id: this.id,
      spec: this.spec,
      state: this.state,
      stopReason: this.stopRequest?.reason,
      error: this.error,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      pid: this.isTerminal ? undefined : this.proc?.pid,
      owner: this.deps.owner,
      model: this.model,
      sessionId: this.sessionId,
      sessionFile: this.sessionFile,
      turns: this.turns,
      toolCalls: this.toolCalls,
      activity: this.activity,
      recent: [...this.recent],
      warnings: [...this.warnings],
      filesWritten: [...this.filesWritten],
      policyBlocks: this.policyBlocks,
      pendingInput: [...this.pending.values()].map((entry) => entry.input),
      usage: { ...this.usage },
      report: this.report,
      lastAssistantText: this.lastAssistantText,
      stderrTail: this.stderrTail,
      worktree: this.worktree ? { ...this.worktree } : undefined,
      next: this.next,
      chainEnd: this.chainEnd,
      paths: this.paths,
    };
  }

  /** Record the next autopilot round, or why the chain ended. */
  async setChain(next: string | undefined, chainEnd: string | undefined): Promise<void> {
    this.next = next;
    this.chainEnd = chainEnd;
    await this.persist();
  }

  get owner(): JobOwner {
    return this.deps.owner;
  }

  /** Write the initial record while the job waits in the queue. */
  async init(): Promise<void> {
    await mkdir(this.paths.dir, { recursive: true });
    await this.persist();
  }

  async start(): Promise<void> {
    if (this.state !== "queued") return;
    const { config } = this.deps;
    this.state = "starting";
    this.startedAt = Date.now();
    this.activity = this.spec.isolation === "worktree" ? "preparing worktree" : "starting pi";
    this.notify();

    try {
      await mkdir(this.paths.dir, { recursive: true });
      await mkdir(config.sessionsDir, { recursive: true });
      this.events = createWriteStream(this.paths.events, { flags: "a" });
      this.stderr = createWriteStream(this.paths.stderr, { flags: "a" });
      this.timeoutTimer = setTimeout(() => {
        void this.requestStop("timeout", `timed out after ${this.spec.timeoutS}s`);
      }, this.spec.timeoutS * 1000);

      const { cwd, writeRoots, extraWritable } = await this.prepareWorkspace();
      if (this.stopRequest || this.finishing) {
        await this.finish();
        await this.releaseWorktree();
        return;
      }
      const writable = canWrite(this.spec.tools);
      const context: PromptContext = {
        canWrite: writable,
        bash: this.spec.tools.includes("bash") ? (writable ? "full" : "read-only") : "none",
        worktree: this.worktree
          ? { branch: this.worktree.branch }
          : this.spec.team && writable
            ? { branch: `the team's member branch` }
            : undefined,
        progressPath: this.spec.team ? undefined : progressPath(config, this.rootId),
      };
      const systemFile = join(this.paths.dir, "system.md");
      await writeFile(systemFile, buildSystemAppend(this.spec, context));

      const proc = new PiRpcProcess({
        bin: config.piBin,
        args: this.buildArgs(systemFile),
        cwd,
        env: this.buildEnv(writeRoots, extraWritable, writable),
        onRecord: (record) => this.handleRecord(record),
        onStderr: (chunk) => this.stderr?.write(chunk),
        onExit: (info) => this.handleExit(info),
      });
      this.proc = proc;
      this.activity = "starting pi";
      proc.start();
      void this.persist();
      this.startCheckpoints();

      const state = await proc.request<Record<string, unknown>>({ type: "get_state" }, config.startupTimeoutMs);
      this.applyState(state);
      if (this.stopRequest || this.finishing) {
        await this.finish();
        return;
      }

      this.state = "running";
      this.activity = "sending task";
      this.notify();
      void this.persist();

      const accepted = await proc.request<{ disposition?: string }>(
        { type: "prompt", message: this.spec.task },
        60_000,
      );
      if (accepted?.disposition === "handled") {
        this.warn("pi handled the task as a command without starting a run");
        await this.finish();
      }
    } catch (error) {
      if (!this.finishing) {
        this.fatalError = error instanceof Error ? error.message : String(error);
        await this.finish();
      }
    }
  }

  /**
   * Send a message from the lead. Normally pi reads it after its current turn;
   * with `interrupt`, the current run (including a running command) is aborted
   * and the message starts a new run in the same session right away.
   */
  async steer(message: string, interrupt = false): Promise<void> {
    if (this.state !== "running" || !this.proc || this.finishing || this.stopRequest) {
      throw new Error(`job ${this.id} is ${this.state}; only running jobs can be steered`);
    }
    if (!interrupt) {
      await this.proc.request({ type: "steer", message: leadSteer(message) });
      this.pushRecent({ kind: "notice", text: `lead: ${oneLine(message, 160)}` });
      return;
    }
    if (this.interrupting) throw new Error(`job ${this.id} is already being interrupted`);
    this.interrupting = true;
    this.pushRecent({ kind: "notice", text: `lead interrupted: ${oneLine(message, 160)}` });
    try {
      this.cancelPending("the lead interrupted the job");
      await this.proc.request({ type: "abort" }, 20_000);
      if (this.finishing || this.stopRequest) throw new Error(`job ${this.id} ended while being interrupted`);
      await this.proc.request({ type: "prompt", message: leadSteer(message) }, 60_000);
    } finally {
      this.interrupting = false;
    }
  }

  /** Answer a pending dialog. */
  respond(requestId: string | undefined, answer: InputAnswer): PendingInput {
    const entry = requestId
      ? this.pending.get(requestId)
      : this.pending.size === 1
        ? [...this.pending.values()][0]
        : undefined;
    if (!entry) {
      if (this.pending.size === 0) throw new Error(`job ${this.id} has no pending question`);
      throw new Error(
        requestId
          ? `job ${this.id} has no pending question ${requestId}`
          : `job ${this.id} has ${this.pending.size} pending questions; pass request_id`,
      );
    }
    const { input } = entry;
    let response: Record<string, unknown>;
    if ("cancel" in answer) response = { cancelled: true };
    else if ("confirmed" in answer) {
      if (input.method !== "confirm") throw new Error(`${input.id} is a ${input.method} question; answer with value`);
      response = { confirmed: answer.confirmed };
    } else {
      if (input.method === "confirm") throw new Error(`${input.id} is a yes/no question; answer with confirmed`);
      if (input.method === "select" && input.options && !input.options.includes(answer.value)) {
        throw new Error(`value must be one of: ${input.options.join(", ")}`);
      }
      response = { value: answer.value };
    }
    if (!this.proc?.write({ type: "extension_ui_response", id: input.id, ...response })) {
      throw new Error(`job ${this.id} is no longer running`);
    }
    clearTimeout(entry.timer);
    this.pending.delete(input.id);
    const shown =
      "cancel" in answer ? "cancelled" : "confirmed" in answer ? (answer.confirmed ? "yes" : "no") : answer.value;
    this.pushRecent({ kind: "notice", text: `lead answered "${oneLine(input.title, 80)}": ${oneLine(shown, 80)}` });
    void this.persist();
    return input;
  }

  /**
   * Stop the job early. Running pi gets an RPC abort so it can settle and the
   * partial state is kept; a queued job ends without starting.
   */
  async requestStop(kind: StopKind, reason: string): Promise<void> {
    if (this.isTerminal || this.stopRequest) return this.finishing;
    this.stopRequest = { kind, reason };
    this.deps.log(`job ${this.id}: stop requested (${reason})`);
    this.activity = "stopping";
    this.cancelPending("the job is stopping");
    this.notify();
    if (this.state === "running" && this.proc && !this.proc.exited) {
      try {
        await this.proc.request({ type: "abort" }, 20_000);
      } catch (error) {
        this.warn(`abort did not complete cleanly: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await this.finish();
  }

  /** Bridge shutdown: end the process without collecting anything. */
  kill(): void {
    if (this.isTerminal) return;
    this.stopRequest ??= { kind: "user", reason: "pi-delegate shut down" };
    this.proc?.kill();
    if (!this.proc) void this.finish();
  }

  private async prepareWorkspace(): Promise<{ cwd: string; writeRoots: string[]; extraWritable: string[] }> {
    if (this.spec.team) {
      // The team prepared the member's worktree; it is the member's only writable place.
      const { writeRoots, extraWritable } = this.spec.team;
      return { cwd: this.spec.cwd, writeRoots: [...writeRoots, tmpdir()], extraWritable };
    }
    if (this.spec.isolation !== "worktree") {
      // In place, git commands in a subdirectory still need the repository's .git.
      const repo = canWrite(this.spec.tools) ? await repoRootOf(this.spec.cwd) : undefined;
      const common = repo ? await gitPath(repo, "--git-common-dir") : undefined;
      return { cwd: this.spec.cwd, writeRoots: [this.spec.cwd, tmpdir()], extraWritable: common ? [common] : [] };
    }
    const { worktrees } = this.deps;
    let record: WorktreeRecord | undefined;
    if (this.spec.parentId) {
      record = await worktrees.load(this.rootId);
      if (!record) throw new Error(`the worktree of job ${this.rootId} was not found`);
      if (record.status !== "active") {
        throw new Error(`the worktree of job ${this.rootId} was already ${record.status}; start a new job instead`);
      }
    } else {
      record = await worktrees.create(this.rootId, this.spec.cwd, this.spec.includeUncommitted);
      for (const skipped of record.snapshot.skipped) this.warn(`not copied into the worktree: ${skipped}`);
      for (const failed of record.deps.failed) {
        this.warn(`could not clone ${failed} into the worktree (copy-on-write unsupported here); pi has to install it`);
      }
    }
    record.activeJob = this.id;
    await worktrees.save(record);
    this.worktree = record;
    // git in the worktree writes its index and HEAD in <common>/worktrees/<name>, and objects and the
    // branch ref in the shared repository; allow exactly those so the sandbox does not break git.
    const gitDir = await gitPath(record.path, "--git-dir");
    const common = await gitPath(record.path, "--git-common-dir");
    const extraWritable = [
      gitDir,
      common && join(common, "objects"),
      common && join(common, "refs", "heads", "pi-delegate"),
      common && join(common, "logs", "refs", "heads", "pi-delegate"),
    ].filter((path): path is string => Boolean(path));
    return { cwd: join(record.path, record.subdir), writeRoots: [record.path, tmpdir()], extraWritable };
  }

  /** Clear this job's claim on the worktree when it stopped while the worktree was being prepared. */
  private async releaseWorktree(): Promise<void> {
    if (this.worktree?.activeJob !== this.id) return;
    this.worktree.activeJob = undefined;
    await this.deps.worktrees.save(this.worktree).catch(() => {});
    void this.persist();
  }

  private buildArgs(systemFile: string): string[] {
    const { config } = this.deps;
    const tools = [...new Set([...this.spec.tools, REPORT_TOOL, ...(this.spec.team ? TEAM_TOOLS : [])])];
    const label = this.spec.name ? `delegate ${this.id}: ${this.spec.name}` : `delegate ${this.id}`;
    const args = ["--session-dir", config.sessionsDir];
    if (this.spec.resumeSession) args.push("--session", this.spec.resumeSession);
    else if (this.spec.forkSession) args.push("--fork", this.spec.forkSession);
    if (!this.spec.resumeSession) args.push("--name", label);
    // Your own extensions stay out unless configured: they would run hooks the policy cannot see.
    if (config.piExtensions !== "all") args.push("--no-extensions");
    args.push("-e", config.extensionPath);
    for (const extension of [...config.piExtensionList, ...(this.spec.extensions ?? [])]) args.push("-e", extension);
    args.push("--tools", tools.join(","), "--append-system-prompt", systemFile);
    if (this.spec.model) args.push("--model", this.spec.model);
    if (this.spec.thinking) args.push("--thinking", this.spec.thinking);
    return args;
  }

  private buildEnv(writeRoots: string[], extraWritable: string[], writable: boolean): NodeJS.ProcessEnv {
    const { config } = this.deps;
    const env = scrubEnvironment(process.env, config.scrubEnv);
    // pi's launcher runs `node` from PATH. Keep the caller's PATH first and
    // add this Node.js as a fallback for minimal MCP environments.
    env.PATH = [env.PATH, dirname(process.execPath)].filter(Boolean).join(delimiter);
    env.PI_DELEGATE = "1";
    env.PI_DELEGATE_JOB_ID = this.id;
    if (this.spec.team) {
      env.PI_DELEGATE_TEAM_ID = this.spec.team.teamId;
      env.PI_DELEGATE_MEMBER = this.spec.team.member;
      env.PI_DELEGATE_MEMBER_TOKEN = this.spec.team.token;
      env.PI_DELEGATE_SOCKET = this.spec.team.socket;
    }
    env.PI_DELEGATE_POLICY = JSON.stringify({
      writeRoots,
      bash: writable ? "full" : "read-only",
      isolated: this.spec.isolation === "worktree" || this.spec.team !== undefined,
      protectSecrets: config.protectSecrets,
      askTimeoutMs: config.uiTimeoutMs,
      sandbox: config.sandbox,
      extraWritable,
      denyRead: [config.tokenPath],
    });
    return env;
  }

  private applyState(state: Record<string, unknown> | undefined): void {
    if (!state) return;
    if (typeof state.sessionId === "string") this.sessionId = state.sessionId;
    if (typeof state.sessionFile === "string") this.sessionFile = state.sessionFile;
    const model = state.model as { provider?: string; id?: string } | undefined;
    if (model?.provider && model.id) this.model = `${model.provider}/${model.id}`;
  }

  private handleRecord(record: RpcRecord): void {
    // Streaming deltas and tool updates (bash updates repeat the whole output
    // so far) would make the log grow quadratically; final records suffice.
    if (record.type !== "message_update" && record.type !== "tool_execution_update") {
      this.events?.write(`${JSON.stringify({ _t: Date.now(), ...record })}\n`);
    }
    switch (record.type) {
      case "agent_start":
        this.setActivity("thinking");
        break;
      case "message_update":
        this.onMessageUpdate(record.assistantMessageEvent as Record<string, unknown> | undefined);
        break;
      case "message_end":
        this.onMessageEnd(record.message as Record<string, unknown> | undefined);
        break;
      case "tool_execution_start":
        this.onToolStart(record);
        break;
      case "tool_execution_end":
        this.onToolEnd(record);
        break;
      case "turn_end":
        this.turns += 1;
        this.notify();
        this.checkBudget();
        break;
      case "auto_retry_start":
        this.setActivity(
          `retrying (${num(record.attempt)}/${num(record.maxAttempts)}) after: ${oneLine(String(record.errorMessage ?? ""), 160)}`,
        );
        break;
      case "auto_retry_end":
        if (record.success === false) this.warn(`retries exhausted: ${oneLine(String(record.finalError ?? ""), 300)}`);
        break;
      case "compaction_start":
        this.setActivity(`compacting context (${String(record.reason ?? "")})`);
        break;
      case "compaction_end":
        this.pushRecent({ kind: "notice", text: record.result ? "context compacted" : "context compaction failed" });
        break;
      case "extension_error":
        this.warn(`pi extension error in ${String(record.event)}: ${oneLine(String(record.error ?? ""), 300)}`);
        break;
      case "extension_ui_request":
        this.onUiRequest(record);
        break;
      case "agent_settled":
        // The run an interrupting steer aborted; the job continues with the lead's message.
        if (this.interrupting && record.aborted === true) break;
        void this.finish();
        break;
      default:
        break;
    }
  }

  private onMessageUpdate(event: Record<string, unknown> | undefined): void {
    const type = typeof event?.type === "string" ? event.type : "";
    if (type.startsWith("thinking")) this.setActivity("thinking");
    else if (type.startsWith("text")) this.setActivity("writing");
    else if (type === "toolcall_start") this.setActivity(`preparing ${String(event?.toolName ?? "tool")} call`);
  }

  private onMessageEnd(message: Record<string, unknown> | undefined): void {
    if (message?.role !== "assistant") return;
    const usage = message.usage as Record<string, unknown> | undefined;
    if (usage) {
      const cost = usage.cost as Record<string, unknown> | undefined;
      if (
        this.spec.maxCostUsd !== undefined &&
        !this.costUnknownWarned &&
        num(usage.input) + num(usage.output) > 0 &&
        num(cost?.total) === 0
      ) {
        this.costUnknownWarned = true;
        this.warn(
          "this model reports no cost (subscription, OAuth, or unpriced), so max_cost_usd cannot be enforced; use max_turns or timeout_s",
        );
      }
      this.usage.input += num(usage.input);
      this.usage.output += num(usage.output);
      this.usage.cacheRead += num(usage.cacheRead);
      this.usage.cacheWrite += num(usage.cacheWrite);
      this.usage.costUsd += num(cost?.total);
    }
    if (typeof message.provider === "string" && typeof message.model === "string") {
      this.model = `${message.provider}/${message.model}`;
    }
    const text = textOf(message.content);
    if (text) this.lastAssistantText = text;
    const stopReason = String(message.stopReason ?? "");
    this.lastStop = {
      reason: stopReason,
      error: typeof message.errorMessage === "string" ? message.errorMessage : undefined,
    };
    if (stopReason === "length") this.warn("a model response hit the output token limit");
    this.checkBudget();
  }

  private onToolStart(record: RpcRecord): void {
    const id = String(record.toolCallId ?? "");
    const name = String(record.toolName ?? "tool");
    const summary = summarizeArgs(record.args);
    this.runningTools.set(id, { name, summary, args: record.args });
    this.toolCalls += 1;
    this.setActivity(summary ? `${name}: ${summary}` : name);
  }

  private onToolEnd(record: RpcRecord): void {
    const id = String(record.toolCallId ?? "");
    const name = String(record.toolName ?? "tool");
    const running = this.runningTools.get(id);
    this.runningTools.delete(id);
    const ok = record.isError !== true;
    const durationMs = typeof record.durationMs === "number" ? record.durationMs : undefined;
    const result = record.result as { details?: unknown; content?: unknown } | undefined;

    if (name === REPORT_TOOL && ok) {
      this.report = asReport(result?.details) ?? asReport(running?.args) ?? this.report;
    }
    if (WRITE_TOOLS.has(name) && ok) {
      const path = (running?.args as { path?: unknown } | undefined)?.path;
      const base = this.worktree ? join(this.worktree.path, this.worktree.subdir) : this.spec.cwd;
      if (typeof path === "string" && path) this.filesWritten.add(resolve(base, path.replace(/^@/, "")));
    }
    const summary = running?.summary ?? "";
    const label = summary ? `${name}: ${summary}` : name;
    // A blocked call's result starts with the prefix; other errors may merely quote it.
    const message = ok ? "" : textOf(result?.content).trimStart();
    if (message.startsWith(POLICY_PREFIX)) {
      this.policyBlocks += 1;
      this.warn(`policy blocked ${label} — ${oneLine(message.slice(POLICY_PREFIX.length), 240)}`);
    } else {
      this.pushRecent({ kind: "tool", text: label, ok, durationMs });
    }
    const next = [...this.runningTools.values()].at(-1);
    this.setActivity(next ? `${next.name}: ${next.summary}` : "thinking");
  }

  private onUiRequest(record: RpcRecord): void {
    const method = String(record.method ?? "");
    const title = String(record.title ?? "");
    if (DIALOG_METHODS.has(method)) {
      const id = String(record.id ?? "");
      if (this.deps.config.uiMode === "cancel" || this.stopRequest) {
        this.proc?.write({ type: "extension_ui_response", id, cancelled: true });
        this.warn(`auto-cancelled a ${method} dialog from a pi extension${title ? `: ${oneLine(title, 160)}` : ""}`);
        return;
      }
      // pi resolves dialogs with their own timeout by itself; otherwise give up after uiTimeoutMs.
      const timeoutMs = typeof record.timeout === "number" ? record.timeout : this.deps.config.uiTimeoutMs;
      const input: PendingInput = {
        id,
        method: method as PendingInput["method"],
        title,
        message: typeof record.message === "string" ? record.message : undefined,
        options: Array.isArray(record.options) ? record.options.map(String) : undefined,
        placeholder: typeof record.placeholder === "string" ? record.placeholder : undefined,
        at: Date.now(),
        expiresAt: Date.now() + timeoutMs,
      };
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.proc?.write({ type: "extension_ui_response", id, cancelled: true });
        this.warn(`nobody answered "${oneLine(title, 120)}" within ${Math.round(timeoutMs / 1000)}s; it was cancelled`);
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { input, timer });
      this.setActivity(`waiting for the lead: ${oneLine(title, 120)}`);
      this.pushRecent({ kind: "notice", text: `pi asks (${method}): ${oneLine(title, 160)}` });
      void this.persist();
    } else if (method === "notify") {
      const message = oneLine(String(record.message ?? ""), 300);
      if (!message) return;
      if (record.notifyType === "warning" || record.notifyType === "error") this.warn(`pi: ${message}`);
      else this.pushRecent({ kind: "notice", text: `pi: ${message}` });
    }
  }

  private cancelPending(reason: string): void {
    for (const { input, timer } of this.pending.values()) {
      clearTimeout(timer);
      this.proc?.write({ type: "extension_ui_response", id: input.id, cancelled: true });
      this.pushRecent({ kind: "notice", text: `cancelled "${oneLine(input.title, 80)}": ${reason}` });
    }
    this.pending.clear();
  }

  private checkBudget(): void {
    if (this.state !== "running" || this.stopRequest || this.finishing) return;
    const { maxTurns, maxCostUsd } = this.spec;
    let over: string | undefined;
    if (maxTurns !== undefined && this.turns >= maxTurns) over = `${this.turns}/${maxTurns} turns`;
    else if (maxCostUsd !== undefined && this.usage.costUsd >= maxCostUsd) {
      over = `$${this.usage.costUsd.toFixed(2)} of $${maxCostUsd.toFixed(2)}`;
    }
    if (!over) return;
    if (this.budgetSteeredAtTurn === undefined) {
      this.budgetSteeredAtTurn = this.turns;
      this.warn(`budget reached (${over}); asked pi to wrap up`);
      this.proc?.request({ type: "steer", message: budgetSteer(over) }).catch((error: unknown) => {
        this.deps.log(`job ${this.id}: steer failed: ${String(error)}`);
      });
    } else if (this.turns >= this.budgetSteeredAtTurn + BUDGET_GRACE_TURNS) {
      void this.requestStop("budget", `budget exceeded (${over}) and pi did not wrap up`);
    }
  }

  private handleExit(info: ExitInfo): void {
    if (this.finishing) return;
    const tail = this.proc?.stderrTail(1500);
    this.fatalError = info.spawnError
      ? `could not start pi (${this.deps.config.piBin}): ${info.spawnError}`
      : `pi exited unexpectedly (code=${info.code ?? "null"} signal=${info.signal ?? "null"})${tail ? `\n${tail}` : ""}`;
    void this.finish();
  }

  /** Collect final stats, stop pi, commit worktree changes, decide the outcome, persist. Idempotent. */
  private finish(): Promise<void> {
    this.finishing ??= this.doFinish().catch((error: unknown) => {
      this.deps.log(`job ${this.id}: finish failed: ${String(error)}`);
    });
    return this.finishing;
  }

  /** Periodically commit a worktree job's progress so a crash or reboot loses little. */
  private startCheckpoints(): void {
    const minutes = this.deps.config.checkpointMinutes;
    if (!this.worktree || minutes <= 0) return;
    this.checkpointTimer = setInterval(() => {
      const record = this.worktree;
      if (!record || this.finishing || this.isTerminal) return;
      this.deps.worktrees
        .checkpoint(record, this.id)
        .then((committed) => {
          if (committed) this.pushRecent({ kind: "notice", text: "checkpoint committed" });
        })
        .catch((error: unknown) => this.deps.log(`job ${this.id}: checkpoint failed: ${String(error)}`));
    }, minutes * 60_000);
    this.checkpointTimer.unref();
  }

  private async doFinish(): Promise<void> {
    clearTimeout(this.timeoutTimer);
    clearInterval(this.checkpointTimer);
    const proc = this.proc;
    if (proc && !proc.exited && this.state !== "starting") {
      this.setActivity("collecting results");
      try {
        const stats = await proc.request<Record<string, unknown>>({ type: "get_session_stats" }, 10_000);
        const tokens = stats?.tokens as Record<string, unknown> | undefined;
        if (tokens) {
          this.usage = {
            input: num(tokens.input),
            output: num(tokens.output),
            cacheRead: num(tokens.cacheRead),
            cacheWrite: num(tokens.cacheWrite),
            costUsd: num(stats.cost),
          };
        }
        if (typeof stats?.sessionFile === "string") this.sessionFile = stats.sessionFile;
      } catch {
        // Keep the usage accumulated from message_end events.
      }
      if (!this.lastAssistantText) {
        try {
          const text = await proc.request<{ text?: string | null }>({ type: "get_last_assistant_text" }, 5_000);
          if (text?.text) this.lastAssistantText = text.text;
        } catch {
          // Optional.
        }
      }
    }
    this.cancelPending("the job finished");
    if (proc) {
      await proc.stop(this.deps.config.stopGraceMs);
      this.stderrTail = proc.stderrTail() || undefined;
    }
    await this.commitWorktree();

    this.state = this.decideOutcome();
    this.endedAt = Date.now();
    this.activity = undefined;
    await this.persist();
    await Promise.all([closeStream(this.events), closeStream(this.stderr)]);
    this.deps.log(`job ${this.id}: ${this.state}${this.error ? ` (${oneLine(this.error, 200)})` : ""}`);
    try {
      await this.deps.onFinished(this);
    } catch (error) {
      this.deps.log(`job ${this.id}: onFinished failed: ${String(error)}`);
    }
    this.settledFlag = true;
    this.notify();
    this.deps.onSettled(this);
  }

  private async commitWorktree(): Promise<void> {
    const record = this.worktree;
    if (!record) return;
    this.setActivity("committing worktree changes");
    try {
      const title = oneLine(this.spec.name ?? this.spec.task.split("\n")[0] ?? "", 72);
      this.worktree = await this.deps.worktrees.commitRun(record, this.id, title);
    } catch (error) {
      this.warn(`could not commit the worktree: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (this.worktree) {
      this.worktree.activeJob = undefined;
      await this.deps.worktrees.save(this.worktree).catch(() => {});
    }
  }

  private decideOutcome(): JobState {
    if (this.stopRequest?.kind === "timeout") return "timed_out";
    if (this.stopRequest) return "aborted";
    if (this.fatalError) {
      this.error = this.fatalError;
      return "failed";
    }
    if (this.report) return "succeeded";
    if (this.lastStop?.reason === "error") {
      this.error = this.lastStop.error ?? "the model request failed";
      return "failed";
    }
    if (this.lastStop?.reason === "aborted") return "aborted";
    if (!this.lastAssistantText) {
      this.error = "pi finished without a report or any assistant text";
      return "failed";
    }
    this.warn(`pi finished without calling ${REPORT_TOOL}; the result is its last message`);
    return "succeeded";
  }

  private setActivity(activity: string): void {
    if (this.activity === activity) return;
    this.activity = activity;
    this.notify();
  }

  private pushRecent(item: Omit<ActivityItem, "at">): void {
    this.recent.push({ at: Date.now(), ...item });
    if (this.recent.length > RECENT_LIMIT) this.recent.splice(0, this.recent.length - RECENT_LIMIT);
    this.notify();
  }

  private warn(message: string): void {
    this.warnings.push(message);
    this.pushRecent({ kind: "warning", text: message });
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (error) {
        this.deps.log(`job ${this.id}: listener failed: ${String(error)}`);
      }
    }
  }

  private persist(): Promise<void> {
    const data = `${JSON.stringify(this.snapshot(), null, 2)}\n`;
    this.persistChain = this.persistChain
      .then(() => writeFile(this.paths.record, data))
      .catch((error: unknown) => this.deps.log(`job ${this.id}: persist failed: ${String(error)}`));
    return this.persistChain;
  }
}

function closeStream(stream: WriteStream | undefined): Promise<void> {
  if (!stream || stream.closed) return Promise.resolve();
  return new Promise((resolvePromise) => stream.end(() => resolvePromise()));
}

/** Absolute path printed by `git rev-parse <flag>` in `cwd`, or undefined. */
async function gitPath(cwd: string, flag: "--git-dir" | "--git-common-dir"): Promise<string | undefined> {
  const result = await git(cwd, ["rev-parse", "--path-format=absolute", flag], { allowFail: true }).catch(
    () => undefined,
  );
  return result?.code === 0 ? result.stdout.trim() : undefined;
}
