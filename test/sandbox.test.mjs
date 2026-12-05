// Tests for pi/extensions/sandbox.ts: generated rules, and (on macOS) real Seatbelt enforcement.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { tempDir } from "./helpers.mjs";

const { bwrapArgs, createSandbox, seatbeltProfile, shellQuote } = await import("../pi/extensions/sandbox.ts");

describe("sandbox rules", () => {
  test("shellQuote survives single quotes", () => {
    const quoted = shellQuote("it's $HOME `x`");
    const result = spawnSync("/bin/sh", ["-c", `printf %s ${quoted}`], { encoding: "utf8" });
    assert.equal(result.stdout, "it's $HOME `x`");
  });

  test("the Seatbelt profile allows writes only where intended and hides secrets", () => {
    const profile = seatbeltProfile({ writable: ["/work"], protectSecrets: true, home: "/Users/me", tmp: "/tmp/x" });
    assert.match(profile, /\(allow default\)\n\(deny file-write\*\)/);
    assert.match(profile, /\(subpath "\/work"\)/);
    assert.match(profile, /\(subpath "\/tmp\/x"\)/);
    assert.match(profile, /\(subpath "\/Users\/me\/\.npm"\)/);
    assert.match(profile, /\(subpath "\/Users\/me\/\.ssh"\)/);
    assert.match(profile, /\(regex #"\/\\\.env\$"\)/);
    assert.doesNotMatch(seatbeltProfile({ writable: [], protectSecrets: false, home: "/h", tmp: "/t" }), /file-read/);
    assert.match(seatbeltProfile({ writable: ['/we"ird'], protectSecrets: false }), /\(subpath "\/we\\"ird"\)/);
  });

  test("bubblewrap arguments bind the writable directories over a read-only root", () => {
    const work = tempDir();
    const args = bwrapArgs({ writable: [work], protectSecrets: true, home: "/nonexistent-home", tmp: work });
    assert.deepEqual(args.slice(0, 3), ["--ro-bind", "/", "/"]);
    assert.ok(args.join(" ").includes(`--bind ${work} ${work}`));
  });
});

describe("Seatbelt enforcement", { skip: process.platform !== "darwin" && "macOS only" }, () => {
  const run = (wrap, cwd, command) => spawnSync("/bin/bash", ["-c", wrap(command)], { cwd, encoding: "utf8" });

  test("write jobs can write in their directories only, and cannot read secrets", async () => {
    const work = realpathSync(tempDir());
    const outside = realpathSync(tempDir("pi-delegate-outside-"));
    writeFileSync(join(work, ".env"), "TOKEN=secret\n");
    writeFileSync(join(work, ".env.example"), "TOKEN=\n");
    const { wrap, kind } = await createSandbox({ writable: [work], protectSecrets: true, tmp: outside });
    assert.equal(kind, "seatbelt");

    assert.equal(run(wrap, work, "echo ok > inside.txt").status, 0);
    assert.equal(readFileSync(join(work, "inside.txt"), "utf8"), "ok\n");
    const home = run(wrap, work, `echo no > "$HOME/pi-delegate-sandbox-probe"`);
    assert.notEqual(home.status, 0);
    assert.match(home.stderr, /Operation not permitted/);
    assert.equal(existsSync(join(process.env.HOME, "pi-delegate-sandbox-probe")), false);
    // Obfuscation does not help: the kernel checks the write, not the command text.
    const sneaky = run(wrap, work, `p=$(printf '%s' "$HOME"); eval "printf x > $p/pi-delegate-sandbox-probe2"`);
    assert.notEqual(sneaky.status, 0);
    assert.equal(run(wrap, work, "cat .env").status, 1);
    assert.equal(run(wrap, work, "cat .env.example").stdout, "TOKEN=\n");
    assert.equal(run(wrap, work, "git --version >/dev/null && node -e 0 && echo tools").stdout.trim(), "tools");
    assert.equal(run(wrap, work, 'f() { echo "it\'s" "$1"; }; f arg').stdout, "it's arg\n", "quoting survives");
  });

  test("read-only jobs cannot write in the project at all", async () => {
    const work = realpathSync(tempDir());
    mkdirSync(join(work, "src"));
    // Projects normally live outside $TMPDIR (which stays writable); give the sandbox its own temp dir.
    const { wrap } = await createSandbox({
      writable: [],
      protectSecrets: true,
      tmp: realpathSync(tempDir("pi-delegate-sbtmp-")),
    });
    const result = run(wrap, work, "touch src/new.ts");
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(join(work, "src", "new.ts")), false);
    assert.equal(run(wrap, work, "ls src && echo ok > /dev/null && echo fine").stdout.trim(), "fine");
  });
});
