#!/usr/bin/env bash
# Double-clickable launcher for macOS (Soloyard.command).
set -euo pipefail

AF_ENTRY="$HOME/.agent-fleet/bin/agent-fleet.mjs"
AF_BIN="$HOME/.local/bin/soloyard"

if [ ! -f "$AF_ENTRY" ]; then
  echo "==> Installing Soloyard..."
  curl -fsSL "https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.sh" | bash
  exit 0
fi

if ! curl -fsS --max-time 2 "http://127.0.0.1:4310/healthz" >/dev/null 2>&1; then
  echo "==> Starting Soloyard..."
  if [ -x "$AF_BIN" ]; then
    "$AF_BIN" install || (nohup "$AF_BIN" up >/dev/null 2>&1 &)
  else
    node "$AF_ENTRY" install || (nohup node "$AF_ENTRY" up >/dev/null 2>&1 &)
  fi
  sleep 2
fi

open "http://127.0.0.1:4310/" >/dev/null 2>&1 || true
