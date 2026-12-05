// Unit tests for src/bridge/profiles.ts and the built-in profiles.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ROOT, tempDir } from "./helpers.mjs";

const { loadProfiles, parseFrontmatter, parseProfile } = await import("../src/bridge/profiles.ts");

describe("profiles", () => {
  test("parses the frontmatter subset", () => {
    const { fields, body } = parseFrontmatter(
      [
        "---",
        "name: x",
        'model: "openai/gpt-5.4"  # comment',
        "tools: [read, 'grep']",
        "steps:",
        "  - one",
        "  - two",
        "---",
        "",
        "Body text.",
        "",
      ].join("\n"),
    );
    assert.equal(fields.get("name"), "x");
    assert.equal(fields.get("model"), "openai/gpt-5.4");
    assert.deepEqual(fields.get("tools"), ["read", "grep"]);
    assert.deepEqual(fields.get("steps"), ["one", "two"]);
    assert.equal(body, "Body text.");
    assert.equal(parseFrontmatter("no frontmatter").body, "no frontmatter");
    assert.throws(() => parseFrontmatter("---\nname: x\n"), /not closed/);
  });

  test("validates profiles", () => {
    const profile = parseProfile(
      "---\ndescription: d\nthinking: high\ntools: read, bash\nisolation: worktree\ntimeout_s: 60\nmax_cost_usd: 1.5\n---\nRole.",
      "/p/fast.md",
      "user",
    );
    assert.equal(profile.name, "fast", "name defaults to the file name");
    assert.deepEqual(profile.tools, ["read", "bash"]);
    assert.equal(profile.isolation, "worktree");
    assert.equal(profile.timeoutS, 60);
    assert.equal(profile.maxCostUsd, 1.5);
    assert.equal(profile.prompt, "Role.");

    assert.throws(() => parseProfile("---\nthinking: huge\n---\n", "/p/a.md", "user"), /thinking must be one of/);
    assert.throws(() => parseProfile("---\nisolation: docker\n---\n", "/p/a.md", "user"), /isolation must be one of/);
    assert.throws(() => parseProfile("---\nmax_turns: 2.5\n---\n", "/p/a.md", "user"), /positive integer/);
    assert.throws(() => parseProfile("---\ncolor: red\n---\n", "/p/a.md", "user"), /unknown field "color"/);
    assert.throws(() => parseProfile("---\nname: Bad Name\n---\n", "/p/a.md", "user"), /invalid profile name/);
  });

  test("later directories override earlier ones; bad files are reported", async () => {
    const builtin = tempDir();
    const user = tempDir();
    writeFileSync(join(builtin, "scout.md"), "---\ndescription: builtin scout\n---\nA");
    writeFileSync(join(user, "scout.md"), "---\ndescription: my scout\nmodel: openai/gpt-5.4-mini\n---\nB");
    writeFileSync(join(user, "broken.md"), "---\nthinking: nope\n---\n");
    mkdirSync(join(user, "subdir"));
    const { profiles, errors } = await loadProfiles([
      { dir: builtin, source: "builtin" },
      { dir: user, source: "user" },
      { dir: join(user, "missing"), source: "project" },
    ]);
    assert.equal(profiles.get("scout").description, "my scout");
    assert.equal(profiles.get("scout").source, "user");
    assert.equal(errors.length, 1);
    assert.match(errors[0], /broken\.md: thinking must be one of/);
  });

  test("built-in profiles load and make sense", async () => {
    const { profiles, errors } = await loadProfiles([{ dir: join(ROOT, "profiles"), source: "builtin" }]);
    assert.deepEqual(errors, []);
    assert.deepEqual([...profiles.keys()].sort(), ["planner", "reviewer", "scout", "worker"]);
    for (const name of ["scout", "reviewer", "planner"]) {
      const tools = profiles.get(name).tools;
      assert.ok(!tools.includes("edit") && !tools.includes("write"), `${name} is read-only`);
    }
    assert.equal(profiles.get("worker").isolation, "worktree");
    assert.ok(profiles.get("worker").tools.includes("edit"));
    for (const profile of profiles.values()) {
      assert.ok(profile.description.length > 10, `${profile.name} has a description`);
      assert.ok(profile.prompt.length > 100, `${profile.name} has a role prompt`);
    }
  });

  test("extends builds on a lower-precedence profile of the same name, or on another profile", async () => {
    const builtin = tempDir();
    const user = tempDir();
    writeFileSync(
      join(builtin, "worker.md"),
      "---\ndescription: builtin worker\ntools: [read, edit]\nisolation: worktree\n---\nYou are a worker.",
    );
    writeFileSync(join(user, "worker.md"), "---\nextends: worker\nmodel: [fast/a, cheap/b]\n---\nPrefer small diffs.");
    writeFileSync(join(user, "worker-hard.md"), "---\nextends: worker\nmodel: strong/c\nthinking: high\n---\n");
    writeFileSync(join(user, "orphan.md"), "---\nextends: nothing\n---\n");
    const { profiles, errors } = await loadProfiles([
      { dir: builtin, source: "builtin" },
      { dir: user, source: "user" },
    ]);
    const worker = profiles.get("worker");
    assert.deepEqual(worker.models, ["fast/a", "cheap/b"]);
    assert.equal(worker.model, "fast/a");
    assert.deepEqual(worker.tools, ["read", "edit"], "inherited");
    assert.equal(worker.isolation, "worktree");
    assert.equal(worker.description, "builtin worker");
    assert.equal(worker.prompt, "You are a worker.\n\nPrefer small diffs.", "body appended to the base prompt");
    assert.equal(worker.source, "user");
    const hard = profiles.get("worker-hard");
    assert.deepEqual(hard.models, ["strong/c"]);
    assert.equal(hard.thinking, "high");
    assert.equal(
      hard.prompt,
      "You are a worker.\n\nPrefer small diffs.",
      "extends the user's worker, prompt unchanged",
    );
    assert.match(errors.join("\n"), /orphan\.md: extends unknown profile "nothing"/);
  });
});
