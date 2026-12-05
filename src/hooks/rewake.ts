/**
 * PostToolUse hook with asyncRewake: after Claude starts, waits on, answers,
 * or steers a pi job or team, keep watching it in the background and wake
 * Claude (exit code 2) when it has news Claude has not seen: the job or
 * autopilot chain finished, pi asks a question, or the team completed,
 * stalled, blocked a task, or messaged the lead.
 *
 * Stays quiet (exit 0) when Claude already got the news through a tool
 * result, a newer watcher took over, the daemon is not running, or the
 * session is unattended (claude -p, where async hooks would run synchronously).
 */
import { existsSync, readFileSync } from "node:fs";
import { loadConfig } from "../bridge/config.ts";
import { SocketClient } from "../bridge/socket.ts";
import type { HookInput } from "./common.ts";
import { readInput } from "./common.ts";

interface WatchResult {
  kind: string;
  summary?: string;
  text?: string;
}

const JOB_FROM_INPUT = new Set(["pi_wait", "pi_respond", "pi_steer"]);
const JOB_FROM_RESULT = new Set(["pi_run", "pi_follow_up"]);
const TEAM_FROM_INPUT = new Set(["pi_team_resume", "pi_team_status", "pi_team_tasks", "pi_team_message"]);
const TEAM_FROM_RESULT = new Set(["pi_team_create"]);

/** Text of the tool's result, whatever shape Claude Code passes it in. */
function resultText(response: unknown): { text: string; isError: boolean } {
  if (typeof response === "string") return { text: response, isError: false };
  const value = response as { content?: unknown; isError?: unknown } | unknown[] | undefined;
  const blocks = Array.isArray(value)
    ? value
    : Array.isArray((value as { content?: unknown })?.content)
      ? (value as { content: unknown[] }).content
      : [];
  const text = blocks
    .map((block) =>
      block && typeof block === "object" && "text" in block ? String((block as { text: unknown }).text) : "",
    )
    .join("\n");
  const isError = !Array.isArray(value) && (value as { isError?: unknown })?.isError === true;
  return { text: text || JSON.stringify(response ?? ""), isError };
}

/** The job or team this tool call is about, or undefined. */
export function watchTarget(input: HookInput & { tool_response?: unknown }): string | undefined {
  const name = /__(pi_[a-z_]+)$/.exec(input.tool_name ?? "")?.[1];
  if (!name) return undefined;
  const args = input.tool_input ?? {};
  const { text, isError } = resultText(input.tool_response);
  if (isError || text.startsWith("unknown ")) return undefined;
  if (JOB_FROM_INPUT.has(name) && typeof args.job_id === "string") return args.job_id;
  if (JOB_FROM_RESULT.has(name)) return /\b(pi-[a-z0-9]{6,})\b/.exec(text.replace(/^Note:.*\n/gm, ""))?.[1];
  if (TEAM_FROM_INPUT.has(name) && typeof args.team_id === "string") return args.team_id;
  if (TEAM_FROM_RESULT.has(name)) return /\b(team-[a-z0-9]{6,})\b/.exec(text)?.[1];
  return undefined;
}

async function main(): Promise<number> {
  if (process.env.CLAUDE_CODE_SESSION_ATTENDED === "0" || process.env.PI_DELEGATE_REWAKE === "0") return 0;
  const input = (await readInput()) as HookInput & { tool_response?: unknown };
  const target = watchTarget(input);
  if (!target) return 0;
  const config = loadConfig();
  if (config.daemon !== "auto" || !existsSync(config.socketPath) || !existsSync(config.tokenPath)) return 0;
  const client = await SocketClient.connect(config.socketPath, 3000).catch(() => undefined);
  if (!client) return 0;
  try {
    await client.request("hello", { token: readFileSync(config.tokenPath, "utf8").trim() });
    const timeoutS = Number(process.env.PI_DELEGATE_REWAKE_TIMEOUT_S ?? 86_000);
    const result = await client.request<WatchResult>("watch", {
      target,
      session: input.session_id ?? "",
      timeoutMs: timeoutS * 1000,
    });
    if (!["done", "input", "team"].includes(result.kind) || !result.text) return 0;
    // First JSON line on stdout: the one-line notice for the user. stderr: what Claude reads.
    process.stdout.write(`${JSON.stringify({ rewakeSummary: result.summary ?? "pi-delegate update" })}\n`);
    process.stderr.write(result.text);
    return 2;
  } catch {
    return 0;
  } finally {
    client.close();
  }
}

process.exitCode = await main().catch(() => 0);
