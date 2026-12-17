#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN_DIR="${EMAIL_TRIAGE_BIN_DIR:-$HOME/.local/bin}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/email-triage"
LEDGER_PATH="$CONFIG_DIR/install-ledger.json"

mkdir -p "$BIN_DIR" "$CONFIG_DIR"

CLI_SHIM="$BIN_DIR/email-triage"
MCP_SHIM="$BIN_DIR/email-triage-mcp"

cat > "$CLI_SHIM" <<EOF
#!/usr/bin/env bash
exec bun run "$REPO_ROOT/src/cli.ts" "\$@"
EOF
chmod +x "$CLI_SHIM"

cat > "$MCP_SHIM" <<EOF
#!/usr/bin/env bash
exec bun run "$REPO_ROOT/src/mcp/stdio-bridge.ts" "\$@"
EOF
chmod +x "$MCP_SHIM"

cat > "$LEDGER_PATH" <<EOF
{
  "schema": "clean-install-ledger/v1",
  "installed_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "files": [
    "$CLI_SHIM",
    "$MCP_SHIM"
  ]
}
EOF

echo "Installed Email Triage shims into $BIN_DIR"
echo "Ledger written to $LEDGER_PATH"
