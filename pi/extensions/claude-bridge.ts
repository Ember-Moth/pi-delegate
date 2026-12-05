/**
 * pi-delegate: pi side of the Claude Code bridge.
 *
 * Loaded with `-e` into every pi process the pi-delegate MCP bridge starts.
 * - Registers `report_result`, the structured final report the lead agent reads.
 * - Before pi settles, reminds it (at most twice per run) when it tries to
 *   finish without calling `report_result`.
 * - Applies the tool policy in PI_DELEGATE_POLICY (see policy.ts): blocks
 *   some calls, and asks the lead agent (through an RPC dialog) about others.
 * - Runs bash in an OS sandbox (see sandbox.ts) when the platform supports it.
 *
 * The reminder and policy only run when PI_DELEGATE=1 (set by the bridge), so
 * loading this file elsewhere just adds the tool.
 */
import { StringEnum } from "@earendil-works/pi-ai";
import { createBashToolDefinition, defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { evaluateToolCall, parsePolicy } from "./policy.ts";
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

export default function claudeBridge(pi: ExtensionAPI): void {
  const delegated = process.env.PI_DELEGATE === "1";
  const policy = delegated ? parsePolicy(process.env.PI_DELEGATE_POLICY) : undefined;
  let reported = false;
  let reminders = 0;

  pi.registerTool(reportTool);

  pi.on("session_start", async (_event, ctx) => {
    if (!policy || policy.sandbox === "off" || !pi.getActiveTools().includes("bash")) return;
    try {
      const sandbox = await createSandbox({
        writable: policy.bash === "full" ? [...policy.writeRoots, ...policy.extraWritable] : [],
        protectSecrets: policy.protectSecrets,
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
