// Bundle the MCP bridge and the Claude Code hooks into self-contained ESM
// files so the plugin needs no node_modules at runtime.
import { chmod } from "node:fs/promises";
import { build } from "esbuild";

const root = new URL("..", import.meta.url).pathname;
const entries = {
  "pi-bridge": "src/bridge/index.ts",
  "hooks/pre-tool-use": "src/hooks/pre-tool-use.ts",
  "hooks/stop": "src/hooks/stop.ts",
  "hooks/rewake": "src/hooks/rewake.ts",
};

await build({
  entryPoints: Object.fromEntries(Object.entries(entries).map(([out, src]) => [out, `${root}${src}`])),
  outdir: `${root}dist`,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  sourcemap: false,
  legalComments: "none",
  logLevel: "warning",
  banner: {
    // Some bundled CommonJS dependencies call require() for Node built-ins.
    js: "#!/usr/bin/env node\nimport { createRequire as __pdCreateRequire } from 'node:module';\nconst require = __pdCreateRequire(import.meta.url);",
  },
});
for (const out of Object.keys(entries)) await chmod(`${root}dist/${out}.mjs`, 0o755);
