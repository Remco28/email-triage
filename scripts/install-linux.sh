#!/usr/bin/env bash
set -euo pipefail

FORCE=0
for arg in "$@"; do
  if [ "$arg" = "--force" ]; then
    FORCE=1
  fi
done

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN_DIR="${EMAIL_TRIAGE_BIN_DIR:-$HOME/.local/bin}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/email-triage"
LEDGER_PATH="$CONFIG_DIR/install-ledger.json"
MARKER="# managed-by: email-triage"

mkdir -p "$BIN_DIR" "$CONFIG_DIR"

CLI_SHIM="$BIN_DIR/email-triage"
MCP_SHIM="$BIN_DIR/email-triage-mcp"

check_ownership() {
  local target="$1"
  if [ -e "$target" ] && [ "$FORCE" -ne 1 ]; then
    if ! grep -Fq "$MARKER" "$target" 2>/dev/null; then
      echo "Refusing to overwrite unmanaged existing file: $target (pass --force to override)" >&2
      exit 1
    fi
  fi
}

check_ownership "$CLI_SHIM"
check_ownership "$MCP_SHIM"

cat > "$CLI_SHIM" <<EOF
#!/usr/bin/env bash
$MARKER
exec bun run "$REPO_ROOT/src/cli.ts" "\$@"
EOF
chmod +x "$CLI_SHIM"

cat > "$MCP_SHIM" <<EOF
#!/usr/bin/env bash
$MARKER
exec bun run "$REPO_ROOT/src/mcp/stdio-bridge.ts" "\$@"
EOF
chmod +x "$MCP_SHIM"

# Merge with any previously recorded ledger paths using proper JSON serialization (F23b-2)
bun -e '
  import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
  const [ledgerPath, ...newFiles] = process.argv.slice(1);
  let prevFiles = [];
  if (existsSync(ledgerPath)) {
    try {
      const prev = JSON.parse(readFileSync(ledgerPath, "utf8"));
      if (Array.isArray(prev.files)) prevFiles = prev.files.filter((x) => typeof x === "string");
    } catch {}
  }
  const merged = Array.from(new Set([...prevFiles, ...newFiles]));
  const ledger = {
    schema: "clean-install-ledger/v1",
    installed_at: new Date().toISOString(),
    files: merged,
  };
  const tmp = ledgerPath + ".tmp." + process.pid;
  writeFileSync(tmp, JSON.stringify(ledger, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, ledgerPath);
' "$LEDGER_PATH" "$CLI_SHIM" "$MCP_SHIM"

echo "Installed Email Triage shims into $BIN_DIR"
echo "Ledger written to $LEDGER_PATH"
