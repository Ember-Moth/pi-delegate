import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** Whether a process of this user with this pid exists. */
export function processAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Command line of a process, or undefined when it cannot be read. */
export function commandOf(pid: number): string | undefined {
  try {
    if (process.platform === "linux") {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
    }
    return execFileSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
  } catch {
    return undefined;
  }
}

/**
 * Whether the pi-delegate process (daemon or bridge) recorded as the host of
 * a job or team still runs. After a crash or reboot its pid may belong to
 * another program.
 */
export function hostAlive(pid: number | undefined): boolean {
  if (!pid || !processAlive(pid)) return false;
  if (pid === process.pid) return true;
  const command = commandOf(pid);
  // Unreadable: assume the host runs unless the process ended meanwhile.
  return command === undefined ? processAlive(pid) : command.includes("pi-bridge.mjs");
}
