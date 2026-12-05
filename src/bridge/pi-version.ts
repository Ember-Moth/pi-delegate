import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { scrubEnvironment } from "./config.ts";

const execFileAsync = promisify(execFile);

/** Oldest pi release whose RPC protocol, flags, and extension API pi-delegate relies on. */
export const MIN_PI_VERSION = "1.8.0";

export interface PiVersion {
  version?: string;
  /** Set when pi is missing, too old, or could not be checked. */
  problem?: string;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const pb = b.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Run `pi --version` once and judge it. */
export async function checkPiVersion(piBin: string, scrub: string[]): Promise<PiVersion> {
  try {
    const { stdout } = await execFileAsync(piBin, ["--version"], {
      timeout: 20_000,
      env: scrubEnvironment(process.env, scrub),
    });
    const version = /\d+\.\d+\.\d+[\w.-]*/.exec(stdout)?.[0];
    if (!version) return { problem: `could not read the pi version from "${stdout.trim().slice(0, 80)}"` };
    if (compareVersions(version, MIN_PI_VERSION) < 0) {
      return {
        version,
        problem: `pi ${version} is older than ${MIN_PI_VERSION}, which pi-delegate needs; run pi update`,
      };
    }
    return { version };
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return {
      problem: `could not run ${piBin} --version (${reason}); is pi installed? Set PI_DELEGATE_PI_BIN if it lives elsewhere`,
    };
  }
}
