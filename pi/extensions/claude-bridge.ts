/**
 * pi-delegate: pi side of the Claude Code bridge.
 *
 * Loaded with `-e` into every pi process the pi-delegate MCP bridge starts.
 * - Registers `report_result`, the structured final report the lead agent reads.
 * - Before pi settles, reminds it (at most twice per run) when it tries to
 *   finish without calling `report_result`.
 * - Applies the tool policy in PI_DELEGATE_POLICY (see policy.ts): blocks
 *   some calls, asks the lead agent (through an RPC dialog) about others, and
 *   removes lines of secret files from grep results.
 * - Runs bash in an OS sandbox (see sandbox.ts) when the platform supports it.
 * - For team members (PI_DELEGATE_TEAM_ID): team_board, team_add_task,
 *   team_send, and team_note, which call the pi-delegate host over its socket.
 *
 * The reminder and policy only run when PI_DELEGATE=1 (set by the bridge), so
 * loading this file elsewhere just adds the tool.
 */

import { connect } from "node:net";
import { StringEnum } from "@earendil-works/pi-ai";
import { createBashToolDefinition, defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { evaluateToolCall, parsePolicy, redactSearch } from "./policy.ts";
import { createSandbox } from "./sandbox.ts";

export const REPORT_TOOL = "report_result";
export const POLICY_PREFIX = "Blocked by pi-delegate policy:";
const MAX_REMINDERS = 2;
const REMINDER_TYPE = "pi-delegate-reminder";

const findingSchema = Type.Object({
  file: Type.Optional(Type.String({ description: "Path relative to the working directory" })),
  line: Type.Optional(Type.Integer({ minimum: 1, description: "1-based line number" })),
  severity: Type.Optional(StringEnum(["info", "low", "medium", "high", "critical"] as const)),
  message: Type.String({ description: "The finding, specific enough to act on" }),
});

const reportSchema = Type.Object({
  status: StringEnum(["done", "partial", "blocked"] as const, {
    description:
      "done: task complete. partial: some work remains (list it in next_steps). blocked: cannot proceed (explain in open_questions).",
  }),
  summary: Type.String({
    description: "The answer or outcome first, then the key facts. A few sentences up to about 15 lines.",
  }),
  details: Type.Optional(
    Type.String({
      description: "Longer Markdown body when needed: analysis, plan, review notes, relevant code excerpts.",
    }),
  ),
  findings: Type.Optional(
    Type.Array(findingSchema, { description: "Concrete findings, each tied to a location when possible." }),
  ),
  changed_files: Type.Optional(
    Type.Array(Type.String(), {
      description: "Files you created, modified, or deleted, relative to the working directory.",
    }),
  ),
  commands_run: Type.Optional(
    Type.Array(Type.String(), { description: 'Significant commands and their outcome, e.g. "npm test -> 2 failed".' }),
  ),
  tests: Type.Optional(
    Type.Object({
      ran: Type.Boolean(),
      passed: Type.Optional(Type.Boolean()),
      summary: Type.Optional(Type.String()),
    }),
  ),
  open_questions: Type.Optional(
    Type.Array(Type.String(), { description: "Questions the lead must answer or decide." }),
  ),
  next_steps: Type.Optional(Type.Array(Type.String(), { description: "Remaining or recommended follow-up work." })),
  confidence: Type.Optional(StringEnum(["low", "medium", "high"] as const)),
});

const reportTool = defineTool({
  name: REPORT_TOOL,
  label: "Report Result",
  description:
    "Submit your final structured report to the lead agent that delegated this task. Call it exactly once, as your last action; it ends the task.",
  promptSnippet: "Submit the final structured report to the lead agent (ends the task)",
  promptGuidelines: [
    `Call ${REPORT_TOOL} exactly once, as your final action, when the delegated task is done, partially done, or blocked.`,
    `Put everything the lead agent needs into ${REPORT_TOOL}; the lead may not read chat text outside it.`,
  ],
  parameters: reportSchema,
  async execute(_toolCallId, params) {
    // Round-trip through JSON so details hold plain JSON (no undefined fields).
    const details = JSON.parse(JSON.stringify(params)) as Record<string, never>;
    return {
      content: [{ type: "text", text: "Report delivered to the lead agent. The task is complete; do not continue." }],
      details,
      terminate: true,
    };
  },
});

/** One request to the pi-delegate host as this team member. */
function memberRequest(op: string, args: Record<string, unknown>): Promise<string> {
  const path = process.env.PI_DELEGATE_SOCKET;
  if (!path) return Promise.reject(new Error("not running as a team member"));
  const params = {
    teamId: process.env.PI_DELEGATE_TEAM_ID,
    member: process.env.PI_DELEGATE_MEMBER,
    token: process.env.PI_DELEGATE_MEMBER_TOKEN,
    op,
    args,
  };
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("the team host did not answer"));
    }, 20_000);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ id: "1", method: "member", params })}\n`));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      clearTimeout(timer);
      socket.end();
      try {
        const record = JSON.parse(buffer.slice(0, newline)) as { result?: unknown; error?: unknown };
        if (record.error !== undefined) reject(new Error(String(record.error)));
        else resolve(String(record.result ?? ""));
      } catch (error) {
        reject(error);
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

const teamTools = [
  defineTool({
    name: "team_board",
    label: "Team Board",
    description: "Show the team's goal, members and what they work on, the task board, and recent messages.",
    promptSnippet: "Show the team's task board, members, and recent messages",
    promptGuidelines: ["Use team_board to see what teammates are doing before adding tasks or messaging them."],
    parameters: Type.Object({}),
    async execute() {
      return textResult(await memberRequest("board", {}));
    },
  }),
  defineTool({
    name: "team_add_task",
    label: "Add Team Task",
    description:
      "Add a task to the team's board for work you discovered that is outside your current task. Teammates pick it up automatically.",
    promptSnippet: "Add a task to the team's board",
    promptGuidelines: [
      "Use team_add_task for follow-up work outside your current task instead of doing it yourself; give a clear done condition.",
    ],
    parameters: Type.Object({
      title: Type.String(),
      description: Type.Optional(Type.String({ description: "What to do and when it is done" })),
      depends_on: Type.Optional(
        Type.Array(Type.String(), { description: 'Task ids that must be done first, e.g. ["T2"]' }),
      ),
      assignee: Type.Optional(Type.String({ description: "Member name or profile that should do it" })),
    }),
    async execute(_id, params) {
      return textResult(await memberRequest("add_task", params));
    },
  }),
  defineTool({
    name: "team_send",
    label: "Send Team Message",
    description: 'Send a short message to the lead ("lead"), a teammate (by name), or everyone ("all").',
    promptSnippet: "Message the lead or a teammate",
    promptGuidelines: [
      "Use team_send for information others need now (an interface you changed, a blocker); do not wait for a reply.",
    ],
    parameters: Type.Object({
      to: Type.String({ description: "lead, all, or a member name" }),
      message: Type.String(),
    }),
    async execute(_id, params) {
      return textResult(await memberRequest("send", params));
    },
  }),
  defineTool({
    name: "team_note",
    label: "Note on Team Task",
    description: "Leave a note on a task for whoever works on it (findings, pitfalls, decisions).",
    promptSnippet: "Leave a note on a team task",
    parameters: Type.Object({ task_id: Type.String(), note: Type.String() }),
    async execute(_id, params) {
      return textResult(await memberRequest("note", params));
    },
  }),
];

export default function claudeBridge(pi: ExtensionAPI): void {
  const delegated = process.env.PI_DELEGATE === "1";
  const policy = delegated ? parsePolicy(process.env.PI_DELEGATE_POLICY) : undefined;
  let reported = false;
  let reminders = 0;

  pi.registerTool(reportTool);
  if (delegated && process.env.PI_DELEGATE_TEAM_ID) for (const tool of teamTools) pi.registerTool(tool);

  pi.on("session_start", async (_event, ctx) => {
    if (!policy || policy.sandbox === "off" || !pi.getActiveTools().includes("bash")) return;
    try {
      const sandbox = await createSandbox({
        writable: policy.bash === "full" ? [...policy.writeRoots, ...policy.extraWritable] : [],
        protectSecrets: policy.protectSecrets,
        denyRead: policy.denyRead,
      });
      // Same name as the built-in tool: replaces it, keeps its rendering and the policy hook.
      pi.registerTool(
        createBashToolDefinition(ctx.cwd, {
          spawnHook: (spawn) => ({ ...spawn, command: sandbox.wrap(spawn.command) }),
        }),
      );
      ctx.ui.notify(sandbox.describe, "info");
    } catch (error) {
      const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
      ctx.ui.notify(`bash sandbox unavailable (${reason}); only the command filter applies`, "warning");
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!policy) return;
    const verdict = evaluateToolCall(event.toolName, event.input, policy, ctx.cwd);
    if (verdict.action === "allow") return;
    if (verdict.action === "ask") {
      const command = (event.input as { command?: unknown }).command;
      const subject = typeof command === "string" ? command : JSON.stringify(event.input);
      const approved =
        ctx.hasUI &&
        (await ctx.ui.confirm(`pi wants to run ${event.toolName}: ${subject.slice(0, 200)}`, verdict.reason, {
          timeout: policy.askTimeoutMs,
        }));
      if (approved) return;
      return { block: true, reason: `${POLICY_PREFIX} the lead agent did not approve (${verdict.reason}).` };
    }
    return { block: true, reason: `${POLICY_PREFIX} ${verdict.reason}.` };
  });

  pi.on("tool_result", (event, ctx) => {
    if (!policy || event.toolName !== "grep") return;
    const redact = (text: string) => redactSearch(text, event.input, policy, ctx.cwd);
    // The details of a truncated result repeat its text.
    const details = event.details as { truncation?: { content: string } } | undefined;
    return {
      content: event.content.map((block) => (block.type === "text" ? { ...block, text: redact(block.text) } : block)),
      details: details?.truncation
        ? { ...details, truncation: { ...details.truncation, content: redact(details.truncation.content) } }
        : details,
    };
  });

  pi.on("before_agent_start", () => {
    // A new prompt (task or follow-up) starts a new reporting cycle.
    reported = false;
    reminders = 0;
  });

  pi.on("tool_execution_end", (event) => {
    if (event.toolName === REPORT_TOOL && !event.isError) reported = true;
  });

  pi.on("agent_before_settle", (event) => {
    if (!delegated || reported || event.outcome !== "completed" || reminders >= MAX_REMINDERS) return;
    reminders += 1;
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType: REMINDER_TYPE,
          content: `You have not called ${REPORT_TOOL}. The lead agent only reads ${REPORT_TOOL}. Call it now with your complete report (use status "partial" or "blocked" if the task is not finished). Do not start new work.`,
          display: false,
        },
      ],
      continue: true,
    };
  });
}
