import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { ISOLATION_MODES, type Isolation, THINKING_LEVELS, type ThinkingLevel } from "./types.ts";

export type ProfileSource = "builtin" | "user" | "project";

/** A named preset for pi_run: model, tools, isolation, budgets, and a role prompt. */
export interface Profile {
  name: string;
  description: string;
  source: ProfileSource;
  path: string;
  model?: string;
  thinking?: ThinkingLevel;
  tools?: string[];
  /** pi extensions (paths or builtin:<name>) this profile needs, loaded in addition to pi-delegate's own. */
  extensions?: string[];
  isolation?: Isolation;
  timeoutS?: number;
  maxTurns?: number;
  maxCostUsd?: number;
  /** Role instructions appended to pi's system prompt. */
  prompt: string;
}

const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const KEYS = new Set([
  "name",
  "description",
  "model",
  "thinking",
  "tools",
  "extensions",
  "isolation",
  "timeout_s",
  "max_turns",
  "max_cost_usd",
]);

type FrontValue = string | string[];

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'") && trimmed.at(-1) === trimmed[0]) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parse the small YAML subset profiles use: `key: value`, `key: [a, b]`, and
 * `key:` followed by `- item` lines. Returns the fields and the body.
 */
export function parseFrontmatter(text: string): { fields: Map<string, FrontValue>; body: string } {
  const fields = new Map<string, FrontValue>();
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return { fields, body: normalized.trim() };
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) throw new Error("frontmatter is not closed with ---");
  const header = normalized.slice(4, end).split("\n");
  const body = normalized.slice(normalized.indexOf("\n", end + 1) + 1).trim();

  let listKey: string | undefined;
  for (const raw of header) {
    const line = raw.replace(/\s+#.*$/, "");
    if (!line.trim()) continue;
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && listKey) {
      const current = fields.get(listKey);
      fields.set(listKey, [...(Array.isArray(current) ? current : []), unquote(item[1] ?? "")]);
      continue;
    }
    const pair = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (!pair) throw new Error(`cannot parse frontmatter line: ${raw}`);
    const key = pair[1] ?? "";
    const value = (pair[2] ?? "").trim();
    listKey = undefined;
    if (value === "") {
      listKey = key;
      fields.set(key, []);
    } else if (value.startsWith("[") && value.endsWith("]")) {
      fields.set(key, value.slice(1, -1).split(",").map(unquote).filter(Boolean));
    } else {
      fields.set(key, unquote(value));
    }
  }
  return { fields, body };
}

function asString(fields: Map<string, FrontValue>, key: string): string | undefined {
  const value = fields.get(key);
  if (value === undefined) return undefined;
  if (Array.isArray(value)) throw new Error(`${key} must be a single value`);
  return value || undefined;
}

function asNumber(fields: Map<string, FrontValue>, key: string, integer: boolean): number | undefined {
  const value = asString(fields, key);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || (integer && !Number.isInteger(parsed))) {
    throw new Error(`${key} must be a positive ${integer ? "integer" : "number"}`);
  }
  return parsed;
}

export function parseProfile(text: string, path: string, source: ProfileSource): Profile {
  const { fields, body } = parseFrontmatter(text);
  for (const key of fields.keys()) {
    if (!KEYS.has(key)) throw new Error(`unknown field "${key}"`);
  }
  const name = asString(fields, "name") ?? basename(path, ".md");
  if (!NAME_PATTERN.test(name)) throw new Error(`invalid profile name "${name}"`);

  const thinking = asString(fields, "thinking");
  if (thinking !== undefined && !(THINKING_LEVELS as readonly string[]).includes(thinking)) {
    throw new Error(`thinking must be one of ${THINKING_LEVELS.join(", ")}`);
  }
  const isolation = asString(fields, "isolation");
  if (isolation !== undefined && !(ISOLATION_MODES as readonly string[]).includes(isolation)) {
    throw new Error(`isolation must be one of ${ISOLATION_MODES.join(", ")}`);
  }
  const toolsValue = fields.get("tools");
  const tools =
    toolsValue === undefined
      ? undefined
      : (Array.isArray(toolsValue) ? toolsValue : toolsValue.split(",")).map((tool) => tool.trim()).filter(Boolean);
  if (tools?.length === 0) throw new Error("tools must not be empty");
  const extensionsValue = fields.get("extensions");
  const extensions =
    extensionsValue === undefined
      ? undefined
      : (Array.isArray(extensionsValue) ? extensionsValue : extensionsValue.split(","))
          .map((entry) => entry.trim())
          .filter(Boolean);

  return {
    name,
    description: asString(fields, "description") ?? "",
    source,
    path,
    model: asString(fields, "model"),
    thinking: thinking as ThinkingLevel | undefined,
    tools,
    extensions: extensions?.length ? extensions : undefined,
    isolation: isolation as Isolation | undefined,
    timeoutS: asNumber(fields, "timeout_s", true),
    maxTurns: asNumber(fields, "max_turns", true),
    maxCostUsd: asNumber(fields, "max_cost_usd", false),
    prompt: body,
  };
}

export interface ProfileSet {
  profiles: Map<string, Profile>;
  /** Files that could not be loaded, with the reason. */
  errors: string[];
}

/** Load profiles from directories in precedence order (later entries override earlier ones). */
export async function loadProfiles(dirs: Array<{ dir: string; source: ProfileSource }>): Promise<ProfileSet> {
  const profiles = new Map<string, Profile>();
  const errors: string[] = [];
  for (const { dir, source } of dirs) {
    if (!existsSync(dir)) continue;
    const files = (await readdir(dir)).filter((file) => file.endsWith(".md")).sort();
    for (const file of files) {
      const path = join(dir, file);
      try {
        const profile = parseProfile(await readFile(path, "utf8"), path, source);
        profiles.set(profile.name, profile);
      } catch (error) {
        errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return { profiles, errors };
}
