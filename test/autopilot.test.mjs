// Autopilot chains (fake pi): rounds, progress log, stop conditions, waiting across rounds.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { FAKE_PI, jobIdFrom, readLog, startBridge, tempDir } from "./helpers.mjs";

function setup(extraEnv = {}) {
  const logFile = join(tempDir("pi-delegate-fakelog-"), "fake-pi.log");
  return { logFile, env: { PI_DELEGATE_PI_BIN: FAKE_PI, FAKE_PI_LOG: logFile, ...extraEnv } };
}

function repo() {
  const dir = tempDir("pi-delegate-ap-repo-");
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
  writeFileSync(join(dir, "README.md"), "# x\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return dir;
}

describe("autopilot", () => {
  test("runs rounds until pi reports done, continuing the session and worktree", async () => {
    const { env, logFile } = setup();
    const bridge = await startBridge({ env });
    try {
      const cwd = repo();
      const { text } = await bridge.call("pi_run", {
        task: "Build it in steps [scenario:autopilot]",
        cwd,
        profile: "worker",
        max_rounds: 5,
        wait_s: 60,
      });
      assert.match(text, /· succeeded ·/);
      assert.match(text, /autopilot round 3\/5 \(chain pi-\w+\)/);
      assert.match(text, /## Autopilot: 3 rounds/);
      assert.match(text, /- 1\. pi-\w+ · partial · round 1 done/);
      assert.match(text, /- 3\. pi-\w+ · done · finished in round 3/);
      assert.match(text, /Chain ended: done after 3 rounds\./);
      assert.match(text, /## Worktree: pi-delegate\/pi-\w+ \(active\)/);
      assert.match(text, /3 files changed/, "all rounds share one worktree");
      const rootId = /chain (pi-\w+)/.exec(text)[1];

      // Rounds 2 and 3 continue the same pi session.
      const starts = readLog(logFile).filter((entry) => entry.kind === "start");
      assert.equal(starts.length, 3);
      assert.equal(starts[0].argv.includes("--session"), false);
      assert.ok(starts[1].argv.includes("--session") && starts[2].argv.includes("--session"));
      assert.equal(new Set(starts.map((start) => start.cwd)).size, 1, "same worktree");
      const round2 = readLog(logFile).filter((entry) => entry.kind === "command" && entry.type === "prompt")[1];
      assert.match(round2.message, /^Autopilot round 2 of at most 5\./);
      assert.match(round2.message, /Your next steps from the last report:\n- do round 2/);

      const progress = readFileSync(join(bridge.home, "threads", rootId, "progress.md"), "utf8");
      assert.match(progress, /## Round 1 · pi-\w+ · succeeded/);
      assert.match(progress, /## Round 3 · .*\n\nStatus: done/);

      // Waiting on the first round's id follows the chain; results too.
      const waited = await bridge.call("pi_wait", { job_id: rootId });
      assert.match(waited.text, /Chain ended: done after 3 rounds/);
      const jobs = await bridge.call("pi_jobs", {});
      assert.equal((jobs.text.match(/autopilot|pi-\w+/g) ?? []).length > 0, true);
    } finally {
      await bridge.close();
    }
  });

  test("fresh_context starts every round in a new session that reads the progress log", async () => {
    const { env, logFile } = setup({ FAKE_AUTOPILOT_DONE_AT: "2" });
    const bridge = await startBridge({ env });
    try {
      const { text } = await bridge.call("pi_run", {
        task: "Long job [scenario:autopilot]",
        cwd: repo(),
        profile: "worker",
        max_rounds: 4,
        fresh_context: true,
        wait_s: 60,
      });
      assert.match(text, /Chain ended: done after 2 rounds/);
      const starts = readLog(logFile).filter((entry) => entry.kind === "start");
      assert.equal(starts[1].argv.includes("--session"), false, "no session resume");
      const prompt = readLog(logFile).filter((entry) => entry.kind === "command" && entry.type === "prompt")[1].message;
      assert.match(prompt, /You start with a fresh context/);
      assert.match(prompt, /Original task:\nLong job \[scenario:autopilot\]/);
      assert.match(prompt, /Progress log \(.*progress\.md\):\n# Progress log/);
      const system = readFileSync(starts[1].argv[starts[1].argv.indexOf("--append-system-prompt") + 1], "utf8");
      assert.match(system, /Autopilot: this task may take many rounds \(at most 4\)/);
    } finally {
      await bridge.close();
    }
  });

  test("stops when rounds make no progress, or at the round limit", async () => {
    const stalled = await startBridge({ env: setup({ FAKE_AUTOPILOT_MODE: "stall" }).env });
    try {
      const { text } = await stalled.call("pi_run", {
        task: "[scenario:autopilot]",
        cwd: tempDir(),
        max_rounds: 10,
        wait_s: 60,
      });
      assert.match(text, /Chain ended: no progress in the last 2 rounds\./);
      assert.match(text, /## Autopilot: 3 rounds/);
    } finally {
      await stalled.close();
    }
    const limited = await startBridge({ env: setup({ FAKE_AUTOPILOT_DONE_AT: "99" }).env });
    try {
      const { text } = await limited.call("pi_run", {
        task: "[scenario:autopilot]",
        cwd: repo(),
        profile: "worker",
        max_rounds: 2,
        wait_s: 60,
      });
      assert.match(text, /Chain ended: reached the limit of 2 rounds\./);
    } finally {
      await limited.close();
    }
  });

  test("a follow-up can restart autopilot on a finished job", async () => {
    const { env } = setup({ FAKE_AUTOPILOT_DONE_AT: "2" });
    const bridge = await startBridge({ env });
    try {
      const cwd = repo();
      const first = jobIdFrom((await bridge.call("pi_run", { task: "[scenario:ok]", cwd, wait_s: 20 })).text);
      const { text } = await bridge.call("pi_follow_up", {
        job_id: first,
        message: "now continue [scenario:autopilot]",
        max_rounds: 3,
        wait_s: 60,
      });
      assert.match(text, /Chain ended: done after 2 rounds/);
      assert.ok(existsSync(join(bridge.home, "threads", first, "progress.md")), "one progress log per conversation");
      assert.match(
        readFileSync(join(bridge.home, "threads", first, "progress.md"), "utf8"),
        /## Start · .*\n[\s\S]*## Round 1 ·[\s\S]*## Round 2 ·/,
      );
    } finally {
      await bridge.close();
    }
  });
});
