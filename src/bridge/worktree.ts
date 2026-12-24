import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { cp, mkdir, readFile, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import type { BridgeConfig } from "./config.ts";
import { git, gitText } from "./git.ts";
import type { ChangeSummary, FileChange, WorktreeRecord } from "./types.ts";

const execFileAsync = promisify(execFile);
const MAX_UNTRACKED_FILE = 5 * 1024 * 1024;
const MAX_UNTRACKED_TOTAL = 100 * 1024 * 1024;
const LOCK_STALE_MS = 5 * 60 * 1000;
const LOCK_WAIT_MS = 120 * 1000;

export interface ApplyResult {
  outcome: "applied" | "conflicts" | "failed" | "empty";
  files: FileChange[];
  conflicts: string[];
  message: string;
}

export function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Repository root for `cwd`, or undefined when cwd is not inside a git work tree. */
export async function repoRootOf(cwd: string): Promise<string | undefined> {
  const result = await git(cwd, ["rev-parse", "--show-toplevel"], { allowFail: true }).catch(() => undefined);
  return result && result.code === 0 ? result.stdout.trim() : undefined;
}

export async function summarize(cwd: string, base: string, head: string): Promise<ChangeSummary> {
  const nameStatus = await gitText(cwd, ["diff", "--name-status", "-M", base, head]);
  const files: FileChange[] = nameStatus
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const parts = line.split("\t");
      const status = (parts[0] ?? "M").charAt(0);
      return { status, path: parts.at(-1) ?? "" };
    });
  let insertions = 0;
  let deletions = 0;
  for (const line of (await gitText(cwd, ["diff", "--numstat", "-M", base, head])).split("\n")) {
    const [added, removed] = line.split("\t");
    insertions += Number(added) || 0;
    deletions += Number(removed) || 0;
  }
  return { files, insertions, deletions };
}

/** Files with unresolved merge conflicts in the index of a work tree. */
export async function unmergedFiles(cwd: string): Promise<string[]> {
  return (await git(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"])).stdout.split("\0").filter(Boolean);
}

/** Those of `dirs` that are symlinks to the repository's own in a worktree (PI_DELEGATE_WORKTREE_DEPS=link). */
export function linkedDirs(worktree: string, repoRoot: string, dirs: string[]): string[] {
  return dirs.filter((dir) => {
    try {
      return readlinkSync(join(worktree, dir)) === join(repoRoot, dir);
    } catch {
      return false; // missing, or not a symlink
    }
  });
}

/**
 * Keep symlinked dependency directories out of the next commit in a worktree:
 * "dir/" ignore patterns do not match them, and whoever works there may even
 * have committed them.
 */
export async function unstageLinks(worktree: string, repoRoot: string, dirs: string[]): Promise<void> {
  const links = linkedDirs(worktree, repoRoot, dirs);
  if (links.length > 0)
    await git(worktree, ["rm", "-r", "--cached", "--force", "--quiet", "--ignore-unmatch", "--", ...links]);
}

/**
 * Git worktrees that isolate write-capable jobs. One worktree per job
 * conversation (root job id), on branch pi-delegate/<rootId>, created from
 * HEAD plus (optionally) the repository's uncommitted and untracked changes.
 */
export class Worktrees {
  private readonly config: BridgeConfig;
  private readonly log: (message: string) => void;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(config: BridgeConfig, log: (message: string) => void) {
    this.config = config;
    this.log = log;
  }

  recordPath(rootId: string): string {
    return join(this.config.worktreesDir, `${rootId}.json`);
  }

  async load(rootId: string): Promise<WorktreeRecord | undefined> {
    try {
      return JSON.parse(await readFile(this.recordPath(rootId), "utf8")) as WorktreeRecord;
    } catch {
      return undefined;
    }
  }

  async save(record: WorktreeRecord): Promise<void> {
    record.updatedAt = Date.now();
    await mkdir(this.config.worktreesDir, { recursive: true });
    await writeFile(this.recordPath(record.rootId), `${JSON.stringify(record, null, 2)}\n`);
  }

  /**
   * Add a worktree on a new branch: from `from` (default HEAD), optionally
   * with a snapshot commit of the repository's uncommitted and untracked
   * changes, with submodules and dependency directories. Call inside withRepoLock.
   */
  async prepare(options: {
    top: string;
    path: string;
    branch: string;
    subdir: string;
    from?: string;
    includeUncommitted: boolean;
  }): Promise<{ origin: string; base: string; snapshot: WorktreeRecord["snapshot"]; deps: WorktreeRecord["deps"] }> {
    const { top, path, branch, subdir } = options;
    const origin =
      options.from ?? (await git(top, ["rev-parse", "--verify", "HEAD"], { allowFail: true })).stdout.trim();
    if (!origin) throw new Error(`the repository at ${top} has no commits yet; worktree isolation needs one`);
    await mkdir(dirname(path), { recursive: true });
    await git(top, ["worktree", "add", "--quiet", "-b", branch, path, origin]);
    const snapshot = { trackedChanges: false, untrackedFiles: 0, skipped: [] as string[] };
    if (options.includeUncommitted) await this.copyUncommitted(top, path, snapshot);
    if (snapshot.trackedChanges || snapshot.untrackedFiles > 0) {
      await git(path, ["add", "-A"]);
      await git(path, ["commit", "--quiet", "--no-verify", "-m", "pi-delegate: snapshot of uncommitted changes"]);
    }
    const base = await gitText(path, ["rev-parse", "HEAD"]);
    await this.initSubmodules(path, snapshot);
    const deps = await this.provideDependencies(top, path, subdir);
    return { origin, base, snapshot, deps };
  }

  /** Run `task` while holding the repository's lock (in this process and across bridge processes). */
  withRepoLock<T>(repoRoot: string, task: () => Promise<T>): Promise<T> {
    return this.withLock(repoRoot, task);
  }

  async create(rootId: string, cwd: string, includeUncommitted: boolean): Promise<WorktreeRecord> {
    const top = await repoRootOf(cwd);
    if (!top) throw new Error(`isolation "worktree" needs cwd inside a git repository: ${cwd}`);
    return this.withLock(top, async () => {
      const subdir = relative(real(top), real(cwd));
      const path = join(this.config.worktreesDir, `${basename(top)}-${rootId}`);
      const branch = `pi-delegate/${rootId}`;
      const { origin, base, snapshot, deps } = await this.prepare({ top, path, branch, subdir, includeUncommitted });

      const record: WorktreeRecord = {
        rootId,
        repoRoot: top,
        path,
        branch,
        base,
        origin,
        subdir,
        deps,
        status: "active",
        snapshot,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      await this.save(record);
      this.log(`worktree ${rootId}: created ${path} (${branch}) from ${origin.slice(0, 8)}`);
      return record;
    });
  }

  /** Commit whatever the job left in the worktree and refresh the change summary. */
  async commitRun(record: WorktreeRecord, jobId: string, message: string): Promise<WorktreeRecord> {
    if (!existsSync(record.path)) throw new Error(`worktree is missing: ${record.path}`);
    record.head = await this.commitAll(record, `pi-delegate ${jobId}: ${message}`);
    record.changes = await summarize(record.path, record.base, record.head);
    await this.save(record);
    return record;
  }

  /**
   * Bring the record up to date before the worktree is merged and removed:
   * commit what was edited there since the last job, and take the current
   * commit as the head. Without the directory, the branch holds the work.
   * Does not save the record.
   */
  async refresh(record: WorktreeRecord, message: string): Promise<void> {
    await this.withLock(record.repoRoot, async () => {
      const ref = `refs/heads/${record.branch}`;
      const contains = async (head: string, commit: string) =>
        (await git(record.repoRoot, ["merge-base", "--is-ancestor", commit, head], { allowFail: true })).code === 0;
      const present = existsSync(record.path);
      if (present) {
        const conflicts = await unmergedFiles(record.path);
        if (conflicts.length > 0) {
          throw new Error(
            `the worktree has unresolved merge conflicts in ${conflicts.join(", ")}; resolve and git add them in ${record.path} first`,
          );
        }
        record.head = await this.commitAll(record, message);
      }
      const tip = (
        await git(record.repoRoot, ["rev-parse", "--verify", "--quiet", ref], { allowFail: true })
      ).stdout.trim();
      if (!present && tip && !(record.head && (await contains(record.head, tip)))) record.head = tip;
      const { head } = record;
      if (!head) throw new Error(`the worktree ${record.path} and its branch ${record.branch} are gone`);
      if (tip !== head) {
        // Another commit or branch was checked out in the worktree.
        if (tip && !(await contains(head, tip))) {
          throw new Error(
            `the worktree is at ${head.slice(0, 10)}, which does not contain branch ${record.branch}; check that branch out in ${record.path} (or merge it) first`,
          );
        }
        await git(record.repoRoot, ["update-ref", ref, head]);
      }
      record.changes = await summarize(record.repoRoot, record.base, head);
    });
  }

  /** Commit everything in the worktree, if there is anything to commit. Returns its HEAD. */
  private async commitAll(record: WorktreeRecord, message: string): Promise<string> {
    await git(record.path, ["add", "-A"]);
    for (const dir of record.deps.dirs) await git(record.path, ["reset", "--quiet", "--", dir], { allowFail: true });
    await unstageLinks(record.path, record.repoRoot, record.deps.dirs);
    const staged = await git(record.path, ["diff", "--cached", "--quiet"], { allowFail: true });
    if (staged.code !== 0) await git(record.path, ["commit", "--quiet", "--no-verify", "-m", message]);
    return gitText(record.path, ["rev-parse", "HEAD"]);
  }

  /**
   * Commit the worktree's current state while a job is still running. Best
   * effort: skipped when pi holds the index lock. Returns whether it committed.
   */
  async checkpoint(record: WorktreeRecord, jobId: string): Promise<boolean> {
    if (!existsSync(record.path)) return false;
    const add = await git(record.path, ["add", "-A"], { allowFail: true });
    if (add.code !== 0) return false;
    for (const dir of record.deps.dirs) await git(record.path, ["reset", "--quiet", "--", dir], { allowFail: true });
    const staged = await git(record.path, ["diff", "--cached", "--quiet"], { allowFail: true });
    if (staged.code === 0) return false;
    const commit = await git(
      record.path,
      ["commit", "--quiet", "--no-verify", "-m", `pi-delegate ${jobId}: checkpoint`],
      {
        allowFail: true,
      },
    );
    return commit.code === 0;
  }

  /** The job's changes (base..head) as a binary patch. */
  async patch(record: WorktreeRecord): Promise<Buffer> {
    const head = record.head ?? (await gitText(record.path, ["rev-parse", "HEAD"]));
    return (await git(record.repoRoot, ["diff", "--binary", "-M", record.base, head])).stdoutBuffer;
  }

  /**
   * Apply the job's changes to the repository's working tree. A clean apply
   * removes the worktree and branch; conflicts keep the branch for a retry.
   */
  async apply(record: WorktreeRecord): Promise<ApplyResult> {
    return this.withLock(record.repoRoot, async () => {
      const files = record.changes?.files ?? [];
      const patch = await this.patch(record);
      if (patch.length === 0) {
        await this.remove(record, false, "merged");
        return { outcome: "empty", files: [], conflicts: [], message: "The job made no changes; worktree removed." };
      }
      const check = await git(record.repoRoot, ["apply", "--check", "--whitespace=nowarn"], {
        input: patch,
        allowFail: true,
      });
      if (check.code === 0) {
        await git(record.repoRoot, ["apply", "--whitespace=nowarn"], { input: patch });
        await this.remove(record, false, "merged");
        return {
          outcome: "applied",
          files,
          conflicts: [],
          message: "Applied to the working tree (unstaged). The worktree and branch were removed.",
        };
      }
      const threeWay = await git(record.repoRoot, ["apply", "--3way", "--whitespace=nowarn"], {
        input: patch,
        allowFail: true,
      });
      const unmerged = await unmergedFiles(record.repoRoot);
      if (threeWay.code === 0) {
        await this.remove(record, false, "merged");
        return {
          outcome: "applied",
          files,
          conflicts: [],
          message: "Applied with a 3-way merge (changes are staged). The worktree and branch were removed.",
        };
      }
      if (unmerged.length > 0) {
        await this.remove(record, true, "kept");
        return {
          outcome: "conflicts",
          files,
          conflicts: unmerged,
          message: `Applied with conflicts; resolve the conflict markers in the listed files. Branch ${record.branch} was kept.`,
        };
      }
      return {
        outcome: "failed",
        files,
        conflicts: [],
        message: `Nothing was applied: ${(threeWay.stderr || check.stderr).trim().slice(0, 1500)}\nThe worktree is still active; merge branch ${record.branch} manually or discard it.`,
      };
    });
  }

  /** Remove the worktree directory; keep or delete the branch. */
  async remove(record: WorktreeRecord, keepBranch: boolean, status: WorktreeRecord["status"]): Promise<void> {
    await git(record.repoRoot, ["worktree", "remove", "--force", record.path], { allowFail: true });
    if (existsSync(record.path)) {
      await rm(record.path, { recursive: true, force: true });
      await git(record.repoRoot, ["worktree", "prune"], { allowFail: true });
    }
    if (!keepBranch) await git(record.repoRoot, ["branch", "-D", record.branch], { allowFail: true });
    record.status = status;
    record.activeJob = undefined;
    await this.save(record);
    this.log(`worktree ${record.rootId}: ${status}`);
  }

  private async copyUncommitted(
    top: string,
    path: string,
    snapshot: { trackedChanges: boolean; untrackedFiles: number; skipped: string[] },
  ): Promise<void> {
    const patch = (await git(top, ["diff", "--binary", "HEAD"])).stdoutBuffer;
    if (patch.length > 0) {
      const applied = await git(path, ["apply", "--whitespace=nowarn"], { input: patch, allowFail: true });
      if (applied.code === 0) snapshot.trackedChanges = true;
      else snapshot.skipped.push(`uncommitted changes to tracked files (git apply: ${applied.stderr.trim()})`);
    }
    const untracked = (await git(top, ["ls-files", "--others", "--exclude-standard", "-z"])).stdout
      .split("\0")
      .filter(Boolean);
    let total = 0;
    for (const file of untracked) {
      const source = join(top, file);
      let size = 0;
      try {
        const info = lstatSync(source);
        if (!info.isFile() && !info.isSymbolicLink()) continue;
        size = info.size;
      } catch {
        continue;
      }
      if (size > MAX_UNTRACKED_FILE || total + size > MAX_UNTRACKED_TOTAL) {
        snapshot.skipped.push(file);
        continue;
      }
      total += size;
      const target = join(path, file);
      await mkdir(dirname(target), { recursive: true });
      await cp(source, target, { verbatimSymlinks: true });
      snapshot.untrackedFiles += 1;
    }
  }

  /**
   * Provide ignored dependency directories (node_modules, .venv, ...) so
   * tests can run in the worktree. "clone" makes copy-on-write clones, which
   * the job can change without touching the repository's copy; where the
   * file system cannot clone, the directory is left out rather than shared.
   */
  private async provideDependencies(top: string, path: string, subdir: string): Promise<WorktreeRecord["deps"]> {
    const mode = this.config.worktreeDeps;
    const deps: WorktreeRecord["deps"] = { mode, dirs: [], failed: [] };
    if (mode === "none") return deps;
    for (const dir of [...new Set(["", subdir])]) {
      for (const name of this.config.worktreeDepDirs) {
        const rel = join(dir, name);
        const source = join(top, rel);
        const target = join(path, rel);
        try {
          if (!(await stat(source)).isDirectory() || existsSync(target)) continue;
        } catch {
          continue;
        }
        const ignored = await git(top, ["check-ignore", "-q", rel], { allowFail: true });
        if (ignored.code !== 0) continue;
        await mkdir(dirname(target), { recursive: true });
        if (mode === "link") {
          await symlink(source, target, "dir");
          deps.dirs.push(rel);
          continue;
        }
        try {
          await cloneTree(source, target);
          deps.dirs.push(rel);
        } catch (error) {
          await rm(target, { recursive: true, force: true });
          deps.failed.push(`${rel} (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`);
        }
      }
    }
    return deps;
  }

  /** Check out submodules in the worktree (best effort; may need the network). */
  private async initSubmodules(
    path: string,
    snapshot: { trackedChanges: boolean; untrackedFiles: number; skipped: string[] },
  ): Promise<void> {
    if (!existsSync(join(path, ".gitmodules"))) return;
    const result = await git(
      path,
      ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive", "--quiet"],
      { allowFail: true },
    );
    if (result.code !== 0)
      snapshot.skipped.push(`submodules (git submodule update: ${result.stderr.trim().slice(0, 300)})`);
  }

  /**
   * Serialize git operations per repository: within this process with a
   * promise chain, and across bridge processes (several Claude Code sessions)
   * with a lock directory.
   */
  private async withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => this.withFileLock(key, task));
    this.locks.set(
      key,
      next.catch(() => {}),
    );
    return next;
  }

  private async withFileLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const lockDir = join(this.config.worktreesDir, ".locks", createHash("sha1").update(key).digest("hex").slice(0, 16));
    await mkdir(dirname(lockDir), { recursive: true });
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        await mkdir(lockDir);
        await writeFile(join(lockDir, "owner"), `${process.pid}\n`);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (await lockIsStale(lockDir)) {
          await rm(lockDir, { recursive: true, force: true });
          continue;
        }
        if (Date.now() > deadline) throw new Error(`timed out waiting for the git lock on ${key}`);
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    try {
      return await task();
    } finally {
      await rm(join(lockDir, "owner"), { force: true });
      await rmdir(lockDir).catch(() => {});
    }
  }
}

/** Copy-on-write directory clone: clonefile on macOS (APFS), reflinks on Linux. Fails instead of copying. */
async function cloneTree(source: string, target: string): Promise<void> {
  const args =
    process.platform === "darwin" ? ["-cR", source, target] : ["-a", "--reflink=always", "--", source, target];
  await execFileAsync("cp", args, { maxBuffer: 16 * 1024 * 1024 });
}

/** A lock is stale when its owner process is gone or it is older than LOCK_STALE_MS. */
async function lockIsStale(lockDir: string): Promise<boolean> {
  let age: number;
  try {
    age = Date.now() - (await stat(lockDir)).mtimeMs;
  } catch {
    return false; // released meanwhile; the next mkdir attempt decides
  }
  if (age > LOCK_STALE_MS) return true;
  const owner = Number((await readFile(join(lockDir, "owner"), "utf8").catch(() => "")).trim());
  if (!owner) return age > 5000; // being created, or its creator crashed before writing the owner
  try {
    process.kill(owner, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}
