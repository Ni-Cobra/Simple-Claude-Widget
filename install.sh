#!/usr/bin/env bash
# Claude Monitor — installer (WSL/Linux side).
#
# Wires the emitter hooks + statusline into your Claude Code settings.json so
# the widget can see what Claude Code is doing. Nothing is hardcoded: the repo
# location and the node binary are resolved at runtime and printed below.
#
# Safe to re-run — it removes any previous Claude Monitor entries first, so a
# moved repo or upgraded node just needs another run. Your settings.json is
# backed up before any change.
#
#   ./install.sh

set -euo pipefail

# --- resolve paths (nothing hardcoded) ------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EMITTER_DIR="$SCRIPT_DIR/emitter"
NODE_BIN="$(command -v node || true)"
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
SETTINGS="$CLAUDE_DIR/settings.json"

# --- sanity checks --------------------------------------------------------
if [ -z "$NODE_BIN" ]; then
  echo "error: 'node' not found on PATH. Install Node.js (>=18), then re-run." >&2
  exit 1
fi
for f in hook.js statusline.js usage.js install.js; do
  if [ ! -f "$EMITTER_DIR/$f" ]; then
    echo "error: $EMITTER_DIR/$f is missing — run install.sh from inside the repo." >&2
    exit 1
  fi
done

echo "Claude Monitor installer"
echo "  repo     : $SCRIPT_DIR"
echo "  emitter  : $EMITTER_DIR"
echo "  node     : $NODE_BIN"
echo "  settings : $SETTINGS"
echo

mkdir -p "$CLAUDE_DIR"

# --- back up existing settings --------------------------------------------
if [ -f "$SETTINGS" ]; then
  BACKUP="$SETTINGS.bak.$(date +%Y%m%d%H%M%S)"
  cp "$SETTINGS" "$BACKUP"
  echo "backed up existing settings -> $BACKUP"
fi

# --- merge the wiring in (emitter/install.js does the JSON work — shared ---
# with install.ps1, no jq dependency). Config is passed via the environment.
NODE_BIN="$NODE_BIN" EMITTER_DIR="$EMITTER_DIR" SETTINGS="$SETTINGS" \
  "$NODE_BIN" "$EMITTER_DIR/install.js"

echo
echo "Done. Restart Claude Code (or start a new session) to load the hooks."
echo "Then build/run the Windows widget — see the README."
