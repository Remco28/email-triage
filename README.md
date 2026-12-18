# Email Triage

Local-first, agent-operated, human-approved email cleanup utility for Gmail, Google Workspace, and standard IMAP accounts.

## Core Principles

- **Agent-Operated, Human-Approved:** AI agents (T3 Code, Claude Code, Codex, Antigravity) discover, cluster, evaluate, and stage named action batches over MCP. **Direct IMAP deletion is omitted from the MCP surface** — only your click in the local Review UI executes `trash`, `archive`, `label`, `remove_label`, `relabel`, `rename_label`, `label_and_archive`, or `undo`. Nested Gmail sub-labels (e.g. `Kids/Nico`) are supported with automatic parent creation and path validation. Permanent deletion (`expunge`) is disabled; Trash always moves to the verified Trash folder.
- **Token-Efficient 3-Tier Funnel:**
  1. **Tier 0 (Header-Only):** Server-side IMAP `SEARCH` (sender, date range, folder, Gmail raw query) + header-only sync (`X-GM-THRID` + RFC 5322 threading headers) across Inbox and Sent. Full Sent sync is enforced before staging or executing Trash so replied threads are never trashed.
  2. **Tier 1 (Daemon-Run Google Decisions API):** Agent authors custom rubrics for your goal; the local daemon fetches bounded bodies into `ephemeral_bodies` (with TTL), deduplicates identical-context messages in-batch, retries `429`/`503` rate limits automatically, and scores them via `gemini-decision-2` (`$0.10 / 1M` input tokens, `$0` output) without spending agent context.
  3. **Tier 2 (Agent Escalation):** Only borderline / low-certainty emails are read by the CLI agent. `fetch_ephemeral_snippets` supports `warm_ui_only: true` (~99% token savings) to pre-load UI previews without dumping body text into agent context, and `stage_action_batch` supports compact `uids` and SQLite `query` selectors for 1,000-email chunks.
  4. **Tier 3 (Human Review UI):** Paper & Carbon Ink viewport-locked, resizable 3-pane workspace with Compact Searchable Table (`J`/`K` scroll-follow, `X` exclude/restore, bulk restore-all, exact-address whitelisting with auto-reconciliation), permanent full-height reading preview (trackers blocked by default in a strict-CSP sandboxed iframe), and reversible one-click Undo.
- **100% UI-Managed Encrypted Credentials:** Enter IMAP App Passwords and your optional Google Decisions API key directly in **Accounts & Keys**. Secrets are encrypted via Windows DPAPI on Windows, `libsecret` on desktop Linux, or AES-256-GCM local vault on WSL2/headless Linux.

## MCP Tools (Stage-Only Surface)

- **Discovery & Cache:** `list_accounts`, `list_folders`, `imap_count_messages`, `sync_headers_batch`, `cluster_senders`, `list_cached_messages`, `inspect_thread_history`
- **Verification & Previews:** `evaluate_with_decisions`, `fetch_ephemeral_snippets` (supports `warm_ui_only: true`)
- **Rules & Staging:** `manage_sender_rule`, `stage_action_batch` (supports `items`, compact `uids`, or SQLite `query`; actions: `trash`, `archive`, `label`, `remove_label`, `relabel`, `label_and_archive`), `stage_label_rename` (whole-label rename/re-parent via IMAP `RENAME`, e.g. `Nico` → `Kids/Nico`, with one-click Undo), `get_staged_batches` (`status: "all"` or specific status), `purge_ephemeral_cache`

## Quickstart

```bash
bun install
bun run build:ui
bun run src/cli.ts serve --open
```

1. Start the daemon **yourself** from your terminal (`bun run src/cli.ts serve --open`) or the Windows system tray — never let an AI agent start the daemon for you. Note the 8-character **Human UI Unlock Code** printed at startup and enter it in the browser UI (`http://127.0.0.1:4820`) to unlock your session.
2. Open **Accounts & Keys** in the browser UI and add a Gmail / Google Workspace account using a 16-character Google App Password (`myaccount.google.com/apppasswords` with 2-Step Verification enabled).
3. Optionally add a Google Decisions API key in **Accounts & Keys** for fast Tier-1 bulk verification.
4. Open **Connect Agent (MCP)** in the UI and copy the setup snippet for **T3 Code**, **Claude Code**, **Codex**, or **Antigravity**. The MCP bridge uses a separate stage-only bearer token (`daemon.token`) and cannot approve, undo, or change accounts/user rules. *(Security boundary note: this blocks accidental or prompt-injected HTTP calls from agents and isolates other OS users on a shared PC; a hostile process running under your own OS user account still has OS-level file access to local config/database files.)*

## Verification & Tests

```bash
bun run typecheck
bun test
```

## What the Installer Changes (Clean-Install Footprint)

Every installer records every file it writes into `install-ledger.json` and removes only what it created. User data (`staging.db`, encrypted secrets) is preserved by default unless `--purge-data` / `-PurgeData` is passed.

| Platform | Change Made by Installer | Kind | Undone By |
| :--- | :--- | :--- | :--- |
| **Linux / WSL2** (`scripts/install-linux.sh`) | Creates `~/.local/bin/email-triage` and `~/.local/bin/email-triage-mcp` shims | Installed files | `scripts/uninstall-linux.sh` (reads ledger, removes shims) |
| **Linux / WSL2** | Writes `~/.config/email-triage/install-ledger.json` | Ledger | `scripts/uninstall-linux.sh` |
| **Windows** (`scripts/install-windows.ps1`) | Creates `%LOCALAPPDATA%\EmailTriage\bin\email-triage.cmd` and `email-triage-mcp.cmd` | Installed files | `scripts/uninstall-windows.ps1` |
| **Windows** | Creates user Start Menu shortcut `Email Triage.lnk` launching `scripts/tray-windows.ps1` (skipped with `-NoStartMenu`) | User shortcut | `scripts/uninstall-windows.ps1` |
| **Windows** | Writes `%LOCALAPPDATA%\EmailTriage\install-ledger.json` | Ledger | `scripts/uninstall-windows.ps1` |
| **Runtime (All OS)** | Creates `staging.db` (ephemeral SQLite cache) and encrypted credential store in OS data/config directory | User data | Preserved on uninstall; removed only with `--purge-data` / `-PurgeData` |
