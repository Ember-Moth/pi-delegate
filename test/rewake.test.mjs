// The asyncRewake hook against a real daemon (fake pi): when it wakes Claude, and when it stays quiet.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { FAKE_PI, jobIdFrom, ROOT, startBridge, tempDir } from "./helpers.mjs";

const HOOK = join(ROOT, "dist", "hooks", "rewake.mjs");
const TOOL = (name) => `mcp__plugin_pi-delegate_pi__${name}`;
const env = { PI_DELEGATE_PI_BIN: FAKE_PI };

/** Run the hook like Claude Code does: JSON on stdin, resolve with its exit code and output. */
function rewake(home, input, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK], {
      env: { ...process.env, PI_DELEGATE_HOME: home, CLAUDE_CODE_SESSION_ATTENDED: "1", ...extraEnv },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify({ session_id: "s1", hook_event_name: "PostToolUse", ...input }));
  });
}

const started = (name, text, toolInput = {}) => ({
  tool_name: TOOL(name),
  tool_input: toolInput,
  tool_response: [{ type: "text", text }],
});

function repo() {
  const dir = tempDir("pi-delegate-rewake-repo-");
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# r\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return dir;
}

describe("asyncRewake hook", () => {
  test("wakes Claude when a job it started finishes", async () => {
    const bridge = await startBridge({ env });
    try {
      const run = await bridge.call("pi_run", { task: "[scenario:sleepy:800]", cwd: ROOT });
      const id = jobIdFrom(run.text);
      const result = await rewake(bridge.home, started("pi_run", run.text));
      assert.equal(result.status, 2, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout.split("\n")[0]), {
        rewakeSummary: `pi job ${id} succeeded — done: slept well`,
      });
      assert.match(result.stderr, new RegExp(`^pi job ${id} succeeded\\.\\n\\n${id} · succeeded`));
      assert.match(result.stderr, /## Summary\nslept well/);
      // Claude now has the result; another watcher stays quiet.
      const again = await rewake(bridge.home, started("pi_wait", "x", { job_id: id }));
      assert.equal(again.status, 0);
    } finally {
      await bridge.close();
    }
  });

  test("stays quiet when Claude got the result through pi_wait", async () => {
    const bridge = await startBridge({ env });
    try {
      const run = await bridge.call("pi_run", { task: "[scenario:sleepy:600]", cwd: ROOT });
      const id = jobIdFrom(run.text);
      const [hook, waited] = await Promise.all([
        rewake(bridge.home, started("pi_run", run.text)),
        bridge.call("pi_wait", { job_id: id, timeout_s: 20 }),
      ]);
      assert.match(waited.text, /· succeeded ·/);
      assert.equal(hook.status, 0, "no duplicate wake");
      assert.equal(hook.stderr, "");
    } finally {
      await bridge.close();
    }
  });

  test("wakes Claude for a question, then for the result after it answers", async () => {
    const bridge = await startBridge({ env });
    try {
      const run = await bridge.call("pi_run", { task: "[scenario:ui]", cwd: ROOT });
      const id = jobIdFrom(run.text);
      const asked = await rewake(bridge.home, started("pi_run", run.text));
      assert.equal(asked.status, 2);
      assert.match(
        JSON.parse(asked.stdout.split("\n")[0]).rewakeSummary,
        new RegExp(`pi job ${id} asks: Allow rm -rf\\?`),
      );
      assert.match(asked.stderr, /request_id "ui-1"/);
      // Seen questions do not wake again; answering re-arms a watcher (PostToolUse on pi_respond).
      const answer = bridge.call("pi_respond", { job_id: id, confirmed: false });
      const watcher = rewake(bridge.home, started("pi_respond", "Answered", { job_id: id }));
      await answer;
      const done = await watcher;
      assert.equal(done.status, 2);
      assert.match(done.stderr, /dialog answered/);
    } finally {
      await bridge.close();
    }
  });

  test("a newer watcher replaces an older one for the same job", async () => {
    const bridge = await startBridge({ env });
    try {
      const run = await bridge.call("pi_run", { task: "[scenario:sleepy:1500]", cwd: ROOT });
      const id = jobIdFrom(run.text);
      const first = rewake(bridge.home, started("pi_run", run.text));
      await new Promise((resolve) => setTimeout(resolve, 300));
      const second = rewake(bridge.home, started("pi_steer", "Sent", { job_id: id }));
      const [a, b] = await Promise.all([first, second]);
      assert.equal(a.status, 0, "superseded");
      assert.equal(b.status, 2);
      const otherSession = await rewake(bridge.home, { ...started("pi_wait", "x", { job_id: id }), session_id: "s2" });
      assert.equal(otherSession.status, 0, "the result was already delivered");
    } finally {
      await bridge.close();
    }
  });

  test("wakes once when an autopilot chain ends, not after every round", async () => {
    const bridge = await startBridge({ env: { ...env, FAKE_AUTOPILOT_DONE_AT: "3" } });
    try {
      const run = await bridge.call("pi_run", { task: "[scenario:autopilot]", cwd: tempDir(), max_rounds: 5 });
      const result = await rewake(bridge.home, started("pi_run", run.text));
      assert.equal(result.status, 2);
      assert.match(
        JSON.parse(result.stdout.split("\n")[0]).rewakeSummary,
        /^pi autopilot chain pi-\w+ ended — done: finished in round 3/,
      );
      assert.match(result.stderr, /## Autopilot: 3 rounds/);
    } finally {
      await bridge.close();
    }
  });

  test("wakes the lead for team news: messages, completion", async () => {
    const bridge = await startBridge({ env });
    try {
      const created = await bridge.call("pi_team_create", {
        goal: "g",
        cwd: repo(),
        members: [{ name: "wes", profile: "worker" }],
        tasks: [{ title: "Explore [scenario:team-add]" }, { title: "Slow [scenario:sleepy:3000]", depends_on: ["T1"] }],
      });
      const teamId = /team-\w{6}/.exec(created.text)[0];
      const first = await rewake(bridge.home, started("pi_team_create", created.text));
      assert.equal(first.status, 2);
      assert.match(first.stderr, /· active ·/, "woken while the team still works");
      assert.match(
        JSON.parse(first.stdout.split("\n")[0]).rewakeSummary,
        new RegExp(`pi team ${teamId}: 1 new message for you`),
      );
      assert.match(first.stderr, /- wes: I added a follow-up task/);
      const next = await rewake(bridge.home, started("pi_team_status", "x", { team_id: teamId }));
      assert.equal(next.status, 2);
      assert.match(JSON.parse(next.stdout.split("\n")[0]).rewakeSummary, /all tasks are done/);
      const status = await bridge.call("pi_team_status", { team_id: teamId });
      assert.match(status.text, /· completed ·/);
      const quiet = await rewake(bridge.home, started("pi_team_status", "x", { team_id: teamId }));
      assert.equal(quiet.status, 0, "nothing new");
    } finally {
      await bridge.close();
    }
  });

  test("does nothing unattended, without a daemon, for errors, or for other tools", async () => {
    const bridge = await startBridge({ env });
    try {
      const run = await bridge.call("pi_run", { task: "[scenario:sleepy:3000]", cwd: ROOT });
      const t0 = Date.now();
      const unattended = await rewake(bridge.home, started("pi_run", run.text), { CLAUDE_CODE_SESSION_ATTENDED: "0" });
      assert.equal(unattended.status, 0);
      assert.ok(Date.now() - t0 < 2000, "returns at once in claude -p");
      const error = await rewake(bridge.home, {
        ...started("pi_run", "unknown profile"),
        tool_response: { content: [{ type: "text", text: "x" }], isError: true },
      });
      assert.equal(error.status, 0);
      const other = await rewake(bridge.home, started("pi_jobs", run.text));
      assert.equal(other.status, 0);
      await bridge.call("pi_abort", { job_id: jobIdFrom(run.text) });
    } finally {
      await bridge.close();
    }
    const noDaemon = await rewake(tempDir(), started("pi_run", "pi-abcdef · running"));
    assert.equal(noDaemon.status, 0);
  });
});
