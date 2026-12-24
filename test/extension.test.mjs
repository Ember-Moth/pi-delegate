// Unit tests for pi/extensions/claude-bridge.ts against a minimal fake ExtensionAPI.
// Node imports the TypeScript file directly (type stripping).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { createGrepToolDefinition } from "@earendil-works/pi-coding-agent";
import { tempDir } from "./helpers.mjs";

const { default: claudeBridge, REPORT_TOOL, POLICY_PREFIX } = await import("../pi/extensions/claude-bridge.ts");

function load(activeTools = ["read", "bash", "report_result"]) {
  const tools = new Map();
  const handlers = new Map();
  const pi = {
    registerTool: (tool) => tools.set(tool.name, tool),
    getActiveTools: () => activeTools,
    on: (event, handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
  };
  claudeBridge(pi);
  const emit = (event, payload, ctx = {}) =>
    (handlers.get(event) ?? []).map((handler) => handler({ type: event, ...payload }, ctx));
  return { tools, emit };
}

const settleEvent = (outcome = "completed") => ({ entries: [], continue: false, outcome, context: {} });

describe("claude-bridge extension", () => {
  const original = { delegate: process.env.PI_DELEGATE, policy: process.env.PI_DELEGATE_POLICY };
  afterEach(() => {
    for (const [key, value] of [
      ["PI_DELEGATE", original.delegate],
      ["PI_DELEGATE_POLICY", original.policy],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("registers report_result with a terminating, JSON-clean result", async () => {
    const { tools } = load();
    const tool = tools.get(REPORT_TOOL);
    assert.ok(tool, "tool registered");
    assert.equal(tool.parameters.properties.status.enum.join(","), "done,partial,blocked");
    assert.deepEqual(tool.parameters.required.sort(), ["status", "summary"]);
    const result = await tool.execute("call-1", { status: "done", summary: "ok", details: undefined });
    assert.equal(result.terminate, true);
    assert.deepEqual(result.details, { status: "done", summary: "ok" });
  });

  test("reminds pi to report before settling, at most twice per run", () => {
    process.env.PI_DELEGATE = "1";
    const { emit } = load();
    emit("before_agent_start", {});
    const [first] = emit("agent_before_settle", settleEvent());
    assert.equal(first.continue, true);
    assert.equal(first.entries.length, 1);
    assert.equal(first.entries[0].type, "custom_message");
    assert.equal(first.entries[0].display, false);
    assert.match(first.entries[0].content, /report_result/);
    assert.equal(emit("agent_before_settle", settleEvent())[0].continue, true);
    assert.equal(emit("agent_before_settle", settleEvent())[0], undefined, "no third reminder");

    emit("before_agent_start", {});
    assert.equal(emit("agent_before_settle", settleEvent())[0].continue, true, "a new run resets the count");
  });

  test("keeps earlier proposed entries", () => {
    process.env.PI_DELEGATE = "1";
    const { emit } = load();
    const earlier = { type: "custom", customType: "other" };
    const [result] = emit("agent_before_settle", { ...settleEvent(), entries: [earlier] });
    assert.equal(result.entries[0], earlier);
    assert.equal(result.entries.length, 2);
  });

  test("does not remind after a report, after errors, or outside the bridge", () => {
    process.env.PI_DELEGATE = "1";
    let { emit } = load();
    emit("tool_execution_end", { toolName: REPORT_TOOL, isError: false });
    assert.equal(emit("agent_before_settle", settleEvent())[0], undefined);

    ({ emit } = load());
    assert.equal(emit("agent_before_settle", settleEvent("error"))[0], undefined);
    emit("tool_execution_end", { toolName: REPORT_TOOL, isError: true });
    assert.equal(emit("agent_before_settle", settleEvent())[0].continue, true, "a failed report does not count");

    delete process.env.PI_DELEGATE;
    ({ emit } = load());
    assert.equal(emit("agent_before_settle", settleEvent())[0], undefined);
  });

  test("applies the policy: deny, ask the lead, allow", async () => {
    process.env.PI_DELEGATE = "1";
    process.env.PI_DELEGATE_POLICY = JSON.stringify({ writeRoots: ["/tmp/work"], bash: "full", isolated: false });
    const { emit } = load();
    const asked = [];
    const ctx = (answer) => ({
      cwd: "/tmp/work",
      hasUI: true,
      ui: {
        confirm: async (title, message, options) => {
          asked.push({ title, message, options });
          return answer;
        },
      },
    });

    const [denied] = emit("tool_call", { toolName: "bash", input: { command: "git push" } }, ctx(true));
    assert.deepEqual(await denied, {
      block: true,
      reason: `${POLICY_PREFIX} git push is never allowed in delegated jobs.`,
    });

    const [refused] = emit("tool_call", { toolName: "bash", input: { command: "git reset --hard" } }, ctx(false));
    const refusal = await refused;
    assert.equal(refusal.block, true);
    assert.match(refusal.reason, /the lead agent did not approve/);
    assert.equal(asked[0].title, "pi wants to run bash: git reset --hard");
    assert.equal(asked[0].options.timeout, 600_000);

    const [approved] = emit("tool_call", { toolName: "bash", input: { command: "git reset --hard" } }, ctx(true));
    assert.equal(await approved, undefined);
    const [allowed] = emit("tool_call", { toolName: "read", input: { path: "src/a.ts" } }, ctx(true));
    assert.equal(await allowed, undefined);
  });

  test("pi's own grep does not return lines of secret files", async (t) => {
    try {
      execFileSync("rg", ["--version"], { stdio: "ignore" });
    } catch {
      return t.skip("ripgrep is not installed");
    }
    const dir = tempDir("pi-delegate-grep-");
    writeFileSync(join(dir, ".env"), "API_KEY=hunter2\n");
    writeFileSync(join(dir, "a.ts"), "// top\nconst key = env.API_KEY;\n// end\n");
    writeFileSync(join(dir, "daemon.token"), "API_KEY=token\n");
    process.env.PI_DELEGATE = "1";
    process.env.PI_DELEGATE_POLICY = JSON.stringify({
      writeRoots: [],
      bash: "read-only",
      denyRead: [join(dir, "daemon.token")],
    });
    const { emit } = load();
    const grep = createGrepToolDefinition(dir);
    const search = async (input) => {
      const [verdict] = emit("tool_call", { toolName: "grep", input }, { cwd: dir });
      if (await verdict) return "blocked";
      const result = await grep.execute("call-1", input, undefined, undefined, { cwd: dir });
      const [changed] = emit("tool_result", { toolName: "grep", input, isError: false, ...result }, { cwd: dir });
      return JSON.stringify({ ...result, ...(await changed) });
    };
    for (const input of [{}, { path: "." }, { path: dir }, { context: 1 }, { glob: "*" }, { limit: 1 }]) {
      const result = await search({ pattern: "API_KEY", ...input });
      assert.doesNotMatch(result, /hunter2|=token/, JSON.stringify(input));
    }
    const all = await search({ pattern: "API_KEY", context: 1 });
    assert.match(all, /a\.ts:2: const key = env\.API_KEY;\\na\.ts-3- \/\/ end/);
    assert.equal(await search({ pattern: "API_KEY", path: ".env" }), "blocked");

    // The details of a truncated result repeat its text.
    writeFileSync(join(dir, ".env"), "API_KEY=hunter2\n".repeat(5000));
    const truncated = await search({ pattern: "API_KEY", limit: 5000 });
    assert.match(truncated, /limit reached/);
    assert.doesNotMatch(truncated, /hunter2/);
  });

  test("has no policy outside the bridge", async () => {
    delete process.env.PI_DELEGATE;
    process.env.PI_DELEGATE_POLICY = JSON.stringify({ writeRoots: [], bash: "read-only" });
    const { emit } = load();
    const [result] = emit("tool_call", { toolName: "bash", input: { command: "git push" } }, { cwd: "/" });
    assert.equal(await result, undefined);
  });

  test("replaces bash with a sandboxed version when the platform supports it", async (t) => {
    if (process.platform !== "darwin") return t.skip("Seatbelt is macOS-only");
    process.env.PI_DELEGATE = "1";
    process.env.PI_DELEGATE_POLICY = JSON.stringify({ writeRoots: ["/tmp/work"], bash: "full" });
    const notices = [];
    const ctx = { cwd: "/tmp", ui: { notify: (message, type) => notices.push({ message, type }) } };

    let { tools, emit } = load();
    await Promise.all(emit("session_start", { reason: "startup" }, ctx));
    assert.equal(tools.get("bash")?.name, "bash", "bash override registered");
    assert.match(notices[0].message, /bash runs in a seatbelt sandbox: writes allowed in \/tmp\/work/);

    ({ tools, emit } = load(["read", "report_result"]));
    await Promise.all(emit("session_start", { reason: "startup" }, ctx));
    assert.equal(tools.has("bash"), false, "never adds bash to a job that does not have it");

    process.env.PI_DELEGATE_POLICY = JSON.stringify({ writeRoots: [], bash: "full", sandbox: "off" });
    ({ tools, emit } = load());
    await Promise.all(emit("session_start", { reason: "startup" }, ctx));
    assert.equal(tools.has("bash"), false, "sandbox off");
  });
});
