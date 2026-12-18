# Email Triage — Post-Review Hardening & Optimization Plan

**Status:** Active (started 2026-12-18)  
**Source:** External code review & synthetic stress-test audit (`Email triage code review`)  
**Principle:** Correctness and trust first (P0 → P1), then review efficiency, performance, and incremental modularization (P2). Every milestone ships with deterministic regression tests and keeps `bun run typecheck && bun run build:ui && bun test` green.

---

## Milestone A (P0) — Correctness & Recovery Safety

### A1. Renamed-Folder Cache Invalidation & Upsert Integrity
- **Root Cause:**
  1. `TriageRepository.renameCachedFolderState()` ([src/db/repository.ts](../src/db/repository.ts)) deletes `folder_state` rows for renamed folders, leaving stale `messages` and `ephemeral_bodies` behind.
  2. `TriageRepository.upsertMessages()` uses `ON CONFLICT(account_id, folder, uid) DO UPDATE SET` that updates `uidvalidity`, `gm_thrid`, `gm_msgid`, and `message_id`, **without updating `subject`, `sender_address`, `sender_domain`, `to_addresses_json`, `cc_addresses_json`, `sent_at`, `size_bytes`, or `protected_reason`**.
  3. Reusing an old folder name (or hitting a `UIDVALIDITY` change) can attach a new UIDVALIDITY to stale `subject`/`sender`, causing the Review UI to show an old promotional subject while trashing an unrelated email (even bypassing keyword protection).
- **Fix:**
  1. Add `TriageRepository.invalidateFolderCache(accountId, folder, includeDescendants = true)` that deletes `folder_state`, `messages`, and `ephemeral_bodies` for affected folders (and dismisses or flags pending batches targeting those folders as invalidated so they cannot execute against stale UIDs).
  2. Call `invalidateFolderCache` from `renameCachedFolderState` for both old and new folder paths (plus descendants).
  3. In `upsertMessages`, **always update header metadata** (`subject`, `sender_address`, `sender_domain`, `to_addresses_json`, `cc_addresses_json`, `sent_at`, `size_bytes`, `protected_reason`), and when `excluded.uidvalidity != messages.uidvalidity`, reset `triage_status`, `decision_score`, `decision_tier`, `decision_bucket`, `decision_action_type`, `decision_reason`, and `staged_at` (never carrying over prior triage state to a recycled UID generation).
  4. In `syncHeadersOnClient` ([src/imap/engine.ts](../src/imap/engine.ts)), when `uidvalidity` changes on a folder, purge stale `messages` and `ephemeral_bodies` for that folder before upserting the new generation.
- **Status:** [x] Done (`renameCachedFolderState` invalidates `folder_state`, `messages`, `ephemeral_bodies`, and pending items; `upsertMessages` refreshes header metadata and resets triage state on `uidvalidity` change)

### A2. Harden `safeArchive` Same-Folder & Failed-Verification Guards
- **Root Cause:**
  1. `label_and_archive` only checks `folder === target`, not `folder === archiveFolder` (`[Gmail]/All Mail`). Archiving messages synced from `[Gmail]/All Mail` can invoke `safeArchive` → `safeDelete` (`+FLAGS \Deleted` + `UID EXPUNGE`) on `[Gmail]/All Mail` itself.
  2. Inside `safeArchive`, when Gmail verification `UID SEARCH` returns `false` (server SEARCH error), `Array.isArray(stillPresent)` is `false`, so `safeArchive` silently treats the messages as removed and reports success even if they remain in `INBOX`.
- **Fix:**
  1. Pass `sourceFolder` into `safeArchive` (and check `client.mailbox.path`) to **hard-refuse** if `sourceFolder.toLowerCase() === archiveFolder.toLowerCase()`.
  2. In `label_and_archive`, when `folder.toLowerCase() === allMail.toLowerCase()`, treat it cleanly as label-only (apply `targetLabel`, do NOT call `safeArchive` against All Mail, record `dest_folder = folder`, `result_uid = it.uid`).
  3. Inside `safeArchive`, if either post-MOVE `UID SEARCH` or post-EXPUNGE `UID SEARCH` returns `false` / non-array, throw an explicit `"verification failed; state uncertain"` error so the caller records `uncertain` instead of false `executed`.
- **Status:** [x] Done (`safeArchive` refuses same-folder archive and throws uncertain on failed `UID SEARCH`; `label_and_archive` treats already-in-All-Mail cleanly as label-only)

### A3. Verify Actual Undo Outcomes (Folder Rename + Missing Messages)
- **Root Cause:**
  1. In `undoActionBatch` ([src/imap/engine.ts](../src/imap/engine.ts)), the outer `finally` block unconditionally runs `this.repo.finalizeBatchUndo(batchId)` — even after a failed `rename_label` Undo. Because `rename_label` has 0 `action_batch_items`, `finalizeBatchUndo` sees `remaining = 0` and overwrites status from `'executed'` to `'undone'`.
  2. In `resolveUndoTargetUid`, when `result_uid` + `result_uidvalidity === liveDestUv` match, it returns `result_uid` without verifying the message still exists in the destination mailbox (e.g., Trash). RFC 6851 `UID MOVE` on a nonexistent UID returns `OK` with an empty `uidMap`, so Undo reports `restored` when nothing was restored!
- **Fix:**
  1. Skip generic `finalizeBatchUndo` in `undoActionBatch`'s `finally` block for `rename_label` (handle `rename_label` finalization explicitly inside its own branch: mark `'undone'` ONLY on confirmed `mailboxRename` success; release back to `'executed'` on failure with `remaining_executed_count: 1`).
  2. In `resolveUndoTargetUid` (and before every move/copy/label Undo operation), verify via live `UID SEARCH { uid: String(uid) }` that the candidate UID actually exists in the destination mailbox (if absent, throw `"Message no longer exists in <dest> (may have been permanently removed or moved by another client)"`).
  3. In `safeMove` and `safeCopy` during Undo, require positive confirmation: if a `uidMap` is returned and omits `uidToRestore`, or if after `safeMove` the message is neither moved nor confirmed, treat as failed — never mark `restored`.
- **Status:** [x] Done (`rename_label` Undo finalizes explicitly without outer `finally` clobbering status; `resolveUndoTargetUid` verifies live `UID SEARCH` presence and move/copy `uidMap` confirmation)

---

## Milestone B (P1) — Approval Integrity & Honest Confidence

### B1. Bind Human Approval to Reviewed Batch Revision
- **Root Cause:** `POST /api/batches/:id/execute` sends `{}` and executes whatever is currently in the batch. An agent-created whitelist rule added and later removed can silently restore excluded items into a pending batch after the human reviewed it.
- **Fix:**
  1. Compute a deterministic `approval_revision` (SHA-256 hex digest of `{ id, action_type, source_label, target_label, active_items: [{ folder, uid, uidvalidity }] }`) on `ActionBatchDetail`.
  2. Require `expected_revision` (or accept & verify when provided by the UI, making the UI always send `batch.approval_revision`) in `POST /api/batches/:id/execute` and `executeActionBatch`.
  3. Reject mismatches with HTTP `409 Conflict` (`"Batch contents changed since you loaded it; review the updated batch and approve again."`) and refresh the UI automatically.
- **Status:** [x] Done (SHA-256 `approval_revision` on `ActionBatchDetail`, required `expected_revision` on `POST /api/batches/:id/execute`, verified pre- and post-claim in `executeActionBatch`)

### B2. Honest Confidence & Action-Bound Scores
- **Root Cause:**
  1. `stage_action_batch` defaults `default_confidence` to `0.95` for unscored `uids`/`query` batches, making unscored bulk selections look AI-verified at 95%.
  2. `findStageableMessages` filters `decision_bucket = 'high_certainty'` without checking `decision_action_type = args.action_type`, and `stage_action_batch` reuses `m.decision_score` from a different intended action (e.g., 99% Archive reused for Trash).
- **Fix:**
  1. Allow `confidence` to be `null` (or `tier = "unscored"` / `confidence = 0` with clear `"Unscored"` UI rendering — keeping backward-compatible numeric schema where needed, or nullable `confidence` in `action_batch_items` via migration v5 so unscored items display `"Unscored"` instead of `"95%"`).
  2. When staging via `uids` or `query` without explicit confidence:
     - Only reuse `m.decision_score` + `m.decision_tier` if `m.decision_action_type === args.action_type` (or `decision_action_type IS NULL` for legacy rows).
     - Otherwise mark `tier: "tier2_agent"` (or `"rule"` / `"unscored"`) with `confidence: null` (`Unscored` in UI), and flag conflicting prior classification (`decision_action_type` mismatch) in the item's reason/warning badge.
  3. In `findStageableMessages`, when `decision_bucket === "high_certainty"` is requested, require `(decision_action_type = ? OR decision_action_type IS NULL)` matching the batch's `action_type`!
  4. Update the Review UI table and certainty split bar to distinguish **AI Verified**, **Agent Assessed**, **Rule Matched**, and **Unscored** cleanly.
- **Status:** [x] Done (removed synthetic `0.95` default, added `unscored` tier & `confidence: null`, action-bound `findStageableMessages` + conflict warning, honest UI rendering)

### B3. Filtered Approval Safety & Exception Surfacing (UI)
- **Fix:**
  1. When a table search filter is active in the Review UI, show an unmistakable banner (`"Filter active: showing X of Y messages. Approval applies to all Y active messages."`) and disable Approve when 0 rows match the filter (requiring the user to clear the filter first).
  2. Add a lightweight, zero-IMAP **Exception Strip** in the batch header derived from cached metadata (unscored count, conflicting-action count, replied-thread count, large-email `>250 KB` count, distinct-sender count) with one-click filter chips.
- **Status:** [x] Done (filtered-approval banner + disable Approve on 0 matching rows + one-click `:flagged` / `:replied` / `:unscored` / `:large` exception filter chips)

---

## Milestone C (P2) — Performance, Laptop Density & Incremental Modularization

### C1. Summary-Only Batch List + On-Demand Detail/Preview Loading
- **Problem:** `GET /api/batches` returns full `items` + `ephemeral_bodies` for every batch on every SSE refresh (14+ MB at 20k messages).
- **Fix:**
  1. Add `listActionBatchSummaries()` in `TriageRepository` returning metadata/counts only (`GET /api/batches?summary=1` or default summary list + `GET /api/batches/:id` for selected batch items without full HTML bodies + `GET /api/batches/:id/items/:uid/preview` on selection).
  2. Scope SSE refresh events so a background sync doesn't re-fetch every historical batch.
- **Status:** [x] Done (`listActionBatchSummaries()` + `GET /api/batches?summary=1` + `GET /api/batches/:id?include_bodies=0` + `GET /api/messages/preview` cache-only endpoint; UI loads only the active batch and 1 email preview on demand)

### C2. Surgical DOM Updates & Laptop Viewport Density
- **Problem:** `J`/`K` navigation triggers full `innerHTML` replacement (130–206 ms at 1,000 rows), and 1366×768 shows only ~2 visible email rows.
- **Fix:**
  1. Update only previous/next `.selected` row class + preview pane on `J`/`K` navigation (no full table rebuild).
  2. Tighten batch header chrome (collapsible assessment, single-line safety bar, combined Certainty/Source column, collapsible batch sidebar) targeting **8+ visible rows at 1366×768**.
  3. Human-friendly wording with expandable diagnostics, plus live chunk execution progress (`Archiving — 650 of 1,000`) and expandable failed/uncertain item drill-down in History.
- **Status:** [x] Done (surgical `selectItemInPlace` DOM toggle on `J`/`K` & row click, collapsible batch sidebar + collapsible assessment/diagnostics header, compact 4-column table, live `batch_progress` SSE updates, and History inline failed/uncertain item drill-down)

### C3. Incremental Structural Extraction
- **Fix:** After Milestones A–C2 are green and verified, incrementally extract `src/imap/engine.ts` (`helpers.ts`, `primitives.ts`, `operations/{execute,chunk-actions,undo,rename}.ts`), `src/db/repository.ts` (`helpers.ts`, `threads.ts`, `batches/{staging,views,lifecycle}.ts`), and shared MCP Zod schemas (`src/mcp/schemas.ts`) without changing behavior.
- **Status:** [x] Done (`src/mcp/schemas.ts` single source of truth for `tools.ts` & `stdio-bridge.ts`; `src/imap/engine.ts` 3,558 → 1,172 lines; `src/db/repository.ts` 3,278 → 1,645 lines; zero behavior change, 27/27 tests / 483 assertions green)
