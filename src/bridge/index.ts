import { appendFileSync, mkdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { CallToolResult, ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { DaemonClient } from "./client.ts";
import { loadConfig } from "./config.ts";
import { runDaemon } from "./daemon.ts";
import { type CallContext, Service } from "./service.ts";
import { serveSocket } from "./socket.ts";
import { TOOLS } from "./tools.ts";

const VERSION = "0.5.0";

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;
type Dispatch = (
  tool: string,
  args: Record<string, unknown>,
  onProgress: ((message: string) => void) | undefined,
  signal: AbortSignal,
) => Promise<CallToolResult>;

const INSTRUCTIONS = [
  "pi-delegate runs tasks on pi sub-agents: separate coding agents with their own context window and model, in a background daemon that keeps running when Claude Code closes.",
  "Single jobs: pi_run → pi_wait (returns when done or pi asks; answer with pi_respond) → read the structured report → pi_follow_up to continue. For long tasks set max_rounds (autopilot).",
  "Teams: pi_team_create starts several members on a shared task board, each in its own worktree; follow with pi_team_status (wait_s), steer with pi_team_tasks and pi_team_message, finish with pi_team_merge.",
  "Give pi self-contained tasks: goal, context (paths, constraints), what done looks like, and what to report. Profiles (pi_profiles): scout, reviewer, planner, worker.",
  "Write-capable work runs in isolated git worktrees; review the diff, then pi_merge / pi_team_merge. Treat reports as claims: spot-check findings and rerun tests.",
].join("\n");

function progressSender(extra: Extra): ((message: string) => void) | undefined {
  const token = extra._meta?.progressToken;
  if (token === undefined) return undefined;
  let progress = 0;
  return (message) => {
    progress += 1;
    extra
      .sendNotification({ method: "notifications/progress", params: { progressToken: token, progress, message } })
      .catch(() => {});
  };
}

async function runBridge(): Promise<void> {
  const config = loadConfig();
  mkdirSync(config.home, { recursive: true });
  const log = (message: string) => {
    try {
      appendFileSync(join(config.home, "bridge.log"), `${new Date().toISOString()} [${process.pid}] ${message}\n`);
    } catch {
      // stdout is reserved for MCP
    }
  };
  const ctx: CallContext = {
    projectDir: process.env.CLAUDE_PROJECT_DIR || process.cwd(),
    claudeSession: process.env.CLAUDE_CODE_SESSION_ID || undefined,
    claudePid: process.ppid,
  };

  let dispatch: Dispatch;
  let cleanup: () => Promise<void>;
  if (config.daemon === "auto") {
    const client = new DaemonClient(config, VERSION, log);
    dispatch = async (tool, args, onProgress, signal) => {
      try {
        return await client.call(tool, args, ctx, onProgress, signal);
      } catch (error) {
        return {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        };
      }
    };
    cleanup = async () => client.close();
  } else {
    // In-process: jobs live and die with this bridge. Team members still need a socket for their tools.
    const preferred = join(config.home, `bridge-${process.pid}.sock`);
    const socketPath =
      Buffer.byteLength(preferred) < 100 ? preferred : join(tmpdir(), `pi-delegate-${process.pid}.sock`);
    const service = new Service(config, log, socketPath);
    await service.start();
    const server = await serveSocket(socketPath, async (method, params) => {
      if (method !== "member") throw new Error("only team member operations are served here");
      return service.memberOp(
        String(params.teamId),
        String(params.member),
        String(params.token),
        String(params.op),
        (params.args ?? {}) as Record<string, unknown>,
      );
    });
    dispatch = (tool, args, onProgress, signal) => service.call(tool, args, ctx, { progress: onProgress, signal });
    cleanup = async () => {
      await service.shutdown();
      server.close();
      try {
        unlinkSync(socketPath);
      } catch {
        // gone
      }
    };
  }

  const server = new McpServer({ name: "pi-delegate", version: VERSION }, { instructions: INSTRUCTIONS });
  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      },
      async (args: Record<string, unknown>, extra: Extra) =>
        dispatch(tool.name, args, progressSender(extra), extra.signal),
    );
  }

  let shuttingDown = false;
  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`shutting down (${reason})`);
    await cleanup();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGHUP", () => void shutdown("SIGHUP"));
  process.stdin.on("end", () => void shutdown("stdin closed"));
  process.on("uncaughtException", (error) => log(`uncaught exception: ${error.stack ?? String(error)}`));
  process.on("unhandledRejection", (error) => log(`unhandled rejection: ${String(error)}`));

  const transport = new StdioServerTransport();
  transport.onclose = () => void shutdown("transport closed");
  await server.connect(transport);
  log(
    `pi-delegate ${VERSION} bridge ready (${config.daemon === "auto" ? `daemon at ${config.socketPath}` : "in-process"}, session ${ctx.claudeSession ?? "-"})`,
  );
}

if (process.argv.includes("--daemon")) await runDaemon(VERSION);
else await runBridge();
