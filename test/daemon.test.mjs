// The background daemon: survives disconnects, recovers after a crash, replaces itself, authenticates.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { describe, test } from "node:test";
import { alive, daemonPid, FAKE_PI, jobIdFrom, startBridge, stopDaemon, tempDir } from "./helpers.mjs";

const env = { PI_DELEGATE_PI_BIN: FAKE_PI };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function repo() {
  const dir = tempDir("pi-delegate-daemon-repo-");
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
  writeFileSync(join(dir, "README.md"), "# d\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return dir;
}

async function killDaemonHard(home) {
  const pid = daemonPid(home);
  process.kill(pid, "SIGKILL");
  for (let i = 0; i < 100 && alive(pid); i++) await sleep(50);
}

/** One raw request on the daemon socket. */
function raw(home, record) {
  return new Promise((resolve, reject) => {
    const socket = connect(join(home, "daemon.sock"));
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(record)}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.includes("\n")) {
        socket.end();
        resolve(JSON.parse(buffer.slice(0, buffer.indexOf("\n"))));
      }
    });
    socket.on("error", reject);
  });
}

describe("daemon", () => {
  test("after a crash, interrupted jobs are marked, their worktree work is saved, and they can be resumed", async () => {
    const home = tempDir();
    const cwd = repo();
    const first = await startBridge({ home, env, keepDaemon: true });
    const id = jobIdFrom((await first.call("pi_run", { task: "[scenario:slow-edit]", cwd, profile: "worker" })).text);
    await first.call("pi_wait", { job_id: id, timeout_s: 1 });
    await first.close();
    await killDaemonHard(home);

    const second = await startBridge({ home, env });
    try {
      const result = await second.call("pi_result", { job_id: id });
      assert.match(result.text, /· aborted ·/);
      assert.match(result.text, /stopped: interrupted: pi-delegate stopped while the job ran/);
      assert.match(result.text, /A partial\.txt/, "the worktree's work was committed");
      const resumed = await second.call("pi_follow_up", { job_id: id, message: "continue [scenario:ok]", wait_s: 20 });
      assert.match(resumed.text, /· succeeded ·/);
      assert.match(resumed.text, new RegExp(`follow-up of ${id}`));
    } finally {
      await second.close();
    }
  });

  test("after a crash, active teams are paused and can be resumed", async () => {
    const home = tempDir();
    const first = await startBridge({ home, env, keepDaemon: true });
    const created = await first.call("pi_team_create", {
      goal: "g",
      cwd: repo(),
      members: [{ name: "wes", profile: "worker" }],
      tasks: [{ title: "Slow [scenario:slow]" }],
    });
    const teamId = /team-\w{6}/.exec(created.text)[0];
    await sleep(500);
    await first.close();
    await killDaemonHard(home);

    const second = await startBridge({ home, env });
    try {
      const status = await second.call("pi_team_status", { team_id: teamId });
      assert.match(status.text, /· paused ·/);
      assert.match(status.text, /status: pi-delegate stopped while the team was working/);
      assert.match(status.text, /T1 pending/);
      await second.call("pi_team_tasks", { team_id: teamId, update: [{ id: "T1", description: "[scenario:ok]" }] });
      const resumed = await second.call("pi_team_resume", { team_id: teamId });
      assert.match(resumed.text, /· active ·/);
    } finally {
      await second.close();
    }
  });

  test("an idle daemon with other settings is replaced; a busy one keeps serving with a note", async () => {
    const home = tempDir();
    const a = await startBridge({ home, env, keepDaemon: true });
    await a.call("pi_jobs", {});
    const firstPid = daemonPid(home);
    await a.close();

    const b = await startBridge({ home, env: { ...env, PI_DELEGATE_MAX_JOBS: "7" }, keepDaemon: true });
    await b.call("pi_jobs", {});
    const secondPid = daemonPid(home);
    assert.notEqual(secondPid, firstPid, "replaced");
    assert.equal(alive(firstPid), false);
    const running = jobIdFrom((await b.call("pi_run", { task: "[scenario:slow]", cwd: tempDir() })).text);

    const c = await startBridge({ home, env: { ...env, PI_DELEGATE_MAX_JOBS: "3" } });
    try {
      const listed = await c.call("pi_jobs", {});
      assert.match(
        listed.text,
        /^Note: the pi-delegate daemon \(pid \d+\) runs with other PI_DELEGATE_\* settings and has active work/,
      );
      assert.equal(daemonPid(home), secondPid, "kept while busy");
      await c.call("pi_abort", { job_id: running });
    } finally {
      await b.close();
      await c.close();
    }
  });

  test("the control socket requires the client token; member calls require a member token", async () => {
    const home = tempDir();
    const bridge = await startBridge({ home, env, keepDaemon: true });
    try {
      await bridge.call("pi_jobs", {});
      const noHello = await raw(home, { id: "1", method: "call", params: { tool: "pi_jobs", args: {} } });
      assert.equal(noHello.error, "say hello first");
      const badToken = await raw(home, { id: "1", method: "hello", params: { token: "nope" } });
      assert.equal(badToken.error, "invalid pi-delegate client token");
      const member = await raw(home, {
        id: "1",
        method: "member",
        params: { teamId: "team-aaaaaa", member: "x", token: "y", op: "board" },
      });
      assert.equal(member.error, "not a member of an active team");
      const token = readFileSync(join(home, "daemon.token"), "utf8").trim();
      const hello = await raw(home, { id: "1", method: "hello", params: { token } });
      assert.equal(hello.result.pid, daemonPid(home));
    } finally {
      await bridge.close();
    }
  });

  test("exits when idle", async () => {
    const home = tempDir();
    const bridge = await startBridge({ home, env: { ...env, PI_DELEGATE_DAEMON_IDLE_S: "1" }, keepDaemon: true });
    await bridge.call("pi_jobs", {});
    const pid = daemonPid(home);
    await bridge.close();
    for (let i = 0; i < 200 && alive(pid); i++) await sleep(50);
    assert.equal(alive(pid), false, "daemon exited after the idle period");
    await stopDaemon(home);
  });
});
