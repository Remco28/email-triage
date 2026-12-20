# Email-Triage — Living Design & Decisions Doc

**Status:** Built, Safety-Hardened (3-Round Review Loop), & Live-Verified on Gmail  
**Last Updated:** 2026-12-20  
**Owner:** Frank + Antigravity

This document tracks our settled architectural, safety, and UX decisions alongside the shipped MCP surface and verified Gmail IMAP behaviors.

---

## 1. Product Vision & Core Principles

1. **Occasional-Use Utility, Not an Email Client:** Built for focused cleanup sessions (clean a few batches, exit the app). Never a permanent local mail store, archive, or compose client.
2. **Agent-Operated, Human-Approved:** AI CLI agents (Antigravity, Claude Code, Codex) drive discovery, classification, and batch staging over MCP. **Only the human** can trigger mailbox mutations (`trash`, `archive`, `label`, `undo`) via the local Review UI.
3. **Token-Efficient 3-Tier Verification Funnel:** Keep raw email bodies out of the CLI agent's context window whenever possible. Use header-only clustering first, then delegate bulk body verification to the **Google Decisions API (`gemini-decision-2`)** run locally by the daemon, escalating only low-certainty / ambiguous messages to the CLI agent, and reserving manual human checking for final approval and true edge cases.
4. **Agent Freedom Within Guardrails:** The MCP server enforces transport safety, bandwidth ceilings, `UIDVALIDITY` checks, thread-reply protection, ephemeral TTLs, and approval gating. The **user + agent** freely define the search scope, Decisions API rubrics/criteria, likeness groupings, and human-readable explanations for each task.
5. **Cross-Platform, Windows-First:** Runs natively on **Windows** (with a clean installer/uninstaller so it can be deployed on another PC quickly, e.g., helping family clean 20k marketing emails), **Linux**, and **WSL2** (daemon in WSL2, Review UI in Windows browser).

---

## 2. Settled Decisions

| Area | Decision | Notes / Rationale |
| :--- | :--- | :--- |
| **Runtime Topology** | **Single Local Daemon + Embedded Web UI + Thin `stdio` MCP Bridge** | Daemon owns the single IMAP connection per account, SQLite (`staging.db`), Decisions API execution, and TTL janitor. CLI agents connect via a lightweight `stdio` MCP shim (or localhost HTTP) to the daemon; Review UI updates live. |
| **Desktop Delivery** | **System Tray Launcher → Local Browser Tab** (`127.0.0.1:<port>`) | Avoids heavy Electron overhead, matches occasional-use workflow ("clean a few batches, exit"), and behaves identically across Windows, Linux, and WSL2. |
| **Primary Stack (Locked)** | **TypeScript (Node/Bun) Core + SQLite (WAL) + Web UI** | Confirmed by Frank (2026-12-17). Best-in-class IMAP/MIME compatibility (`imapflow` + `mailparser`, native Gmail `X-GM-THRID` / `X-GM-LABELS` / `UID MOVE` / RFC 6154), official MCP SDK, cross-platform packaging into standalone Windows installer. |
| **Credentials & API Keys** | **100% UI-Managed (Encrypted Local Store)** | Confirmed by Frank (2026-12-17). All IMAP App Passwords and the Google Decisions API key are entered, tested, and managed inside the app UI (no manual `.env` or config-file edits). Encrypted via Windows DPAPI on Windows, OS keyring on desktop Linux, or encrypted local vault on WSL2/headless Linux. |
| **Multi-Account Support** | **First-Class Multi-Account in UI & DB** | Supports logging into multiple Gmail/Workspace accounts from one machine (e.g., triaging a family member's inbox from Frank's own computer), while still shipping a clean Windows installer/uninstaller for standalone self-use. |
| **Agent Control Surface** | **External Agent Interface (e.g., T3 Code / CLI) via MCP** | Confirmed (2026-12-17). All conversational instructions/steering happen in T3 Code (or any MCP-capable CLI); the Email-Triage Web UI is strictly the human review, preview, approval, undo, and credential-management surface (no duplicate chat box). |
| **UI Structure (Locked)** | **Viewport-Locked Resizable 3-Pane Workspace: Chunk Rail + Compact Searchable Table + Right Third Permanent Reading Pane + Live Stats Strip & Tabs** | Locked via Round 1 & Round 2 decision boards (`explorations/ui-round-1/ui-round-1-decisions.json`, `explorations/ui-round-2/ui-round-2-decisions.json`). Independent pane scrolling (`100vh` on desktop), draggable column dividers persisted to `localStorage` (double-click to reset), `J`/`K` scroll-follow, bulk restore-all, exact-address whitelisting with live unwhitelist auto-restore, and Dismiss confirmation + History audit visibility. |
| **Agent Onboarding (MCP)** | **Dedicated "Connect Agent" Guide Inside App UI** | Confirmed by Frank (2026-12-17). Built-in step-by-step instructions + 1-click copyable MCP configs for T3 Code, Claude Code, Codex, and Antigravity CLI, plus a live daemon/agent heartbeat indicator. |
| **Visual Design (Locked)** | **Paper & Carbon Ink (Utilitarian, Extra Breathing Room)** | Locked by Frank (2026-12-17). Clean, minimal, non-bubbly, task-focused aesthetic: stark paper/chalk surfaces separated by `1px` rules, crisp `2px` corners, inverted ink selection, tabular numerals, surgical color strictly for operational states, generous element spacing for clear visual separation, and zero generic AI-SaaS clichés. |
| **Site Icon & Favicon (Locked)** | **Direction A — Approved Mail (Solid Carbon Tile + Approve Green Check Seal)** | Locked by Frank (2026-12-18) via `explorations/icon-round-1/decision-board.html`. Crisp carbon `#141416` rounded-square tile (with `#3f3f46` border in dark mode), white envelope outline, and notched bottom-right `#4ade80` approval badge with `#09090b` checkmark. Shipped as `src/ui/favicon.svg`, multi-size `src/ui/favicon.ico` (16/32/48/256px, also used by Windows tray & Start Menu shortcut), `src/ui/apple-touch-icon.png` (180px), and the `.topbar` wordmark icon. |
| **Email Providers** | **Gmail & Google Workspace first**; Outlook lower priority | Gmail/Workspace: **IMAP TLS (993) + 16-char App Password** (requires 2-Step Verification; zero GCP/OAuth setup). Auth layer abstracts `app_password` vs `xoauth2` so Outlook (which requires OAuth 2.0) or Workspace OAuth can drop in cleanly later. |
| **Staged Actions** | **`trash`**, **`archive`**, **`label`** (create if missing), **`remove_label`** (Gmail), **`label_and_archive`**, and **Batch `undo`** | Permanent `expunge` delete mode is disabled. Supports multi-step cleanup workflows (e.g., proactively label receipts as `Receipts` & archive them first, remove temporary labels cleanly, archive updates, then trash high-certainty promos/newsletters). Empty `0`-item batches are never persisted. |
| **Batching & Scale (20k+ emails)** | **Chunked & Grouped by Likeness**, never 20,000 flat checkboxes | Large cleanups are sliced into manageable chunks (up to 1,000 per batch) via explicit `items`, compact `uids`, or SQLite `query` selectors (enabling 6,000+ email staging in ~350 tokens while running all safety guards). |
| **Decisions API Integration** | **Daemon-executed `gemini-decision-2` with Agent-Authored Rubrics** | Uses live `/v1beta/decisions` schema (`model: "gemini-decision-2"`, `input: [{ type: "text", text }]`, object-keyed `questions`). Includes in-batch identical-context deduplication and automatic `429`/`503` backoff (honoring `Retry-After` and Google's `"retry in Xs"` body hint). Graceful fallback to agent-direct classification if no API key is configured. |
| **Reasons in Review UI** | **Agent-generated natural-language reasons** + daemon-owned Tier-1 provenance | Agent crafts clear per-batch and per-email explanations; Tier-1 confidence & badge provenance are enforced strictly from daemon-recorded Decisions evaluations matching `intended_action`. |
| **Email Preview Rendering** | **Sanitized HTML in sandboxed `<iframe>` (`sandbox=""`) + strict CSP + plain-text fallback** | Bodies fetched for Decisions API verification (or warmed via `warm_ui_only: true`) are cached in `ephemeral_bodies` (strict TTL) so clicking any email renders a clean preview instantly. External tracking pixels/images blocked by default with an optional per-message toggle. On-demand preview fetch for header-only items (with 64 KiB → 256 KiB single-message fallback). |
| **Reader & Shuffle (Reading Sanctuary)** | **Collapsible left control rail + 100% full-height single-scroll reading canvas** | Entering **Reader** (from any staged batch) or **Shuffle** (top nav) hides the bulk-triage cockpit and telemetry strip, placing all controls on a collapsible left rail (`«` / `B`) so the right side gets full top-to-bottom reading space (`F` / `F11` full screen). `ImapEngine.fetchReaderBody()` downloads up to 512 KB (or selective `BODYSTRUCTURE` HTML/text + inline `cid:` images for large attachment emails) without persisting heavy HTML to SQLite, and enforces `UIDVALIDITY` identity matching (HTTP `409` on folder generation change). Rendered in an auto-sizing script-free iframe (`sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"`, explicit `script-src 'none'`, loopback/relative URLs neutralized, 1×1 tracking pixels stripped). Embedded `cid:` images display locally while remote images start **blocked by default** with one-click **Load for this email** or persistent **Always show in Reader & Shuffle** opt-in. Keyboard shortcuts (`D`, `X`, `J`, `K`, `E`, `L`, `N`, `R`, `Esc`, `Space`, `↑`/`↓`) bridge cleanly from inside the iframe, ignore held-key repeats on actions, suppress all mailbox shortcuts while the Label popover is open, and preserve search input focus across async renders. Plain-text emails adapt to Dark mode while HTML newsletters keep crisp white paper. |
| **Shuffle Lenses & Label Picker** | **Zero-token SQLite sampling + searchable `Label…` popover** | **Shuffle** samples locally cached headers across **Worth a Look** (filters out `List-Unsubscribe`, `noreply`/bulk senders, OTPs, self-sent mail), **On This Day** (same month-day from prior years, widening to ±3 days if empty), **5+ Years Ago**, and **Surprise Me**, scoped to **Inbox** or **All Mail** (deduplicated by `gm_msgid`). Pressing `L` or clicking **Label…** opens a type-to-filter combobox backed by cached `GET /api/accounts/:id/folders` that pins the 5 most recent labels per account, supports inline **Also archive**, and creates missing nested labels (e.g. `Kids/Nico`) on the fly. |
| **Direct Single-Message Actions & Undo Toast** | **1-item user `ActionBatch` routed through `executeActionBatch` + auto-dismissing toast** | Reader (on Trash batches) and Shuffle (**Archive**, **Label**, **Label & Archive**, **Trash**) create 1-item `created_by: 'user'` batches via `POST /api/messages/action` (human-session + same-origin only; MCP receives `403`), requiring the displayed `uidvalidity` and rejecting stale folder generations with HTTP `409` before creating a batch or touching IMAP. Preserves all structural mailbox/label safety guards and full Undo (Toast + History), marks matching pending batch items `skipped` to prevent stale UIDs, and bypasses AI-bulk staging filters only for 1-item human-triggered actions. Undo toasts auto-dismiss after 10s (4.5s for info), pause on hover, and update in place without flickering the reading iframe. |
| **Manual Trash Diversion (`D` / `→ Trash`)** | **Reusable per-account pending `Manual Trash` batch (`created_by = 'user'`)** | When reviewing an Archive, Label, Label & Archive, or Relabel batch in Review Queue or Reader, pressing **`D`** or clicking **`→ Trash`** calls `POST /api/batches/:id/items/manual-trash` (UIDVALIDITY-checked, human-session only), excluding the message from the source batch (`→ Trash` badge; blocked from accidental double-restore) and appending it to a single reusable pending **`Manual Trash`** batch. Review notes flag replied threads, attachments, or AI protection triggers, while approving `Manual Trash` lets the human trash every item they explicitly placed there with full Undo. |
| **Attachment Visibility (`BODYSTRUCTURE`)** | **Zero-attachment-byte MIME structure inspection during header sync (DB migration v6)** | `syncHeadersBatch` requests IMAP `BODYSTRUCTURE` (~300 bytes/msg, zero attachment bytes downloaded) and extracts real non-inline attachment filenames (`has_attachments`, `attachment_names_json`), ignoring inline `cid:` logos/banners. Backfilled automatically if opened in Reader/Shuffle. Surfaced via `📎` row badges, `:attachments` quick-filter chip, filename search, Preview/Reader/Shuffle headers, `list_cached_messages` (`has_attachments` filter), and Google Decisions scoring context. |
| **3-Tier Protection & Sleep/Wake Resilience** | **Permanent blocks vs opt-in expired auth cleanup; idle IMAP reaper + wake `NOOP`** | Permanent credentials (backup/recovery codes, 2FA setup) and financial/tax records are always blocked from bulk Trash; expired login codes (`>=7d`) and security alerts (`>=30d`) require explicit `allow_expired_auth_cleanup` opt-in + inspected body. IMAP sessions auto-disconnect after 2 min idle, probe with a 5s `NOOP` after `>15s` idle on wake, bound `LOGOUT` at 3s, and recover transparently from half-open post-sleep sockets. |
| **IMAP Safety & Gmail Quirks (Verified Live)** | **1 connection/account, `UIDVALIDITY` checks, mandatory Sent sync before Trash, verified Gmail Archive/Undo** | Never mutate UIDs without verifying `UIDVALIDITY`. Detect `\Trash`, `\Sent`, `\All`/`\Archive` via IMAP `LIST`. Reconstruct full conversation chains via `X-GM-THRID` + RFC 5322 headers across Inbox + Sent and re-check live `\Answered` flags before Trash. **Gmail Archive quirk (verified live):** Gmail silently ignores both `UID STORE -X-GM-LABELS (\Inbox)` and `UID MOVE` removal from `INBOX`; `safeArchive` runs `UID MOVE` → `[Gmail]/All Mail` (proving `COPYUID` presence in visible All Mail) then `UID STORE +FLAGS (\Deleted)` + `UID EXPUNGE` on confirmed UIDs still in `INBOX` and verifies removal. **Gmail Archive Undo** runs `UID COPY <allMailUid> INBOX` (never `MOVE` out of All Mail). Track rolling 24h bytes (warn 500 MB, pause body fetches 1,500 MB). |

---

## 3. The Three-Tier Verification Funnel

```text
Tier 0: Header-Only Discovery & Likeness Clustering (0 bodies downloaded)
   ├─ Server-side IMAP SEARCH (sender, date range, folder, Gmail raw query)
   ├─ Header-only sync (UID, envelope, threading headers, X-GM-THRID, List-Unsubscribe, size)
   ├─ Full-chain thread reconstruction (Inbox + Sent) -> flag any user/human reply
   └─ Coarse likeness grouping + proactive protection (receipts/invoices/whitelisted)
            │
            ▼
Tier 1: Daemon-Run Google Decisions API (Zero CLI Agent Context Burn)
   ├─ Agent defines custom rubric/questions for the user's specific request
   ├─ Daemon fetches bounded bodies for the current chunk -> ephemeral_bodies (TTL)
   ├─ Daemon scores chunk via gemini-decision-2 in parallel
   └─ High-certainty items -> ready to stage (agent never reads their bodies)
            │
            ▼ (only items below certainty threshold or borderline threads)
Tier 2: Agent Spot-Check & Escalation
   ├─ CLI agent reads ONLY the ambiguous/low-certainty snippets
   └─ Reclassifies, splits into safer actions (e.g., archive/label vs trash), or excludes
            │
            ▼
Tier 3: Human Approval in Local Browser UI (Minimal Manual Effort)
   ├─ Named action chunks grouped by likeness & action (Trash / Archive / Label)
   ├─ Agent-written reasons, confidence summary, exception highlights
   ├─ Optional click-to-preview (instant from ephemeral cache; remote images blocked)
   ├─ One-click Approve Chunk, Uncheck Exceptions, Whitelist Sender, or Undo Batch
   └─ Post-execution immediate purge of processed ephemeral bodies
```

---

## 4. Shipped MCP Tool Surface (14 Stage-Only Tools)

* **Account, Folder & Cache Discovery**
  * `list_accounts()` — configured accounts, provider capabilities, connection status, `sent_sync_verified`, folder states, and rolling 24h bandwidth & Decisions API metrics.
  * `list_folders(account_id)` — lists all selectable IMAP folders and custom Gmail labels (sorted `INBOX` → custom labels → system folders) in a single `LIST` call.
  * `imap_count_messages(account_id, folder, search_criteria)` — lightweight pre-flight count + estimated header bandwidth (`exceeds_preflight_gate` above 2,000).
  * `sync_headers_batch(account_id, folder, search_criteria, batch_size, cursor_uid)` — header-only sync with threading headers and `UIDVALIDITY` tracking.
  * `cluster_senders(account_id, folder, min_count, status_filter, limit)` — rank/group senders by volume, size, `List-Unsubscribe`, and replied-thread counts.
  * `list_cached_messages(account_id, folder, sender, sender_domain, subject_contains, status_filter, limit, offset)` — query local SQLite header cache with zero IMAP traffic.
  * `inspect_thread_history(account_id, thread_key)` — full chronological thread chain across Inbox + Sent (`has_user_reply`, participants, subjects).
* **Decisions API & Targeted Body Access**
  * `evaluate_with_decisions(account_id, folder, uids, rubric, include_body, max_chars, ttl_minutes)` — daemon fetches bounded snippets if needed, deduplicates identical payloads, runs `gemini-decision-2` with `429`/`503` backoff, caches bodies for UI preview, and returns calibrated buckets without dumping bodies into agent context.
  * `fetch_ephemeral_snippets(account_id, folder, uids, max_chars, ttl_minutes, warm_ui_only)` — Tier-2 escalation tool for reading ambiguous snippets, or `warm_ui_only: true` (~99% token savings) to pre-warm Review UI previews in SQLite.
* **Rules & Staging (No Direct Mutation!)**
  * `manage_sender_rule(account_id, action, pattern, rule_type, note)` — add/list/remove agent-created rules (cannot remove user-created rules).
  * `stage_action_batch(account_id, title, action_type, source_label, target_label, summary_reason, folder, items | uids | query)` — stages a named chunk (`trash` | `archive` | `label` | `remove_label` | `relabel` | `label_and_archive`, max 1,000 items) with nested sub-label support (`Kids/Nico`); skips whitelisted/kept/protected/replied/already-staged items and returns `batch_id: null` if 0 items remain.
  * `stage_label_rename(account_id, source_label, target_label, title, summary_reason)` — stages a whole-label rename or re-parent (e.g. `Nico` → `Kids/Nico`) executed via atomic server-side IMAP `RENAME` (auto-creating missing parent labels, refusing overwrites/descendants) with one-click Undo.
  * `get_staged_batches(account_id, status)` — inspect batches (`"all"`, `"pending"`, `"executing"`, `"executed"`, `"undoing"`, `"undone"`, `"dismissed"`).
  * `purge_ephemeral_cache(account_id, mode)` — purge expired or all cached bodies on demand.

---

## 5. Verification Status & Future Enhancements

- **Live-Verified on Gmail (`2026-12-18` – `2026-12-19`):** End-to-end verified on both test and personal Gmail accounts (31k+ message inbox): App Password TLS onboarding, `gemini-decision-2` Decisions API scoring, date-range & sender-filtered syncs, `trash`, `archive`, `label`, `remove_label`, `relabel`, `rename_label`, `undo`, whitelist/unwhitelist auto-reconciliation, 6,000+ message bulk staging, Reader full-body mode, Shuffle slow-triage, and searchable nested label picking.
- **Automated Test Suite:** 38 tests across 6 test files covering SQLite/Janitor, IMAP engine & sleep/wake resilience, Reader sanitizer, Shuffle sampling, `BODYSTRUCTURE` attachment visibility, Manual Trash diversion & Undo, Decisions API & MCP stdio bridge, end-to-end daemon/UI/installers, and 3-round safety regressions (`bun run typecheck && bun run build:ui && bun test`).
- **Future Optional Enhancements:** Outlook/Workspace `xoauth2` auth provider wiring, optional daemon startup passphrase for headless Linux vault keyfile.
