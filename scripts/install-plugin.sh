#!/usr/bin/env bash
# Stages, validates (`agy plugin validate --strict --json`), and installs the auto-archive plugin.
#
# Usage:
#   scripts/install-plugin.sh                 Stage, validate, and install to ~/.gemini/config/plugins/auto-archive
#   scripts/install-plugin.sh --check         Stage and validate only (do not modify installed plugins)
#   scripts/install-plugin.sh --dest <dir>    Stage, validate, and install into <dir>
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAGE="$ROOT/build/plugin/auto-archive"
DEST="$HOME/.gemini/config/plugins/auto-archive"
CHECK_ONLY=0

usage() {
  cat <<'EOF'
Usage: scripts/install-plugin.sh [--check] [--dest <dir>]

Options:
  --check        Stage distributable files and run `agy plugin validate --strict --json` only.
  --dest <dir>   Install staged plugin bundle into <dir> instead of ~/.gemini/config/plugins/auto-archive.
  -h, --help     Show this help message.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --check)
      CHECK_ONLY=1
      shift
      ;;
    --dest)
      if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
        echo "[auto-archive] --dest requires a directory path" >&2
        exit 1
      fi
      DEST="$2"
      shift 2
      ;;
    --dest=*)
      DEST="${1#--dest=}"
      if [ -z "$DEST" ]; then
        echo "[auto-archive] --dest requires a directory path" >&2
        exit 1
      fi
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[auto-archive] Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

AGY="${AGY:-}"
for candidate in \
  "$AGY" \
  "$(command -v agy 2>/dev/null || true)" \
  "$HOME/.local/bin/agy" \
  /opt/homebrew/bin/agy \
  /usr/local/bin/agy \
  /Applications/Antigravity.app/Contents/Helpers/agy \
  /Applications/Antigravity.app/Contents/Resources/bin/agy \
  /Applications/Gemini.app/Contents/Helpers/agy; do
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then
    AGY="$candidate"
    break
  fi
done

rm -rf "$STAGE"
mkdir -p \
  "$STAGE/assets" \
  "$STAGE/lib" \
  "$STAGE/scripts" \
  "$STAGE/sidecars/sweeper" \
  "$STAGE/skills/auto-archive"

cp "$ROOT/plugin.json" "$ROOT/README.md" "$ROOT/rules.example.json" "$STAGE/"
cp "$ROOT/assets/logo.svg" "$STAGE/assets/logo.svg"
cp "$ROOT"/lib/*.mjs "$STAGE/lib/"
cp "$ROOT/scripts/auto-archive.mjs" "$STAGE/scripts/auto-archive.mjs"
chmod +x "$STAGE/scripts/auto-archive.mjs"
cp "$ROOT/sidecars/sweeper/sidecar.json" "$ROOT/sidecars/sweeper/run.sh" "$STAGE/sidecars/sweeper/"
chmod +x "$STAGE/sidecars/sweeper/run.sh"
cp "$ROOT/skills/auto-archive/SKILL.md" "$STAGE/skills/auto-archive/SKILL.md"

if [ -n "$AGY" ]; then
  "$AGY" plugin validate --strict --json "$STAGE"
else
  echo "[auto-archive] Warning: agy CLI not found; skipping strict validation." >&2
fi

if [ "$CHECK_ONLY" -eq 1 ]; then
  exit 0
fi

mkdir -p "$DEST"
rsync -a --delete --exclude logs/ --exclude data/ "$STAGE/" "$DEST/"

VERSION="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$ROOT/plugin.json" | head -n 1)"
echo "[auto-archive] Installed plugin to $DEST (version ${VERSION:-unknown})"
