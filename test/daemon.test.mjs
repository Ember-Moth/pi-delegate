// The background daemon: survives disconnects, recovers after a crash, replaces itself, authenticates.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { describe, test } from "node:test";
import { alive, BRIDGE, daemonPid, FAKE_PI, jobIdFrom, startBridge, stopDaemon, tempDir } from "./helpers.mjs";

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

/** A process that has nothing to do with pi-delegate, as after a reboot that reused the daemon's pid. */
function foreignProcess(t) {
  const child = spawn("sleep", ["120"], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  return child.pid;
}

function writeLock(home, pid) {
  mkdirSync(join(home, "daemon.lock"), { recursive: true });
  writeFileSync(join(home, "daemon.lock", "pid"), `${pid}\n`);
}

/** Run the daemon directly, without a bridge. */
function spawnDaemon(t, home, command = process.execPath, args = [BRIDGE, "--daemon"]) {
  const child = spawn(command, args, {
    stdio: "ignore",
    env: { ...process.env, ...env, PI_DELEGATE_HOME: home, PI_DELEGATE_NOTIFY: "0", PI_DELEGATE_KEEP_AWAKE: "0" },
  });
  t.after(() => child.kill("SIGKILL"));
  return child;
}

async function until(condition, what) {
  for (let i = 0; i < 200; i++) {
    if (await condition()) return;
    await sleep(50);
  }
  throw new Error(`timed out: ${what}`);
}

const listening = (home) =>
  raw(home, { id: "1", method: "nothing" }).then(
    () => true,
    () => false,
  );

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

  test("after a crash, members of a stopped team no longer count as working", async () => {
    const home = tempDir();
    const first = await startBridge({ home, env, keepDaemon: true });
    const created = await first.call("pi_team_create", {
      goal: "Stopped before the crash",
      cwd: repo(),
      members: [{ name: "wes", profile: "worker" }],
      tasks: [{ title: "Interrupted", description: "[scenario:slow]" }],
    });
    const id = /team-\w{6}/.exec(created.text)[0];
    const team = () => JSON.parse(readFileSync(join(home, "teams", id, "team.json"), "utf8"));
    await until(() => team().members[0].currentJob, "the member works");
    await first.call("pi_team_stop", { team_id: id, reason: "enough for today" });
    assert.ok(team().members[0].currentJob, "without now, running work goes on");
    await first.close();
    await killDaemonHard(home);

    const second = await startBridge({ home, env });
    try {
      await second.call("pi_team_status", { team_id: id });
      const { status, statusReason, members, tasks } = team();
      assert.deepEqual([status, statusReason], ["stopped", "enough for today"], "still stopped, not paused");
      assert.equal(members[0].status, "stopped");
      assert.equal(members[0].currentJob, undefined);
      assert.equal(tasks[0].status, "pending");
      assert.match(tasks[0].notes.at(-1).text, /interrupted when pi-delegate stopped/);

      // It can be resumed (and its member works again), and merged.
      await second.call("pi_team_tasks", { team_id: id, update: [{ id: "T1", description: "[scenario:ok]" }] });
      await second.call("pi_team_resume", { team_id: id });
      await until(() => team().status === "completed", "the resumed team completes");
      const merged = await second.call("pi_team_merge", { team_id: id, action: "discard" });
      assert.equal(merged.isError, false, merged.text);
    } finally {
      await second.close();
    }
  });

  test("resuming a recovered team twice at once starts its task once", async () => {
    const home = tempDir();
    const first = await startBridge({ home, env, keepDaemon: true });
    const created = await first.call("pi_team_create", {
      goal: "g",
      cwd: repo(),
      members: [{ name: "wes", profile: "worker" }],
      tasks: [{ title: "Slow [scenario:slow]" }],
    });
    const teamId = /team-\w{6}/.exec(created.text)[0];
    await first.close();
    await killDaemonHard(home);

    const second = await startBridge({ home, env });
    try {
      const resume = () => second.call("pi_team_resume", { team_id: teamId });
      await Promise.all([resume(), resume(), resume()]);
      const jobs = await second.call("pi_jobs", {});
      assert.equal((jobs.text.match(/ · (starting|running|queued)/g) ?? []).length, 1, jobs.text);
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

  test("a leftover lock whose pid now belongs to another program does not block the daemon", async (t) => {
    const home = tempDir();
    const foreign = foreignProcess(t);
    writeLock(home, foreign);
    const bridge = await startBridge({ home, env });
    try {
      const listed = await bridge.call("pi_jobs", {});
      assert.equal(listed.isError, false, listed.text);
      assert.notEqual(daemonPid(home), foreign, "the daemon took the lock over");
      assert.ok(alive(foreign), "the other program was left alone");
    } finally {
      await bridge.close();
    }
  });

  test("a leftover lock with the new daemon's own pid does not block it", async (t) => {
    const home = tempDir();
    const record = join(home, "jobs", "pi-aaaaaa", "job.json");
    mkdirSync(join(home, "jobs", "pi-aaaaaa"), { recursive: true });
    const job = '{"id":"pi-aaaaaa","state":"running","spec":{},"warnings":[],"owner":{"hostPid":%s}}';
    // The shell writes its pid into the lock and a job of the dead daemon, and becomes the daemon.
    const script = `mkdir "$0/daemon.lock" && echo $$ > "$0/daemon.lock/pid" && printf '${job}' $$ > "${record}" && exec "$@"`;
    const daemon = spawnDaemon(t, home, "sh", ["-c", script, home, process.execPath, BRIDGE, "--daemon"]);
    await until(() => listening(home), "the daemon listens");
    assert.equal(daemonPid(home), daemon.pid);
    assert.equal(JSON.parse(readFileSync(record, "utf8")).state, "aborted", "the dead daemon's job was recovered");
  });

  test("a daemon that holds the lock but does not listen yet is respected", async (t) => {
    // Same command line as a real daemon, but it never opens the socket.
    const script = join(tempDir(), "pi-bridge.mjs");
    writeFileSync(script, "setInterval(() => {}, 1000);\n");
    const holderOf = (...args) => {
      const child = spawn(process.execPath, [script, "--daemon", ...args], { stdio: "ignore" });
      t.after(() => child.kill("SIGKILL"));
      return child.pid;
    };

    const home = tempDir();
    const holder = holderOf(); // as pi-delegate 0.6.0 starts it
    writeLock(home, holder);
    await sleep(200);
    const second = spawnDaemon(t, home);
    await until(() => second.exitCode !== null, "the second daemon gives up");
    assert.equal(second.exitCode, 0);
    assert.equal(daemonPid(home), holder, "the lock is untouched");
    assert.ok(alive(holder));

    // The daemon of another home is as foreign as any other program.
    const other = tempDir();
    writeLock(other, holderOf("--home-id=000000000000"));
    await sleep(200);
    const daemon = spawnDaemon(t, other);
    await until(() => listening(other), "the daemon of this home listens");
    assert.equal(daemonPid(other), daemon.pid);
  });

  test("of several daemons that find a stale lock at once, one stays", async (t) => {
    const home = tempDir();
    writeLock(home, foreignProcess(t));
    const daemons = Array.from({ length: 8 }, () => spawnDaemon(t, home));
    await until(() => daemons.filter((d) => d.exitCode === null).length <= 1, "the others give up");
    await until(() => listening(home), "the remaining daemon listens");
    await sleep(300);
    const left = daemons.filter((d) => d.exitCode === null).map((d) => d.pid);
    assert.deepEqual(left, [daemonPid(home)]);
  });

  test("jobs and teams of a dead daemon are recovered although its pid was reused", async (t) => {
    const home = tempDir();
    const first = await startBridge({ home, env, keepDaemon: true });
    const id = jobIdFrom((await first.call("pi_run", { task: "[scenario:slow]", cwd: tempDir() })).text);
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
    const foreign = foreignProcess(t);
    writeLock(home, foreign);
    for (const path of [join(home, "jobs", id, "job.json"), join(home, "teams", teamId, "team.json")]) {
      const record = JSON.parse(readFileSync(path, "utf8"));
      record.owner.hostPid = foreign;
      writeFileSync(path, JSON.stringify(record));
    }

    const second = await startBridge({ home, env });
    try {
      assert.match((await second.call("pi_result", { job_id: id })).text, /interrupted: pi-delegate stopped/);
      assert.match((await second.call("pi_team_status", { team_id: teamId })).text, /· paused ·/);
      assert.ok(alive(foreign));
    } finally {
      await second.close();
    }
  });
});
