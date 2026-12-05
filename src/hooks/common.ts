import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { JobSnapshot, WorktreeRecord } from "../bridge/types.ts";

/** Hook input from Claude Code (stdin JSON). */
export interface HookInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  stop_hook_active?: boolean;
}

export async function readInput(): Promise<HookInput> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as HookInput;
  } catch {
    return {};
  }
}

export function emit(output: object): void {
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

export function processAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function readJob(jobsDir: string, id: string): Promise<JobSnapshot | undefined> {
  if (!/^pi-[a-z0-9]{6,}$/.test(id)) return Promise.resolve(undefined);
  return readJson<JobSnapshot>(join(jobsDir, id, "job.json"));
}

export function readWorktree(worktreesDir: string, rootId: string): Promise<WorktreeRecord | undefined> {
  return readJson<WorktreeRecord>(join(worktreesDir, `${rootId}.json`));
}

/** Pids of this process's ancestors (parent first), to match the Claude Code process that owns a job. */
export function ancestorPids(limit = 6): number[] {
  const pids: number[] = [];
  let pid = process.ppid;
  for (let i = 0; i < limit && pid > 1; i++) {
    pids.push(pid);
    try {
      pid = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim());
    } catch {
      break;
    }
  }
  return pids;
}

/** Run a hook body; any failure exits quietly so a broken hook never blocks Claude Code. */
export async function runHook(body: (input: HookInput) => Promise<void>): Promise<void> {
  try {
    await body(await readInput());
  } catch (error) {
    process.stderr.write(`pi-delegate hook: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.exit(0);
}
