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

/** One request to the team host over its socket, as the real pi extension's team tools do. */
async function member(op, args) {
  const { connect } = await import("node:net");
  return new Promise((resolve, reject) => {
    const socket = connect(process.env.PI_DELEGATE_SOCKET);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("connect", () =>
      socket.write(
        `${JSON.stringify({
          id: "1",
          method: "member",
          params: {
            teamId: process.env.PI_DELEGATE_TEAM_ID,
            member: process.env.PI_DELEGATE_MEMBER,
            token: process.env.PI_DELEGATE_MEMBER_TOKEN,
            op,
            args,
          },
        })}\n`,
      ),
    );
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      socket.end();
      const record = JSON.parse(buffer.slice(0, buffer.indexOf("\n")));
      if (record.error) reject(new Error(record.error));
      else resolve(record.result);
    });
    socket.on("error", reject);
  });
}

function gitIn(...args) {
  return import("node:child_process").then(({ execFileSync }) =>
    execFileSync("git", args, {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "f",
        GIT_AUTHOR_EMAIL: "f@f",
        GIT_COMMITTER_NAME: "f",
        GIT_COMMITTER_EMAIL: "f@f",
      },
    }),
  );
}

async function run(task) {
  const autopilotRound = /^Autopilot round (\d+)/.exec(task);
  const marker = /\[scenario:([a-z-]+)(?::([^\]]+))?\]/.exec(task);
  const scenario = task.startsWith("Message from the lead agent:")
    ? "redirect"
    : autopilotRound
      ? "autopilot"
      : /Your task T\d+: Plan the work/.test(task)
        ? "plan"
        : task.includes("You have messages:")
          ? "messages"
          : (marker?.[1] ?? "ok");
  const param = marker?.[2];
  log({ kind: "scenario", scenario });
  out({ type: "agent_start" });
  out({ type: "turn_start" });
  const model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : undefined;
  if (model && (process.env.FAKE_PI_UNAVAILABLE ?? "").split(",").includes(model)) {
    // Like a subscription that ran out: the provider rejects the request before any work.
    assistant([], "error", {
      errorMessage:
        "The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets.",
    });
    settle();
    return;
  }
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
    case "autopilot": {
      // Round 1 carries the [scenario:autopilot] marker; later rounds get the continuation prompt.
      const round = autopilotRound ? Number(autopilotRound[1]) : 1;
      const mode = process.env.FAKE_AUTOPILOT_MODE ?? "progress";
      const doneAt = Number(process.env.FAKE_AUTOPILOT_DONE_AT ?? 3);
      log({ kind: "autopilot-round", round, fresh: task.includes("You start with a fresh context") });
      if (mode === "stall") {
        report("partial", "still looking", { next_steps: ["look harder"] });
      } else {
        const { writeFileSync } = await import("node:fs");
        writeFileSync(`round-${round}.txt`, `round ${round}\n`);
        tool(`call-r${round}`, "write", { path: `round-${round}.txt` });
        if (round >= doneAt) report("done", `finished in round ${round}`);
        else report("partial", `round ${round} done`, { next_steps: [`do round ${round + 1}`] });
      }
      settle();
      return;
    }
    case "team-edit":
    case "team-commit": {
      const { writeFileSync } = await import("node:fs");
      const file = param ?? "team.txt";
      writeFileSync(file, `written by ${process.env.PI_DELEGATE_MEMBER}\n`);
      tool("call-t1", "write", { path: file });
      if (scenario === "team-commit") {
        // Commits its work itself, with everything git sees in the worktree.
        await gitIn("add", "-A");
        await gitIn("commit", "-q", "-m", `add ${file}`);
      }
      report("done", `wrote ${file}`);
      settle();
      return;
    }
    case "team-conflict": {
      const { unlinkSync, writeFileSync } = await import("node:fs");
      const file = param ?? "shared.txt";
      const suffix = process.env.FAKE_CONFLICT_SUFFIX ?? "";
      const mode = process.env.FAKE_CONFLICT_MODE ?? "resolve";
      if (!task.includes("merge conflicts with the latest team branch")) {
        await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_CONFLICT_DELAY_MS ?? 0)));
        if (process.env.PI_DELEGATE_MEMBER === process.env.FAKE_CONFLICT_DELETER) unlinkSync(file);
        else writeFileSync(file, `version of ${process.env.PI_DELEGATE_MEMBER}\n${suffix}`);
        report("done", `wrote ${file}`);
      } else if (mode === "ignore") {
        // Leaves the conflict as it is.
        report("done", "did not look at the conflict");
      } else if (mode === "commit-markers") {
        await gitIn("add", file);
        await gitIn("commit", "-q", "--allow-empty", "-m", "merge");
        report("done", "committed the file with its markers");
      } else if (mode === "fail-first" && !task.includes("attempt 2 failed")) {
        tool("call-tc", "read", { path: file });
        assistant([], "error", { errorMessage: "something broke" });
      } else if (mode === "own-version") {
        // Resolved, but neither added nor committed; the file is as before the merge.
        writeFileSync(file, `version of ${process.env.PI_DELEGATE_MEMBER}\n${suffix}`);
        report("done", "kept my version");
      } else {
        // Resolve by keeping both versions.
        writeFileSync(file, `resolved by ${process.env.PI_DELEGATE_MEMBER}\n${suffix}`);
        await gitIn("add", file);
        await gitIn("commit", "-q", "--no-edit");
        report("done", `resolved the conflict in ${file}`);
      }
      settle();
      return;
    }
    case "team-add": {
      const added = await member("add_task", {
        title: "Follow-up [scenario:team-edit:followup.txt]",
        description: "found while working",
      });
      const sent = await member("send", { to: "lead", message: "I added a follow-up task" });
      const board = await member("board", {});
      log({ kind: "team-ops", added, sent, board });
      report("done", `added a task: ${added}`);
      settle();
      return;
    }
    case "team-block":
      report("blocked", "need credentials", { open_questions: ["Which API key should I use?"] });
      settle();
      return;
    case "team-bad-token": {
      process.env.PI_DELEGATE_MEMBER_TOKEN = "wrong";
      const outcome = await member("board", {}).then(
        () => "accepted",
        (error) => `rejected: ${error.message}`,
      );
      report("done", outcome);
      settle();
      return;
    }
    case "plan": {
      await member("add_task", { title: "Part A [scenario:team-edit:a.txt]", description: "write a" });
      await member("add_task", {
        title: "Part B [scenario:team-edit:b.txt]",
        description: "write b",
        depends_on: ["T2"],
      });
      report("done", "planned 2 tasks");
      settle();
      return;
    }
    case "messages":
      report("done", `read messages: ${/- (Message from [^\n]+)/.exec(task)?.[1] ?? "?"}`);
      settle();
      return;
    case "sleepy": {
      // Finishes on its own after `param` ms (default 1500).
      const until = Date.now() + Number(param ?? 1500);
      while (!aborted && Date.now() < until) await sleep(20);
      if (aborted) return settle(true);
      report("done", "slept well");
      settle();
      return;
    }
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
    case "slow-edit": {
      const { writeFileSync } = await import("node:fs");
      writeFileSync("partial.txt", "work in progress\n");
      tool("call-se", "write", { path: "partial.txt" });
      while (!aborted) await sleep(20);
      settle(true);
      return;
    }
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
  aborted = true; // like pi: an orderly shutdown ends the current run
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
