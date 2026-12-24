// Worktree isolation and pi_merge against real git repositories (fake pi).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { FAKE_PI, jobIdFrom, readLog, startBridge, tempDir } from "./helpers.mjs";

const logFile = join(tempDir("pi-delegate-fakelog-"), "fake-pi.log");
const env = { PI_DELEGATE_PI_BIN: FAKE_PI, FAKE_PI_LOG: logFile };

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

/** A repository with a commit, an uncommitted change, an untracked file, and an ignored node_modules. */
function makeRepo() {
  const repo = tempDir("pi-delegate-repo-");
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "math.js"), "export const add = (a, b) => a - b;\n");
  writeFileSync(join(repo, "README.md"), "# demo\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  writeFileSync(join(repo, "README.md"), "# demo\n\nuncommitted line\n");
  writeFileSync(join(repo, "draft.txt"), "untracked draft\n");
  mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  return repo;
}

function startOf(jobId) {
  return readLog(logFile).find((entry) => entry.kind === "start" && entry.env.PI_DELEGATE_JOB_ID === jobId);
}

describe("worktree isolation", () => {
  let bridge;
  before(async () => {
    bridge = await startBridge({ env });
  });
  after(async () => {
    await bridge?.close();
  });

  test("worker jobs run in a worktree with your uncommitted state, then apply cleanly", async () => {
    const repo = makeRepo();
    const { text } = await bridge.call("pi_run", { task: "[scenario:edit]", cwd: repo, profile: "worker", wait_s: 20 });
    const id = jobIdFrom(text);
    assert.match(text, /\[worker\] · succeeded/);
    assert.match(text, new RegExp(`## Worktree: pi-delegate/${id} \\(active\\)`));
    assert.match(text, /2 files changed, \+2 −1/);
    assert.match(text, /- M math\.js/);
    assert.match(text, /- A NOTES\.md/);
    assert.match(text, /plus your uncommitted changes and 1 untracked files/);
    assert.match(text, /pi_merge with action "apply"/);

    const start = startOf(id);
    const worktree = start.cwd;
    assert.ok(worktree.startsWith(realpathSync(join(bridge.home, "worktrees"))), `pi ran in ${worktree}`);
    assert.equal(readFileSync(join(worktree, "README.md"), "utf8"), "# demo\n\nuncommitted line\n");
    assert.equal(readFileSync(join(worktree, "draft.txt"), "utf8"), "untracked draft\n");
    const deps = lstatSync(join(worktree, "node_modules"));
    assert.ok(deps.isDirectory() && !deps.isSymbolicLink(), "node_modules is a copy-on-write clone, not a link");
    writeFileSync(join(worktree, "node_modules", "dep", "index.js"), "module.exports = 2;\n");
    assert.equal(
      readFileSync(join(repo, "node_modules", "dep", "index.js"), "utf8"),
      "module.exports = 1;\n",
      "changing the clone leaves the repository's node_modules alone",
    );
    const policy = JSON.parse(start.env.PI_DELEGATE_POLICY);
    assert.equal(policy.isolated, true);
    assert.equal(policy.bash, "full");
    assert.equal(realpathSync(policy.writeRoots[0]), worktree);

    // The lead's tree is untouched until the merge, and the branch holds only pi's change.
    assert.equal(readFileSync(join(repo, "math.js"), "utf8"), "export const add = (a, b) => a - b;\n");
    const files = git(repo, "diff", "--name-only", `pi-delegate/${id}~1`, `pi-delegate/${id}`).split("\n").sort();
    assert.deepEqual(files, ["NOTES.md", "math.js"], "node_modules is not committed");

    const merged = await bridge.call("pi_merge", { job_id: id, action: "apply" });
    assert.match(merged.text, /Applied to the working tree \(unstaged\)/);
    assert.equal(readFileSync(join(repo, "math.js"), "utf8"), "export const add = (a, b) => a + b;\n");
    assert.ok(existsSync(join(repo, "NOTES.md")));
    assert.equal(
      readFileSync(join(repo, "README.md"), "utf8"),
      "# demo\n\nuncommitted line\n",
      "your own changes stay",
    );
    assert.equal(existsSync(worktree), false, "worktree removed");
    assert.equal(git(repo, "branch", "--list", `pi-delegate/${id}`), "", "branch removed");

    const again = await bridge.call("pi_merge", { job_id: id, action: "apply" });
    assert.equal(again.isError, true);
    assert.match(again.text, /already merged/);
  });

  test("follow-ups reuse the conversation's worktree; discard removes it", async () => {
    const repo = makeRepo();
    const first = await bridge.call("pi_run", { task: "[scenario:edit]", cwd: repo, profile: "worker", wait_s: 20 });
    const firstId = jobIdFrom(first.text);
    const next = await bridge.call("pi_follow_up", {
      job_id: firstId,
      message: "[scenario:session] again",
      wait_s: 20,
    });
    const nextId = jobIdFrom(next.text.replace(new RegExp(firstId, "g"), ""));
    assert.equal(startOf(nextId).cwd, startOf(firstId).cwd, "same worktree");
    assert.match(next.text, new RegExp(`## Worktree: pi-delegate/${firstId} \\(active\\)`));

    const discarded = await bridge.call("pi_merge", { job_id: nextId, action: "discard" });
    assert.match(discarded.text, /Discarded the worktree and branch/);
    assert.equal(existsSync(startOf(firstId).cwd), false);
    assert.equal(git(repo, "branch", "--list", `pi-delegate/${firstId}`), "");
    assert.equal(readFileSync(join(repo, "math.js"), "utf8"), "export const add = (a, b) => a - b;\n");

    const refused = await bridge.call("pi_follow_up", {
      job_id: nextId,
      message: "[scenario:session] more",
      wait_s: 20,
    });
    assert.match(refused.text, /already discarded; start a new job instead/);
  });

  test("conflicting changes keep the branch and leave conflict markers", async () => {
    const repo = makeRepo();
    const { text } = await bridge.call("pi_run", { task: "[scenario:edit]", cwd: repo, profile: "worker", wait_s: 20 });
    const id = jobIdFrom(text);
    writeFileSync(join(repo, "math.js"), "export const add = (a, b) => a * b;\n");
    git(repo, "commit", "-q", "-am", "conflicting change");

    const merged = await bridge.call("pi_merge", { job_id: id, action: "apply" });
    assert.match(merged.text, /Applied with conflicts/);
    assert.match(merged.text, /Conflicts:\n- math\.js/);
    assert.match(
      readFileSync(join(repo, "math.js"), "utf8"),
      /<<<<<<<[\s\S]*a \* b[\s\S]*a \+ b|<<<<<<<[\s\S]*a \+ b[\s\S]*a \* b/,
    );
    assert.equal(git(repo, "branch", "--list", `pi-delegate/${id}`).replace("*", "").trim(), `pi-delegate/${id}`);
  });

  test("keep_branch removes the worktree but keeps the branch", async () => {
    const repo = makeRepo();
    const { text } = await bridge.call("pi_run", {
      task: "[scenario:edit]",
      cwd: repo,
      profile: "worker",
      include_uncommitted: false,
      wait_s: 20,
    });
    const id = jobIdFrom(text);
    assert.equal(existsSync(join(startOf(id).cwd, "draft.txt")), false, "untracked files not copied");
    assert.doesNotMatch(text, /plus your uncommitted changes/);
    const kept = await bridge.call("pi_merge", { job_id: id, action: "keep_branch" });
    assert.match(kept.text, new RegExp(`kept branch pi-delegate/${id}`));
    assert.equal(existsSync(startOf(id).cwd), false);
    assert.match(git(repo, "log", "--oneline", `pi-delegate/${id}`), new RegExp(`pi-delegate ${id}`));
  });

  test("edits and commits made in the worktree after the job are merged too", async () => {
    for (const action of ["apply", "keep_branch"]) {
      const repo = makeRepo();
      const { text } = await bridge.call("pi_run", {
        task: "[scenario:edit]",
        cwd: repo,
        profile: "worker",
        wait_s: 20,
      });
      const id = jobIdFrom(text);
      const worktree = startOf(id).cwd;
      writeFileSync(join(worktree, "committed-fix.txt"), "committed by hand\n");
      git(worktree, "add", "committed-fix.txt");
      git(worktree, "commit", "-q", "-m", "manual fix");
      writeFileSync(join(worktree, "review-fix.txt"), "not committed\n");
      writeFileSync(join(worktree, "math.js"), "export const add = (a, b) => b + a;\n");

      const merged = await bridge.call("pi_merge", { job_id: id, action });
      assert.equal(merged.isError, false, merged.text);
      assert.equal(existsSync(worktree), false);
      const read =
        action === "apply"
          ? (file) => readFileSync(join(repo, file), "utf8").trim()
          : (file) => git(repo, "show", `pi-delegate/${id}:${file}`);
      assert.equal(read("review-fix.txt"), "not committed", action);
      assert.equal(read("committed-fix.txt"), "committed by hand", action);
      assert.equal(read("math.js"), "export const add = (a, b) => b + a;", action);
      if (action === "apply") {
        for (const file of ["review-fix.txt", "committed-fix.txt", "NOTES.md"]) {
          assert.match(merged.text, new RegExp(`A ${file}`), "listed");
        }
      }
    }
  });

  test("a job can still be merged from its branch when the worktree directory is gone", async () => {
    const repo = makeRepo();
    const { text } = await bridge.call("pi_run", { task: "[scenario:edit]", cwd: repo, profile: "worker", wait_s: 20 });
    const id = jobIdFrom(text);
    const worktree = startOf(id).cwd;
    writeFileSync(join(worktree, "committed-fix.txt"), "committed by hand\n");
    git(worktree, "add", "committed-fix.txt");
    git(worktree, "commit", "-q", "-m", "manual fix");
    rmSync(worktree, { recursive: true });
    const merged = await bridge.call("pi_merge", { job_id: id, action: "apply" });
    assert.match(merged.text, /Applied to the working tree/);
    assert.ok(existsSync(join(repo, "NOTES.md")));
    assert.ok(existsSync(join(repo, "committed-fix.txt")));
  });

  test("pi_merge refuses to drop work it cannot see or conflicts nobody resolved", async () => {
    const repo = makeRepo();
    const { text } = await bridge.call("pi_run", { task: "[scenario:edit]", cwd: repo, profile: "worker", wait_s: 20 });
    const id = jobIdFrom(text);
    const worktree = startOf(id).cwd;
    // Somebody looked at another commit in the worktree: the job's work is only on its branch.
    git(worktree, "checkout", "-q", "--detach", "HEAD~1");
    const elsewhere = await bridge.call("pi_merge", { job_id: id, action: "apply" });
    assert.equal(elsewhere.isError, true, elsewhere.text);
    assert.match(elsewhere.text, new RegExp(`does not contain branch pi-delegate/${id}`));

    git(worktree, "checkout", "-q", "-b", "other");
    writeFileSync(join(worktree, "math.js"), "export const add = (a, b) => a * b;\n");
    git(worktree, "commit", "-q", "-am", "other");
    git(worktree, "checkout", "-q", `pi-delegate/${id}`);
    assert.throws(() => git(worktree, "merge", "-q", "other"));
    const conflicted = await bridge.call("pi_merge", { job_id: id, action: "apply" });
    assert.equal(conflicted.isError, true, conflicted.text);
    assert.match(conflicted.text, /unresolved merge conflicts in math\.js/);
    assert.ok(existsSync(worktree), "nothing was removed");

    git(worktree, "merge", "--abort");
    const merged = await bridge.call("pi_merge", { job_id: id, action: "apply" });
    assert.match(merged.text, /Applied to the working tree/);
    assert.equal(readFileSync(join(repo, "math.js"), "utf8"), "export const add = (a, b) => a + b;\n");
  });

  test("write jobs outside a repository run in place; explicit worktree is refused", async () => {
    const dir = tempDir("pi-delegate-plain-");
    const { text } = await bridge.call("pi_run", {
      task: "[scenario:edit]",
      cwd: dir,
      tools: ["read", "edit", "write"],
      wait_s: 20,
    });
    assert.match(text, /Note: cwd is not in a git repository/);
    assert.match(text, /## Files pi wrote or edited \(observed\)\n- NOTES\.md/);
    assert.ok(existsSync(join(dir, "NOTES.md")));

    const refused = await bridge.call("pi_run", { task: "x", cwd: dir, isolation: "worktree" });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /needs cwd inside a git repository/);

    const notIsolated = await bridge.call("pi_merge", { job_id: jobIdFrom(text), action: "apply" });
    assert.match(notIsolated.text, /did not run in a worktree/);
  });

  test("isolation none edits the repository directly", async () => {
    const repo = makeRepo();
    const { text } = await bridge.call("pi_run", {
      task: "[scenario:edit]",
      cwd: repo,
      profile: "worker",
      isolation: "none",
      wait_s: 20,
    });
    assert.doesNotMatch(text, /## Worktree/);
    assert.equal(readFileSync(join(repo, "math.js"), "utf8"), "export const add = (a, b) => a + b;\n");
    const policy = JSON.parse(startOf(jobIdFrom(text)).env.PI_DELEGATE_POLICY);
    assert.equal(policy.isolated, false);
  });
});

describe("dependency directories", () => {
  for (const [mode, check] of [
    [
      "link",
      (worktree, text) => {
        assert.ok(lstatSync(join(worktree, "node_modules")).isSymbolicLink());
        assert.match(text, /⚠ node_modules is symlinked: changes there affect your repository/);
      },
    ],
    ["none", (worktree) => assert.equal(existsSync(join(worktree, "node_modules")), false)],
  ]) {
    test(`PI_DELEGATE_WORKTREE_DEPS=${mode}`, async () => {
      const bridge = await startBridge({ env: { ...env, PI_DELEGATE_WORKTREE_DEPS: mode } });
      try {
        const repo = makeRepo();
        const { text } = await bridge.call("pi_run", {
          task: "[scenario:edit]",
          cwd: repo,
          profile: "worker",
          wait_s: 20,
        });
        check(startOf(jobIdFrom(text)).cwd, text);
        assert.doesNotMatch(text, /node_modules\n/, "never part of the change list");
      } finally {
        await bridge.close();
      }
    });
  }

  test("PI_DELEGATE_WORKTREE_DEPS=link: a committed symlink is not part of the changes", async () => {
    const bridge = await startBridge({ env: { ...env, PI_DELEGATE_WORKTREE_DEPS: "link" } });
    try {
      const repo = makeRepo();
      writeFileSync(join(repo, ".gitignore"), "node_modules/\n"); // does not match a symlink
      git(repo, "commit", "-q", "-m", "ignore", ".gitignore");
      const { text } = await bridge.call("pi_run", {
        task: "[scenario:team-commit:a.txt]", // pi commits with git add -A
        cwd: repo,
        profile: "worker",
        wait_s: 20,
      });
      assert.match(text, /- A a\.txt/);
      assert.doesNotMatch(text, /- A node_modules/);

      // So does the lead, after the job.
      const id = jobIdFrom(text);
      const worktree = startOf(id).cwd;
      writeFileSync(join(worktree, "b.txt"), "by the lead\n");
      git(worktree, "add", "-A");
      git(worktree, "commit", "-q", "-m", "lead");
      const merged = await bridge.call("pi_merge", { job_id: id, action: "apply" });
      assert.match(merged.text, /Applied to the working tree/);
      assert.doesNotMatch(merged.text, /- A node_modules/);
      for (const file of ["a.txt", "b.txt", "node_modules/dep/index.js"]) assert.ok(existsSync(join(repo, file)), file);
      assert.ok(lstatSync(join(repo, "node_modules")).isDirectory(), "the repository's own copy is untouched");
    } finally {
      await bridge.close();
    }
  });
});

test("a failed clone leaves the directory out instead of sharing it", async () => {
  const bridge = await startBridge({ env });
  const repo = makeRepo();
  const locked = join(repo, "node_modules", "dep", "secret.bin");
  writeFileSync(locked, "x");
  chmodSync(locked, 0o000);
  try {
    const { text } = await bridge.call("pi_run", { task: "[scenario:edit]", cwd: repo, profile: "worker", wait_s: 20 });
    assert.match(text, /could not clone node_modules \(.*\) into the worktree/);
    assert.equal(existsSync(join(startOf(jobIdFrom(text)).cwd, "node_modules")), false);
  } finally {
    chmodSync(locked, 0o644);
    await bridge.close();
  }
});

test("submodules are checked out in the worktree", async () => {
  const bridge = await startBridge({ env });
  try {
    const lib = tempDir("pi-delegate-lib-");
    git(lib, "init", "-q", "-b", "main");
    writeFileSync(join(lib, "lib.js"), "export const lib = 1;\n");
    git(lib, "add", "-A");
    git(lib, "commit", "-q", "-m", "lib");
    const repo = makeRepo();
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "vendor/lib");
    git(repo, "commit", "-q", "-m", "add submodule");
    const { text } = await bridge.call("pi_run", { task: "[scenario:edit]", cwd: repo, profile: "worker", wait_s: 30 });
    assert.doesNotMatch(text, /not copied into the worktree: submodules/);
    assert.equal(
      readFileSync(join(startOf(jobIdFrom(text)).cwd, "vendor", "lib", "lib.js"), "utf8"),
      "export const lib = 1;\n",
    );
  } finally {
    await bridge.close();
  }
});

test("two bridges creating worktrees in one repository do not collide", async () => {
  const home = tempDir();
  const repo = makeRepo();
  const [a, b] = await Promise.all([startBridge({ home, env }), startBridge({ home, env })]);
  try {
    const runs = await Promise.all(
      [a, b, a, b].map((bridge) =>
        bridge.call("pi_run", { task: "[scenario:edit]", cwd: repo, profile: "worker", wait_s: 30 }),
      ),
    );
    for (const run of runs) assert.match(run.text, /\[worker\] · succeeded/, run.text);
    assert.equal(git(repo, "branch", "--list", "pi-delegate/*").split("\n").length, 4);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

describe("write isolation policy", () => {
  test("require refuses non-isolated write jobs", async () => {
    const bridge = await startBridge({ env: { ...env, PI_DELEGATE_WRITE_ISOLATION: "require" } });
    try {
      const repo = makeRepo();
      const refused = await bridge.call("pi_run", { task: "x", cwd: repo, profile: "worker", isolation: "none" });
      assert.equal(refused.isError, true);
      assert.match(refused.text, /PI_DELEGATE_WRITE_ISOLATION=require/);
    } finally {
      await bridge.close();
    }
  });

  test("off keeps write jobs in place unless asked", async () => {
    const bridge = await startBridge({ env: { ...env, PI_DELEGATE_WRITE_ISOLATION: "off" } });
    try {
      const repo = makeRepo();
      const { text } = await bridge.call("pi_run", {
        task: "[scenario:edit]",
        cwd: repo,
        tools: ["read", "edit", "write"],
        wait_s: 20,
      });
      assert.doesNotMatch(text, /## Worktree/);
      assert.equal(readFileSync(join(repo, "math.js"), "utf8"), "export const add = (a, b) => a + b;\n");
    } finally {
      await bridge.close();
    }
  });
});

describe("pi_cleanup", () => {
  test("removes old finished jobs and records, keeps what is still needed", async () => {
    const bridge = await startBridge({ env });
    try {
      const plain = tempDir("pi-delegate-plain-");
      const run = async (args) => jobIdFrom((await bridge.call("pi_run", { wait_s: 20, ...args })).text);
      const readOnly = await run({ task: "[scenario:session]", cwd: plain });
      const followUp = await bridge.call("pi_follow_up", {
        job_id: readOnly,
        message: "[scenario:session] 2",
        wait_s: 20,
      });
      const followUpId = jobIdFrom(followUp.text.replace(new RegExp(readOnly, "g"), ""));
      const active = await run({ task: "[scenario:edit]", cwd: makeRepo(), profile: "worker" });
      const keptRepo = makeRepo();
      const kept = await run({ task: "[scenario:edit]", cwd: keptRepo, profile: "worker" });
      await bridge.call("pi_merge", { job_id: kept, action: "keep_branch" });
      const discarded = await run({ task: "[scenario:edit]", cwd: makeRepo(), profile: "worker" });
      await bridge.call("pi_merge", { job_id: discarded, action: "discard" });
      const running = jobIdFrom((await bridge.call("pi_run", { task: "[scenario:slow]", cwd: plain })).text);
      const sessionOf = (id) => JSON.parse(readFileSync(join(bridge.home, "jobs", id, "job.json"), "utf8")).sessionFile;
      const sharedSession = sessionOf(readOnly);
      assert.equal(sessionOf(followUpId), sharedSession, "follow-ups share the session file");

      const dry = await bridge.call("pi_cleanup", { older_than_days: 0 });
      assert.match(
        dry.text,
        /^Would remove .*: 4 jobs, 3 pi sessions, 3 progress logs, 0 teams, 1 worktree records, 0 kept branches/,
      );
      assert.match(dry.text, new RegExp(`branch pi-delegate/${kept} .*kept; pass delete_kept_branches`));
      assert.match(dry.text, /This was a dry run/);
      assert.ok(existsSync(join(bridge.home, "jobs", readOnly)), "dry run deletes nothing");

      const done = await bridge.call("pi_cleanup", { older_than_days: 0, dry_run: false });
      assert.match(done.text, /^Removed .*: 4 jobs, 3 pi sessions/);
      for (const id of [readOnly, followUpId, kept, discarded])
        assert.equal(existsSync(join(bridge.home, "jobs", id)), false, id);
      assert.equal(existsSync(sharedSession), false);
      assert.equal(
        existsSync(join(bridge.home, "threads", readOnly)),
        false,
        "progress log removed with its conversation",
      );
      assert.ok(existsSync(join(bridge.home, "threads", active)), "progress log of a kept conversation stays");
      assert.ok(existsSync(join(bridge.home, "jobs", active)), "job with an active worktree stays");
      assert.ok(existsSync(join(bridge.home, "jobs", running)), "running job stays");
      assert.match(git(keptRepo, "branch", "--list", `pi-delegate/${kept}`), new RegExp(kept));

      const branches = await bridge.call("pi_cleanup", {
        older_than_days: 0,
        dry_run: false,
        delete_kept_branches: true,
      });
      assert.match(branches.text, /1 kept branches/);
      assert.equal(git(keptRepo, "branch", "--list", `pi-delegate/${kept}`), "");
      await bridge.call("pi_abort", { job_id: running });
    } finally {
      await bridge.close();
    }
  });
});
