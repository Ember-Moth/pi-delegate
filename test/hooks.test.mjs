// Tests for the Claude Code hooks (dist/hooks/*.mjs), fed real stdin JSON.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ROOT, tempDir } from "./helpers.mjs";

const TOOL = (name) => `mcp__plugin_pi-delegate_pi__${name}`;

function runHook(hook, input, env = {}) {
  const result = spawnSync(process.execPath, [join(ROOT, "dist", "hooks", `${hook}.mjs`)], {
    input: JSON.stringify(input),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim() ? JSON.parse(result.stdout) : undefined;
}

function writeJob(home, job) {
  const dir = join(home, "jobs", job.id);
  mkdirSync(dir, { recursive: true });
  const record = {
    spec: { task: "t", cwd: "/tmp", tools: ["read"], timeoutS: 60, isolation: "none", includeUncommitted: true },
    state: "running",
    createdAt: Date.now(),
    startedAt: Date.now() - 120_000,
    turns: 0,
    toolCalls: 0,
    recent: [],
    warnings: [],
    filesWritten: [],
    policyBlocks: 0,
    pendingInput: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
    paths: {},
    ...job,
  };
  writeFileSync(join(dir, "job.json"), JSON.stringify(record));
}

function gitRepo() {
  const repo = tempDir("pi-delegate-hookrepo-");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  return repo;
}

describe("PreToolUse hook", () => {
  const home = tempDir();
  const plain = tempDir("pi-delegate-plain-");
  const env = { PI_DELEGATE_HOME: home, CLAUDE_PROJECT_DIR: plain };
  const decision = (output) => output?.hookSpecificOutput?.permissionDecision;

  test("allows read-only status tools", () => {
    for (const name of ["pi_wait", "pi_result", "pi_jobs", "pi_profiles", "pi_team_status"]) {
      const output = runHook("pre-tool-use", { tool_name: TOOL(name), tool_input: { job_id: "pi-aaaaaa" } }, env);
      assert.equal(output.hookSpecificOutput.hookEventName, "PreToolUse");
      assert.equal(decision(output), "allow", name);
    }
    assert.equal(
      runHook(
        "pre-tool-use",
        { tool_name: TOOL("pi_wait"), tool_input: {} },
        { ...env, PI_DELEGATE_AUTO_ALLOW: "off" },
      ),
      undefined,
    );
  });

  test("leaves read-only and isolated jobs to normal permissions, or allows them in safe mode", () => {
    const repo = gitRepo();
    const readOnly = { tool_name: TOOL("pi_run"), tool_input: { task: "x", cwd: plain } };
    const worker = { tool_name: TOOL("pi_run"), tool_input: { task: "x", cwd: repo, profile: "worker" } };
    assert.equal(runHook("pre-tool-use", readOnly, env), undefined);
    assert.equal(runHook("pre-tool-use", worker, env), undefined);
    const safe = { ...env, PI_DELEGATE_AUTO_ALLOW: "safe" };
    assert.match(runHook("pre-tool-use", readOnly, safe).hookSpecificOutput.permissionDecisionReason, /read-only job/);
    assert.match(runHook("pre-tool-use", worker, safe).hookSpecificOutput.permissionDecisionReason, /isolated job/);
  });

  test("asks before a job may edit files without a worktree", () => {
    const repo = gitRepo();
    const explicit = runHook(
      "pre-tool-use",
      { tool_name: TOOL("pi_run"), tool_input: { task: "x", cwd: repo, profile: "worker", isolation: "none" } },
      { ...env, PI_DELEGATE_AUTO_ALLOW: "safe" },
    );
    assert.equal(decision(explicit), "ask");
    assert.match(
      explicit.hookSpecificOutput.permissionDecisionReason,
      /edit files directly in .*without a git worktree/,
    );
    const noRepo = runHook(
      "pre-tool-use",
      { tool_name: TOOL("pi_run"), tool_input: { task: "x", cwd: plain, tools: ["edit"] } },
      env,
    );
    assert.equal(decision(noRepo), "ask", "outside a repository the job cannot be isolated");
  });

  test("asks the user before Claude approves a request from pi", () => {
    writeJob(home, {
      id: "pi-bbbbbb",
      spec: {
        task: "t",
        cwd: "/work",
        tools: ["bash", "edit"],
        timeoutS: 60,
        isolation: "none",
        includeUncommitted: true,
      },
      pendingInput: [
        {
          id: "ui-1",
          method: "confirm",
          title: "pi wants to run bash: git reset --hard",
          message: "changes git state",
          at: 0,
          expiresAt: 0,
        },
      ],
    });
    const approve = runHook(
      "pre-tool-use",
      { tool_name: TOOL("pi_respond"), tool_input: { job_id: "pi-bbbbbb", confirmed: true } },
      env,
    );
    assert.equal(decision(approve), "ask");
    assert.match(
      approve.hookSpecificOutput.permissionDecisionReason,
      /approve "pi wants to run bash: git reset --hard" \(changes git state\) in job pi-bbbbbb, working in \/work/,
    );
    assert.equal(
      runHook(
        "pre-tool-use",
        { tool_name: TOOL("pi_respond"), tool_input: { job_id: "pi-bbbbbb", confirmed: false } },
        env,
      ),
      undefined,
    );
  });

  test("ignores other tools and invalid arguments", () => {
    assert.equal(runHook("pre-tool-use", { tool_name: "Bash", tool_input: { command: "ls" } }, env), undefined);
    assert.equal(
      runHook("pre-tool-use", { tool_name: TOOL("pi_run"), tool_input: { task: "x", profile: "nope" } }, env),
      undefined,
    );
    assert.equal(
      runHook(
        "pre-tool-use",
        { tool_name: TOOL("pi_merge"), tool_input: { job_id: "pi-aaaaaa", action: "apply" } },
        env,
      ),
      undefined,
    );
  });
});

describe("Stop hook", () => {
  const owner = (session) => ({ hostPid: process.pid, claudePid: 999_999, claudeSession: session });

  test("reminds about running, waiting, and unmerged jobs from this session only", () => {
    const home = tempDir();
    writeJob(home, { id: "pi-run001", owner: owner("s1"), activity: "bash: npm test" });
    writeJob(home, {
      id: "pi-ask001",
      owner: owner("s1"),
      pendingInput: [{ id: "ui-7", method: "confirm", title: "Allow rm -rf dist?", at: 0, expiresAt: 0 }],
    });
    writeJob(home, { id: "pi-other1", owner: owner("s2") });
    writeJob(home, { id: "pi-dead01", owner: { ...owner("s1"), hostPid: 999_999 } });
    writeJob(home, {
      id: "pi-done01",
      owner: owner("s1"),
      state: "succeeded",
      spec: {
        task: "t",
        cwd: "/r",
        tools: ["edit"],
        timeoutS: 60,
        isolation: "worktree",
        includeUncommitted: true,
        rootId: "pi-done01",
      },
    });
    mkdirSync(join(home, "worktrees"), { recursive: true });
    writeFileSync(
      join(home, "worktrees", "pi-done01.json"),
      JSON.stringify({
        rootId: "pi-done01",
        status: "active",
        branch: "pi-delegate/pi-done01",
        changes: { files: [{}, {}], insertions: 1, deletions: 0 },
      }),
    );

    const output = runHook("stop", { session_id: "s1", stop_hook_active: false }, { PI_DELEGATE_HOME: home });
    assert.equal(output.decision, "block");
    assert.match(output.reason, /Still running: pi-run001 \(running for 2m, now: bash: npm test\)/);
    assert.match(output.reason, /pi-ask001 asks: "Allow rm -rf dist\?" \(request_id ui-7\)/);
    assert.match(output.reason, /pi-done01 \(2 changed files on pi-delegate\/pi-done01\)/);
    assert.doesNotMatch(output.reason, /pi-other1|pi-dead01/);

    assert.equal(runHook("stop", { session_id: "s1", stop_hook_active: true }, { PI_DELEGATE_HOME: home }), undefined);
    assert.equal(runHook("stop", { session_id: "s3" }, { PI_DELEGATE_HOME: home }), undefined);

    // Each situation is mentioned once; a new question is a new situation.
    assert.equal(runHook("stop", { session_id: "s1" }, { PI_DELEGATE_HOME: home }), undefined, "no repeat reminder");
    writeJob(home, {
      id: "pi-run001",
      owner: owner("s1"),
      pendingInput: [{ id: "ui-9", method: "confirm", title: "Allow npm install?", at: 0, expiresAt: 0 }],
    });
    const again = runHook("stop", { session_id: "s1" }, { PI_DELEGATE_HOME: home });
    assert.match(again.reason, /pi-run001 asks: "Allow npm install\?"/);
    assert.doesNotMatch(again.reason, /pi-ask001|pi-done01/);
  });

  test("reminds about teams this session started", () => {
    const home = tempDir();
    mkdirSync(join(home, "teams", "team-abc123"), { recursive: true });
    const team = {
      id: "team-abc123",
      status: "completed",
      owner: owner("s1"),
      members: [{ name: "wes" }],
      tasks: [{ status: "done" }, { status: "done" }],
      messages: [{ to: "lead", seen: false, text: "done" }],
    };
    writeFileSync(join(home, "teams", "team-abc123", "team.json"), JSON.stringify(team));
    const output = runHook("stop", { session_id: "s1" }, { PI_DELEGATE_HOME: home });
    assert.match(output.reason, /Teams: team-abc123 \(completed, 2\/2 tasks done, 1 new message\(s\) for you\)/);
    assert.equal(runHook("stop", { session_id: "s1" }, { PI_DELEGATE_HOME: home }), undefined, "once per situation");
    writeFileSync(join(home, "teams", "team-abc123", "team.json"), JSON.stringify({ ...team, merged: "applied" }));
    assert.equal(runHook("stop", { session_id: "s1" }, { PI_DELEGATE_HOME: home }), undefined, "merged teams are done");
  });

  test("stays quiet without jobs", () => {
    assert.equal(runHook("stop", { session_id: "s1" }, { PI_DELEGATE_HOME: tempDir() }), undefined);
  });
});
