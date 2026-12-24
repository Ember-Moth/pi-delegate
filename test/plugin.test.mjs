// The plugin's own files: the MCP server is declared where only the plugin loads it, and its paths exist.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ROOT } from "./helpers.mjs";

const readJson = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));

/** The servers of the manifest's `mcpServers`: inline, or in the file it points to. */
function declaredServers() {
  const declared = readJson(".claude-plugin/plugin.json").mcpServers;
  if (typeof declared !== "string") return declared;
  const file = readJson(declared);
  return file.mcpServers ?? file;
}

describe("plugin files", () => {
  test("no root .mcp.json depends on CLAUDE_PLUGIN_ROOT", () => {
    // Claude Code reads a root .mcp.json as the project's own config when this repository is opened, and there
    // the variable is not set.
    const path = join(ROOT, ".mcp.json");
    if (existsSync(path)) assert.doesNotMatch(readFileSync(path, "utf8"), /CLAUDE_PLUGIN_ROOT/);
  });

  test("the manifest declares the server pi, with files that exist", () => {
    const servers = declaredServers();
    assert.deepEqual(
      Object.keys(servers ?? {}),
      ["pi"],
      "hooks and permission rules use mcp__plugin_pi-delegate_pi__*",
    );
    const { command, args } = servers.pi;
    assert.equal(command, "sh");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code expands it
    const prefix = "${CLAUDE_PLUGIN_ROOT}/";
    assert.equal(args.length, 2);
    for (const arg of args) {
      assert.ok(arg.startsWith(prefix), `${arg} is relative to the plugin`);
      assert.ok(existsSync(join(ROOT, arg.slice(prefix.length))), `${arg} exists`);
    }
  });

  test("hooks match the tools of that server", () => {
    const { hooks } = readJson("hooks/hooks.json");
    const matchers = [...hooks.PreToolUse, ...hooks.PostToolUse].map((entry) => entry.matcher);
    for (const matcher of matchers) assert.match(matcher, /^mcp__plugin_pi-delegate_pi__/);
  });
});
