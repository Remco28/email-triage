import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { ConflictError } from "../../imap/helpers.ts";
import {
  collectProtectionReasons,
  isDescendantLabel,
  isReservedSystemLabel,
} from "../../shared/protection.ts";
import {
  MAX_BATCH_STAGE_ITEMS,
  type AccountRecord,
  type ActionBatchDetail,
  type ActionType,
  type DecisionTier,
  type EphemeralBodyRecord,
  type MessageRecord,
} from "../../shared/types.ts";
import { nowIso } from "../helpers.ts";

export interface BatchStagingRepoDeps {
  db: Database;
  getAccount(id: string): AccountRecord | null;
  getSentSyncStatus(accountId: string): {
    verified: boolean;
    sentFolder: string | null;
    syncedAt: string | null;
  };
  getMessage(
    accountId: string,
    folder: string,
    uid: number
  ): MessageRecord | null;
  getThreadReplyMap(
    accountId: string,
    threadKeys: string[]
  ): Map<
    string,
    { hasUserReply: boolean; hasMultiHumanExchange: boolean; count: number }
  >;
  isSenderWhitelisted(accountId: string, senderAddress: string): boolean;
  getEphemeralBody(
    accountId: string,
    folder: string,
    uid: number,
    uidvalidity?: number
  ): EphemeralBodyRecord | null;
  getActionBatchDetail(
    batchId: string,
    opts?: { includeBodies?: boolean }
  ): ActionBatchDetail | null;
}

export function stageActionBatchInDb(
  repo: BatchStagingRepoDeps,
  input: {
    account_id: string;
    title: string;
    action_type: ActionType;
    source_label?: string | null;
    target_label?: string | null;
    summary_reason: string;
    folder?: string;
    created_by?: "user" | "agent";
    require_sent_sync?: boolean;
    allow_expired_auth_cleanup?: boolean;
    items: Array<{
      uid: number;
      folder?: string;
      confidence?: number | null;
      tier?: DecisionTier;
      category?: string;
      reason: string;
    }>;
  }
): {
  batch: ActionBatchDetail | null;
  staged_count: number;
  skipped_whitelisted_count: number;
  skipped_replied_trash_count: number;
  skipped_protected_count: number;
  skipped_kept_count: number;
  skipped_already_staged_count: number;
  skipped_missing_count: number;
} {
  if (input.action_type === "rename_label") {
    throw new Error(
      "Use stage_label_rename (stageLabelRename) to stage a whole-label rename."
    );
  }
  if (input.items.length > MAX_BATCH_STAGE_ITEMS) {
    throw new Error(
      `Batch exceeds maximum chunk size (${MAX_BATCH_STAGE_ITEMS} items). Split into smaller review chunks.`
    );
  }

  const account = repo.getAccount(input.account_id);
  if (!account) {
    throw new Error(`Account not found: ${input.account_id}`);
  }

  const defaultFolder = input.folder ?? "INBOX";
  let normalizedSourceLabel: string | null = input.source_label
    ? input.source_label.trim()
    : null;

  // Validate target_label for label / remove_label / relabel / label_and_archive (F10)
  if (
    input.action_type === "label" ||
    input.action_type === "remove_label" ||
    input.action_type === "relabel" ||
    input.action_type === "label_and_archive"
  ) {
    const label = (
      input.target_label ??
      (input.action_type === "remove_label" || input.action_type === "relabel"
        ? ""
        : "Triaged")
    ).trim();
    if (isReservedSystemLabel(label, account)) {
      throw new Error(
        `Forbidden target_label "${label}": cannot target INBOX, a system/special-use folder, or a malformed nested path as a label.`
      );
    }

    if (input.action_type === "relabel") {
      const effectiveSource = normalizedSourceLabel || defaultFolder.trim();
      if (isReservedSystemLabel(effectiveSource, account)) {
        throw new Error(
          `Forbidden source_label "${effectiveSource}" for relabel: pass a custom source_label when relabeling from INBOX, or use label_and_archive to label and remove from INBOX.`
        );
      }
      if (effectiveSource.toLowerCase() === label.toLowerCase()) {
        throw new Error(
          `source_label and target_label cannot be the same ("${label}").`
        );
      }
      normalizedSourceLabel = effectiveSource;
    }
  }

  if (input.action_type === "trash" && !account.trash_folder) {
    throw new Error(
      `Cannot stage a Trash batch for "${account.label}": no Trash folder was discovered on this IMAP server.`
    );
  }

  // On Gmail, Archive means "remove from INBOX" (keeping All Mail and unrelated custom labels).
  // Archiving from a custom label folder strips that custom label instead of INBOX, and archiving
  // from All Mail leaves INBOX untouched — restrict Gmail archive/label_and_archive to INBOX.
  if (
    account.provider_kind === "gmail" &&
    (input.action_type === "archive" ||
      input.action_type === "label_and_archive")
  ) {
    const nonInboxFolder = input.items
      .map((it) => (it.folder ?? defaultFolder).trim())
      .find((f) => f.toLowerCase() !== "inbox");
    if (nonInboxFolder) {
      throw new Error(
        `Cannot stage Gmail "${input.action_type}" for folder "${nonInboxFolder}": on Gmail, Archive only applies to INBOX messages. Use "label", "remove_label", or "relabel" for non-INBOX folders.`
      );
    }
  }

  // Require complete Sent-folder synchronization before staging destructive Trash (F03a)
  if (input.action_type === "trash" && input.require_sent_sync) {
    const sentStatus = repo.getSentSyncStatus(input.account_id);
    if (!sentStatus.verified) {
      const folderHint = sentStatus.sentFolder ?? "[Gmail]/Sent Mail";
      throw new Error(
        `Cannot stage a Trash batch before the Sent folder ("${folderHint}") has completed a full unfiltered header sync. Sync "${folderHint}" first so replied conversations are protected.`
      );
    }
  }

  const batchId = randomUUID();
  const createdAt = nowIso();

  let stagedCount = 0;
  let skippedWhitelisted = 0;
  let skippedRepliedTrash = 0;
  let skippedProtected = 0;
  let skippedKept = 0;
  let skippedAlreadyStaged = 0;
  let skippedMissing = 0;

  // Collect currently active staged/in-flight/uncertain items across open or interrupted batches (R2-06)
  const activeRows = repo.db
    .query(
      `SELECT bi.folder, bi.uid, bi.uidvalidity, bi.gm_msgid
       FROM action_batch_items bi
       JOIN action_batches b ON b.id = bi.batch_id
       WHERE bi.account_id = ?
         AND (
           (b.status IN ('pending', 'executing') AND bi.excluded = 0 AND bi.execution_state IN ('pending', 'in_flight'))
           OR (b.status IN ('executed', 'undoing') AND bi.execution_state IN ('in_flight', 'uncertain'))
         )`
    )
    .all(input.account_id) as Array<{
    folder: string;
    uid: number;
    uidvalidity: number;
    gm_msgid: string | null;
  }>;
  const activeByUid = new Set(
    activeRows.map((r) => `${r.folder}:${r.uidvalidity}:${r.uid}`)
  );
  const activeByGmId = new Set(
    activeRows.map((r) => r.gm_msgid).filter((x): x is string => Boolean(x))
  );

  // Also collect user-kept gm_msgids (for Gmail cross-label Keep persistence)
  const keptGmIds = new Set(
    (
      repo.db
        .query(
          "SELECT gm_msgid FROM messages WHERE account_id = ? AND triage_status = 'kept' AND gm_msgid IS NOT NULL"
        )
        .all(input.account_id) as Array<{ gm_msgid: string }>
    ).map((r) => r.gm_msgid)
  );

  // Deduplicate input items and load messages
  const seenInput = new Set<string>();
  const candidates: Array<{
    item: (typeof input.items)[number];
    msg: MessageRecord;
  }> = [];

  for (const item of input.items) {
    const folder = item.folder ?? defaultFolder;
    const key = `${folder}:${item.uid}`;
    if (seenInput.has(key)) continue;
    seenInput.add(key);

    const msg = repo.getMessage(input.account_id, folder, item.uid);
    if (!msg) {
      skippedMissing++;
      continue;
    }
    candidates.push({ item, msg });
  }

  const replyMap = repo.getThreadReplyMap(
    input.account_id,
    candidates.map((c) => c.msg.thread_key)
  );

  const toInsert: Array<{
    msg: MessageRecord;
    confidence: number | null;
    tier: DecisionTier;
    category: string;
    reason: string;
  }> = [];

  for (const { item, msg } of candidates) {
    if (
      msg.triage_status === "kept" ||
      (msg.gm_msgid && keptGmIds.has(msg.gm_msgid))
    ) {
      skippedKept++;
      continue;
    }

    const uidKey = `${msg.folder}:${msg.uidvalidity}:${msg.uid}`;
    if (
      activeByUid.has(uidKey) ||
      (msg.gm_msgid && activeByGmId.has(msg.gm_msgid))
    ) {
      skippedAlreadyStaged++;
      continue;
    }

    const isWl = repo.isSenderWhitelisted(input.account_id, msg.sender_address);
    const threadInfo = replyMap.get(msg.thread_key);
    const cachedBody = repo.getEphemeralBody(
      input.account_id,
      msg.folder,
      msg.uid,
      msg.uidvalidity
    );
    const reasons = collectProtectionReasons({
      msg,
      thread: threadInfo
        ? {
            has_user_reply: threadInfo.hasUserReply,
            has_multi_human_exchange: threadInfo.hasMultiHumanExchange,
          }
        : null,
      snippet: cachedBody?.plain_snippet ?? null,
      isWhitelisted: isWl,
      actionType: input.action_type,
      allowExpiredAuthCleanup: Boolean(input.allow_expired_auth_cleanup),
      requireInspectedBody: true,
    });

    if (reasons.length > 0) {
      if (isWl) {
        skippedWhitelisted++;
      } else if (
        input.action_type === "trash" &&
        reasons.some((r) => r.includes("user reply"))
      ) {
        skippedRepliedTrash++;
      } else {
        skippedProtected++;
      }
      continue;
    }

    const hasExplicitConfidence =
      typeof item.confidence === "number" &&
      Number.isFinite(item.confidence) &&
      item.confidence >= 0;
    let effectiveTier: DecisionTier = hasExplicitConfidence
      ? "tier2_agent"
      : "unscored";
    let effectiveConfidence: number | null = hasExplicitConfidence
      ? Math.max(0, Math.min(1, item.confidence!))
      : null;
    let effectiveReason = item.reason;
    const actionMatches = msg.decision_action_type === input.action_type;
    if (
      msg.decision_tier === "tier1_decisions" &&
      msg.decision_bucket === "high_certainty" &&
      msg.decision_score !== null &&
      msg.decision_score >= 0.7 &&
      actionMatches
    ) {
      effectiveTier = "tier1_decisions";
      effectiveConfidence = Math.max(0, Math.min(1, msg.decision_score));
      if (
        msg.decision_reason &&
        !effectiveReason.includes(msg.decision_reason)
      ) {
        effectiveReason = `${effectiveReason} [${msg.decision_reason}]`;
      }
    } else if (item.tier === "rule" && msg.decision_tier === "rule") {
      effectiveTier = "rule";
    } else if (item.tier === "unscored") {
      effectiveTier = "unscored";
      effectiveConfidence = null;
    }

    if (msg.decision_bucket === "protect") {
      effectiveReason = `[Decisions flagged KEEP] ${effectiveReason}`;
    } else if (
      msg.decision_action_type &&
      !actionMatches &&
      msg.decision_score !== null
    ) {
      effectiveReason = `[Prior AI score was for ${msg.decision_action_type}, not ${input.action_type}] ${effectiveReason}`;
    }

    activeByUid.add(uidKey);
    if (msg.gm_msgid) activeByGmId.add(msg.gm_msgid);

    toInsert.push({
      msg,
      confidence: effectiveConfidence,
      tier: effectiveTier,
      category: item.category ?? "",
      reason: effectiveReason,
    });
  }

  if (toInsert.length === 0) {
    return {
      batch: null,
      staged_count: 0,
      skipped_whitelisted_count: skippedWhitelisted,
      skipped_replied_trash_count: skippedRepliedTrash,
      skipped_protected_count: skippedProtected,
      skipped_kept_count: skippedKept,
      skipped_already_staged_count: skippedAlreadyStaged,
      skipped_missing_count: skippedMissing,
    };
  }

  const tx = repo.db.transaction(() => {
    repo.db
      .query(
        `INSERT INTO action_batches (
          id, account_id, title, action_type, source_label, target_label, allow_expired_auth_cleanup, summary_reason, status, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(
        batchId,
        input.account_id,
        input.title,
        input.action_type,
        normalizedSourceLabel,
        input.target_label ? input.target_label.trim() : null,
        input.allow_expired_auth_cleanup ? 1 : 0,
        input.summary_reason,
        input.created_by ?? "agent",
        createdAt
      );

    const insItem = repo.db.query(
      `INSERT OR REPLACE INTO action_batch_items (
        batch_id, account_id, folder, uid, uidvalidity, confidence, tier, category, reason,
        excluded, execution_state, original_folder, message_id, gm_msgid
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?, ?)`
    );
    const updMsg = repo.db.query(
      `UPDATE messages SET
        triage_status = 'staged',
        staged_at = ?,
        updated_at = ?
       WHERE account_id = ? AND folder = ? AND uid = ? AND uidvalidity = ?`
    );

    for (const row of toInsert) {
      insItem.run(
        batchId,
        input.account_id,
        row.msg.folder,
        row.msg.uid,
        row.msg.uidvalidity,
        row.confidence === null ? -1 : row.confidence,
        row.tier,
        row.category,
        row.reason,
        row.msg.folder,
        row.msg.message_id,
        row.msg.gm_msgid
      );
      updMsg.run(
        createdAt,
        createdAt,
        input.account_id,
        row.msg.folder,
        row.msg.uid,
        row.msg.uidvalidity
      );
      stagedCount++;
    }
  });
  tx();

  return {
    batch: repo.getActionBatchDetail(batchId)!,
    staged_count: stagedCount,
    skipped_whitelisted_count: skippedWhitelisted,
    skipped_replied_trash_count: skippedRepliedTrash,
    skipped_protected_count: skippedProtected,
    skipped_kept_count: skippedKept,
    skipped_already_staged_count: skippedAlreadyStaged,
    skipped_missing_count: skippedMissing,
  };
}

export function stageLabelRenameInDb(
  repo: BatchStagingRepoDeps,
  input: {
    account_id: string;
    source_label: string;
    target_label: string;
    title?: string;
    summary_reason?: string;
    created_by?: "user" | "agent";
  }
): ActionBatchDetail {
  const account = repo.getAccount(input.account_id);
  if (!account) {
    throw new Error(`Account not found: ${input.account_id}`);
  }

  const source = input.source_label.trim();
  const target = input.target_label.trim();
  if (isReservedSystemLabel(source, account)) {
    throw new Error(
      `Forbidden source_label "${source}": cannot rename INBOX, a system/special-use folder, or a malformed nested path.`
    );
  }
  if (isReservedSystemLabel(target, account)) {
    throw new Error(
      `Forbidden target_label "${target}": cannot rename to INBOX, a system/special-use folder, or a malformed nested path.`
    );
  }
  if (source.toLowerCase() === target.toLowerCase()) {
    throw new Error(
      `source_label and target_label must differ ("${source}").`
    );
  }
  if (isDescendantLabel(target, source)) {
    throw new Error(
      `Cannot rename "${source}" into its own sub-label "${target}".`
    );
  }

  const existing = repo.db
    .query(
      `SELECT id, source_label, target_label FROM action_batches
       WHERE account_id = ?
         AND action_type = 'rename_label'
         AND status IN ('pending', 'executing')
         AND (LOWER(source_label) = LOWER(?) OR LOWER(target_label) = LOWER(?))`
    )
    .get(input.account_id, source, target) as {
    id: string;
    source_label: string;
    target_label: string;
  } | null;
  if (existing) {
    throw new Error(
      `A pending label rename already targets "${existing.source_label}" -> "${existing.target_label}" (batch ${existing.id}). Approve or dismiss it first.`
    );
  }

  const batchId = randomUUID();
  const createdAt = nowIso();
  const title =
    input.title?.trim() || `Rename label "${source}" → "${target}"`;
  const summaryReason =
    input.summary_reason?.trim() ||
    `Move/rename entire label "${source}" to "${target}" via server-side IMAP RENAME (instant & reversible with Undo).`;

  repo.db
    .query(
      `INSERT INTO action_batches (
        id, account_id, title, action_type, source_label, target_label, summary_reason, status, created_by, created_at
      ) VALUES (?, ?, ?, 'rename_label', ?, ?, ?, 'pending', ?, ?)`
    )
    .run(
      batchId,
      input.account_id,
      title,
      source,
      target,
      summaryReason,
      input.created_by ?? "agent",
      createdAt
    );

  return repo.getActionBatchDetail(batchId)!;
}

export function renameCachedFolderStateInDb(
  db: Database,
  accountId: string,
  oldFolder: string,
  newFolder: string
): void {
  const escapeLike = (s: string) =>
    s.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
  const invalidateOne = (folderPath: string, skipPendingReason: string) => {
    const descLike = `${escapeLike(folderPath)}/%`;
    db.query(
      `DELETE FROM folder_state
       WHERE account_id = ?
         AND (LOWER(folder) = LOWER(?) OR LOWER(folder) LIKE LOWER(?) ESCAPE '\\')`
    ).run(accountId, folderPath, descLike);
    db.query(
      `DELETE FROM messages
       WHERE account_id = ?
         AND (LOWER(folder) = LOWER(?) OR LOWER(folder) LIKE LOWER(?) ESCAPE '\\')`
    ).run(accountId, folderPath, descLike);
    db.query(
      `DELETE FROM ephemeral_bodies
       WHERE account_id = ?
         AND (LOWER(folder) = LOWER(?) OR LOWER(folder) LIKE LOWER(?) ESCAPE '\\')`
    ).run(accountId, folderPath, descLike);
    db.query(
      `UPDATE action_batch_items
       SET execution_state = 'skipped',
           last_error = ?
       WHERE account_id = ?
         AND execution_state = 'pending'
         AND (LOWER(folder) = LOWER(?) OR LOWER(folder) LIKE LOWER(?) ESCAPE '\\')`
    ).run(skipPendingReason, accountId, folderPath, descLike);
  };

  const tx = db.transaction(() => {
    invalidateOne(
      oldFolder,
      `Folder "${oldFolder}" was renamed to "${newFolder}" before execution`
    );
    invalidateOne(
      newFolder,
      `Folder "${newFolder}" was replaced by rename from "${oldFolder}" before execution`
    );
  });
  tx();
}

/**
 * Creates a single-message user-initiated ActionBatch for direct Reader / Shuffle actions
 * (`trash`, `archive`, `label`, `label_and_archive`). Preserves all structural mailbox/label
 * safety guards while bypassing AI-bulk staging filters because the human explicitly triggered
 * the action while reading this specific email.
 */
export function createDirectSingleActionBatchInDb(
  repo: BatchStagingRepoDeps,
  input: {
    account_id: string;
    folder: string;
    uid: number;
    expected_uidvalidity: number;
    action_type: "trash" | "archive" | "label" | "label_and_archive";
    target_label?: string | null;
    origin: "reader" | "shuffle";
  }
): ActionBatchDetail {
  const account = repo.getAccount(input.account_id);
  if (!account) {
    throw new Error(`Account not found: ${input.account_id}`);
  }

  if (
    !Number.isInteger(input.expected_uidvalidity) ||
    input.expected_uidvalidity <= 0
  ) {
    throw new ConflictError(
      "Missing or invalid folder generation (UIDVALIDITY). Reload the view before acting on this message."
    );
  }

  const folder = input.folder.trim() || "INBOX";
  const folderRow = repo.db
    .query(
      "SELECT uidvalidity FROM folder_state WHERE account_id = ? AND folder = ?"
    )
    .get(input.account_id, folder) as { uidvalidity: number } | null;
  if (folderRow && folderRow.uidvalidity !== input.expected_uidvalidity) {
    throw new ConflictError(
      `Folder "${folder}" generation (UIDVALIDITY) changed since this view loaded (expected ${input.expected_uidvalidity}, current ${folderRow.uidvalidity}). Reload before acting on this message.`
    );
  }

  const msg = repo.getMessage(input.account_id, folder, input.uid);
  if (!msg) {
    throw new ConflictError(
      `Message UID ${input.uid} in "${folder}" is no longer in local cache. Reload before acting on this message.`
    );
  }
  if (msg.uidvalidity !== input.expected_uidvalidity) {
    throw new ConflictError(
      `Message UID ${input.uid} in "${folder}" belongs to a newer folder generation (UIDVALIDITY ${msg.uidvalidity}, view expected ${input.expected_uidvalidity}). Reload before acting on this message.`
    );
  }

  let targetLabel: string | null = null;
  if (
    input.action_type === "label" ||
    input.action_type === "label_and_archive"
  ) {
    const cleaned = (input.target_label ?? "").trim();
    if (!cleaned) {
      throw new Error("Please choose or enter a label name.");
    }
    if (isReservedSystemLabel(cleaned, account)) {
      throw new Error(
        `Forbidden label "${cleaned}": cannot target INBOX, a system folder, or a malformed path.`
      );
    }
    targetLabel = cleaned;
  }

  if (input.action_type === "trash" && !account.trash_folder) {
    throw new Error(
      `Cannot Trash for "${account.label}": no Trash folder was discovered on this IMAP server.`
    );
  }

  if (
    account.provider_kind === "gmail" &&
    (input.action_type === "archive" ||
      input.action_type === "label_and_archive") &&
    folder.toLowerCase() !== "inbox"
  ) {
    throw new Error(
      `On Gmail, Archive only applies to INBOX messages (this message is in "${folder}"). Use "Label" instead.`
    );
  }

  const batchId = randomUUID();
  const createdAt = nowIso();
  const prefix = input.origin === "reader" ? "Reader" : "Shuffle";
  const shortSubj =
    (msg.subject || "(no subject)").trim().slice(0, 68);
  const title = `${prefix}: ${shortSubj}`;
  const actionSummary =
    input.action_type === "trash"
      ? "Trashed single email directly from"
      : input.action_type === "archive"
        ? "Archived single email directly from"
        : input.action_type === "label_and_archive"
          ? `Labeled "${targetLabel}" & archived directly from`
          : `Labeled "${targetLabel}" directly from`;
  const summaryReason = `${actionSummary} ${prefix}.`;

  const tx = repo.db.transaction(() => {
    repo.db
      .query(
        `INSERT INTO action_batches (
          id, account_id, title, action_type, source_label, target_label, allow_expired_auth_cleanup,
          summary_reason, status, created_by, created_at
        ) VALUES (?, ?, ?, ?, NULL, ?, 0, ?, 'pending', 'user', ?)`
      )
      .run(
        batchId,
        input.account_id,
        title,
        input.action_type,
        targetLabel,
        summaryReason,
        createdAt
      );

    repo.db
      .query(
        `INSERT INTO action_batch_items (
          batch_id, account_id, folder, uid, uidvalidity, confidence, tier, category, reason,
          excluded, execution_state, original_folder, message_id, gm_msgid
        ) VALUES (?, ?, ?, ?, ?, 1.0, 'rule', ?, ?, 0, 'pending', ?, ?, ?)`
      )
      .run(
        batchId,
        input.account_id,
        msg.folder,
        msg.uid,
        msg.uidvalidity,
        input.origin,
        summaryReason,
        msg.folder,
        msg.message_id,
        msg.gm_msgid
      );
  });
  tx();

  return repo.getActionBatchDetail(batchId)!;
}

/**
 * Diverts a single pending item from a non-Trash staged batch (Archive, Label, Label & Archive,
 * Relabel) into a reusable per-account pending "Manual Trash" batch (`created_by = 'user'`).
 * Marks the item excluded in the source batch with `last_error = 'Moved to Manual Trash'`
 * while keeping `triage_status = 'staged'` and enforcing UIDVALIDITY identity binding.
 */
export function divertItemToManualTrashInDb(
  repo: BatchStagingRepoDeps,
  input: {
    account_id: string;
    source_batch_id: string;
    folder: string;
    uid: number;
    expected_uidvalidity: number;
  }
): {
  source_batch: ActionBatchDetail;
  manual_trash_batch: ActionBatchDetail;
  already_in_manual_trash: boolean;
} {
  const account = repo.getAccount(input.account_id);
  if (!account) {
    throw new Error(`Account not found: ${input.account_id}`);
  }
  if (!account.trash_folder) {
    throw new Error(
      `Cannot move to Manual Trash for "${account.label}": no Trash folder was discovered on this IMAP server.`
    );
  }
  if (
    !Number.isInteger(input.expected_uidvalidity) ||
    input.expected_uidvalidity <= 0
  ) {
    throw new ConflictError(
      "Missing or invalid folder generation (UIDVALIDITY). Reload before moving to Manual Trash."
    );
  }

  const sourceBatch = repo.getActionBatchDetail(input.source_batch_id, {
    includeBodies: false,
  });
  if (!sourceBatch || sourceBatch.account_id !== input.account_id) {
    throw new Error("Source batch not found.");
  }
  if (sourceBatch.status !== "pending") {
    throw new ConflictError(
      `Cannot divert items while source batch status is '${sourceBatch.status}'.`
    );
  }
  if (
    sourceBatch.action_type === "trash" ||
    sourceBatch.action_type === "rename_label"
  ) {
    throw new ConflictError(
      "Only non-Trash message batches can divert items to Manual Trash."
    );
  }

  const folder = input.folder.trim() || "INBOX";
  const srcItem = sourceBatch.items.find(
    (it) => it.folder === folder && it.uid === input.uid
  );
  if (!srcItem || srcItem.execution_state !== "pending") {
    throw new ConflictError("Item is not pending in the source batch.");
  }
  if (srcItem.uidvalidity !== input.expected_uidvalidity) {
    throw new ConflictError(
      `Source item UIDVALIDITY mismatch (expected ${input.expected_uidvalidity}, batch has ${srcItem.uidvalidity}). Reload before acting.`
    );
  }

  const folderRow = repo.db
    .query(
      "SELECT uidvalidity FROM folder_state WHERE account_id = ? AND folder = ?"
    )
    .get(input.account_id, folder) as { uidvalidity: number } | null;
  if (folderRow && folderRow.uidvalidity !== input.expected_uidvalidity) {
    throw new ConflictError(
      `Folder "${folder}" generation (UIDVALIDITY) changed since this view loaded. Reload before moving to Manual Trash.`
    );
  }

  const msg = repo.getMessage(input.account_id, folder, input.uid);
  if (!msg) {
    throw new ConflictError(
      `Message UID ${input.uid} in "${folder}" is no longer in local cache.`
    );
  }
  if (msg.uidvalidity !== input.expected_uidvalidity) {
    throw new ConflictError(
      `Message UID ${input.uid} in "${folder}" belongs to a newer folder generation (UIDVALIDITY ${msg.uidvalidity}). Reload before acting.`
    );
  }

  // Build informative warning note if the message has replies, attachments, or AI protection triggers
  const notes: string[] = [];
  const replyInfo = repo
    .getThreadReplyMap(input.account_id, [msg.thread_key])
    .get(msg.thread_key);
  if (replyInfo?.hasUserReply) {
    notes.push("Replied thread");
  }
  if (msg.has_attachments && (msg.attachment_names?.length ?? 0) > 0) {
    notes.push(
      `${msg.attachment_names!.length} attachment${msg.attachment_names!.length === 1 ? "" : "s"}: ${msg.attachment_names!.slice(0, 3).join(", ")}`
    );
  }
  const isWl = repo.isSenderWhitelisted(input.account_id, msg.sender_address);
  const cachedBody = repo.getEphemeralBody(
    input.account_id,
    folder,
    msg.uid,
    msg.uidvalidity
  );
  const prot = collectProtectionReasons({
    msg,
    thread: replyInfo
      ? {
          has_user_reply: replyInfo.hasUserReply,
          has_multi_human_exchange: replyInfo.hasMultiHumanExchange,
        }
      : null,
    snippet: cachedBody?.plain_snippet ?? null,
    isWhitelisted: isWl,
    actionType: "trash",
  });
  for (const p of prot) {
    if (!notes.some((n) => p.toLowerCase().includes(n.toLowerCase()))) {
      notes.push(p);
    }
  }
  const reasonText =
    notes.length > 0
      ? `Moved to Manual Trash from "${sourceBatch.title}" [Review note: ${notes.slice(0, 3).join("; ")}]`
      : `Moved to Manual Trash from "${sourceBatch.title}".`;

  const ts = nowIso();
  let manualBatchId = "";
  let alreadyInManualTrash = false;

  const tx = repo.db.transaction(() => {
    const existingBatch = repo.db
      .query(
        `SELECT id FROM action_batches
         WHERE account_id = ?
           AND action_type = 'trash'
           AND created_by = 'user'
           AND title = 'Manual Trash'
           AND status = 'pending'
         ORDER BY created_at DESC
         LIMIT 1`
      )
      .get(input.account_id) as { id: string } | null;

    if (existingBatch) {
      manualBatchId = existingBatch.id;
    } else {
      manualBatchId = randomUUID();
      repo.db
        .query(
          `INSERT INTO action_batches (
            id, account_id, title, action_type, source_label, target_label, allow_expired_auth_cleanup,
            summary_reason, status, created_by, created_at
          ) VALUES (?, ?, 'Manual Trash', 'trash', NULL, NULL, 0, ?, 'pending', 'user', ?)`
        )
        .run(
          manualBatchId,
          input.account_id,
          "Emails you manually moved to Trash while reviewing other batches (reversible via Undo).",
          ts
        );
    }

    const existingItem = repo.db
      .query(
        `SELECT excluded, execution_state FROM action_batch_items
         WHERE batch_id = ? AND folder = ? AND uid = ?`
      )
      .get(manualBatchId, folder, msg.uid) as {
      excluded: number;
      execution_state: string;
    } | null;

    if (existingItem) {
      alreadyInManualTrash =
        existingItem.excluded === 0 && existingItem.execution_state === "pending";
      repo.db
        .query(
          `UPDATE action_batch_items
           SET excluded = 0, execution_state = 'pending', uidvalidity = ?, category = 'manual_trash', reason = ?, last_error = NULL
           WHERE batch_id = ? AND folder = ? AND uid = ?`
        )
        .run(msg.uidvalidity, reasonText, manualBatchId, folder, msg.uid);
    } else {
      const cntRow = repo.db
        .query("SELECT COUNT(*) AS cnt FROM action_batch_items WHERE batch_id = ?")
        .get(manualBatchId) as { cnt: number };
      if (cntRow.cnt >= MAX_BATCH_STAGE_ITEMS) {
        throw new ConflictError(
          `Manual Trash batch reached the ${MAX_BATCH_STAGE_ITEMS}-message limit. Approve or dismiss it first.`
        );
      }
      repo.db
        .query(
          `INSERT INTO action_batch_items (
            batch_id, account_id, folder, uid, uidvalidity, confidence, tier, category, reason,
            excluded, execution_state, original_folder, message_id, gm_msgid
          ) VALUES (?, ?, ?, ?, ?, 1.0, 'rule', 'manual_trash', ?, 0, 'pending', ?, ?, ?)`
        )
        .run(
          manualBatchId,
          input.account_id,
          folder,
          msg.uid,
          msg.uidvalidity,
          reasonText,
          folder,
          msg.message_id,
          msg.gm_msgid
        );
    }

    // Mark excluded in source batch with clear diversion tag, and keep message status = 'staged'
    repo.db
      .query(
        `UPDATE action_batch_items
         SET excluded = 1, last_error = 'Moved to Manual Trash'
         WHERE batch_id = ? AND folder = ? AND uid = ? AND execution_state = 'pending'`
      )
      .run(input.source_batch_id, folder, msg.uid);

    repo.db
      .query(
        `UPDATE messages SET triage_status = 'staged', staged_at = COALESCE(staged_at, ?), updated_at = ?
         WHERE account_id = ? AND folder = ? AND uid = ? AND uidvalidity = ?`
      )
      .run(ts, ts, input.account_id, folder, msg.uid, msg.uidvalidity);
  });
  tx();

  return {
    source_batch: repo.getActionBatchDetail(input.source_batch_id, {
      includeBodies: false,
    })!,
    manual_trash_batch: repo.getActionBatchDetail(manualBatchId, {
      includeBodies: false,
    })!,
    already_in_manual_trash: alreadyInManualTrash,
  };
}
