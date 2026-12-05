import { spawn } from "node:child_process";

export interface GitResult {
  stdout: string;
  /** Raw stdout, for patches that may not be valid UTF-8. */
  stdoutBuffer: Buffer;
  stderr: string;
  code: number;
}

export class GitError extends Error {
  readonly result: GitResult;

  constructor(args: string[], result: GitResult) {
    super(`git ${args.join(" ")} failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 1000)}`);
    this.name = "GitError";
    this.result = result;
  }
}

/** Identity for commits on pi-delegate branches; they are applied as patches, so authorship is informational. */
const GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "pi-delegate",
  GIT_AUTHOR_EMAIL: "pi-delegate@localhost",
  GIT_COMMITTER_NAME: "pi-delegate",
  GIT_COMMITTER_EMAIL: "pi-delegate@localhost",
  LC_ALL: "C",
};

/**
 * Run git without hooks or commit signing (worktree checkouts and snapshot
 * commits must not trigger the repository's own automation).
 */
export function git(
  cwd: string,
  args: string[],
  options: { input?: string | Buffer; allowFail?: boolean } = {},
): Promise<GitResult> {
  const fullArgs = [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.quotePath=false",
    ...args,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn("git", fullArgs, { cwd, env: { ...process.env, ...GIT_ENV }, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.stdin.on("error", () => {});
    child.once("error", (error) => reject(error));
    child.once("close", (code) => {
      const stdoutBuffer = Buffer.concat(out);
      const result = {
        stdout: stdoutBuffer.toString("utf8"),
        stdoutBuffer,
        stderr: Buffer.concat(err).toString("utf8"),
        code: code ?? 1,
      };
      if (result.code !== 0 && !options.allowFail) reject(new GitError(args, result));
      else resolve(result);
    });
    child.stdin.end(options.input);
  });
}

/** Run git and return trimmed stdout. */
export async function gitText(cwd: string, args: string[]): Promise<string> {
  return (await git(cwd, args)).stdout.trim();
}
