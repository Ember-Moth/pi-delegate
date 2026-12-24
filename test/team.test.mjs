// Teams (fake pi acting as members, real git): scheduling, integration, messages, planning, conflicts, merge.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { FAKE_PI, readLog, startBridge, tempDir } from "./helpers.mjs";

function setup(extraEnv = {}) {
  const logFile = join(tempDir("pi-delegate-fakelog-"), "fake-pi.log");
  return { logFile, env: { PI_DELEGATE_PI_BIN: FAKE_PI, FAKE_PI_LOG: logFile, ...extraEnv } };
}

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  }).trim();
}

function repo() {
  const dir = tempDir("pi-delegate-team-repo-");
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# team\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

const teamIdFrom = (text) => /\b(team-[a-z0-9]{6})\b/.exec(text)[1];

const teamRecord = (bridge, id) => JSON.parse(readFileSync(join(bridge.home, "teams", id, "team.json"), "utf8"));

/** The prompts members got for a task (or, without an id, all prompts). */
const promptsFor = (logFile, taskId) =>
  readLog(logFile).filter(
    (entry) =>
      entry.kind === "command" &&
      entry.type === "prompt" &&
      (!taskId || new RegExp(`Your task ${taskId}:`).test(entry.message)),
  );

async function until(condition) {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(condition(), "condition not reached");
}

/** Poll pi_team_status (with wait_s) until `predicate(text)` holds. */
async function waitFor(bridge, teamId, predicate, rounds = 40) {
  let last = "";
  for (let i = 0; i < rounds; i++) {
    last = (await bridge.call("pi_team_status", { team_id: teamId, wait_s: 2 })).text;
    if (predicate(last)) return last;
  }
  throw new Error(`condition not reached; last status:\n${last}`);
}

describe("teams", () => {
  test("members work through dependent tasks in parallel and the team branch is applied", async () => {
    const { env, logFile } = setup();
    const bridge = await startBridge({ env });
    try {
      const cwd = repo();
      const created = await bridge.call("pi_team_create", {
        goal: "Write three files",
        cwd,
        name: "trio",
        members: [
          { name: "alice", profile: "worker" },
          { name: "bob", profile: "worker" },
          { name: "rita", profile: "reviewer" },
        ],
        tasks: [
          { title: "A [scenario:team-edit:a.txt]" },
          { title: "B [scenario:team-edit:b.txt]", depends_on: ["T1"] },
          { title: "C [scenario:team-edit:c.txt]" },
          { title: "Review [scenario:ok]", assignee: "reviewer", depends_on: ["T2", "T3"] },
        ],
      });
      assert.equal(created.isError, false, created.text);
      const id = teamIdFrom(created.text);
      assert.match(created.text, /- alice \[worker\]/);
      const done = await waitFor(bridge, id, (text) => /· completed ·/.test(text));
      assert.match(done, /4\/4 tasks done/);
      assert.match(done, /status: all tasks are done/);
      assert.match(done, /T4 done · rita/, "the review task went to the reviewer profile");
      assert.match(done, /Team branch pi-team\/team-\w+\/integration: 3 files changed/);
      assert.match(done, /pi_team_merge/);

      // T2 started only after T1 was merged into the team branch, so it saw a.txt.
      const prompts = readLog(logFile).filter((entry) => entry.kind === "command" && entry.type === "prompt");
      const t2 = prompts.find((entry) => entry.message.includes("Your task T2"));
      assert.match(t2.message, /It builds on:\n- T1 A \[scenario:team-edit:a\.txt\] \(\w+\): wrote a\.txt/);
      // Members run with team tools and their own worktree.
      const starts = readLog(logFile).filter((entry) => entry.kind === "start");
      assert.ok(starts.every((start) => start.argv[start.argv.indexOf("--tools") + 1].includes("team_board")));
      assert.equal(new Set(starts.map((start) => start.cwd)).size, 3, "one worktree per member");
      assert.match(readFileSync(join(cwd, "README.md"), "utf8"), /# team/);
      assert.equal(existsSync(join(cwd, "a.txt")), false, "nothing in your tree before the merge");

      const merged = await bridge.call("pi_team_merge", { team_id: id, action: "apply" });
      assert.match(merged.text, /Applied to the working tree/);
      for (const file of ["a.txt", "b.txt", "c.txt"]) assert.ok(existsSync(join(cwd, file)), file);
      assert.equal(git(cwd, "branch", "--list", "pi-team/*"), "", "team branches removed");
      assert.equal(git(cwd, "worktree", "list").split("\n").length, 1, "team worktrees removed");
      const after = await bridge.call("pi_team_status", { team_id: id });
      assert.match(after.text, /work applied/);
      const cleaned = await bridge.call("pi_cleanup", { older_than_days: 0, dry_run: false });
      assert.match(cleaned.text, /1 teams/);
      assert.equal(existsSync(join(bridge.home, "teams", id)), false);
    } finally {
      await bridge.close();
    }
  });

  test("a member plans the work; members add tasks and message the lead", async () => {
    const { env, logFile } = setup();
    const bridge = await startBridge({ env });
    try {
      const created = await bridge.call("pi_team_create", {
        goal: "Plan and build",
        cwd: repo(),
        members: [
          { name: "pat", profile: "planner" },
          { name: "wes", profile: "worker" },
        ],
        plan: true,
      });
      const id = teamIdFrom(created.text);
      assert.match(created.text, /T1 (pending|in_progress) · (for )?pat.*: Plan the work/);
      const done = await waitFor(bridge, id, (text) => /· completed ·/.test(text));
      assert.match(done, /T2 done · wes: Part A/);
      assert.match(done, /T3 done · wes · after T2: Part B/);

      // A member adds a task over the socket and messages the lead.
      await bridge.call("pi_team_tasks", { team_id: id, add: [{ title: "Explore [scenario:team-add]" }] });
      const withMessage = await waitFor(bridge, id, (text) => /Messages for you \(1 new\)/.test(text));
      assert.match(withMessage, /- wes: I added a follow-up task/);
      const seen = await bridge.call("pi_team_status", { team_id: id });
      assert.doesNotMatch(seen.text, /new\)/, "messages are marked seen once shown");
      const final = await waitFor(bridge, id, (text) => /· completed ·/.test(text) && /5\/5 tasks done/.test(text));
      assert.match(final, /T5 done · wes: Follow-up/);
      const ops = readLog(logFile).find((entry) => entry.kind === "team-ops");
      assert.match(ops.board, /Team goal: Plan and build/);

      // The lead wakes an idle member with a message.
      const sent = await bridge.call("pi_team_message", {
        team_id: id,
        to: "wes",
        message: "please double-check",
        wake: true,
      });
      assert.match(sent.text, /wes was woken to read it/);
      const woken = await waitFor(
        bridge,
        id,
        (text) => /finished a message round/.test(text) || /· completed ·/.test(text),
      );
      void woken;
      const prompts = readLog(logFile).filter((entry) => entry.kind === "command" && entry.type === "prompt");
      assert.ok(
        prompts.some((entry) => /You have messages:\n- Message from lead: please double-check/.test(entry.message)),
      );
    } finally {
      await bridge.close();
    }
  });

  test("blocked tasks reach the lead and stall dependents; questions surface in the status", async () => {
    const { env } = setup();
    const bridge = await startBridge({ env });
    try {
      const created = await bridge.call("pi_team_create", {
        goal: "Needs input",
        cwd: repo(),
        members: [{ name: "wes", profile: "worker" }],
        tasks: [
          { title: "Call the API", description: "[scenario:team-block]" },
          { title: "Use it [scenario:ok]", depends_on: ["T1"] },
        ],
      });
      const id = teamIdFrom(created.text);
      const stalled = await waitFor(bridge, id, (text) => /status: stalled/.test(text));
      assert.match(stalled, /T1 blocked · wes: Call the API/);
      const full = await bridge.call("pi_team_status", { team_id: id, detail: "full" });
      assert.match(full.text, /- wes: T1 is blocked: need credentials Questions: Which API key should I use\?/);
      assert.match(stalled, /unblock with pi_team_tasks/);

      // Unblock: reopen T1 with a note, but make it ask a question this time.
      await bridge.call("pi_team_tasks", {
        team_id: id,
        update: [{ id: "T1", status: "pending", description: "Ask first [scenario:ui]", note: "use the staging key" }],
      });
      const asking = await waitFor(bridge, id, (text) => /Questions waiting for your answer/.test(text));
      const jobId = /job_id "(pi-\w+)"/.exec(asking)[1];
      assert.match(asking, /- wes: job_id "pi-\w+", request_id "ui-1" \(confirm\): Allow rm -rf\?/);
      await bridge.call("pi_respond", { job_id: jobId, confirmed: true });
      const final = await waitFor(bridge, id, (text) => /· completed ·/.test(text));
      assert.match(final, /2\/2 tasks done/);
    } finally {
      await bridge.close();
    }
  });

  test("a merge conflict between members goes back to the member, who resolves it", async () => {
    const { env } = setup({ FAKE_CONFLICT_DELAY_MS: "300" });
    const bridge = await startBridge({ env });
    try {
      const cwd = repo();
      const created = await bridge.call("pi_team_create", {
        goal: "Both edit one file",
        cwd,
        members: [
          { name: "alice", profile: "worker" },
          { name: "bob", profile: "worker" },
        ],
        tasks: [
          { title: "Alice's version [scenario:team-conflict:shared.txt]", assignee: "alice" },
          { title: "Bob's version [scenario:team-conflict:shared.txt]", assignee: "bob" },
        ],
      });
      const id = teamIdFrom(created.text);
      const done = await waitFor(bridge, id, (text) => /· completed ·/.test(text));
      assert.match(done, /2\/2 tasks done/);
      const full = await bridge.call("pi_team_status", { team_id: id, detail: "full" });
      assert.match(full.text, /merging into the team branch conflicted in shared\.txt|resolved the conflict/);
      await bridge.call("pi_team_merge", { team_id: id, action: "apply" });
      assert.match(readFileSync(join(cwd, "shared.txt"), "utf8"), /resolved by|version of/);
    } finally {
      await bridge.close();
    }
  });

  /** Two members write different versions of shared.txt at once; the slower one gets the conflict back. */
  async function conflictTeam(env, prepare = () => {}) {
    const { env: base, logFile } = setup({ FAKE_CONFLICT_DELAY_MS: "300", ...env });
    const bridge = await startBridge({ env: base });
    const cwd = repo();
    prepare(cwd);
    const created = await bridge.call("pi_team_create", {
      goal: "Both edit one file",
      cwd,
      members: [
        { name: "alice", profile: "worker" },
        { name: "bob", profile: "worker" },
      ],
      tasks: [
        { title: "Alice's version [scenario:team-conflict:shared.txt]", assignee: "alice" },
        { title: "Bob's version [scenario:team-conflict:shared.txt]", assignee: "bob" },
      ],
    });
    return { bridge, cwd, logFile, id: teamIdFrom(created.text) };
  }

  for (const mode of ["ignore", "commit-markers"]) {
    test(`conflict markers never reach the team branch (member: ${mode})`, async () => {
      const { bridge, cwd, id, logFile } = await conflictTeam({ FAKE_CONFLICT_MODE: mode });
      try {
        await waitFor(bridge, id, (text) => /status: stalled/.test(text));
        const team = teamRecord(bridge, id);
        const blocked = team.tasks.find((task) => task.status === "blocked");
        const done = team.tasks.find((task) => task.status === "done");
        assert.ok(blocked && done, JSON.stringify(team.tasks));
        assert.equal(blocked.attempts, 3);
        assert.match(blocked.notes.at(-1).text, /unresolved merge conflicts in shared\.txt/);
        const prompts = promptsFor(logFile, blocked.id);
        assert.equal(prompts.length, 3);
        for (const prompt of prompts.slice(1))
          assert.match(prompt.message, /merge conflicts with the latest team branch in: shared\.txt/);

        // The member's next task does not inherit the conflict.
        await bridge.call("pi_team_tasks", {
          team_id: id,
          add: [{ title: "Unrelated [scenario:team-edit:other.txt]", assignee: blocked.owner }],
        });
        await waitFor(bridge, id, (text) => /T3 done/.test(text));
        assert.equal(teamRecord(bridge, id).tasks[2].attempts, 0);
        assert.doesNotMatch(promptsFor(logFile, "T3")[0].message, /merge conflicts with/);

        await bridge.call("pi_team_merge", { team_id: id, action: "apply" });
        assert.equal(readFileSync(join(cwd, "shared.txt"), "utf8"), `version of ${done.owner}\n`);
        assert.ok(existsSync(join(cwd, "other.txt")));
      } finally {
        await bridge.close();
      }
    });
  }

  test("a conflict without markers (deleted by one, changed by the other) needs a decision too", async () => {
    const env = { FAKE_CONFLICT_MODE: "ignore", FAKE_CONFLICT_DELETER: "alice" };
    const { bridge, cwd, id } = await conflictTeam(env, (dir) => {
      writeFileSync(join(dir, "shared.txt"), "original\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "shared");
    });
    try {
      await waitFor(bridge, id, (text) => /status: stalled/.test(text));
      const { tasks } = teamRecord(bridge, id);
      assert.match(tasks.find((task) => task.status === "blocked").notes.at(-1).text, /unresolved .* shared\.txt/);
      await bridge.call("pi_team_merge", { team_id: id, action: "apply" });
      const text = existsSync(join(cwd, "shared.txt")) ? readFileSync(join(cwd, "shared.txt"), "utf8") : undefined;
      const winner = tasks.find((task) => task.status === "done").owner;
      assert.equal(text, winner === "alice" ? undefined : "version of bob\n");
    } finally {
      await bridge.close();
    }
  });

  test("a conflict that an attempt left behind by failing is handed back again", async () => {
    const { bridge, cwd, id, logFile } = await conflictTeam({ FAKE_CONFLICT_MODE: "fail-first" });
    try {
      await waitFor(bridge, id, (text) => /· completed ·/.test(text));
      const task = teamRecord(bridge, id).tasks.find((t) => t.attempts > 0);
      assert.equal(task.attempts, 2, "the conflict and the failure");
      const last = promptsFor(logFile, task.id)[2].message;
      assert.match(last, /attempt 2 failed/);
      assert.match(last, /merge conflicts with the latest team branch in: shared\.txt/);
      await bridge.call("pi_team_merge", { team_id: id, action: "apply" });
      assert.equal(readFileSync(join(cwd, "shared.txt"), "utf8"), `resolved by ${task.owner}\n`);
    } finally {
      await bridge.close();
    }
  });

  test("a conflict resolved with the member's own version need not be committed by the member", async () => {
    const { bridge, cwd, id } = await conflictTeam({ FAKE_CONFLICT_MODE: "own-version" });
    try {
      await waitFor(bridge, id, (text) => /· completed ·/.test(text));
      const task = teamRecord(bridge, id).tasks.find((t) => t.attempts > 0);
      assert.equal(task.attempts, 1);
      await bridge.call("pi_team_merge", { team_id: id, action: "apply" });
      assert.equal(readFileSync(join(cwd, "shared.txt"), "utf8"), `version of ${task.owner}\n`);
    } finally {
      await bridge.close();
    }
  });

  test("files that contain conflict markers on purpose are no conflict", async () => {
    const example = "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> topic\n";
    const { bridge, cwd, id } = await conflictTeam({ FAKE_CONFLICT_SUFFIX: example }, (dir) => {
      writeFileSync(join(dir, "guide.md"), example);
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "guide");
    });
    try {
      await waitFor(bridge, id, (text) => /· completed ·/.test(text));
      const task = teamRecord(bridge, id).tasks.find((t) => t.attempts > 0);
      assert.equal(task.attempts, 1);
      await bridge.call("pi_team_merge", { team_id: id, action: "apply" });
      assert.equal(readFileSync(join(cwd, "shared.txt"), "utf8"), `resolved by ${task.owner}\n${example}`);
    } finally {
      await bridge.close();
    }
  });

  test("stop, resume, keep_branch, and member tokens", async () => {
    const { env } = setup();
    const bridge = await startBridge({ env });
    try {
      const cwd = repo();
      const created = await bridge.call("pi_team_create", {
        goal: "Slow work",
        cwd,
        members: [{ name: "wes", profile: "worker" }],
        tasks: [{ title: "Slow [scenario:slow]" }, { title: "Token check [scenario:team-bad-token]" }],
      });
      const id = teamIdFrom(created.text);
      await waitFor(bridge, id, (text) => /working on T1/.test(text));
      const stopped = await bridge.call("pi_team_stop", { team_id: id, now: true });
      assert.match(stopped.text, /· stopped ·/);
      const afterStop = await waitFor(
        bridge,
        id,
        (text) => /T1 pending/.test(text) && /- wes\b[^\n]*: stopped/.test(text),
      );
      assert.match(afterStop, /pi_team_resume/);

      await bridge.call("pi_team_tasks", { team_id: id, update: [{ id: "T1", status: "cancelled" }] });
      const resumed = await bridge.call("pi_team_resume", { team_id: id });
      assert.match(resumed.text, /· active ·/);
      const done = await waitFor(bridge, id, (text) => /· completed ·/.test(text));
      assert.match(done, /T2 done · wes[^\n]*\n\s+rejected: not a member of an active team/);

      const kept = await bridge.call("pi_team_merge", { team_id: id, action: "keep_branch" });
      assert.match(kept.text, /Kept branch pi-team\/team-\w+\/integration/);
      assert.match(git(cwd, "branch", "--list", "pi-team/*"), /integration/);
      const twice = await bridge.call("pi_team_merge", { team_id: id, action: "discard" });
      assert.equal(twice.isError, true);
    } finally {
      await bridge.close();
    }
  });

  test("a stopped team whose members are still working can be stopped at once", async () => {
    const { env } = setup();
    const bridge = await startBridge({ env });
    try {
      const created = await bridge.call("pi_team_create", {
        goal: "Stop in two steps",
        cwd: repo(),
        members: [
          { name: "ann", profile: "worker" },
          { name: "ben", profile: "worker" },
        ],
        tasks: [{ title: "Slow [scenario:slow]" }, { title: "Also slow [scenario:slow]" }],
      });
      const id = teamIdFrom(created.text);
      await waitFor(bridge, id, (text) => /working on T1/.test(text) && /working on T2/.test(text));
      await bridge.call("pi_team_stop", { team_id: id, reason: "enough for today" });
      const draining = teamRecord(bridge, id);
      assert.equal(draining.status, "stopped");
      for (const member of draining.members) assert.ok(member.currentJob, "without now, running work goes on");
      const refused = await bridge.call("pi_team_merge", { team_id: id, action: "discard" });
      assert.match(refused.text, /still working \(ann, ben\); .*now: true/);

      await bridge.call("pi_team_stop", { team_id: id, now: true });
      const stopped = teamRecord(bridge, id);
      for (const member of stopped.members) {
        assert.equal(member.status, "stopped", member.name);
        assert.equal(member.currentJob, undefined, member.name);
      }
      for (const task of stopped.tasks) assert.equal(task.status, "pending", task.id);
      assert.equal(stopped.statusReason, "enough for today", "still why the team was stopped");
      const jobs = await bridge.call("pi_jobs", {});
      assert.doesNotMatch(jobs.text, / · (running|queued|starting)/);

      // Once nobody works, stopping again changes nothing.
      await bridge.call("pi_team_stop", { team_id: id, now: true });
      assert.deepEqual(teamRecord(bridge, id), stopped);
      const merged = await bridge.call("pi_team_merge", { team_id: id, action: "discard" });
      assert.equal(merged.isError, false, merged.text);
    } finally {
      await bridge.close();
    }
  });

  test("the lead's edits in the integration worktree are part of the merge", async () => {
    const { env } = setup();
    const bridge = await startBridge({ env });
    try {
      const cwd = repo();
      const created = await bridge.call("pi_team_create", {
        goal: "One file",
        cwd,
        members: [{ name: "wes", profile: "worker" }],
        tasks: [{ title: "A [scenario:team-edit:a.txt]" }],
      });
      const id = teamIdFrom(created.text);
      await waitFor(bridge, id, (text) => /· completed ·/.test(text));
      const { worktree } = teamRecord(bridge, id);
      writeFileSync(join(worktree, "committed-fix.txt"), "by the lead\n");
      git(worktree, "add", "-A");
      git(worktree, "commit", "-q", "-m", "lead");
      writeFileSync(join(worktree, "review-fix.txt"), "by the lead\n");
      const merged = await bridge.call("pi_team_merge", { team_id: id, action: "apply" });
      assert.equal(merged.isError, false, merged.text);
      for (const file of ["a.txt", "committed-fix.txt", "review-fix.txt"]) assert.ok(existsSync(join(cwd, file)), file);
    } finally {
      await bridge.close();
    }
  });

  test("each task is started once, also when tasks are added at the same time", async () => {
    const { env, logFile } = setup();
    const bridge = await startBridge({ env });
    try {
      const created = await bridge.call("pi_team_create", {
        goal: "No duplicates",
        cwd: repo(),
        members: [{ name: "wes", profile: "worker" }],
      });
      const id = teamIdFrom(created.text);
      const add = () => bridge.call("pi_team_tasks", { team_id: id, add: [{ title: "Nap [scenario:sleepy:500]" }] });
      await Promise.all([add(), add(), add()]);
      const working = teamRecord(bridge, id).members[0];
      assert.equal(working.jobs.length, 1, "one job for the only member");
      await waitFor(bridge, id, (text) => /· completed ·/.test(text) && /3\/3 tasks done/.test(text));
      for (const task of ["T1", "T2", "T3"]) assert.equal(promptsFor(logFile, task).length, 1, task);
      assert.equal(teamRecord(bridge, id).members[0].jobs.length, 3);
    } finally {
      await bridge.close();
    }
  });

  test("many tasks and members: one job per task, nothing blocked", async () => {
    const { env, logFile } = setup();
    const bridge = await startBridge({ env });
    try {
      const cwd = repo();
      const created = await bridge.call("pi_team_create", {
        goal: "Twelve files",
        cwd,
        members: ["ann", "ben", "cat"].map((name) => ({ name, profile: "worker" })),
        tasks: Array.from({ length: 12 }, (_, i) => ({ title: `File ${i} [scenario:team-edit:f${i}.txt]` })),
      });
      const id = teamIdFrom(created.text);
      await waitFor(bridge, id, (text) => /· completed ·/.test(text));
      const team = teamRecord(bridge, id);
      assert.equal(promptsFor(logFile).length, 12);
      assert.equal(team.members.flatMap((m) => m.jobs).length, 12);
      assert.ok(team.tasks.every((task) => task.status === "done" && task.attempts === 0));
      assert.ok(!team.log.some((entry) => /blocked|stalled/.test(entry.text)), JSON.stringify(team.log));
      await bridge.call("pi_team_merge", { team_id: id, action: "apply" });
      for (let i = 0; i < 12; i++) assert.ok(existsSync(join(cwd, `f${i}.txt`)), `f${i}.txt`);
    } finally {
      await bridge.close();
    }
  });

  test("a cancelled task is stopped, stays cancelled, and leaves nothing for the team branch", async () => {
    const { env, logFile } = setup();
    const bridge = await startBridge({ env });
    try {
      const cwd = repo();
      const created = await bridge.call("pi_team_create", {
        goal: "Cancel one",
        cwd,
        members: [{ name: "wes", profile: "worker" }],
        tasks: [{ title: "Leaves partial.txt [scenario:slow-edit]" }, { title: "Also cancelled [scenario:slow]" }],
      });
      const id = teamIdFrom(created.text);
      await waitFor(bridge, id, (text) => /working on T1/.test(text));
      const [member] = teamRecord(bridge, id).members;
      await until(() => existsSync(join(member.worktree, "partial.txt")));
      const update = await bridge.call("pi_team_tasks", {
        team_id: id,
        update: [
          { id: "T1", status: "cancelled" },
          { id: "T2", status: "cancelled" },
        ],
      });
      assert.equal(update.isError, false, update.text);
      const after = teamRecord(bridge, id);
      assert.deepEqual(
        after.tasks.map((task) => task.status),
        ["cancelled", "cancelled"],
      );
      assert.equal(after.members[0].status, "idle");
      assert.equal(after.members[0].currentJob, undefined);
      assert.equal(after.status, "completed", "nothing is left to do");
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(promptsFor(logFile).length, 1, "T1 was sent once, T2 never");

      // What the cancelled job left behind is kept as a commit, but not merged with the next task.
      await bridge.call("pi_team_tasks", { team_id: id, add: [{ title: "Next [scenario:team-edit:next.txt]" }] });
      await waitFor(bridge, id, (text) => /T3 done/.test(text) && /· completed ·/.test(text));
      const note = teamRecord(bridge, id).tasks[0].notes.at(-1)?.text;
      const commit = /commit ([0-9a-f]{10,})/.exec(note)?.[1];
      assert.ok(commit, `T1 says where its changes are: ${note}`);
      assert.equal(git(cwd, "show", `${commit}:partial.txt`), "work in progress");
      await bridge.call("pi_team_merge", { team_id: id, action: "apply" });
      assert.ok(existsSync(join(cwd, "next.txt")));
      assert.equal(existsSync(join(cwd, "partial.txt")), false, "not in the team branch");
    } finally {
      await bridge.close();
    }
  });

  test("a task cancelled while its work is being merged stays cancelled", async () => {
    const { env } = setup({ FAKE_CONFLICT_DELAY_MS: "600" });
    const bridge = await startBridge({ env });
    const cwd = repo();
    const created = await bridge.call("pi_team_create", {
      goal: "Cancel late",
      cwd,
      members: [{ name: "wes", profile: "worker" }],
      tasks: [{ title: "Write [scenario:team-conflict:late.txt]" }],
    });
    const id = teamIdFrom(created.text);
    // Hold the repository's lock, as another process merging there would: the member's merge has to wait.
    const key = createHash("sha1").update(teamRecord(bridge, id).repoRoot).digest("hex").slice(0, 16);
    const lock = join(bridge.home, "worktrees", ".locks", key);
    try {
      await until(() => !existsSync(lock));
      mkdirSync(lock);
      writeFileSync(join(lock, "owner"), `${process.pid}\n`);
      const [job] = teamRecord(bridge, id).members[0].jobs;
      await until(() => /"state": "succeeded"/.test(readFileSync(join(bridge.home, "jobs", job, "job.json"), "utf8")));
      const cancelling = bridge.call("pi_team_tasks", { team_id: id, update: [{ id: "T1", status: "cancelled" }] });
      await new Promise((resolve) => setTimeout(resolve, 200));
      rmSync(lock, { recursive: true });
      await cancelling;
      const team = teamRecord(bridge, id);
      assert.equal(team.tasks[0].status, "cancelled");
      assert.match(team.tasks[0].notes.at(-1).text, /already merged into the team branch \(late\.txt\)/);
      assert.equal(team.members[0].status, "idle");
    } finally {
      rmSync(lock, { recursive: true, force: true });
      await bridge.close();
    }
  });

  test("a task cancelled and reopened at once continues in the same worktree", async () => {
    const { env, logFile } = setup();
    const bridge = await startBridge({ env });
    try {
      const cwd = repo();
      const created = await bridge.call("pi_team_create", {
        goal: "Restart one",
        cwd,
        members: [{ name: "wes", profile: "worker" }],
        tasks: [{ title: "Restarted", description: "[scenario:slow-edit]" }],
      });
      const id = teamIdFrom(created.text);
      await waitFor(bridge, id, (text) => /working on T1/.test(text));
      const [member] = teamRecord(bridge, id).members;
      await until(() => existsSync(join(member.worktree, "partial.txt")));
      const restarted = await bridge.call("pi_team_tasks", {
        team_id: id,
        update: [
          { id: "T1", status: "cancelled" },
          { id: "T1", status: "pending", description: "[scenario:team-edit:whole.txt]" },
        ],
      });
      assert.equal(restarted.isError, false, restarted.text);
      await waitFor(bridge, id, (text) => /· completed ·/.test(text));
      assert.equal(promptsFor(logFile, "T1").length, 2);
      assert.equal(teamRecord(bridge, id).tasks[0].attempts, 0, "the cancelled run is not an attempt");
      await bridge.call("pi_team_merge", { team_id: id, action: "apply" });
      for (const file of ["partial.txt", "whole.txt"]) assert.ok(existsSync(join(cwd, file)), file);
    } finally {
      await bridge.close();
    }
  });

  test("a task taken from one member and given to another does not come back from the first one", async () => {
    const { env } = setup();
    const bridge = await startBridge({ env });
    try {
      const cwd = repo();
      const created = await bridge.call("pi_team_create", {
        goal: "Hand over",
        cwd,
        members: [
          { name: "ann", profile: "worker" },
          { name: "ben", profile: "worker" },
        ],
        tasks: [{ title: "Handed over", description: "[scenario:slow-edit]", assignee: "ann" }],
      });
      const id = teamIdFrom(created.text);
      await waitFor(bridge, id, (text) => /working on T1/.test(text));
      const [ann] = teamRecord(bridge, id).members;
      await until(() => existsSync(join(ann.worktree, "partial.txt")));
      await bridge.call("pi_team_tasks", {
        team_id: id,
        add: [{ title: "Ann's next [scenario:team-edit:ann.txt]", assignee: "ann" }],
        update: [
          { id: "T1", status: "cancelled" },
          { id: "T1", status: "pending", assignee: "ben", description: "[scenario:team-edit:ben.txt]" },
        ],
      });
      await waitFor(bridge, id, (text) => /· completed ·/.test(text));
      await bridge.call("pi_team_merge", { team_id: id, action: "apply" });
      for (const file of ["ann.txt", "ben.txt"]) assert.ok(existsSync(join(cwd, file)), file);
      assert.equal(existsSync(join(cwd, "partial.txt")), false);
    } finally {
      await bridge.close();
    }
  });

  test("stopping a team while a member is being started leaves nobody working", async () => {
    const { env } = setup();
    const bridge = await startBridge({ env });
    try {
      const cwd = repo();
      // Stop at different moments of the start: before, while the worktree is prepared, after the job exists.
      const attempts = await Promise.allSettled(
        [0, 10, 20, 30, 45, 60, 90, 150].map(async (delay) => {
          const created = await bridge.call("pi_team_create", {
            goal: "Stop early",
            cwd,
            members: [{ name: "wes", profile: "worker" }],
          });
          const id = teamIdFrom(created.text);
          const adding = bridge.call("pi_team_tasks", { team_id: id, add: [{ title: "Slow [scenario:slow]" }] });
          await new Promise((resolve) => setTimeout(resolve, delay));
          await bridge.call("pi_team_stop", { team_id: id, now: true });
          const stopped = teamRecord(bridge, id);
          await adding;
          for (const { members, tasks } of [stopped, teamRecord(bridge, id)]) {
            assert.equal(members[0].status, "stopped", `after ${delay} ms`);
            assert.equal(members[0].currentJob, undefined, `after ${delay} ms`);
            assert.equal(tasks[0].status, "pending", `after ${delay} ms`);
          }
          const merged = await bridge.call("pi_team_merge", { team_id: id, action: "discard" });
          assert.equal(merged.isError, false, merged.text);
        }),
      );
      for (const attempt of attempts) if (attempt.status === "rejected") throw attempt.reason;
      const jobs = await bridge.call("pi_jobs", {});
      assert.doesNotMatch(jobs.text, / · (running|queued|starting)/);
    } finally {
      await bridge.close();
    }
  });

  /** A repository with an ignored node_modules, by a pattern that does not match a symlink. */
  function repoWithDependencies() {
    const cwd = repo();
    writeFileSync(join(cwd, ".gitignore"), "node_modules/\n");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", "ignore");
    mkdirSync(join(cwd, "node_modules"));
    writeFileSync(join(cwd, "node_modules", "dep.js"), "module.exports = 1;\n");
    return cwd;
  }

  for (const [who, scenario] of [
    ["pi-delegate", "team-edit"],
    ["the member", "team-commit"],
  ]) {
    test(`symlinked dependency directories stay out of the team branch (${who} commits)`, async () => {
      const bridge = await startBridge({ env: { ...setup().env, PI_DELEGATE_WORKTREE_DEPS: "link" } });
      try {
        const cwd = repoWithDependencies();
        const created = await bridge.call("pi_team_create", {
          goal: "Two files",
          cwd,
          members: [{ name: "wes", profile: "worker" }],
          tasks: [{ title: `A [scenario:${scenario}:a.txt]` }, { title: `B [scenario:${scenario}:b.txt]` }],
        });
        const id = teamIdFrom(created.text);
        await waitFor(bridge, id, (text) => /· completed ·|status: stalled/.test(text));
        const team = teamRecord(bridge, id);
        assert.deepEqual(
          team.tasks.map((task) => [task.status, task.attempts, task.result.files]),
          [
            ["done", 0, ["a.txt"]],
            ["done", 0, ["b.txt"]],
          ],
        );
        for (const { worktree } of [team, ...team.members])
          assert.ok(lstatSync(join(worktree, "node_modules")).isSymbolicLink(), "still there for the members to use");
        const merged = await bridge.call("pi_team_merge", { team_id: id, action: "apply" });
        assert.match(merged.text, /Applied to the working tree/);
        for (const file of ["a.txt", "b.txt", "node_modules/dep.js"]) assert.ok(existsSync(join(cwd, file)), file);
        assert.ok(lstatSync(join(cwd, "node_modules")).isDirectory(), "your dependencies are untouched");
        assert.equal(git(cwd, "status", "--short"), "?? a.txt\n?? b.txt");
      } finally {
        await bridge.close();
      }
    });
  }

  test("symlinked dependency directories are not taken for the lead's edits", async () => {
    const bridge = await startBridge({ env: { ...setup().env, PI_DELEGATE_WORKTREE_DEPS: "link" } });
    try {
      const cwd = repoWithDependencies();
      const created = await bridge.call("pi_team_create", {
        goal: "Read only",
        cwd,
        members: [{ name: "rita", profile: "reviewer" }],
        tasks: [{ title: "Review [scenario:ok]", assignee: "rita" }],
      });
      const id = teamIdFrom(created.text);
      await waitFor(bridge, id, (text) => /· completed ·/.test(text));
      const merged = await bridge.call("pi_team_merge", { team_id: id, action: "apply" });
      assert.match(merged.text, /made no changes/);
    } finally {
      await bridge.close();
    }
  });

  test("rejects invalid teams", async () => {
    const bridge = await startBridge({ env: setup().env });
    try {
      const notRepo = await bridge.call("pi_team_create", { goal: "x", cwd: tempDir(), members: [{ name: "a" }] });
      assert.match(notRepo.text, /needs cwd inside a git repository/);
      const badName = await bridge.call("pi_team_create", { goal: "x", cwd: repo(), members: [{ name: "Lead" }] });
      assert.match(badName.text, /invalid member name/);
      const badAssignee = await bridge.call("pi_team_create", {
        goal: "x",
        cwd: repo(),
        members: [{ name: "a" }],
        tasks: [{ title: "t", assignee: "nobody" }],
      });
      assert.match(badAssignee.text, /assignee "nobody" is neither a member nor a member's profile/);
      const list = await bridge.call("pi_team_status", {});
      assert.match(list.text, /No teams|team-/);
    } finally {
      await bridge.close();
    }
  });
});
