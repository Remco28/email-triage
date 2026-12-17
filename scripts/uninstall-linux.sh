#!/usr/bin/env bash
set -euo pipefail

PURGE_DATA=0
for arg in "$@"; do
  if [ "$arg" = "--purge-data" ]; then
    PURGE_DATA=1
  fi
done

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/email-triage"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/email-triage"
LEDGER_PATH="$CONFIG_DIR/install-ledger.json"

if [ -f "$LEDGER_PATH" ]; then
  bun -e '
    import { readFileSync, unlinkSync, existsSync } from "node:fs";
    const ledger = JSON.parse(readFileSync(process.argv[1], "utf8"));
    for (const f of ledger.files ?? []) {
      if (existsSync(f)) {
        unlinkSync(f);
        console.log("Removed " + f);
      }
    }
  ' "$LEDGER_PATH"
  rm -f "$LEDGER_PATH"
fi

if [ "$PURGE_DATA" -eq 1 ]; then
  rm -rf "$CONFIG_DIR" "$DATA_DIR"
  echo "Purged config and data directories."
else
  rmdir "$CONFIG_DIR" 2>/dev/null || true
  echo "Uninstalled cleanly. User data in $DATA_DIR preserved (pass --purge-data to remove)."
fi
