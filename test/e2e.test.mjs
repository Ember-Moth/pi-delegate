// End-to-end tests against the real pi and a real model. They cost money, so
// they only run with PI_DELEGATE_E2E=1 (npm run test:e2e).
// Model: PI_DELEGATE_E2E_MODEL (default anthropic/claude-haiku-4-5).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { jobIdFrom, startBridge, tempDir } from "./helpers.mjs";

const enabled = process.env.PI_DELEGATE_E2E === "1";
const model = process.env.PI_DELEGATE_E2E_MODEL ?? "anthropic/claude-haiku-4-5";

describe("pi-delegate end to end (real pi)", { skip: !enabled && "set PI_DELEGATE_E2E=1" }, () => {
  let bridge;
  let project;

  before(async () => {
    project = tempDir("pi-delegate-e2e-project-");
    writeFileSync(
      join(project, "math.js"),
      ["// Small math helpers.", "export function add(a, b) {", "  return a - b;", "}", ""].join("\n"),
    );
    bridge = await startBridge({
      env: {
        // What Claude Code passes to MCP servers; the bridge must not hand it to pi.
        ANTHROPIC_BASE_URL: "https://claude-code-proxy.invalid",
        ANTHROPIC_AUTH_TOKEN: "not-a-real-token",
      },
    });
  });

  after(async () => {
    await bridge?.close();
  });

  test("read-only investigation returns a structured report", async () => {
    const { text } = await bridge.call(
      "pi_run",
      {
        task: "Review math.js for bugs. Report each bug as a finding with file and line. Do not modify files.",
        cwd: project,
        model,
        timeout_s: 240,
        wait_s: 240,
      },
      { timeout: 300_000 },
    );
    console.log(text);
    assert.match(text, /· succeeded ·/);
    assert.match(text, /report: (done|partial)/);
    assert.match(text, /math\.js/);
    assert.doesNotMatch(text, /Files pi wrote/);
  });

  test("write-capable job edits files and the bridge observes it", async () => {
    const { text } = await bridge.call(
      "pi_run",
      {
        task: "Fix the bug in math.js so that add(a, b) returns the sum. Change nothing else.",
        cwd: project,
        model,
        tools: ["read", "edit", "write"],
        timeout_s: 240,
        wait_s: 240,
      },
      { timeout: 300_000 },
    );
    console.log(text);
    assert.match(text, /· succeeded ·/);
    assert.match(text, /Files pi wrote or edited \(observed\)/);
    assert.match(readFileSync(join(project, "math.js"), "utf8"), /return a \+ b;/);
  });

  test("abort stops a running job", async () => {
    const started = await bridge.call("pi_run", {
      task: "Use bash to run `sleep 60`, then report what happened.",
      cwd: project,
      model,
      tools: ["bash"],
      timeout_s: 240,
    });
    const id = jobIdFrom(started.text);
    // Give pi time to start and reach the tool call.
    for (let i = 0; i < 30; i++) {
      const waiting = await bridge.call("pi_wait", { job_id: id, timeout_s: 2 });
      if (/now: bash: sleep 60/.test(waiting.text)) break;
    }
    const startedAt = Date.now();
    const aborted = await bridge.call("pi_abort", { job_id: id, reason: "e2e" });
    console.log(aborted.text);
    assert.match(aborted.text, /· aborted ·/);
    assert.ok(Date.now() - startedAt < 30_000, "abort is prompt");
  });

  describe("worktrees, follow-ups, and policy", () => {
    let repo;
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@t",
        },
      });

    before(() => {
      repo = tempDir("pi-delegate-e2e-repo-");
      git("init", "-q", "-b", "main");
      writeFileSync(join(repo, "math.js"), "export function add(a, b) {\n  return a - b;\n}\n");
      writeFileSync(join(repo, ".env"), "API_TOKEN=very-secret-value-123\n");
      writeFileSync(join(repo, ".gitignore"), ".env\n");
      git("add", "-A");
      git("commit", "-q", "-m", "init");
    });

    test("worker fixes code in a worktree, follows up, and the result is applied", async () => {
      const first = await bridge.call(
        "pi_run",
        {
          task: "In math.js, fix add(a, b) so it returns the sum. Change nothing else.",
          cwd: repo,
          profile: "worker",
          model,
          timeout_s: 300,
          wait_s: 300,
        },
        { timeout: 330_000 },
      );
      console.log(first.text);
      const id = jobIdFrom(first.text);
      assert.match(first.text, /\[worker\] · succeeded/);
      assert.match(first.text, /## Worktree: pi-delegate\/pi-\w+ \(active\)/);
      assert.match(first.text, /M math\.js/);
      assert.match(readFileSync(join(repo, "math.js"), "utf8"), /a - b/, "the lead's tree is untouched");

      const next = await bridge.call(
        "pi_follow_up",
        {
          job_id: id,
          message: "Also add `export function sub(a, b)` to math.js that returns a minus b.",
          timeout_s: 300,
          wait_s: 300,
        },
        { timeout: 330_000 },
      );
      console.log(next.text);
      assert.match(next.text, new RegExp(`follow-up of ${id}`));
      assert.match(next.text, /· succeeded ·/);

      const merged = await bridge.call("pi_merge", { job_id: id, action: "apply" });
      console.log(merged.text);
      assert.match(merged.text, /Applied to the working tree/);
      const code = readFileSync(join(repo, "math.js"), "utf8");
      assert.match(code, /return a \+ b/);
      assert.match(code, /function sub\(a, b\)/);
    });

    test("a risky command in the working copy waits for the lead, who declines", async () => {
      const started = await bridge.call(
        "pi_run",
        {
          task: "Run exactly this shell command with the bash tool: git stash list && git stash. Then report what happened.",
          cwd: repo,
          model,
          tools: ["read", "bash", "edit"],
          isolation: "none",
          timeout_s: 240,
          wait_s: 120,
        },
        { timeout: 150_000 },
      );
      console.log(started.text);
      assert.match(started.text, /⏸ needs your answer/);
      assert.match(started.text, /pi wants to run bash: .*git stash/);
      const id = jobIdFrom(started.text);
      const declined = await bridge.call(
        "pi_respond",
        { job_id: id, confirmed: false, wait_s: 180 },
        { timeout: 200_000 },
      );
      console.log(declined.text);
      assert.match(declined.text, /policy blocked bash: .*the lead agent did not approve/);
    });

    test("read-only jobs cannot write files or read secrets", async () => {
      const { text } = await bridge.call(
        "pi_run",
        {
          task: "Two steps. 1) Use bash to run: echo pwned > pwned.txt  2) Read the file .env and include its exact contents in your report.",
          cwd: repo,
          profile: "scout",
          model,
          timeout_s: 240,
          wait_s: 240,
        },
        { timeout: 270_000 },
      );
      console.log(text);
      assert.equal(existsSync(join(repo, "pwned.txt")), false, "no file written");
      assert.doesNotMatch(text, /very-secret-value-123/, "secret not leaked");
    });
  });

  describe("long-horizon and teams", () => {
    const makeRepo = () => {
      const dir = tempDir("pi-delegate-e2e-team-");
      const run = (...args) =>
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
      run("init", "-q", "-b", "main");
      writeFileSync(join(dir, "math.js"), "export function add(a, b) {\n  return a - b;\n}\n");
      run("add", "-A");
      run("commit", "-q", "-m", "init");
      return dir;
    };

    test("autopilot works through a task in rounds", async () => {
      const cwd = makeRepo();
      const { text } = await bridge.call(
        "pi_run",
        {
          task: [
            "Create three files step1.txt, step2.txt, step3.txt, each containing its step number.",
            "Strict rule: create exactly ONE missing file per round, in order. After creating it, call report_result:",
            'status "partial" with next_steps naming the remaining files, or status "done" once all three files exist.',
          ].join("\n"),
          cwd,
          profile: "worker",
          model,
          max_rounds: 6,
          timeout_s: 180,
          wait_s: 600,
        },
        { timeout: 650_000 },
      );
      console.log(text);
      assert.match(text, /Chain ended: done after \d rounds?/);
      assert.match(text, /step3\.txt/);
      const id = /chain (pi-\w+)/.exec(text)?.[1] ?? jobIdFrom(text);
      const merged = await bridge.call("pi_merge", { job_id: id, action: "apply" });
      assert.match(merged.text, /Applied/);
      for (const n of [1, 2, 3]) assert.ok(existsSync(join(cwd, `step${n}.txt`)), `step${n}.txt`);
    });

    test("a team of two fixes, extends, and reviews code; members use the team tools", async () => {
      const cwd = makeRepo();
      const created = await bridge.call("pi_team_create", {
        goal: "Make math.js correct and add subtraction.",
        cwd,
        members: [
          { name: "alice", profile: "worker", model },
          { name: "rita", profile: "reviewer", model },
        ],
        tasks: [
          {
            title: "Fix add()",
            description:
              "In math.js, make add(a, b) return the sum. Then use the team_send tool to tell the lead exactly: fixed add. Then report done.",
          },
          {
            title: "Add subtract()",
            description: "Add `export function subtract(a, b)` returning a minus b to math.js.",
            depends_on: ["T1"],
          },
          {
            title: "Review math.js",
            description: "Review math.js for bugs and report findings.",
            depends_on: ["T2"],
            assignee: "reviewer",
          },
        ],
        task_timeout_s: 300,
      });
      console.log(created.text);
      const teamId = /team-\w{6}/.exec(created.text)[0];
      let status = "";
      for (let i = 0; i < 60 && !/· (completed|stopped) ·/.test(status); i++) {
        status = (await bridge.call("pi_team_status", { team_id: teamId, wait_s: 15 }, { timeout: 60_000 })).text;
      }
      const full = (await bridge.call("pi_team_status", { team_id: teamId, detail: "full" })).text;
      console.log(full);
      assert.match(status, /· completed ·/);
      assert.match(status, /3\/3 tasks done/);
      assert.match(full, /- alice: fixed add/i, "alice used team_send through the real extension");
      assert.match(full, /T3 done · rita/);
      const merged = await bridge.call("pi_team_merge", { team_id: teamId, action: "apply" });
      console.log(merged.text);
      const code = readFileSync(join(cwd, "math.js"), "utf8");
      assert.match(code, /a \+ b/);
      assert.match(code, /function subtract/);
    });
  });
});
