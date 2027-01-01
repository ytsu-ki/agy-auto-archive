#!/bin/sh
# Minimal-PATH launcher for the Auto Archive scheduled sidecar.
# Requires Node.js >= 20 and executes scripts/auto-archive.mjs in scheduled mode.
set -eu

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
PLUGIN_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
CLI_PATH="$PLUGIN_ROOT/scripts/auto-archive.mjs"

check_node() {
  [ -n "${1:-}" ] && [ -x "$1" ] && "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' 2>/dev/null
}

NODE_BIN=""

# 1. Explicit override, PATH lookup, and standard system / package-manager locations
PATH_NODE="$(command -v node 2>/dev/null || true)"
for candidate in \
  "${AUTO_ARCHIVE_NODE:-}" \
  "$PATH_NODE" \
  /opt/homebrew/bin/node \
  /usr/local/bin/node \
  /opt/local/bin/node; do
  if check_node "$candidate"; then
    NODE_BIN="$candidate"
    break
  fi
done

# 2. User-local version managers (fnm, volta, nvm) when HOME is available
if [ -z "$NODE_BIN" ] && [ -n "${HOME:-}" ]; then
  for candidate in \
    "$HOME/.volta/bin/node" \
    "$HOME/.fnm/aliases/default/bin/node"; do
    if check_node "$candidate"; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi

if [ -z "$NODE_BIN" ] && [ -n "${HOME:-}" ]; then
  NODE_BIN="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -r 2>/dev/null | while IFS= read -r candidate; do
    if check_node "$candidate"; then
      printf '%s\n' "$candidate"
      break
    fi
  done || true)"
fi

if [ -z "$NODE_BIN" ] && [ -n "${HOME:-}" ]; then
  NODE_BIN="$(ls -d "$HOME"/.fnm/node-versions/*/installation/bin/node 2>/dev/null | sort -r 2>/dev/null | while IFS= read -r candidate; do
    if check_node "$candidate"; then
      printf '%s\n' "$candidate"
      break
    fi
  done || true)"
fi

if [ -z "$NODE_BIN" ]; then
  echo "[auto-archive] Node.js >= 20 not found in PATH or standard install locations." >&2
  exit 127
fi

exec "$NODE_BIN" "$CLI_PATH" run --scheduled "$@"
