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
  bridgePid: number;
  claudePid: number;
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
  /** Job directory, event log (JSONL, without streaming deltas), pi stderr, and this record as JSON. */
  paths: { dir: string; events: string; stderr: string; record: string };
}
