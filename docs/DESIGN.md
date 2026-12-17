# Email-Triage — Living Design & Decisions Doc

**Status:** Planning & Alignment (Pre-Build)  
**Last Updated:** 2026-12-17  
**Owner:** Frank + Antigravity (`antigravity-5707`)

This document tracks our evolving architectural and product decisions before implementation begins. Everything here remains open to refinement until we lock the build plan.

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
| **UI Structure (Locked)** | **Chunk Rail + Compact Searchable Table + Right Third Permanent Reading Pane + Live Stats Strip & Tabs** | Locked via Round 1 & Round 2 decision boards (`explorations/ui-round-1/ui-round-1-decisions.json`, `explorations/ui-round-2/ui-round-2-decisions.json`). Includes chunk-level certainty bar + stylized scannable inline score meters in the table, generous breathing room between elements, and all 6 v1 ergonomics. |
| **Agent Onboarding (MCP)** | **Dedicated "Connect Agent" Guide Inside App UI** | Confirmed by Frank (2026-12-17). Built-in step-by-step instructions + 1-click copyable MCP configs for T3 Code, Claude Code, Codex, and Antigravity CLI, plus a live daemon/agent heartbeat indicator. |
| **Visual Design (Locked)** | **Paper & Carbon Ink (Utilitarian, Extra Breathing Room)** | Locked by Frank (2026-12-17). Clean, minimal, non-bubbly, task-focused aesthetic: stark paper/chalk surfaces separated by `1px` rules, crisp `2px` corners, inverted ink selection, tabular numerals, surgical color strictly for operational states, generous element spacing for clear visual separation, and zero generic AI-SaaS clichés. |
| **Email Providers** | **Gmail & Google Workspace first**; Outlook lower priority | Gmail/Workspace: **IMAP TLS (993) + 16-char App Password** (requires 2-Step Verification; zero GCP/OAuth setup). Auth layer abstracts `app_password` vs `xoauth2` so Outlook (which requires OAuth 2.0) or Workspace OAuth can drop in cleanly later. |
| **Staged Actions** | **`trash`**, **`archive`**, **`label`** (create if missing), and **Batch `undo`** | Supports multi-step cleanup workflows (e.g., proactively label receipts as `Receipts` & archive them first, archive privacy updates, then trash high-certainty holiday/promo blasts). |
| **Batching & Scale (20k+ emails)** | **Chunked & Grouped by Likeness**, never 20,000 flat checkboxes | Large cleanups are sliced into manageable chunks and grouped by likeness/sub-category (e.g., holiday promos, privacy updates, receipts/invoices). Users review chunk summaries, optionally inspect previews, and approve chunk-by-chunk. |
| **Decisions API Integration** | **Daemon-executed `gemini-decision-2` with Agent-Authored Rubrics** | Agent supplies dynamic questions/rubrics + target UIDs; daemon loads headers/snippets from local SQLite, runs parallel `gemini-decision-2` calls (`$0.10/1M` input, `$0` output), and returns calibrated scores + low-certainty UIDs without flooding agent context. Graceful fallback to agent-direct classification if no API key is configured. |
| **Reasons in Review UI** | **Agent-generated natural-language reasons** + structured signals | Agent crafts clear per-batch and per-email explanations alongside confidence scores and thread/rule flags. |
| **Email Preview Rendering** | **Sanitized HTML in sandboxed `<iframe>` + plain-text fallback** | Bodies fetched for Decisions API verification are cached in `ephemeral_bodies` (strict TTL) so clicking any email in a chunk renders a clean preview instantly. External tracking pixels/images blocked by default with an optional per-message toggle. On-demand preview fetch for header-only items. |
| **IMAP Safety Invariants** | **1 connection/account, `UIDVALIDITY` checks, RFC 6154 folder discovery, native Gmail threading, daily bandwidth cap** | Never mutate UIDs without verifying `UIDVALIDITY`. Detect `\Trash`, `\Sent`, `\Archive` via IMAP `LIST`. Reconstruct full conversation chains via `X-GM-THRID` (Gmail) + RFC 5322 headers (generic IMAP) across Inbox + Sent so threads with user/human replies at *any* depth are flagged/protected. Track rolling 24h bytes (warn 500 MB, pause body fetches 1,500 MB). |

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

## 4. Draft MCP Tool Surface (Subject to Refinement)

* **Account & Discovery**
  * `list_accounts()` — configured accounts, provider capabilities, connection status, and quick IMAP `STATUS` folder stats.
  * `imap_count_messages(account_id, folder, search_criteria)` — lightweight pre-flight count + estimated header bandwidth.
  * `sync_headers_batch(account_id, folder, search_criteria, batch_size, cursor_uid)` — header-only sync with threading headers and `UIDVALIDITY` tracking.
  * `cluster_senders(account_id, scope_filter, min_count)` — rank/group senders by volume, size, `List-Unsubscribe`, and replied-thread counts.
  * `inspect_thread_history(account_id, thread_key)` — full chronological thread chain across Inbox + Sent (`has_user_reply`, participants, subjects).
* **Decisions API & Targeted Body Access**
  * `evaluate_with_decisions(account_id, uids, rubric, include_body, max_chars)` — daemon fetches bounded snippets if needed, runs agent-authored `gemini-decision-2` rubric, caches bodies for UI preview, returns scores + threshold buckets without dumping bodies into agent context.
  * `fetch_ephemeral_snippets(account_id, uids, max_chars, ttl_minutes)` — Tier 2 escalation tool for the agent to inspect *only* ambiguous/low-certainty emails.
* **Rules & Staging (No Direct Delete!)**
  * `manage_sender_rule(account_id, action, pattern, rule_type)` — whitelist / protection / custom notes.
  * `stage_action_batch(account_id, batch_title, action_type, target_label, summary_reason, items)` — stages a named chunk (`trash` | `archive` | `label`) with per-item confidence & agent-authored reasons.
  * `get_staged_batches(account_id)` — inspect pending/approved/undone batches awaiting UI action.
  * `purge_ephemeral_cache(account_id, mode)` — purge expired or all cached bodies on demand.

---

## 5. Open Questions to Refine Next

1. **Utilitarian Visual Direction & Permanent Preview Placement (Round 2 Decision Board):**
   * Round 1 structure archived at `explorations/ui-round-1/ui-round-1-decisions.json`.
   * Round 2 exploration at `explorations/ui-round-2/decision-board.html` tests 3 non-generic utilitarian visual directions, permanent preview placement (**Bottom Reading Pane** vs. **Right 3rd Pane**) alongside the Compact Searchable Table, and the in-app **Connect Agent (MCP)** setup guide.
2. **Gmail Workspace App Password Verification:** Confirm on Frank's actual Gmail & Google Workspace accounts that 2SV + App Passwords (`myaccount.google.com/apppasswords`) are enabled and permitted by Workspace admin policy.
3. **WSL / Headless Linux Encrypted Vault UX:** Confirm whether an automatic machine-bound encrypted keyfile (`0600`) is preferred over an optional unlock passphrase on daemon start when no OS keyring daemon is available.
4. **Proactive Workflow Ordering & "Inbox-Only" Filtering:** Confirm default scope (`INBOX` by default so proactively labeled & archived receipts/privacy updates leave the Inbox and are skipped on subsequent passes, with explicit opt-in to search `[Gmail]/All Mail` or specific labels).
