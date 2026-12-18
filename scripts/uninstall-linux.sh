#!/usr/bin/env bash
set -euo pipefail

PURGE_DATA=0
PORT="${EMAIL_TRIAGE_PORT:-4820}"
for arg in "$@"; do
  if [ "$arg" = "--purge-data" ]; then
    PURGE_DATA=1
  fi
done

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/email-triage"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/email-triage"
LEDGER_PATH="$CONFIG_DIR/install-ledger.json"
TOKEN_PATH="$CONFIG_DIR/daemon.token"

# Gracefully stop a running local daemon before uninstalling (F23b-1, R2-09)
DAEMON_STILL_RUNNING=0
if [ -f "$TOKEN_PATH" ]; then
  if ! bun -e '
    import { readFileSync } from "node:fs";
    const [tokenPath, port] = process.argv.slice(1);
    const token = readFileSync(tokenPath, "utf8").trim();
    const isReachable = async () => {
      try {
        await fetch(`http://127.0.0.1:${port}/api/health`);
        return true; // Any HTTP status (including 503 draining) means still active
      } catch {
        return false;
      }
    };
    if (token) {
      try {
        await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: "{}",
        });
      } catch {}
    }
    for (let i = 0; i < 60; i++) {
      if (!(await isReachable())) process.exit(0);
      await new Promise((r) => setTimeout(r, 500));
    }
    process.exit(2);
  ' "$TOKEN_PATH" "$PORT"; then
    DAEMON_STILL_RUNNING=1
  fi
fi

if [ "$PURGE_DATA" -eq 1 ] && [ "$DAEMON_STILL_RUNNING" -eq 1 ]; then
  echo "Error: Email Triage daemon is still running or draining IMAP operations on port $PORT." >&2
  echo "Stop it cleanly before running uninstall with --purge-data." >&2
  exit 1
fi

if [ -f "$LEDGER_PATH" ]; then
  bun -e '
    import { readFileSync, unlinkSync, existsSync } from "node:fs";
    const ledger = JSON.parse(readFileSync(process.argv[1], "utf8"));
    const marker = "# managed-by: email-triage";
    for (const f of ledger.files ?? []) {
      if (typeof f === "string" && existsSync(f)) {
        const text = readFileSync(f, "utf8");
        if (!text.includes(marker)) {
          console.warn("Skipping unmanaged file (modified externally): " + f);
          continue;
        }
        unlinkSync(f);
        console.log("Removed " + f);
      }
    }
  ' "$LEDGER_PATH"
  rm -f "$LEDGER_PATH"
fi

if [ "$PURGE_DATA" -eq 1 ]; then
  # Clear Linux Secret Service entries if secret-tool is available (F23b-1)
  if command -v secret-tool >/dev/null 2>&1 && [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
    secret-tool clear service email-triage 2>/dev/null || true
  fi
  rm -rf "$CONFIG_DIR" "$DATA_DIR"
  echo "Purged config, data directories, and keyring credentials."
else
  rmdir "$CONFIG_DIR" 2>/dev/null || true
  echo "Uninstalled cleanly. User data in $DATA_DIR preserved (pass --purge-data to remove)."
fi
