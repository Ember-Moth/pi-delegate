#!/usr/bin/env node
// Minimal stand-in for `pi --mode rpc`, driven by "[scenario:NAME]" in the task.
// Appends what it saw (argv, env, commands) to $FAKE_PI_LOG as JSON lines.
import { appendFileSync } from "node:fs";

const log = (entry) => {
  if (process.env.FAKE_PI_LOG)
    appendFileSync(process.env.FAKE_PI_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
};

const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  process.stdout.write(`${process.env.FAKE_PI_VERSION ?? "1.8.0"}\n`);
  process.exit(0);
}
log({
  kind: "start",
  argv,
  env: {
    PI_DELEGATE: process.env.PI_DELEGATE,
    PI_DELEGATE_JOB_ID: process.env.PI_DELEGATE_JOB_ID,
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
    KEEP_ME: process.env.KEEP_ME,
    PI_DELEGATE_POLICY: process.env.PI_DELEGATE_POLICY,
  },
  cwd: process.cwd(),
});

const modelIndex = argv.indexOf("--model");
if (modelIndex !== -1 && argv[modelIndex + 1] === "bad-model") {
  process.stderr.write("Error: Model not found: bad-model\n");
  process.exit(2);
}

// A real session file, so follow-ups (which need an existing file) can resume it.
const sessionDir = argv.includes("--session-dir") ? argv[argv.indexOf("--session-dir") + 1] : "/tmp";
const sessionFile = argv.includes("--session")
  ? argv[argv.indexOf("--session") + 1]
  : `${sessionDir}/fake-${process.pid}.jsonl`;
{
  const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
  mkdirSync(sessionDir, { recursive: true });
  if (!existsSync(sessionFile)) writeFileSync(sessionFile, "{}\n");
}

const out = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const usage = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { total: 0.001 } };

let aborted = false;
let steered = false;
let steerMessage = null;
let lastText = null;
let uiResolve = null;
let runDone = Promise.resolve();

function assistant(content, stopReason = "toolUse", extra = {}) {
  const message = { role: "assistant", content, provider: "fake", model: "fake-model", usage, stopReason, ...extra };
  out({ type: "message_start", message });
  out({ type: "message_end", message });
  const text = content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  if (text) lastText = text;
}

function tool(id, toolName, args, result = { content: [{ type: "text", text: "ok" }], details: {} }, isError = false) {
  out({ type: "tool_execution_start", toolCallId: id, toolName, args });
  out({ type: "tool_execution_end", toolCallId: id, toolName, result, isError, durationMs: 5 });
}

function report(status, summary, extra = {}) {
  const details = { status, summary, ...extra };
  tool("call-report", "report_result", details, { content: [{ type: "text", text: "delivered" }], details });
}

function settle(abortedRun = false) {
  out({ type: "agent_end", messages: [], willRetry: false });
  out({ type: "agent_settled", aborted: abortedRun });
}

async function loopUntil(predicate) {
  let turn = 0;
  while (!predicate()) {
    out({ type: "turn_start" });
    tool(`call-loop-${turn}`, "bash", { command: `step ${turn}` });
    out({ type: "turn_end", message: {}, toolResults: [] });
    turn += 1;
    await sleep(40);
  }
}

async function run(task) {
  const scenario = task.startsWith("Message from the lead agent:")
    ? "redirect"
    : (/\[scenario:([a-z-]+)\]/.exec(task)?.[1] ?? "ok");
  log({ kind: "scenario", scenario });
  out({ type: "agent_start" });
  out({ type: "turn_start" });
  switch (scenario) {
    case "ok":
      out({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "hm" } });
      assistant([{ type: "text", text: "Looking at the code." }]);
      tool("call-1", "read", { path: "src/a.ts" });
      tool("call-2", "write", { path: "out.txt" });
      out({ type: "turn_end", message: {}, toolResults: [] });
      out({ type: "turn_start" });
      report("done", "Everything works.", {
        findings: [{ file: "src/a.ts", line: 3, severity: "high", message: "Off by one" }],
        changed_files: ["out.txt"],
        tests: { ran: true, passed: true, summary: "4 passed" },
        next_steps: ["Ship it"],
        confidence: "high",
      });
      out({ type: "turn_end", message: {}, toolResults: [] });
      settle();
      return;
    case "redirect":
      report("done", `redirected: ${task}`);
      settle();
      return;
    case "free":
      // A model without pricing: tokens but zero cost.
      out({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "thinking" }],
          provider: "fake",
          model: "free-model",
          usage: { ...usage, cost: { total: 0 } },
          stopReason: "toolUse",
        },
      });
      report("done", "free");
      settle();
      return;
    case "noreport":
      assistant([{ type: "text", text: "Here is my plain answer." }], "stop");
      out({ type: "turn_end", message: {}, toolResults: [] });
      settle();
      return;
    case "error":
      assistant([], "error", { errorMessage: "429 rate limited by provider" });
      out({ type: "turn_end", message: {}, toolResults: [] });
      settle();
      return;
    case "crash":
      process.stderr.write("boom: fatal error in fake pi\n");
      process.exit(3);
      return;
    case "slow":
      tool("call-1", "read", { path: "big.ts" });
      out({ type: "tool_execution_start", toolCallId: "call-slow", toolName: "bash", args: { command: "sleep 1000" } });
      while (!aborted) await sleep(20);
      out({
        type: "tool_execution_end",
        toolCallId: "call-slow",
        toolName: "bash",
        result: { content: [] },
        isError: true,
      });
      assistant([{ type: "text", text: "Partial progress before abort." }], "aborted");
      settle(true);
      return;
    case "ui": {
      const answer = new Promise((resolve) => {
        uiResolve = resolve;
      });
      out({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Allow rm -rf?", message: "really?" });
      const response = await answer;
      report("done", `dialog answered: ${JSON.stringify(response)}`);
      settle();
      return;
    }
    case "select": {
      const answer = new Promise((resolve) => {
        uiResolve = resolve;
      });
      out({
        type: "extension_ui_request",
        id: "ui-2",
        method: "select",
        title: "Which database?",
        options: ["postgres", "sqlite"],
      });
      const response = await answer;
      report("done", `selected: ${JSON.stringify(response)}`);
      settle();
      return;
    }
    case "edit": {
      // Behave like a worker: change files in cwd (the worktree, when isolated).
      const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
      if (existsSync("math.js")) {
        writeFileSync("math.js", readFileSync("math.js", "utf8").replace("a - b", "a + b"));
        tool("call-e1", "edit", { path: "math.js" });
      }
      writeFileSync("NOTES.md", `written by fake pi in ${process.cwd()}\n`);
      tool("call-e2", "write", { path: "NOTES.md" });
      out({ type: "turn_end", message: {}, toolResults: [] });
      report("done", `edited files in ${process.cwd()}`, { changed_files: ["math.js", "NOTES.md"] });
      settle();
      return;
    }
    case "steer":
      await loopUntil(() => steered || aborted);
      if (aborted) return settle(true);
      report("done", `steered with: ${steerMessage}`);
      settle();
      return;
    case "policy":
      tool(
        "call-p1",
        "bash",
        { command: "git push" },
        {
          content: [
            { type: "text", text: "Blocked by pi-delegate policy: git push is never allowed in delegated jobs." },
          ],
        },
        true,
      );
      // An unrelated error that merely quotes the prefix must not count as a block.
      tool(
        "call-p2",
        "report_result",
        { status: "partial" },
        {
          content: [
            { type: "text", text: 'Invalid arguments: {"summary": "Blocked by pi-delegate policy: git push"}' },
          ],
        },
        true,
      );
      report("partial", "could not push");
      settle();
      return;
    case "session": {
      const session = argv.includes("--session") ? argv[argv.indexOf("--session") + 1] : null;
      const fork = argv.includes("--fork") ? argv[argv.indexOf("--fork") + 1] : null;
      report("done", `session=${session} fork=${fork} task=${task.slice(0, 40)}`);
      settle();
      return;
    }
    case "budget":
      await loopUntil(() => steered || aborted);
      if (aborted) return settle(true);
      report("partial", "Stopped at budget.", { next_steps: ["finish the rest"] });
      settle();
      return;
    case "budget-ignore":
      await loopUntil(() => aborted);
      settle(true);
      return;
    default:
      assistant([{ type: "text", text: `unknown scenario ${scenario}` }], "stop");
      settle();
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (line.trim()) void handle(JSON.parse(line));
  }
});
process.stdin.on("end", async () => {
  log({ kind: "stdin-end" });
  await runDone;
  process.exit(0);
});

async function handle(command) {
  log({ kind: "command", type: command.type, message: command.message });
  const respond = (data) => out({ type: "response", id: command.id, command: command.type, success: true, data });
  switch (command.type) {
    case "get_state":
      return respond({
        sessionId: "fake-session",
        sessionFile,
        model: { provider: "fake", id: "fake-model" },
        isStreaming: false,
      });
    case "prompt":
      aborted = false;
      respond({ disposition: "started" });
      runDone = run(command.message);
      return;
    case "steer":
      steered = true;
      steerMessage = command.message;
      return respond({ disposition: "queued" });
    case "abort":
      aborted = true;
      await runDone;
      return respond(undefined);
    case "get_session_stats":
      return respond({
        sessionFile,
        sessionId: "fake-session",
        tokens: { input: 1000, output: 200, cacheRead: 50, cacheWrite: 10, total: 1260 },
        cost: 0.0123,
      });
    case "get_last_assistant_text":
      return respond({ text: lastText });
    case "extension_ui_response":
      uiResolve?.(command);
      return;
    default:
      return out({
        type: "response",
        id: command.id,
        command: command.type,
        success: false,
        error: `unsupported: ${command.type}`,
      });
  }
}
