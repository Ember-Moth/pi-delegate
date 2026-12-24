import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commandOf, processAlive } from "./process.ts";

/** How long a lock may lack its owner's pid (its creator writes it right away), or a takeover may last. */
const UNFINISHED_MS = 2000;

const lockDirOf = (home: string) => join(home, "daemon.lock");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Arguments that start the daemon. The home id lets other processes tell whose daemon it is. */
export function daemonArgs(home: string): string[] {
  return ["--daemon", `--home-id=${homeId(home)}`];
}

function homeId(home: string): string {
  return createHash("sha1").update(realpathSync(home)).digest("hex").slice(0, 12);
}

/**
 * Become the only daemon of `home`: hold the directory daemon.lock with this
 * process's pid in it. Returns the pid of the daemon that already holds it,
 * or undefined once the lock is ours. A lock left behind by a crash is taken
 * over, also when its pid belongs to another program by now.
 */
export async function acquireDaemonLock(home: string, log: (message: string) => void): Promise<number | undefined> {
  const lockDir = lockDirOf(home);
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), `${process.pid}\n`, { flag: "wx" });
      return undefined;
    } catch (error) {
      ignore(error, "EEXIST", "ENOENT");
    }
    const owner = readOwner(lockDir);
    if (owner === undefined && age(lockDir) < UNFINISHED_MS) {
      await sleep(50); // its creator is about to write the pid
      continue;
    }
    if (owner !== undefined && isDaemonOf(home, owner)) return owner;
    if (takeOver(lockDir, owner)) {
      log(`took over the lock left by pid ${owner ?? "?"}`);
      return undefined;
    }
    await sleep(50);
  }
}

/** Give the lock up, unless another daemon holds it by now. */
export function releaseDaemonLock(home: string): void {
  const lockDir = lockDirOf(home);
  if (readOwner(lockDir) === process.pid) rmSync(lockDir, { recursive: true, force: true });
}

/**
 * Whether the process `pid` found in the lock is a daemon of this home. It
 * may not listen on its socket yet, so its command line decides.
 */
function isDaemonOf(home: string, pid: number): boolean {
  if (pid === process.pid || !processAlive(pid)) return false;
  const command = commandOf(pid);
  // Unreadable: rather no daemon than two, unless the process ended meanwhile.
  if (command === undefined) return processAlive(pid);
  const daemon = /pi-bridge\.mjs --daemon(?: --home-id=(\w+))?/.exec(command);
  // Daemons up to 0.6.0 do not say which home they serve.
  return daemon !== null && (daemon[1] === undefined || daemon[1] === homeId(home));
}

/**
 * Put our pid into a stale lock. Daemons that find it at the same moment are
 * serialized by a claim directory inside, and only the first one still finds
 * the stale owner there.
 */
function takeOver(lockDir: string, stale: number | undefined): boolean {
  const claim = join(lockDir, "takeover");
  try {
    mkdirSync(claim);
  } catch (error) {
    ignore(error, "EEXIST", "ENOENT");
    if (age(claim) > UNFINISHED_MS) rmSync(claim, { recursive: true, force: true }); // its owner crashed
    return false;
  }
  try {
    if (readOwner(lockDir) !== stale) return false;
    writeFileSync(join(claim, "pid"), `${process.pid}\n`);
    renameSync(join(claim, "pid"), join(lockDir, "pid"));
    return true;
  } finally {
    rmSync(claim, { recursive: true, force: true });
  }
}

function readOwner(lockDir: string): number | undefined {
  try {
    return Number(readFileSync(join(lockDir, "pid"), "utf8").trim()) || undefined;
  } catch {
    return undefined;
  }
}

/** Milliseconds since `path` last changed; 0 when it does not exist. */
function age(path: string): number {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function ignore(error: unknown, ...codes: string[]): void {
  if (!codes.includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
}
