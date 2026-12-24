export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const ISOLATION_MODES = ["none", "worktree"] as const;
export type Isolation = (typeof ISOLATION_MODES)[number];

/** What the caller asked for, after profile and defaults are applied. Persisted as job.json → spec. */
export interface JobSpec {
  task: string;
  cwd: string;
  name?: string;
  profile?: string;
  model?: string;
  thinking?: ThinkingLevel;
  /** Tool allowlist given to pi (report_result is always added). */
  tools: string[];
  /** Extra pi extensions to load (from the profile). */
  extensions?: string[];
  /** Extra system-prompt text appended after the delegation contract (profile role + caller instructions). */
  systemPrompt?: string;
  timeoutS: number;
  maxTurns?: number;
  maxCostUsd?: number;
  isolation: Isolation;
  /** Copy uncommitted and untracked changes into a new worktree. */
  includeUncommitted: boolean;
  /** Previous job in the same conversation (follow-ups). */
  parentId?: string;
  /** First job of the conversation; owns the worktree. */
  rootId?: string;
  /** Continue this pi session file (follow-ups). */
  resumeSession?: string;
  /** Start from a copy of this pi session file. */
  forkSession?: string;
  /** Models to try next when `model` is unavailable (expired sign-in, usage limit, ...). */
  fallbackModels?: string[];
  /** Set on a job that retries another one with a fallback model. */
  retryOf?: { jobId: string; model?: string; error: string };
  /** Keep going in further rounds until the task is done (see autopilot.ts). */
  autopilot?: AutopilotState;
  /** Set for jobs a team runs for one of its members. */
  team?: TeamJobInfo;
}

/** Autopilot settings and progress, carried from round to round. */
export interface AutopilotState {
  /** The original task, repeated in every round's prompt. */
  goal: string;
  round: number;
  maxRounds: number;
  /** Epoch ms after which no further round starts and the running one is stopped. */
  deadline: number;
  /** Per-round time limit (the job's timeoutS is clipped to the deadline). */
  roundTimeoutS: number;
  /** Start each round in a fresh pi session (progress file as memory) instead of continuing the session. */
  freshContext: boolean;
  /** Totals of the rounds before this one, for chain-wide budgets. */
  spentUsd: number;
  spentTurns: number;
  /** Rounds in a row without visible progress. */
  stalledRounds: number;
  /** Chain-wide budgets (each round gets what is left). */
  maxTurns?: number;
  maxCostUsd?: number;
}

/** How a team job relates to its team. */
export interface TeamJobInfo {
  teamId: string;
  member: string;
  /** Task the job works on; undefined for a message round. */
  taskId?: string;
  /** Directories the member may write (its worktree) and git directories it needs. */
  writeRoots: string[];
  extraWritable: string[];
  /** Environment for the member's team tools. */
  socket: string;
  token: string;
}

/** Whether a tool allowlist lets pi change files (bash alone is limited to read-only commands). */
export function canWrite(tools: readonly string[]): boolean {
  return tools.includes("edit") || tools.includes("write");
}

export type JobState = "queued" | "starting" | "running" | "succeeded" | "failed" | "aborted" | "timed_out";

export const TERMINAL_STATES: ReadonlySet<JobState> = new Set(["succeeded", "failed", "aborted", "timed_out"]);

export type ReportStatus = "done" | "partial" | "blocked";
export type Severity = "info" | "low" | "medium" | "high" | "critical";

export interface Finding {
  file?: string;
  line?: number;
  severity?: Severity;
  message: string;
}

/** Arguments of pi's report_result tool (see pi/extensions/claude-bridge.ts). */
export interface Report {
  status: ReportStatus;
  summary: string;
  details?: string;
  findings?: Finding[];
  changed_files?: string[];
  commands_run?: string[];
  tests?: { ran: boolean; passed?: boolean; summary?: string };
  open_questions?: string[];
  next_steps?: string[];
  confidence?: "low" | "medium" | "high";
}

export interface ActivityItem {
  at: number;
  kind: "tool" | "notice" | "warning";
  text: string;
  ok?: boolean;
  durationMs?: number;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
}

/** A dialog from a pi extension (for example a policy confirmation) waiting for pi_respond. */
export interface PendingInput {
  id: string;
  method: "select" | "confirm" | "input" | "editor";
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  at: number;
  expiresAt: number;
}

export interface FileChange {
  /** git name-status letter: A, M, D, R, C, T. */
  status: string;
  path: string;
}

export interface ChangeSummary {
  files: FileChange[];
  insertions: number;
  deletions: number;
}

export type WorktreeStatus = "active" | "merged" | "discarded" | "kept";

/** A git worktree owned by a job conversation. Persisted as worktrees/<rootId>.json. */
export interface WorktreeRecord {
  rootId: string;
  repoRoot: string;
  path: string;
  branch: string;
  /** Commit the job's changes are measured against (HEAD, or the snapshot of uncommitted changes). */
  base: string;
  /** HEAD of the repository when the worktree was created. */
  origin: string;
  /** cwd relative to repoRoot. */
  subdir: string;
  /** Dependency directories provided to the worktree (relative to its root), and how. */
  deps: { mode: "clone" | "link" | "none"; dirs: string[]; failed: string[] };
  status: WorktreeStatus;
  /** Job currently running in the worktree. */
  activeJob?: string;
  head?: string;
  changes?: ChangeSummary;
  snapshot: { trackedChanges: boolean; untrackedFiles: number; skipped: string[] };
  createdAt: number;
  updatedAt: number;
}

/** Process that ran a job, so hooks can tell which Claude Code session owns it. */
export interface JobOwner {
  /** Process hosting the job: the daemon, or the bridge in in-process mode. */
  hostPid: number;
  claudePid?: number;
  claudeSession?: string;
}

/** Everything the formatter and the persisted records need about a job. */
export interface JobSnapshot {
  id: string;
  spec: JobSpec;
  state: JobState;
  /** Why the job stopped early: user abort reason, timeout, budget. */
  stopReason?: string;
  error?: string;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  pid?: number;
  owner?: JobOwner;
  model?: string;
  sessionId?: string;
  sessionFile?: string;
  turns: number;
  toolCalls: number;
  activity?: string;
  recent: ActivityItem[];
  warnings: string[];
  /** Paths pi changed with write/edit, as observed from tool events. */
  filesWritten: string[];
  /** Tool calls the policy blocked. */
  policyBlocks: number;
  pendingInput: PendingInput[];
  usage: Usage;
  report?: Report;
  lastAssistantText?: string;
  stderrTail?: string;
  worktree?: WorktreeRecord;
  /** Next round of an autopilot chain, once started. */
  next?: string;
  /** Why an autopilot chain ended after this round. */
  chainEnd?: string;
  /** Job directory, event log (JSONL, without streaming deltas), pi stderr, and this record as JSON. */
  paths: { dir: string; events: string; stderr: string; record: string };
}

// ---------------------------------------------------------------------------
// Teams

export type TeamStatus = "active" | "paused" | "stopped" | "completed";
export type TaskStatus = "pending" | "in_progress" | "done" | "blocked" | "cancelled";

export interface TeamTask {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  /** Member name or profile name that should do it; unassigned tasks go to write-capable members. */
  assignee?: string;
  /** Member working on it now (or last). */
  owner?: string;
  dependsOn: string[];
  createdBy: string;
  attempts: number;
  notes: Array<{ at: number; by: string; text: string }>;
  result?: { status: ReportStatus | "failed"; summary: string; jobId: string; at: number; files: string[] };
  createdAt: number;
  updatedAt: number;
}

export interface TeamMember {
  name: string;
  profile?: string;
  model?: string;
  /** Model list (preferred first); the member moves down it when a model is unavailable. */
  models?: string[];
  modelIndex?: number;
  thinking?: ThinkingLevel;
  tools: string[];
  /** Role prompt (profile body plus instructions). */
  systemPrompt?: string;
  writable: boolean;
  worktree: string;
  branch: string;
  status: "idle" | "working" | "stopped";
  currentJob?: string;
  currentTask?: string;
  sessionFile?: string;
  jobs: string[];
  spentUsd: number;
  token: string;
  /** Messages waiting for the member's next round. */
  inbox: string[];
  /**
   * The task whose work is in the member's worktree but not in the team
   * branch, and the member's commit from before that work.
   */
  unmerged?: { task: string; base: string };
  /**
   * The merge of the team branch (`theirs`) into the member's (`ours`) that
   * left conflicts for the member to resolve, until they are known to be
   * resolved. `markers`: git wrote conflict markers into the file.
   */
  conflict?: { ours: string; theirs: string; files: Array<{ path: string; markers: boolean }> };
}

export interface TeamMessage {
  id: string;
  from: string;
  to: string;
  text: string;
  at: number;
  /** For messages to the lead: whether a status report has shown it. */
  seen?: boolean;
}

/** A team of pi members working on a shared task board. Persisted as teams/<id>/team.json. */
export interface TeamRecord {
  id: string;
  goal: string;
  name?: string;
  cwd: string;
  repoRoot: string;
  subdir: string;
  status: TeamStatus;
  statusReason?: string;
  owner: JobOwner;
  /** Integration branch, its worktree, its base, and its current head. */
  branch: string;
  worktree: string;
  base: string;
  head: string;
  members: TeamMember[];
  tasks: TeamTask[];
  messages: TeamMessage[];
  settings: {
    taskTimeoutS: number;
    deadline: number;
    maxCostUsd?: number;
    maxAttempts: number;
    freshPerTask: boolean;
  };
  spentUsd: number;
  log: Array<{ at: number; text: string }>;
  merged?: "applied" | "kept" | "discarded";
  createdAt: number;
  updatedAt: number;
}
