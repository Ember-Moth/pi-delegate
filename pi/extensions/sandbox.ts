/**
 * OS sandbox for pi's bash tool in delegated jobs.
 *
 * Unlike the command filter in policy.ts, this is enforced by the kernel:
 * whatever a command looks like, it can only write inside the job's
 * directories, the temp directory, and package-manager caches, and it cannot
 * read common secret files. Network access stays open (installs need it).
 *
 * - macOS: Seatbelt (`sandbox-exec`) with a generated profile.
 * - Linux: bubblewrap (`bwrap`) when installed and usable.
 * Each is probed once; when unusable, the job falls back to the command filter.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface SandboxOptions {
  /** Directories commands may write to (besides temp and caches). Empty for read-only jobs. */
  writable: string[];
  /** Block reading secret files (.env, ~/.ssh, ~/.aws, ...). */
  protectSecrets: boolean;
  /** Files that must never be read, whatever protectSecrets says. */
  denyRead?: string[];
  home?: string;
  tmp?: string;
}

export interface Sandbox {
  kind: "seatbelt" | "bwrap";
  /** Turn a shell command into one that runs inside the sandbox. */
  wrap(command: string): string;
  describe: string;
}

/** Package-manager and tool caches, relative to the home directory, that builds need to write. */
const CACHE_DIRS = [
  ".npm",
  ".cache",
  "Library/Caches",
  ".pnpm-store",
  "Library/pnpm",
  ".local/share/pnpm",
  ".yarn",
  ".bun/install/cache",
  ".cargo/registry",
  ".cargo/git",
  "go/pkg/mod",
  ".gradle",
  ".m2",
];

/** Secret locations under the home directory that commands must not read. */
const SECRET_DIRS = [".ssh", ".aws", ".gnupg", ".config/gcloud", ".docker", ".kube"];
const SECRET_FILES = [".netrc", ".pgpass", ".git-credentials"];

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function unique(paths: string[]): string[] {
  return [...new Set(paths.flatMap((path) => [path, real(path)]))];
}

/** Single-quote a string for a POSIX shell. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function sbString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function seatbeltProfile(options: SandboxOptions): string {
  const home = options.home ?? homedir();
  const tmp = options.tmp ?? tmpdir();
  const writable = unique([...options.writable, tmp, "/private/tmp", ...CACHE_DIRS.map((dir) => join(home, dir))]);
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    "(allow file-write*",
    ...writable.map((path) => `  (subpath ${sbString(path)})`),
    '  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/stdout") (literal "/dev/stderr")',
    '  (regex #"^/dev/(tty|ttys|fd/|ptmx|dtracehelper)"))',
  ];
  if (options.denyRead?.length) {
    lines.push(
      `(deny file-read* ${unique(options.denyRead)
        .map((path) => `(literal ${sbString(path)})`)
        .join(" ")})`,
    );
  }
  if (options.protectSecrets) {
    lines.push(
      "(deny file-read*",
      ...unique(SECRET_DIRS.map((dir) => join(home, dir))).map((path) => `  (subpath ${sbString(path)})`),
      ...unique(SECRET_FILES.map((file) => join(home, file))).map((path) => `  (literal ${sbString(path)})`),
      '  (regex #"/\\.env$")',
      '  (regex #"/\\.env\\.(local|development|dev|production|prod|staging|test)(\\.local)?$")',
      '  (regex #"/id_(rsa|dsa|ecdsa|ed25519)$"))',
    );
  }
  return `${lines.join("\n")}\n`;
}

export function bwrapArgs(options: SandboxOptions): string[] {
  const home = options.home ?? homedir();
  const tmp = options.tmp ?? tmpdir();
  const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--die-with-parent"];
  const writable = unique([...options.writable, tmp, "/tmp", ...CACHE_DIRS.map((dir) => join(home, dir))]);
  for (const path of writable) if (existsSync(path)) args.push("--bind", path, path);
  if (options.protectSecrets) {
    for (const dir of SECRET_DIRS.map((entry) => join(home, entry))) if (existsSync(dir)) args.push("--tmpfs", dir);
  }
  for (const file of options.denyRead ?? []) if (existsSync(file)) args.push("--ro-bind", "/dev/null", file);
  return args;
}

/** Build and probe the sandbox for this platform. Throws with the reason when it cannot be used. */
export async function createSandbox(options: SandboxOptions): Promise<Sandbox> {
  if (process.platform === "darwin") {
    const dir = mkdtempSync(join(options.tmp ?? tmpdir(), "pi-delegate-sb-"));
    const profile = join(dir, "bash.sb");
    writeFileSync(profile, seatbeltProfile(options));
    await execFileAsync("/usr/bin/sandbox-exec", ["-f", profile, "/usr/bin/true"], { timeout: 10_000 });
    return {
      kind: "seatbelt",
      wrap: (command) =>
        `exec /usr/bin/sandbox-exec -f ${shellQuote(profile)} "\${BASH:-/bin/bash}" -c ${shellQuote(command)}`,
      describe: describe("seatbelt", options),
    };
  }
  if (process.platform === "linux") {
    const args = bwrapArgs(options);
    await execFileAsync("bwrap", [...args, "--", "/bin/true"], { timeout: 10_000 });
    const prefix = ["bwrap", ...args, "--"].map(shellQuote).join(" ");
    return {
      kind: "bwrap",
      wrap: (command) => `exec ${prefix} "\${BASH:-/bin/bash}" -c ${shellQuote(command)}`,
      describe: describe("bwrap", options),
    };
  }
  throw new Error(`no sandbox for platform ${process.platform}`);
}

function describe(kind: string, options: SandboxOptions): string {
  const writes =
    options.writable.length > 0
      ? `writes allowed in ${options.writable.join(", ")}, the temp directory, and package caches`
      : "the project is read-only; writes allowed only in the temp directory and package caches";
  return `bash runs in a ${kind} sandbox: ${writes}${options.protectSecrets ? "; secret files are unreadable" : ""}`;
}
