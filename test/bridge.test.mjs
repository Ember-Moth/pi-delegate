import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { alive, daemonPid, FAKE_PI, jobIdFrom, ROOT, readLog, startBridge, tempDir } from "./helpers.mjs";

const logFile = join(tempDir("pi-delegate-fakelog-"), "fake-pi.log");
const baseEnv = {
  PI_DELEGATE_PI_BIN: FAKE_PI,
  FAKE_PI_LOG: logFile,
  ANTHROPIC_BASE_URL: "https://claude-code-proxy.invalid",
  KEEP_ME: "kept",
};

function startsFor(jobId) {
  return readLog(logFile).filter((entry) => entry.kind === "start" && entry.env.PI_DELEGATE_JOB_ID === jobId);
}

describe("pi-delegate bridge (fake pi)", () => {
  let bridge;
  before(async () => {
    bridge = await startBridge({ env: baseEnv });
  });
  after(async () => {
    await bridge?.close();
  });

  test("lists its tools", async () => {
    const { tools } = await bridge.client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      "pi_abort",
      "pi_cleanup",
      "pi_follow_up",
      "pi_jobs",
      "pi_merge",
      "pi_profiles",
      "pi_respond",
      "pi_result",
      "pi_run",
      "pi_steer",
      "pi_team_create",
      "pi_team_merge",
      "pi_team_message",
      "pi_team_resume",
      "pi_team_status",
      "pi_team_stop",
      "pi_team_tasks",
      "pi_wait",
    ]);
  });

  test("runs a job to a structured report", async () => {
    const { text, isError } = await bridge.call("pi_run", {
      task: "Check the code [scenario:ok]",
      cwd: ROOT,
      name: "smoke",
      model: "fake-model",
      wait_s: 20,
    });
    assert.equal(isError, false, text);
    assert.match(text, /· succeeded ·/);
    assert.match(text, /report: done · confidence: high/);
    assert.match(text, /Everything works\./);
    assert.match(text, /\[high\] src\/a\.ts:3 — Off by one/);
    assert.match(text, /## Tests\npassed — 4 passed/);
    assert.match(text, /## Files pi wrote or edited \(observed\)\n- out\.txt/, "relative to cwd, matches the report");
    assert.match(text, /\$0\.012/, "final cost comes from get_session_stats");

    const id = jobIdFrom(text);
    const [start] = startsFor(id);
    assert.ok(start, "fake pi was started for the job");
    const argv = start.argv;
    assert.deepEqual(argv.slice(0, 2), ["--mode", "rpc"]);
    assert.equal(argv[argv.indexOf("--tools") + 1], "read,grep,find,ls,report_result");
    assert.match(argv[argv.indexOf("-e") + 1], /pi\/extensions\/claude-bridge\.ts$/);
    assert.ok(
      argv.indexOf("--no-extensions") !== -1 && argv.indexOf("--no-extensions") < argv.indexOf("-e"),
      "your own extensions stay out",
    );
    assert.equal(argv.filter((arg) => arg === "-e").length, 1);
    assert.equal(argv[argv.indexOf("--model") + 1], "fake-model");
    assert.equal(argv[argv.indexOf("--session-dir") + 1], join(bridge.home, "sessions"));
    const systemFile = argv[argv.indexOf("--append-system-prompt") + 1];
    assert.match(readFileSync(systemFile, "utf8"), /Delegated task mode/);
    assert.match(readFileSync(systemFile, "utf8"), /Your tools are read-only/);
    assert.equal(start.env.PI_DELEGATE, "1");
    assert.equal(start.env.ANTHROPIC_BASE_URL, undefined, "Claude Code provider variables are scrubbed");
    assert.equal(start.env.KEEP_ME, "kept");
    assert.equal(start.cwd, resolve(ROOT));

    const record = JSON.parse(readFileSync(join(bridge.home, "jobs", id, "job.json"), "utf8"));
    assert.equal(record.state, "succeeded");
    assert.equal(record.report.status, "done");
    assert.equal(record.usage.input, 1000);
    const events = readFileSync(join(bridge.home, "jobs", id, "events.jsonl"), "utf8");
    assert.match(events, /"agent_settled"/);
    assert.doesNotMatch(events, /"message_update"/, "streaming deltas are not logged");

    const full = await bridge.call("pi_result", { job_id: id, detail: "full" });
    assert.match(full.text, /## Activity/);
    assert.match(full.text, /✓ read: src\/a\.ts/);
    assert.match(full.text, /## Usage\ninput 1000 · output 200/);
  });

  test("falls back to the last message when pi does not report", async () => {
    const { text } = await bridge.call("pi_run", { task: "[scenario:noreport]", cwd: ROOT, wait_s: 20 });
    assert.match(text, /· succeeded ·/);
    assert.match(text, /pi did not call report_result/);
    assert.match(text, /Here is my plain answer\./);
  });

  test("reports provider errors as failed", async () => {
    const { text } = await bridge.call("pi_run", { task: "[scenario:error]", cwd: ROOT, wait_s: 20 });
    assert.match(text, /· failed ·/);
    assert.match(text, /error: 429 rate limited by provider/);
  });

  test("reports a crash with stderr", async () => {
    const { text } = await bridge.call("pi_run", { task: "[scenario:crash]", cwd: ROOT, wait_s: 20 });
    assert.match(text, /· failed ·/);
    assert.match(text, /pi exited unexpectedly \(code=3/);
    assert.match(text, /boom: fatal error in fake pi/);
  });

  test("reports a startup failure", async () => {
    const { text } = await bridge.call("pi_run", { task: "anything", cwd: ROOT, model: "bad-model", wait_s: 20 });
    assert.match(text, /· failed ·/);
    assert.match(text, /Model not found: bad-model/);
  });

  test("forwards pi's yes/no questions to the lead", async () => {
    const started = await bridge.call("pi_run", { task: "[scenario:ui]", cwd: ROOT, wait_s: 20 });
    assert.match(started.text, /⏸ needs your answer/);
    assert.match(started.text, /request_id "ui-1" \(confirm, cancelled automatically in \d+m\d+s\): Allow rm -rf\?/);
    assert.match(started.text, /confirmed: true or false/);
    const id = jobIdFrom(started.text);

    const wrongKind = await bridge.call("pi_respond", { job_id: id, value: "yes" });
    assert.equal(wrongKind.isError, true);
    assert.match(wrongKind.text, /yes\/no question; answer with confirmed/);
    const ambiguous = await bridge.call("pi_respond", { job_id: id, confirmed: true, cancel: true });
    assert.equal(ambiguous.isError, true);

    const answered = await bridge.call("pi_respond", { job_id: id, confirmed: false, wait_s: 20 });
    assert.match(answered.text, /Answered "Allow rm -rf\?"/);
    assert.match(answered.text, /· succeeded ·/);
    assert.match(answered.text, /dialog answered: .*"confirmed":false/);
  });

  test("forwards select questions and validates the answer", async () => {
    const started = await bridge.call("pi_run", { task: "[scenario:select]", cwd: ROOT, wait_s: 20 });
    assert.match(started.text, /options: "postgres", "sqlite"/);
    const id = jobIdFrom(started.text);
    const invalid = await bridge.call("pi_respond", { job_id: id, request_id: "ui-2", value: "mysql" });
    assert.match(invalid.text, /must be one of: postgres, sqlite/);
    const answered = await bridge.call("pi_respond", { job_id: id, request_id: "ui-2", value: "sqlite", wait_s: 20 });
    assert.match(answered.text, /selected: .*"value":"sqlite"/);
  });

  test("steers a running job", async () => {
    const started = await bridge.call("pi_run", { task: "[scenario:steer]", cwd: ROOT });
    const id = jobIdFrom(started.text);
    await bridge.call("pi_wait", { job_id: id, timeout_s: 1 });
    const steered = await bridge.call("pi_steer", { job_id: id, message: "focus on the parser" });
    assert.match(steered.text, /Sent to pi-/);
    const done = await bridge.call("pi_wait", { job_id: id, timeout_s: 20 });
    assert.match(done.text, /steered with: Message from the lead agent: focus on the parser/);
    const late = await bridge.call("pi_steer", { job_id: id, message: "too late" });
    assert.equal(late.isError, true);
    assert.match(late.text, /only running jobs can be steered/);
  });

  test("interrupts a long-running step and continues with the lead's message", async () => {
    const started = await bridge.call("pi_run", { task: "[scenario:slow]", cwd: ROOT });
    const id = jobIdFrom(started.text);
    await bridge.call("pi_wait", { job_id: id, timeout_s: 1 });
    const interrupted = await bridge.call("pi_steer", {
      job_id: id,
      message: "stop sleeping, check the parser",
      interrupt: true,
    });
    assert.match(interrupted.text, /pi was interrupted and continues with your message now/);
    const done = await bridge.call("pi_wait", { job_id: id, timeout_s: 20 });
    assert.match(done.text, /· succeeded ·/, "the aborted run did not end the job");
    assert.match(done.text, /redirected: Message from the lead agent: stop sleeping, check the parser/);
    const full = await bridge.call("pi_result", { job_id: id, detail: "full" });
    assert.match(full.text, /lead interrupted: stop sleeping/);
  });

  test("continues a finished job's session with a follow-up", async () => {
    const first = await bridge.call("pi_run", {
      task: "[scenario:session] first",
      cwd: ROOT,
      model: "fake-model",
      wait_s: 20,
    });
    const firstId = jobIdFrom(first.text);
    assert.match(first.text, /session=null fork=null/);
    const record = JSON.parse(readFileSync(join(bridge.home, "jobs", firstId, "job.json"), "utf8"));

    const next = await bridge.call("pi_follow_up", {
      job_id: firstId,
      message: "[scenario:session] second",
      wait_s: 20,
    });
    assert.match(next.text, new RegExp(`follow-up of ${firstId} \\(conversation ${firstId}\\)`));
    assert.match(next.text, new RegExp(`session=${record.sessionFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    const nextId = jobIdFrom(next.text.replace(firstId, ""));
    const [start] = startsFor(nextId);
    assert.equal(start.argv[start.argv.indexOf("--model") + 1], "fake-model");
    assert.equal(start.argv.includes("--name"), false, "resumed sessions keep their name");
    const system = readFileSync(start.argv[start.argv.indexOf("--append-system-prompt") + 1], "utf8");
    assert.match(system, /This is a follow-up in an existing session/);

    const jobs = await bridge.call("pi_jobs", { include_history: false });
    assert.match(jobs.text, new RegExp(`follow-up of ${firstId}`));
  });

  test("refuses follow-ups on running jobs and unknown jobs", async () => {
    const running = jobIdFrom((await bridge.call("pi_run", { task: "[scenario:slow]", cwd: ROOT })).text);
    const refused = await bridge.call("pi_follow_up", { job_id: running, message: "more" });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /use pi_steer/);
    await bridge.call("pi_abort", { job_id: running });
    const unknown = await bridge.call("pi_follow_up", { job_id: "pi-zzzzzz", message: "more" });
    assert.match(unknown.text, /unknown job/);
  });

  test("forks an existing pi session", async () => {
    const dir = tempDir();
    const sessionPath = join(dir, "mine.jsonl");
    writeFileSync(sessionPath, "{}\n");
    const { text } = await bridge.call("pi_run", {
      task: "[scenario:session]",
      cwd: ROOT,
      fork_session: sessionPath,
      wait_s: 20,
    });
    assert.match(text, new RegExp(`fork=${sessionPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    const missing = await bridge.call("pi_run", { task: "x", cwd: ROOT, fork_session: join(dir, "nope.jsonl") });
    assert.match(missing.text, /fork_session file not found/);
  });

  test("surfaces policy blocks as warnings", async () => {
    const { text } = await bridge.call("pi_run", { task: "[scenario:policy]", cwd: ROOT, wait_s: 20 });
    assert.match(text, /policy blocked bash: git push — git push is never allowed/);
    const id = jobIdFrom(text);
    const record = JSON.parse(readFileSync(join(bridge.home, "jobs", id, "job.json"), "utf8"));
    assert.equal(record.policyBlocks, 1);
  });

  test("applies profiles and lets arguments override them", async () => {
    const listed = await bridge.call("pi_profiles", {});
    for (const name of ["scout", "reviewer", "planner", "worker"])
      assert.match(listed.text, new RegExp(`^${name} \\(builtin\\)`, "m"));

    const { text } = await bridge.call("pi_run", {
      task: "[scenario:ok]",
      cwd: ROOT,
      profile: "reviewer",
      thinking: "low",
      wait_s: 20,
    });
    assert.match(text, /\[reviewer\] · succeeded/);
    const [start] = startsFor(jobIdFrom(text));
    assert.equal(start.argv[start.argv.indexOf("--tools") + 1], "read,grep,find,ls,bash,report_result");
    assert.equal(start.argv[start.argv.indexOf("--thinking") + 1], "low", "argument overrides the profile");
    const system = readFileSync(start.argv[start.argv.indexOf("--append-system-prompt") + 1], "utf8");
    assert.match(system, /senior code reviewer/);
    assert.match(system, /bash is limited to commands that do not change files/);
    const policy = JSON.parse(start.env.PI_DELEGATE_POLICY);
    assert.equal(policy.bash, "read-only");

    const unknown = await bridge.call("pi_run", { task: "x", cwd: ROOT, profile: "nope" });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /unknown profile "nope". Available: planner, reviewer, scout, worker/);
  });

  test("waits, reports progress, and aborts with partial state", async () => {
    const started = await bridge.call("pi_run", { task: "[scenario:slow]", cwd: ROOT });
    assert.match(started.text, /Call pi_wait/);
    const id = jobIdFrom(started.text);

    const waiting = await bridge.call("pi_wait", { job_id: id, timeout_s: 1 });
    assert.match(waiting.text, /Still running/);
    assert.match(waiting.text, /now: bash: sleep 1000/);
    assert.match(waiting.text, /✓ read: big\.ts/);

    const aborted = await bridge.call("pi_abort", { job_id: id, reason: "changed my mind" });
    assert.match(aborted.text, /· aborted ·/);
    assert.match(aborted.text, /stopped: aborted: changed my mind/);
    assert.match(aborted.text, /Partial progress before abort\./);
    assert.match(aborted.text, /## Last activity\n.*read: big\.ts/);

    const again = await bridge.call("pi_abort", { job_id: id });
    assert.match(again.text, /already finished \(aborted\)/);
  });

  test("enforces the time limit", async () => {
    const { text } = await bridge.call("pi_run", { task: "[scenario:slow]", cwd: ROOT, timeout_s: 5, wait_s: 30 });
    assert.match(text, /· timed out ·/);
    assert.match(text, /stopped: timed out after 5s/);
  });

  test("steers pi to wrap up at the turn budget", async () => {
    const { text } = await bridge.call("pi_run", { task: "[scenario:budget]", cwd: ROOT, max_turns: 2, wait_s: 20 });
    assert.match(text, /· succeeded ·/);
    assert.match(text, /report: partial/);
    assert.match(text, /budget reached \(\d+\/2 turns\); asked pi to wrap up/);
    const steers = readLog(logFile).filter((entry) => entry.kind === "command" && entry.type === "steer");
    assert.ok(steers.some((entry) => /^Budget reached/.test(entry.message)));
  });

  test("aborts when pi ignores the budget", async () => {
    const { text } = await bridge.call("pi_run", {
      task: "[scenario:budget-ignore]",
      cwd: ROOT,
      max_turns: 2,
      wait_s: 20,
    });
    assert.match(text, /· aborted ·/);
    assert.match(text, /stopped: budget exceeded/);
  });

  test("warns when a cost budget cannot be enforced", async () => {
    const free = await bridge.call("pi_run", { task: "[scenario:free]", cwd: ROOT, max_cost_usd: 1, wait_s: 20 });
    assert.match(free.text, /reports no cost .* max_cost_usd cannot be enforced/);
    const noBudget = await bridge.call("pi_run", { task: "[scenario:free]", cwd: ROOT, wait_s: 20 });
    assert.doesNotMatch(noBudget.text, /cannot be enforced/);
    const priced = await bridge.call("pi_run", { task: "[scenario:ok]", cwd: ROOT, max_cost_usd: 1, wait_s: 20 });
    assert.doesNotMatch(priced.text, /cannot be enforced/);
  });

  test("rejects bad input", async () => {
    const badCwd = await bridge.call("pi_run", { task: "x", cwd: "/definitely/not/here" });
    assert.equal(badCwd.isError, true);
    assert.match(badCwd.text, /cwd is not a directory/);
    const unknown = await bridge.call("pi_wait", { job_id: "pi-zzzzzz" });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /unknown job/);
  });
});

describe("queueing and history", () => {
  test("queues beyond the concurrency limit", async () => {
    const bridge = await startBridge({ env: { ...baseEnv, PI_DELEGATE_MAX_JOBS: "1" } });
    try {
      const slow = jobIdFrom((await bridge.call("pi_run", { task: "[scenario:slow]", cwd: ROOT })).text);
      const second = await bridge.call("pi_run", { task: "[scenario:ok]", cwd: ROOT });
      assert.match(second.text, /queued at position 1/);
      const queuedId = jobIdFrom(second.text);
      const stillQueued = await bridge.call("pi_wait", { job_id: queuedId, timeout_s: 1 });
      assert.match(stillQueued.text, /· queued/);

      await bridge.call("pi_abort", { job_id: slow });
      const done = await bridge.call("pi_wait", { job_id: queuedId, timeout_s: 20 });
      assert.match(done.text, /· succeeded ·/);

      const jobs = await bridge.call("pi_jobs", { include_history: false });
      assert.match(jobs.text, new RegExp(`${queuedId} · succeeded`));
      assert.match(jobs.text, new RegExp(`${slow} · aborted`));
    } finally {
      await bridge.close();
    }
  });

  test("aborting a queued job never starts it", async () => {
    const bridge = await startBridge({ env: { ...baseEnv, PI_DELEGATE_MAX_JOBS: "1" } });
    try {
      const slow = jobIdFrom((await bridge.call("pi_run", { task: "[scenario:slow]", cwd: ROOT })).text);
      const queued = jobIdFrom((await bridge.call("pi_run", { task: "[scenario:ok]", cwd: ROOT })).text);
      const aborted = await bridge.call("pi_abort", { job_id: queued });
      assert.match(aborted.text, /· aborted/);
      assert.equal(startsFor(queued).length, 0);
      await bridge.call("pi_abort", { job_id: slow });
    } finally {
      await bridge.close();
    }
  });

  test("cancels dialogs at once in cancel mode", async () => {
    const bridge = await startBridge({ env: { ...baseEnv, PI_DELEGATE_UI_MODE: "cancel" } });
    try {
      const { text } = await bridge.call("pi_run", { task: "[scenario:ui]", cwd: ROOT, wait_s: 20 });
      assert.match(text, /· succeeded ·/);
      assert.match(text, /dialog answered: .*"cancelled":true/);
      assert.match(text, /auto-cancelled a confirm dialog from a pi extension: Allow rm -rf\?/);
    } finally {
      await bridge.close();
    }
  });

  test("cancels unanswered dialogs after the timeout", async () => {
    const bridge = await startBridge({ env: { ...baseEnv, PI_DELEGATE_UI_TIMEOUT_S: "1" } });
    try {
      const started = await bridge.call("pi_run", { task: "[scenario:ui]", cwd: ROOT, wait_s: 20 });
      assert.match(started.text, /needs your answer/);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const done = await bridge.call("pi_wait", { job_id: jobIdFrom(started.text), timeout_s: 20 });
      assert.match(done.text, /dialog answered: .*"cancelled":true/);
      assert.match(done.text, /nobody answered "Allow rm -rf\?" within 1s/);
    } finally {
      await bridge.close();
    }
  });

  test("loads configured and profile extensions", async () => {
    const home = tempDir();
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(home, "profiles"), { recursive: true });
    writeFileSync(
      join(home, "profiles", "jira.md"),
      "---\ndescription: with jira\nextensions: [/ext/jira.ts]\n---\nRole.",
    );
    const listed = await startBridge({ home, env: { ...baseEnv, PI_DELEGATE_PI_EXTENSIONS: "builtin:mcp" } });
    try {
      const { text } = await listed.call("pi_run", { task: "[scenario:ok]", cwd: ROOT, profile: "jira", wait_s: 20 });
      const argv = startsFor(jobIdFrom(text))[0].argv;
      assert.ok(argv.includes("--no-extensions"));
      const loaded = argv.flatMap((arg, i) => (arg === "-e" ? [argv[i + 1]] : []));
      assert.equal(loaded.length, 3);
      assert.deepEqual(loaded.slice(1), ["builtin:mcp", "/ext/jira.ts"]);
      assert.match((await listed.call("pi_profiles", {})).text, /extensions \/ext\/jira\.ts/);
    } finally {
      await listed.close();
    }
    const all = await startBridge({ env: { ...baseEnv, PI_DELEGATE_PI_EXTENSIONS: "all" } });
    try {
      const { text } = await all.call("pi_run", { task: "[scenario:ok]", cwd: ROOT, wait_s: 20 });
      assert.equal(startsFor(jobIdFrom(text))[0].argv.includes("--no-extensions"), false);
    } finally {
      await all.close();
    }
  });

  test("checks the pi version", async () => {
    const old = await startBridge({ env: { ...baseEnv, FAKE_PI_VERSION: "1.2.3" } });
    try {
      const { text, isError } = await old.call("pi_run", { task: "[scenario:ok]", cwd: ROOT, wait_s: 20 });
      assert.equal(isError, false, "an old pi still runs, with a warning");
      assert.match(text, /^Note: pi 1\.2\.3 is older than 1\.8\.0/);
    } finally {
      await old.close();
    }
    const missing = await startBridge({ env: { ...baseEnv, PI_DELEGATE_PI_BIN: "/nonexistent/pi" } });
    try {
      const { text, isError } = await missing.call("pi_run", { task: "x", cwd: ROOT });
      assert.equal(isError, true);
      assert.match(text, /could not run \/nonexistent\/pi --version .*Set PI_DELEGATE_PI_BIN/);
    } finally {
      await missing.close();
    }
  });

  test("results survive a bridge restart", async () => {
    const home = tempDir();
    const first = await startBridge({ home, env: baseEnv });
    const id = jobIdFrom((await first.call("pi_run", { task: "[scenario:ok]", cwd: ROOT, wait_s: 20 })).text);
    await first.close();

    const second = await startBridge({ home, env: baseEnv });
    try {
      const result = await second.call("pi_result", { job_id: id });
      assert.match(result.text, /Everything works\./);
      const waited = await second.call("pi_wait", { job_id: id });
      assert.match(waited.text, /· succeeded ·/);
      const jobs = await second.call("pi_jobs", {});
      assert.match(jobs.text, new RegExp(id));
    } finally {
      await second.close();
    }
  });

  test("jobs keep running when Claude Code disconnects, and the next session sees them", async () => {
    const home = tempDir();
    const first = await startBridge({ home, env: baseEnv, keepDaemon: true });
    const id = jobIdFrom((await first.call("pi_run", { task: "[scenario:slow]", cwd: ROOT })).text);
    await first.call("pi_wait", { job_id: id, timeout_s: 1 });
    const [start] = startsFor(id);
    await first.close();
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(alive(start.pid), "pi keeps running in the daemon after the bridge exits");

    const second = await startBridge({ home, env: baseEnv });
    try {
      const status = await second.call("pi_wait", { job_id: id, timeout_s: 1 });
      assert.match(status.text, /Still running/);
      const aborted = await second.call("pi_abort", { job_id: id });
      assert.match(aborted.text, /· aborted ·/);
    } finally {
      await second.close();
    }
  });

  test("in-process mode stops jobs with the bridge", async () => {
    const home = tempDir();
    const bridge = await startBridge({ home, env: { ...baseEnv, PI_DELEGATE_DAEMON: "0" } });
    const id = jobIdFrom((await bridge.call("pi_run", { task: "[scenario:slow]", cwd: ROOT })).text);
    await bridge.call("pi_wait", { job_id: id, timeout_s: 1 });
    const [start] = startsFor(id);
    assert.equal(daemonPid(home), undefined, "no daemon in in-process mode");
    await bridge.close();
    for (let i = 0; i < 50 && alive(start.pid); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(alive(start.pid), false, "fake pi exited with the bridge");
    assert.ok(existsSync(join(home, "jobs", id, "job.json")));
  });
});
