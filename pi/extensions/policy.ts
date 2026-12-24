/**
 * pi-delegate tool policy: guardrails for delegated pi jobs.
 *
 * Pure functions (no pi imports) so they can be unit-tested. This is a
 * best-effort filter against mistakes, not a security boundary: shell
 * commands can always be obfuscated. Use a container for untrusted work.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export interface DelegatePolicy {
  /** Directories write/edit may change. */
  writeRoots: string[];
  /** "read-only": bash may not run commands that change files. */
  bash: "read-only" | "full";
  /** The job runs in a disposable git worktree. */
  isolated: boolean;
  /** Block access to .env files, private keys, and credential files. */
  protectSecrets: boolean;
  /** How long an "ask" waits for the lead agent before it counts as "no". */
  askTimeoutMs: number;
  /** "auto": run bash in an OS sandbox when available; "off": command filter only. */
  sandbox: "auto" | "off";
  /** Extra directories bash may write in write jobs (for example the worktree's git directories). */
  extraWritable: string[];
  /** Files that must never be read (the pi-delegate daemon's client token). */
  denyRead: string[];
}

export type Verdict = { action: "allow" } | { action: "deny"; reason: string } | { action: "ask"; reason: string };

const ALLOW: Verdict = { action: "allow" };

export function parsePolicy(json: string | undefined): DelegatePolicy | undefined {
  if (!json) return undefined;
  try {
    const value = JSON.parse(json) as Partial<DelegatePolicy>;
    return {
      writeRoots: Array.isArray(value.writeRoots) ? value.writeRoots.filter((root) => typeof root === "string") : [],
      bash: value.bash === "full" ? "full" : "read-only",
      isolated: value.isolated === true,
      protectSecrets: value.protectSecrets !== false,
      askTimeoutMs: typeof value.askTimeoutMs === "number" && value.askTimeoutMs > 0 ? value.askTimeoutMs : 600_000,
      sandbox: value.sandbox === "off" ? "off" : "auto",
      extraWritable: Array.isArray(value.extraWritable)
        ? value.extraWritable.filter((path) => typeof path === "string")
        : [],
      denyRead: Array.isArray(value.denyRead) ? value.denyRead.filter((path) => typeof path === "string") : [],
    };
  } catch {
    return undefined;
  }
}

/** Resolve symlinks as far as the path exists, so new files are checked by their real parent. */
function realish(path: string): string {
  let current = path;
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(current), ...rest.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return path;
      rest.push(basename(current));
      current = parent;
    }
  }
}

export function resolveToolPath(input: string, cwd: string): string {
  let path = input.trim().replace(/^@/, "");
  if (path === "~" || path.startsWith("~/")) path = join(homedir(), path.slice(1));
  else if (path.startsWith("file://")) path = fileURLToPath(path); // pi's tools accept file URLs
  return realish(resolve(cwd, path));
}

function inside(path: string, root: string): boolean {
  const rel = relative(realish(root), path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Why a path counts as a secret, or undefined. */
export function secretKind(path: string): string | undefined {
  const normalized = path.replace(/\\/g, "/");
  const base = basename(normalized).toLowerCase();
  if (/^\.env(\..+)?$/.test(base) && !/\.(example|sample|template|dist|defaults?)(\.|$)/.test(base))
    return "an .env file";
  if (/\.(pem|key|p12|pfx|jks|keystore)$/.test(base)) return "a private key or certificate store";
  if (/^id_(rsa|dsa|ecdsa|ed25519)$/.test(base)) return "an SSH private key";
  if ([".netrc", ".pgpass", ".npmrc", ".pypirc"].includes(base)) return "a credentials file";
  if (/(^|\/)\.(ssh|gnupg)(\/|$)/.test(normalized) || /(^|\/)\.aws\/credentials$/.test(normalized)) {
    return "a credentials directory";
  }
  return undefined;
}

function checkRead(path: string, policy: DelegatePolicy): Verdict {
  if ((policy.denyRead ?? []).some((denied) => realish(denied) === path)) {
    return { action: "deny", reason: `reading ${path} is not allowed` };
  }
  const secret = policy.protectSecrets ? secretKind(path) : undefined;
  return secret ? { action: "deny", reason: `reading ${secret} (${path}) is not allowed` } : ALLOW;
}

/** The alternatives of a glob's braces: "*.{pem,key}" names "*.pem" and "*.key". */
function expandBraces(glob: string): string[] {
  let globs = [glob];
  // Bounded: a glob with many groups would expand exponentially.
  for (let round = 0; round < 8 && globs.length < 500; round++) {
    globs = globs.flatMap((item) => {
      const group = /\{([^{}]*)\}/.exec(item);
      if (!group) return [item];
      const [before, after] = [item.slice(0, group.index), item.slice(group.index + group[0].length)];
      return (group[1] ?? "").split(",").map((choice) => before + choice + after);
    });
  }
  return globs;
}

/**
 * Check a content search (pi's grep runs outside the bash sandbox): its path,
 * and the files its glob names. Broader searches are allowed; redactSearch
 * removes what they find in secret files.
 */
function checkSearch(input: Record<string, unknown>, policy: DelegatePolicy, cwd: string): Verdict {
  const root = resolveToolPath(typeof input.path === "string" && input.path ? input.path : ".", cwd);
  const verdict = checkRead(root, policy);
  if (verdict.action !== "allow" || typeof input.glob !== "string" || input.glob.startsWith("!")) return verdict;
  for (const glob of expandBraces(input.glob)) {
    const name = glob
      .replace(/\[([^\]!^])\]|\\(.)/g, "$1$2") // [.]env and \.env are .env
      .replace(/(^|\/)\*+(?=[^/*])/g, "$1x") // *.pem names key files, *.env.ts is ordinary
      .replace(/[*?]+/g, "") // .env* includes .env
      .replace(/\.$/, ""); // so does .env.*
    if (!name) continue;
    const denied = (policy.denyRead ?? []).find((path) => basename(path) === basename(name));
    if (denied) return { action: "deny", reason: `reading ${denied} is not allowed` };
    const secret = policy.protectSecrets ? secretKind(join(root, name)) : undefined;
    if (secret) return { action: "deny", reason: `reading ${secret} (${input.glob}) is not allowed` };
  }
  return ALLOW;
}

/**
 * Remove the lines a grep over a directory found in files that may not be
 * read. pi prints "path:12: text" for matches and "path-12- text" for context
 * lines, with paths relative to the searched directory.
 */
export function redactSearch(output: string, input: unknown, policy: DelegatePolicy, cwd: string): string {
  const { path } = (input ?? {}) as { path?: unknown };
  const root = resolveToolPath(typeof path === "string" && path ? path : ".", cwd);
  const allowed = new Map<string, boolean>();
  const removed = new Set<string>();
  const kept = output.split("\n").filter((line) => {
    const file = fileOfLine(line, root);
    if (file === undefined) return true;
    let ok = allowed.get(file);
    if (ok === undefined) {
      ok = checkRead(realish(join(root, file)), policy).action === "allow";
      allowed.set(file, ok);
    }
    if (!ok) removed.add(file);
    return ok;
  });
  if (removed.size === 0) return output;
  const text = kept.join("\n").trim() ? kept.join("\n") : "No matches found";
  return `${text}\n\n[Lines of files this job may not read were left out: ${[...removed].join(", ")}]`;
}

/** The file a line of grep output belongs to; the text of a line may look like a location too. */
function fileOfLine(line: string, root: string): string | undefined {
  const candidates = [...line.matchAll(/([:-])\d+\1 /g)].map((match) => line.slice(0, match.index)).filter(Boolean);
  return candidates.find((path) => existsSync(join(root, path))) ?? candidates[0];
}

function checkWrite(path: string, policy: DelegatePolicy): Verdict {
  if (!policy.writeRoots.some((root) => inside(path, root))) {
    return {
      action: "deny",
      reason: `${path} is outside the directories this job may change (${policy.writeRoots.join(", ")})`,
    };
  }
  if (path.split(sep).includes(".git"))
    return { action: "deny", reason: `writing git internals (${path}) is not allowed` };
  const secret = policy.protectSecrets ? secretKind(path) : undefined;
  if (secret) return { action: "deny", reason: `writing ${secret} (${path}) is not allowed` };
  return ALLOW;
}

/** Replace quoted strings so operators inside them are not mistaken for shell syntax. */
function stripQuoted(command: string): string {
  return command.replace(/'[^']*'/g, "''").replace(/"(?:\\.|[^"\\])*"/g, '""');
}

/** A regex matching `words` used as a command (start of line or after an operator, optional env/xargs prefixes). */
function commandWord(words: string): RegExp {
  return new RegExp(
    `(?:^|[;&|(\`\\n]|\\$\\()\\s*(?:\\w+=\\S*\\s+)*(?:(?:xargs|env|nohup|time|exec|command)\\s+(?:-\\S+\\s+)*)*(?:${words})(?=$|[\\s;&|)])`,
  );
}

const GIT = String.raw`\bgit\s+(?:(?:-C|-c)\s+\S+\s+|--?[\w-]+(?:=\S+)?\s+)*`;

interface Rule {
  pattern: RegExp;
  reason: string;
  /** Match against the command with quoted strings removed. */
  stripped?: boolean;
}

const ALWAYS_DENY: Rule[] = [
  { pattern: commandWord("sudo|doas"), reason: "running commands as root" },
  { pattern: new RegExp(`${GIT}push\\b`), reason: "git push" },
  {
    pattern:
      /\b(?:npm|pnpm|yarn|bun)\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b|\bgem\s+push\b|\bpoetry\s+publish\b/,
    reason: "publishing packages",
  },
  {
    pattern: /\brm\s+(?:-\S+\s+)*(?:\/|\/\*|~\/?|\$HOME\/?)(?=$|[\s;&|)])/,
    reason: "deleting the root or home directory",
    stripped: true,
  },
  { pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/, reason: "piping a download into a shell" },
  { pattern: /\bmkfs(?:\.\w+)?\b|\bdd\b[^\n]*\bof=\/dev\//, reason: "writing to a disk device" },
];

const READ_ONLY_DENY: Rule[] = [
  {
    pattern: /(?<![=<>-])>{1,2}(?!&)\s*(?!\/dev\/(?:null|stdout|stderr)(?:$|[\s;&|)]))[^\s&|;)]/,
    reason: "redirecting output into a file",
    stripped: true,
  },
  { pattern: /&>\s*(?!\/dev\/null)\S/, reason: "redirecting output into a file", stripped: true },
  {
    pattern: commandWord(
      "rm|rmdir|mv|cp|mkdir|touch|chmod|chown|chgrp|ln|tee|truncate|install|unlink|shred|rsync|patch",
    ),
    reason: "a command that changes files",
    stripped: true,
  },
  { pattern: /\bsed\b[^|;&\n]*\s(?:-[a-zA-Z]*i\b|--in-place)/, reason: "in-place editing with sed" },
  { pattern: /\bperl\b[^|;&\n]*\s-[a-zA-Z]*i/, reason: "in-place editing with perl" },
  {
    pattern: new RegExp(
      `${GIT}(?:add|commit|checkout|switch|reset|restore|stash|merge|rebase|cherry-pick|revert|apply|am|clean|tag|pull|rm|mv|init|clone|worktree|submodule|config|gc|prune|fetch|notes|update-ref|update-index)\\b`,
    ),
    reason: "a git command that changes the repository",
  },
  {
    pattern:
      /\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|remove|rm|uninstall|update|upgrade|up|link|unlink|ci|dlx|create|init|exec|x)\b|\bnpx\b|\bbunx\b|\bpip\d?(?:\.\d+)?\s+install\b|\bpython\d?(?:\.\d+)?\s+-m\s+pip\s+install\b|\buv\s+(?:add|remove|sync|pip\s+install)\b|\bcargo\s+(?:install|add|remove|update)\b|\bbrew\s+(?:install|uninstall|upgrade|reinstall)\b|\bgo\s+(?:get|install|mod\s+tidy)\b/,
    reason: "installing or changing dependencies",
  },
  { pattern: /\bfind\b[^|;&\n]*\s-(?:delete|exec\s+(?:rm|mv))\b/, reason: "deleting files with find" },
];

/** Asked of the lead agent when a job changes your real working copy (not a worktree). */
const ASK_UNISOLATED: Rule[] = [
  {
    pattern: new RegExp(
      `${GIT}(?:reset|clean|checkout|restore|stash|rebase|commit|merge|cherry-pick|revert|switch|am)\\b|${GIT}branch\\s+(?:-\\S+\\s+)*-[dD]\\b`,
    ),
    reason: "this git command changes the state of the lead's working copy",
  },
  {
    pattern: /\brm\s+(?:-\S+\s+)*-[a-zA-Z]*[rR]/,
    reason: "recursive delete in the lead's working copy",
    stripped: true,
  },
];

function firstMatch(rules: Rule[], raw: string, stripped: string): Rule | undefined {
  return rules.find((rule) => rule.pattern.test(rule.stripped ? stripped : raw));
}

function checkBash(command: string, policy: DelegatePolicy): Verdict {
  const stripped = stripQuoted(command);
  const always = firstMatch(ALWAYS_DENY, command, stripped);
  if (always) return { action: "deny", reason: `${always.reason} is never allowed in delegated jobs` };
  for (const denied of policy.denyRead ?? []) {
    if (command.includes(basename(denied)))
      return { action: "deny", reason: `the command references ${basename(denied)}` };
  }

  if (policy.protectSecrets) {
    for (const token of command.split(/[\s'"`;|&()<>=]+/)) {
      const secret = token ? secretKind(token) : undefined;
      if (secret) return { action: "deny", reason: `the command references ${secret} (${token})` };
    }
  }

  if (policy.bash === "read-only") {
    const rule = firstMatch(READ_ONLY_DENY, command, stripped);
    if (rule) {
      return {
        action: "deny",
        reason: `this job is read-only and ${rule.reason} is not allowed. Use commands that only read, and put proposed changes in your report`,
      };
    }
    return ALLOW;
  }

  if (!policy.isolated) {
    const rule = firstMatch(ASK_UNISOLATED, command, stripped);
    if (rule) return { action: "ask", reason: rule.reason };
  }
  return ALLOW;
}

export function evaluateToolCall(toolName: string, input: unknown, policy: DelegatePolicy, cwd: string): Verdict {
  const args = (input ?? {}) as Record<string, unknown>;
  switch (toolName) {
    case "read":
      return typeof args.path === "string" ? checkRead(resolveToolPath(args.path, cwd), policy) : ALLOW;
    case "grep":
      return checkSearch(args, policy, cwd);
    case "write":
    case "edit":
      return typeof args.path === "string" ? checkWrite(resolveToolPath(args.path, cwd), policy) : ALLOW;
    case "bash":
      return typeof args.command === "string" ? checkBash(args.command, policy) : ALLOW;
    default:
      return ALLOW;
  }
}
