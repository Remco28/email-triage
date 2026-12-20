import type { Database } from "bun:sqlite";
import type {
  ActionBatchDetail,
  ActionBatchItemView,
  ActionBatchRecord,
  ActionBatchSummary,
  ActionType,
  BatchItemExecutionState,
  BatchStatus,
  DecisionTier,
  FolderStateRecord,
} from "../../shared/types.ts";
import { computeApprovalRevision, nowIso } from "../helpers.ts";

export interface BatchViewsRepoDeps {
  db: Database;
  getSentSyncStatus(accountId: string): {
    verified: boolean;
    sentFolder: string | null;
    syncedAt: string | null;
  };
  listFolderStates(accountId: string): FolderStateRecord[];
  getThreadReplyMap(
    accountId: string,
    threadKeys: string[]
  ): Map<
    string,
    { hasUserReply: boolean; hasMultiHumanExchange: boolean; count: number }
  >;
}

export function listActionBatchSummariesInDb(
  repo: BatchViewsRepoDeps,
  accountId?: string | null,
  status?: BatchStatus
): ActionBatchSummary[] {
  const where: string[] = [];
  const params: Array<string> = [];
  if (accountId) {
    where.push("b.account_id = ?");
    params.push(accountId);
  }
  if (status) {
    where.push("b.status = ?");
    params.push(status);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const batchRows = repo.db
    .query(
      `SELECT
        b.*,
        COUNT(bi.uid) AS total_count,
        COALESCE(SUM(CASE WHEN bi.excluded = 0 AND (b.status NOT IN ('pending', 'executing') OR bi.execution_state IN ('pending', 'in_flight')) THEN 1 ELSE 0 END), 0) AS active_count,
        COALESCE(SUM(CASE WHEN bi.excluded = 1 THEN 1 ELSE 0 END), 0) AS excluded_count,
        COALESCE(SUM(CASE WHEN bi.execution_state = 'executed' THEN 1 ELSE 0 END), 0) AS executed_count,
        COALESCE(SUM(CASE WHEN bi.execution_state = 'failed' THEN 1 ELSE 0 END), 0) AS failed_count,
        COALESCE(SUM(CASE WHEN bi.execution_state = 'skipped' THEN 1 ELSE 0 END), 0) AS skipped_count,
        COALESCE(SUM(CASE WHEN bi.execution_state = 'uncertain' THEN 1 ELSE 0 END), 0) AS uncertain_count,
        COALESCE(SUM(CASE WHEN bi.confidence < 0 OR bi.tier = 'unscored' THEN 1 ELSE 0 END), 0) AS unscored_count,
        COALESCE(SUM(CASE WHEN bi.confidence >= 0.9 AND bi.tier = 'tier1_decisions' THEN 1 ELSE 0 END), 0) AS high_certainty_count
      FROM action_batches b
      LEFT JOIN action_batch_items bi ON bi.batch_id = b.id
      ${clause}
      GROUP BY b.id
      ORDER BY b.created_at DESC`
    )
    .all(...params) as Array<Record<string, unknown>>;

  if (batchRows.length === 0) return [];

  const sentStatusByAccount = new Map<
    string,
    ReturnType<BatchViewsRepoDeps["getSentSyncStatus"]>
  >();
  const folderUvByAccount = new Map<string, Map<string, number>>();
  for (const r of batchRows) {
    const aid = String(r["account_id"]);
    if (!sentStatusByAccount.has(aid)) {
      sentStatusByAccount.set(aid, repo.getSentSyncStatus(aid));
      folderUvByAccount.set(
        aid,
        new Map(
          repo.listFolderStates(aid).map((fs) => [fs.folder, fs.uidvalidity])
        )
      );
    }
  }

  const batchIds = batchRows.map((r) => String(r["id"]));
  const idPlaceholders = batchIds.map(() => "?").join(", ");

  const senderRows = repo.db
    .query(
      `SELECT bi.batch_id,
              COALESCE(m.sender_address, 'unknown') AS sender_address,
              COUNT(*) AS cnt,
              MIN(NULLIF(m.sent_at, '')) AS min_sent_at,
              MAX(NULLIF(m.sent_at, '')) AS max_sent_at
       FROM action_batch_items bi
       LEFT JOIN messages m
         ON m.account_id = bi.account_id AND m.folder = bi.folder AND m.uid = bi.uid AND m.uidvalidity = bi.uidvalidity
       WHERE bi.batch_id IN (${idPlaceholders})
       GROUP BY bi.batch_id, COALESCE(m.sender_address, 'unknown')
       ORDER BY bi.batch_id, cnt DESC`
    )
    .all(...batchIds) as Array<{
    batch_id: string;
    sender_address: string;
    cnt: number;
    min_sent_at: string | null;
    max_sent_at: string | null;
  }>;
  const sendersByBatch = new Map<
    string,
    Array<{ sender_address: string; cnt: number }>
  >();
  const dateRangeByBatch = new Map<
    string,
    { oldest: string | null; oldestMs: number; newest: string | null; newestMs: number }
  >();
  for (const sr of senderRows) {
    const list = sendersByBatch.get(sr.batch_id) ?? [];
    list.push({ sender_address: sr.sender_address, cnt: sr.cnt });
    sendersByBatch.set(sr.batch_id, list);

    const range = dateRangeByBatch.get(sr.batch_id) ?? {
      oldest: null,
      oldestMs: Number.POSITIVE_INFINITY,
      newest: null,
      newestMs: Number.NEGATIVE_INFINITY,
    };
    if (sr.min_sent_at) {
      const ms = Date.parse(sr.min_sent_at);
      if (Number.isFinite(ms) && ms < range.oldestMs) {
        range.oldest = sr.min_sent_at;
        range.oldestMs = ms;
      }
    }
    if (sr.max_sent_at) {
      const ms = Date.parse(sr.max_sent_at);
      if (Number.isFinite(ms) && ms > range.newestMs) {
        range.newest = sr.max_sent_at;
        range.newestMs = ms;
      }
    }
    dateRangeByBatch.set(sr.batch_id, range);
  }

  const uvMismatchRows = repo.db
    .query(
      `SELECT DISTINCT bi.batch_id, bi.account_id, bi.folder, bi.uidvalidity, bi.excluded, bi.execution_state, b.status AS batch_status
       FROM action_batch_items bi
       JOIN action_batches b ON b.id = bi.batch_id
       WHERE bi.batch_id IN (${idPlaceholders})`
    )
    .all(...batchIds) as Array<{
    batch_id: string;
    account_id: string;
    folder: string;
    uidvalidity: number;
    excluded: number;
    execution_state: BatchItemExecutionState;
    batch_status: BatchStatus;
  }>;
  const uvFailedBatches = new Set<string>();
  for (const ur of uvMismatchRows) {
    const liveUv = folderUvByAccount.get(ur.account_id)?.get(ur.folder);
    const invalidatedPendingItem =
      (ur.batch_status === "pending" || ur.batch_status === "executing") &&
      ur.excluded === 0 &&
      ur.execution_state === "skipped";
    if (
      (liveUv !== undefined && liveUv !== ur.uidvalidity) ||
      invalidatedPendingItem
    ) {
      uvFailedBatches.add(ur.batch_id);
    }
  }

  const pendingIds = batchRows
    .filter((r) => {
      const st = String(r["status"]);
      return st === "pending" || st === "executing";
    })
    .map((r) => String(r["id"]));
  const activeItemsByBatch = new Map<string, string[]>();
  if (pendingIds.length > 0) {
    const pHolders = pendingIds.map(() => "?").join(", ");
    const fpRows = repo.db
      .query(
        `SELECT batch_id, folder, uidvalidity, uid
         FROM action_batch_items
         WHERE batch_id IN (${pHolders}) AND excluded = 0 AND execution_state = 'pending'`
      )
      .all(...pendingIds) as Array<{
      batch_id: string;
      folder: string;
      uidvalidity: number;
      uid: number;
    }>;
    for (const fr of fpRows) {
      const arr = activeItemsByBatch.get(fr.batch_id) ?? [];
      arr.push(`${fr.folder}:${fr.uidvalidity}:${fr.uid}`);
      activeItemsByBatch.set(fr.batch_id, arr);
    }
  }

  return batchRows.map((bRow) => {
    const id = String(bRow["id"]);
    const aid = String(bRow["account_id"]);
    const actionType = String(bRow["action_type"]) as ActionType;
    const sourceLabel = (bRow["source_label"] as string | null) ?? null;
    const targetLabel = (bRow["target_label"] as string | null) ?? null;
    const totalCount = Number(bRow["total_count"] ?? 0);
    const highCertainty = Number(bRow["high_certainty_count"] ?? 0);
    const unscoredCount = Number(bRow["unscored_count"] ?? 0);
    const escalated = Math.max(0, totalCount - highCertainty - unscoredCount);

    const senders = sendersByBatch.get(id) ?? [];
    let primarySender =
      actionType === "rename_label"
        ? `${sourceLabel ?? "?"} → ${targetLabel ?? "?"}`
        : "multiple senders";
    if (senders.length === 1) {
      primarySender = senders[0]!.sender_address;
    } else if (senders.length > 1) {
      primarySender = `${senders[0]!.sender_address} (+${senders.length - 1} more)`;
    }

    const activeFp = (activeItemsByBatch.get(id) ?? []).sort();
    const approvalRevision = computeApprovalRevision({
      id,
      action_type: actionType,
      source_label: sourceLabel,
      target_label: targetLabel,
      active: activeFp,
    });

    const sentStatus = sentStatusByAccount.get(aid)!;

    return {
      id,
      account_id: aid,
      title: String(bRow["title"]),
      action_type: actionType,
      source_label: sourceLabel,
      target_label: targetLabel,
      allow_expired_auth_cleanup: Boolean(bRow["allow_expired_auth_cleanup"]),
      summary_reason: String(bRow["summary_reason"]),
      status: String(bRow["status"]) as BatchStatus,
      created_by: String(bRow["created_by"]) as "user" | "agent",
      created_at: String(bRow["created_at"]),
      executed_at: (bRow["executed_at"] as string | null) ?? null,
      undone_at: (bRow["undone_at"] as string | null) ?? null,
      total_count: totalCount,
      active_count: Number(bRow["active_count"] ?? 0),
      excluded_count: Number(bRow["excluded_count"] ?? 0),
      executed_count: Number(bRow["executed_count"] ?? 0),
      failed_count: Number(bRow["failed_count"] ?? 0),
      skipped_count: Number(bRow["skipped_count"] ?? 0),
      uncertain_count: Number(bRow["uncertain_count"] ?? 0),
      high_certainty_count: highCertainty,
      escalated_count: escalated,
      unscored_count: unscoredCount,
      replied_thread_count: 0,
      primary_sender: primarySender,
      oldest_sent_at: dateRangeByBatch.get(id)?.oldest ?? null,
      newest_sent_at: dateRangeByBatch.get(id)?.newest ?? null,
      approval_revision: approvalRevision,
      uidvalidity_verified: !uvFailedBatches.has(id),
      sent_sync_verified: sentStatus.verified,
      sent_synced_at: sentStatus.syncedAt,
    };
  });
}

export function getActionBatchDetailInDb(
  repo: BatchViewsRepoDeps,
  batchId: string,
  opts?: { includeBodies?: boolean }
): ActionBatchDetail | null {
  const includeBodies = opts?.includeBodies ?? true;
  const bRow = repo.db
    .query("SELECT * FROM action_batches WHERE id = ?")
    .get(batchId) as Record<string, unknown> | null;
  if (!bRow) return null;

  const batch: ActionBatchRecord = {
    id: String(bRow["id"]),
    account_id: String(bRow["account_id"]),
    title: String(bRow["title"]),
    action_type: String(bRow["action_type"]) as ActionType,
    source_label: (bRow["source_label"] as string | null) ?? null,
    target_label: (bRow["target_label"] as string | null) ?? null,
    allow_expired_auth_cleanup: Boolean(bRow["allow_expired_auth_cleanup"]),
    summary_reason: String(bRow["summary_reason"]),
    status: String(bRow["status"]) as BatchStatus,
    created_by: String(bRow["created_by"]) as "user" | "agent",
    created_at: String(bRow["created_at"]),
    executed_at: (bRow["executed_at"] as string | null) ?? null,
    undone_at: (bRow["undone_at"] as string | null) ?? null,
  };

  const bodySelect = includeBodies
    ? `eb.plain_snippet AS eb_plain_snippet,
        eb.sanitized_html AS eb_sanitized_html,
        eb.blocked_image_count AS eb_blocked_image_count,
        eb.expires_at AS eb_expires_at`
    : `CASE WHEN eb.uid IS NOT NULL THEN 1 ELSE 0 END AS eb_has_cached,
        eb.expires_at AS eb_expires_at`;

  const itemRows = repo.db
    .query(
      `SELECT
        bi.*,
        m.subject AS m_subject,
        m.sender_address AS m_sender_address,
        m.sender_domain AS m_sender_domain,
        m.sent_at AS m_sent_at,
        m.size_bytes AS m_size_bytes,
        m.has_attachments AS m_has_attachments,
        m.attachment_names_json AS m_attachment_names_json,
        m.thread_key AS m_thread_key,
        ${bodySelect}
      FROM action_batch_items bi
      LEFT JOIN messages m
        ON m.account_id = bi.account_id AND m.folder = bi.folder AND m.uid = bi.uid AND m.uidvalidity = bi.uidvalidity
      LEFT JOIN ephemeral_bodies eb
        ON eb.account_id = bi.account_id AND eb.folder = bi.folder AND eb.uid = bi.uid AND eb.uidvalidity = bi.uidvalidity AND eb.expires_at > ?
      WHERE bi.batch_id = ?
      ORDER BY bi.confidence ASC, m.sent_at DESC`
    )
    .all(nowIso(), batchId) as Array<Record<string, unknown>>;

  const threadKeys = itemRows
    .map((r) => String(r["m_thread_key"] ?? ""))
    .filter(Boolean);
  const replyMap = repo.getThreadReplyMap(batch.account_id, threadKeys);

  const folderStates = new Map(
    repo.listFolderStates(batch.account_id).map((fs) => [fs.folder, fs])
  );
  const sentStatus = repo.getSentSyncStatus(batch.account_id);

  let uidvalidityVerified = true;
  let activeCount = 0;
  let excludedCount = 0;
  let executedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let uncertainCount = 0;
  let highCertainty = 0;
  let escalated = 0;
  let unscoredCount = 0;
  let repliedCount = 0;
  const senderCounts = new Map<string, number>();

  const items: ActionBatchItemView[] = itemRows.map((r) => {
    const folder = String(r["folder"]);
    const uidvalidity = Number(r["uidvalidity"]);
    const fs = folderStates.get(folder);
    if (fs && fs.uidvalidity !== uidvalidity) {
      uidvalidityVerified = false;
    }

    const excluded = Boolean(r["excluded"]);
    const execState = String(
      r["execution_state"]
    ) as BatchItemExecutionState;
    if (
      (batch.status === "pending" || batch.status === "executing") &&
      !excluded &&
      execState === "skipped"
    ) {
      uidvalidityVerified = false;
    }
    const rawConf = Number(r["confidence"]);
    const tier = String(r["tier"]) as DecisionTier;
    const confidence: number | null =
      !Number.isFinite(rawConf) || rawConf < 0 || tier === "unscored"
        ? null
        : rawConf;
    const threadKey = String(r["m_thread_key"] ?? "");
    const threadInfo = replyMap.get(threadKey);
    const hasUserReply = threadInfo?.hasUserReply ?? false;
    const senderAddr = String(r["m_sender_address"] ?? "unknown");

    if (excluded) excludedCount++;
    else if (
      (batch.status !== "pending" && batch.status !== "executing") ||
      execState === "pending" ||
      execState === "in_flight"
    ) {
      activeCount++;
    }

    if (execState === "executed") executedCount++;
    else if (execState === "failed") failedCount++;
    else if (execState === "skipped") skippedCount++;
    else if (execState === "uncertain") uncertainCount++;

    if (confidence === null || tier === "unscored") unscoredCount++;
    else if (confidence >= 0.9 && tier === "tier1_decisions") highCertainty++;
    else escalated++;

    if (hasUserReply) repliedCount++;
    senderCounts.set(senderAddr, (senderCounts.get(senderAddr) ?? 0) + 1);

    const hasCached = includeBodies
      ? r["eb_plain_snippet"] !== null && r["eb_plain_snippet"] !== undefined
      : Boolean(r["eb_has_cached"]);

    return {
      batch_id: batchId,
      account_id: batch.account_id,
      folder,
      uid: Number(r["uid"]),
      uidvalidity,
      confidence,
      tier,
      category: String(r["category"] ?? ""),
      reason: String(r["reason"] ?? ""),
      excluded,
      execution_state: execState,
      result_uid: r["result_uid"] !== null ? Number(r["result_uid"]) : null,
      result_uidvalidity:
        r["result_uidvalidity"] !== null &&
        r["result_uidvalidity"] !== undefined
          ? Number(r["result_uidvalidity"])
          : null,
      dest_folder: (r["dest_folder"] as string | null) ?? null,
      original_folder: String(r["original_folder"]),
      message_id: (r["message_id"] as string | null) ?? null,
      gm_msgid: (r["gm_msgid"] as string | null) ?? null,
      had_target_label_before: Boolean(r["had_target_label_before"]),
      last_error: (r["last_error"] as string | null) ?? null,
      subject: String(r["m_subject"] ?? "(Header unavailable)"),
      sender_address: senderAddr,
      sender_domain: String(r["m_sender_domain"] ?? ""),
      sent_at: String(r["m_sent_at"] ?? ""),
      size_bytes: Number(r["m_size_bytes"] ?? 0),
      has_attachments: Boolean(r["m_has_attachments"]),
      attachment_names: (() => {
        try {
          const parsed = JSON.parse(String(r["m_attachment_names_json"] ?? "[]"));
          return Array.isArray(parsed) ? parsed.map(String) : [];
        } catch {
          return [];
        }
      })(),
      thread_key: threadKey,
      has_user_reply: hasUserReply,
      thread_message_count: threadInfo?.count ?? 1,
      has_cached_body: hasCached,
      ...(includeBodies && hasCached
        ? {
            plain_snippet: String(r["eb_plain_snippet"]),
            sanitized_html: String(r["eb_sanitized_html"]),
            blocked_image_count: Number(r["eb_blocked_image_count"] ?? 0),
            expires_at: String(r["eb_expires_at"]),
          }
        : hasCached && r["eb_expires_at"]
          ? { expires_at: String(r["eb_expires_at"]) }
          : {}),
    };
  });

  let primarySender =
    batch.action_type === "rename_label"
      ? `${batch.source_label ?? "?"} → ${batch.target_label ?? "?"}`
      : "multiple senders";
  if (senderCounts.size === 1) {
    primarySender = Array.from(senderCounts.keys())[0]!;
  } else if (senderCounts.size > 1) {
    const sorted = Array.from(senderCounts.entries()).sort(
      (a, b) => b[1] - a[1]
    );
    primarySender = `${sorted[0]![0]} (+${senderCounts.size - 1} more)`;
  }

  const activeFingerprint = items
    .filter((it) => !it.excluded && it.execution_state === "pending")
    .map((it) => `${it.folder}:${it.uidvalidity}:${it.uid}`)
    .sort();
  const approvalRevision = computeApprovalRevision({
    id: batch.id,
    action_type: batch.action_type,
    source_label: batch.source_label,
    target_label: batch.target_label,
    active: activeFingerprint,
  });

  let oldestSentAt: string | null = null;
  let oldestSentMs = Number.POSITIVE_INFINITY;
  let newestSentAt: string | null = null;
  let newestSentMs = Number.NEGATIVE_INFINITY;
  for (const it of items) {
    if (!it.sent_at) continue;
    const ms = Date.parse(it.sent_at);
    if (!Number.isFinite(ms)) continue;
    if (ms < oldestSentMs) {
      oldestSentMs = ms;
      oldestSentAt = it.sent_at;
    }
    if (ms > newestSentMs) {
      newestSentMs = ms;
      newestSentAt = it.sent_at;
    }
  }

  return {
    ...batch,
    total_count: items.length,
    active_count: activeCount,
    excluded_count: excludedCount,
    executed_count: executedCount,
    failed_count: failedCount,
    skipped_count: skippedCount,
    uncertain_count: uncertainCount,
    high_certainty_count: highCertainty,
    escalated_count: escalated,
    unscored_count: unscoredCount,
    replied_thread_count: repliedCount,
    primary_sender: primarySender,
    oldest_sent_at: oldestSentAt,
    newest_sent_at: newestSentAt,
    approval_revision: approvalRevision,
    uidvalidity_verified: uidvalidityVerified,
    sent_sync_verified: sentStatus.verified,
    sent_synced_at: sentStatus.syncedAt,
    items,
  };
}
