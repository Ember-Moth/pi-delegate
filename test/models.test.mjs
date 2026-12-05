// Model selection: the default profile, fallback lists, cooldown, and team members switching models.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { FAKE_PI, ROOT, readLog, startBridge, tempDir } from "./helpers.mjs";

function setup(extraEnv = {}) {
  const home = tempDir();
  const logFile = join(tempDir("pi-delegate-fakelog-"), "fake-pi.log");
  mkdirSync(join(home, "profiles"), { recursive: true });
  const profile = (name, body) => writeFileSync(join(home, "profiles", `${name}.md`), body);
  return { home, logFile, profile, env: { PI_DELEGATE_PI_BIN: FAKE_PI, FAKE_PI_LOG: logFile, ...extraEnv } };
}

const modelsUsed = (logFile) =>
  readLog(logFile)
    .filter((entry) => entry.kind === "start")
    .map((entry) => entry.argv[entry.argv.indexOf("--model") + 1]);

describe("models", () => {
  test("a default profile sets the model for jobs that name no profile", async () => {
    const { home, logFile, profile, env } = setup();
    profile("default", "---\ndescription: cheap by default\nmodel: [fast/a, cheap/b]\n---\n");
    const bridge = await startBridge({ home, env });
    try {
      const { text } = await bridge.call("pi_run", { task: "[scenario:ok]", cwd: ROOT, wait_s: 20 });
      assert.match(text, /· succeeded ·/);
      assert.doesNotMatch(text, /\[default\]/, "not shown as a named profile");
      assert.deepEqual(modelsUsed(logFile), ["fast/a"]);
      const start = readLog(logFile).find((entry) => entry.kind === "start");
      assert.equal(
        start.argv[start.argv.indexOf("--tools") + 1],
        "read,grep,find,ls,report_result",
        "tools stay read-only",
      );
      const explicit = await bridge.call("pi_run", { task: "[scenario:ok]", cwd: ROOT, model: "mine/x", wait_s: 20 });
      assert.match(explicit.text, /· succeeded ·/);
      assert.equal(modelsUsed(logFile).at(-1), "mine/x", "an explicit model wins and has no fallbacks");
    } finally {
      await bridge.close();
    }
  });

  test("an unavailable model falls back to the next one, and stays skipped for a while", async () => {
    const { home, logFile, profile, env } = setup({ FAKE_PI_UNAVAILABLE: "sub/a,sub/b" });
    profile("worker", "---\nextends: worker\nmodel: [sub/a, sub/b, paid/c]\n---\n");
    const bridge = await startBridge({ home, env });
    try {
      const run = await bridge.call("pi_run", {
        task: "[scenario:ok]",
        cwd: tempDir(),
        profile: "worker",
        isolation: "none",
        wait_s: 30,
      });
      assert.match(run.text, /\[worker\] · succeeded ·/);
      assert.match(
        run.text,
        /retry of pi-\w+ with paid\/c: sub\/b was unavailable \(The ChatGPT user has reached their Subscription Sharing usage limit/,
      );
      assert.deepEqual(modelsUsed(logFile), ["sub/a", "sub/b", "paid/c"]);
      // Waiting on the first job follows the retries.
      const first = /retry of (pi-\w+)/.exec(run.text)[1];
      const root = (await bridge.call("pi_result", { job_id: first })).text;
      assert.match(root, /· succeeded ·/);

      const second = await bridge.call("pi_run", {
        task: "[scenario:ok]",
        cwd: tempDir(),
        profile: "worker",
        isolation: "none",
        wait_s: 30,
      });
      assert.match(second.text, /· succeeded ·/);
      assert.doesNotMatch(second.text, /retry of/, "cooling models were skipped up front");
      assert.equal(modelsUsed(logFile).at(-1), "paid/c");
    } finally {
      await bridge.close();
    }
  });

  test("real task failures are not retried on another model", async () => {
    const { home, logFile, profile, env } = setup();
    profile("worker", "---\nextends: worker\nmodel: [sub/a, paid/c]\n---\n");
    const bridge = await startBridge({ home, env });
    try {
      const { text } = await bridge.call("pi_run", {
        task: "[scenario:crash]",
        cwd: tempDir(),
        profile: "worker",
        isolation: "none",
        wait_s: 30,
      });
      assert.match(text, /· failed ·/);
      assert.deepEqual(modelsUsed(logFile), ["sub/a"]);
    } finally {
      await bridge.close();
    }
  });

  test("a team member switches to its next model without spending an attempt", async () => {
    const { home, logFile, profile, env } = setup({ FAKE_PI_UNAVAILABLE: "sub/a" });
    profile("worker", "---\nextends: worker\nmodel: [sub/a, paid/c]\n---\n");
    const bridge = await startBridge({ home, env });
    try {
      const repo = tempDir("pi-delegate-models-repo-");
      const git = (...args) =>
        execFileSync("git", args, {
          cwd: repo,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "t",
            GIT_AUTHOR_EMAIL: "t@t",
            GIT_COMMITTER_NAME: "t",
            GIT_COMMITTER_EMAIL: "t@t",
          },
        });
      git("init", "-q", "-b", "main");
      writeFileSync(join(repo, "README.md"), "# m\n");
      git("add", "-A");
      git("commit", "-q", "-m", "init");
      const created = await bridge.call("pi_team_create", {
        goal: "g",
        cwd: repo,
        members: [{ name: "wes", profile: "worker" }],
        tasks: [{ title: "Write [scenario:team-edit:x.txt]" }],
      });
      const id = /team-\w{6}/.exec(created.text)[0];
      let status = "";
      for (let i = 0; i < 20 && !/· completed ·/.test(status); i++) {
        status = (await bridge.call("pi_team_status", { team_id: id, wait_s: 2, detail: "full" })).text;
      }
      assert.match(status, /1\/1 tasks done/);
      assert.match(status, /sub\/a unavailable .*wes switches to paid\/c/);
      assert.doesNotMatch(status, /attempt \d/, "no attempt was spent");
      assert.deepEqual(modelsUsed(logFile), ["sub/a", "paid/c"]);
      const profiles = await bridge.call("pi_profiles", {});
      assert.match(profiles.text, /worker \(user\).*\n.*model sub\/a → paid\/c/);
    } finally {
      await bridge.close();
    }
  });
});
