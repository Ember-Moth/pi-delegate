#!/bin/sh
# Run a pi-delegate script (the MCP bridge or a hook) with a Node.js >= 20:
#   sh mcp/node.sh <script.mjs> [args...]
# Claude Code may start MCP servers and hooks with a minimal PATH, so look in
# the usual install locations too. Override with PI_DELEGATE_NODE=/path/to/node.
if [ "$#" -lt 1 ]; then
  echo "usage: node.sh <script.mjs> [args...]" >&2
  exit 2
fi

usable() {
  [ -n "$1" ] && [ -x "$1" ] || return 1
  major=$("$1" -e 'process.stdout.write(process.versions.node.split(".")[0])' 2>/dev/null) || return 1
  [ "${major:-0}" -ge 20 ] 2>/dev/null
}

for candidate in \
  "${PI_DELEGATE_NODE:-}" \
  "$(command -v node 2>/dev/null)" \
  /opt/homebrew/bin/node \
  /usr/local/bin/node \
  "$HOME/.local/share/fnm/aliases/default/bin/node" \
  "$HOME/Library/Application Support/fnm/aliases/default/bin/node" \
  "$HOME/.volta/bin/node" \
  "${XDG_DATA_HOME:-$HOME/.local/share}/pi-node/current/bin/node" \
  "$HOME"/.nvm/versions/node/*/bin/node \
  /usr/bin/node
do
  if usable "$candidate"; then
    exec "$candidate" "$@"
  fi
done

echo "pi-delegate: no Node.js >= 20 found; set PI_DELEGATE_NODE to a node binary" >&2
exit 127
