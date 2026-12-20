import type { Database } from "bun:sqlite";
import { collectProtectionReasons } from "../../shared/protection.ts";
import type {
  ActionBatchDetail,
  ActionType,
  BatchItemExecutionState,
  BatchStatus,
  MessageRecord,
  ThreadHistory,
} from "../../shared/types.ts";
import { nowIso } from "../helpers.ts";

export interface BatchLifecycleRepoDeps {
  db: Database;
  getActionBatchDetail(
    batchId: string,
    opts?: { includeBodies?: boolean }
  ): ActionBatchDetail | null;
  getMessage(
    accountId: string,
    folder: string,
    uid: number
  ): MessageRecord | null;
  isSenderWhitelisted(accountId: string, senderAddress: string): boolean;
  inspectThreadHistory(accountId: string, threadKey: string): ThreadHistory;
}

export function resetStrandedFailedStagedMessagesInDb(
  db: Database,
  ts: string,
  batchId?: string
): number {
  if (batchId) {
    const res = db
      .query(
        `UPDATE messages
         SET triage_status = CASE WHEN decision_score IS NOT NULL THEN 'scored' ELSE 'unprocessed' END,
             staged_at = NULL,
             updated_at = ?
         WHERE account_id = (SELECT account_id FROM action_batches WHERE id = ?)
           AND triage_status = 'staged'
           AND EXISTS (
             SELECT 1 FROM action_batch_items bi
             WHERE bi.batch_id = ?
               AND bi.account_id = messages.account_id
               AND bi.folder = messages.folder
               AND bi.uid = messages.uid
               AND bi.execution_state = 'failed'
           )
           AND NOT EXISTS (
             SELECT 1 FROM action_batch_items bi2
             JOIN action_batches b2 ON b2.id = bi2.batch_id
             WHERE bi2.account_id = messages.account_id
               AND bi2.folder = messages.folder
               AND bi2.uid = messages.uid
               AND (
                 (b2.status IN ('pending', 'executing') AND bi2.excluded = 0 AND bi2.execution_state IN ('pending', 'in_flight'))
                 OR (b2.status IN ('executed', 'undoing') AND bi2.execution_state IN ('in_flight', 'uncertain'))
               )
           )`
      )
      .run(ts, batchId, batchId);
    return Number(res.changes ?? 0);
  }

  const res = db
    .query(
      `UPDATE messages
       SET triage_status = CASE WHEN decision_score IS NOT NULL THEN 'scored' ELSE 'unprocessed' END,
           staged_at = NULL,
           updated_at = ?
       WHERE triage_status = 'staged'
         AND EXISTS (
           SELECT 1 FROM action_batch_items bi
           JOIN action_batches b ON b.id = bi.batch_id
           WHERE b.status = 'executed'
             AND bi.account_id = messages.account_id
             AND bi.folder = messages.folder
             AND bi.uid = messages.uid
             AND bi.execution_state = 'failed'
         )
         AND NOT EXISTS (
           SELECT 1 FROM action_batch_items bi2
           JOIN action_batches b2 ON b2.id = bi2.batch_id
           WHERE bi2.account_id = messages.account_id
             AND bi2.folder = messages.folder
             AND bi2.uid = messages.uid
             AND (
               (b2.status IN ('pending', 'executing') AND bi2.excluded = 0 AND bi2.execution_state IN ('pending', 'in_flight'))
               OR (b2.status IN ('executed', 'undoing') AND bi2.execution_state IN ('in_flight', 'uncertain'))
             )
         )`
    )
    .run(ts);
  return Number(res.changes ?? 0);
}

export function recordBatchItemResultsInDb(
  db: Database,
  batchId: string,
  itemResults: Array<{
    folder: string;
    uid: number;
    state: BatchItemExecutionState;
    result_uid?: number | null;
    result_uidvalidity?: number | null;
    dest_folder?: string | null;
    had_target_label_before?: boolean;
    last_error?: string | null;
  }>
): void {
  if (itemResults.length === 0) return;
  const ts = nowIso();
  const updItem = db.query(
    `UPDATE action_batch_items
     SET execution_state = ?,
         result_uid = COALESCE(?, result_uid),
         result_uidvalidity = COALESCE(?, result_uidvalidity),
         dest_folder = COALESCE(?, dest_folder),
         had_target_label_before = COALESCE(?, had_target_label_before),
         last_error = ?
     WHERE batch_id = ? AND folder = ? AND uid = ?`
  );
  const updMsg = db.query(
    `UPDATE messages
     SET triage_status = 'executed', updated_at = ?
     WHERE account_id = (SELECT account_id FROM action_batches WHERE id = ?)
       AND folder = ? AND uid = ?`
  );
  const resetFailedMsg = db.query(
    `UPDATE messages
     SET triage_status = CASE WHEN decision_score IS NOT NULL THEN 'scored' ELSE 'unprocessed' END,
         staged_at = NULL,
         updated_at = ?
     WHERE account_id = (SELECT account_id FROM action_batches WHERE id = ?)
       AND folder = ? AND uid = ?
       AND triage_status = 'staged'
       AND NOT EXISTS (
         SELECT 1 FROM action_batch_items bi2
         JOIN action_batches b2 ON b2.id = bi2.batch_id
         WHERE bi2.account_id = messages.account_id
           AND bi2.folder = messages.folder
           AND bi2.uid = messages.uid
           AND (
             (b2.status IN ('pending', 'executing') AND bi2.excluded = 0 AND bi2.execution_state IN ('pending', 'in_flight'))
             OR (b2.status IN ('executed', 'undoing') AND bi2.execution_state IN ('in_flight', 'uncertain'))
           )
       )`
  );

  const tx = db.transaction(() => {
    for (const r of itemResults) {
      updItem.run(
        r.state,
        r.result_uid ?? null,
        r.result_uidvalidity ?? null,
        r.dest_folder ?? null,
        r.had_target_label_before !== undefined
          ? r.had_target_label_before
            ? 1
            : 0
          : null,
        r.last_error ?? null,
        batchId,
        r.folder,
        r.uid
      );
      if (r.state === "executed") {
        updMsg.run(ts, batchId, r.folder, r.uid);
      } else if (r.state === "failed") {
        resetFailedMsg.run(ts, batchId, r.folder, r.uid);
      }
    }
  });
  tx();
}

export function finalizeBatchExecutionInDb(
  db: Database,
  batchId: string
): void {
  const ts = nowIso();
  const tx = db.transaction(() => {
    db.query(
      `UPDATE action_batch_items
       SET execution_state = 'failed',
           last_error = COALESCE(last_error, 'Not attempted after earlier chunk failure or interruption')
       WHERE batch_id = ? AND excluded = 0 AND execution_state = 'pending'`
    ).run(batchId);
    db.query(
      "UPDATE action_batches SET status = 'executed', executed_at = COALESCE(executed_at, ?) WHERE id = ?"
    ).run(ts, batchId);
    resetStrandedFailedStagedMessagesInDb(db, ts, batchId);
  });
  tx();
}

export function recordUndoItemResultsInDb(
  db: Database,
  batchId: string,
  results: Array<{
    folder: string;
    uid: number;
    restored: boolean;
    last_error?: string | null;
  }>
): void {
  if (results.length === 0) return;
  const stmtRestored = db.query(
    `UPDATE action_batch_items
     SET execution_state = 'undone', last_error = NULL
     WHERE batch_id = ? AND folder = ? AND uid = ?`
  );
  const stmtFailed = db.query(
    `UPDATE action_batch_items
     SET execution_state = CASE WHEN execution_state = 'uncertain' THEN 'uncertain' ELSE 'executed' END,
         last_error = ?
     WHERE batch_id = ? AND folder = ? AND uid = ?`
  );
  const tx = db.transaction(() => {
    for (const r of results) {
      if (r.restored) {
        stmtRestored.run(batchId, r.folder, r.uid);
      } else {
        stmtFailed.run(
          r.last_error ?? "Undo failed",
          batchId,
          r.folder,
          r.uid
        );
      }
    }
  });
  tx();
}

export function finalizeBatchUndoInDb(
  db: Database,
  batchId: string
): { fullyUndone: boolean; remainingExecuted: number } {
  const row = db
    .query(
      `SELECT COUNT(*) AS cnt FROM action_batch_items
       WHERE batch_id = ? AND execution_state IN ('executed', 'in_flight', 'uncertain')`
    )
    .get(batchId) as { cnt: number };
  const remaining = row.cnt;
  if (remaining === 0) {
    db.query(
      "UPDATE action_batches SET status = 'undone', undone_at = ? WHERE id = ?"
    ).run(nowIso(), batchId);
    return { fullyUndone: true, remainingExecuted: 0 };
  }
  db.query("UPDATE action_batches SET status = 'executed' WHERE id = ?").run(
    batchId
  );
  return { fullyUndone: false, remainingExecuted: remaining };
}

export function reconcileInterruptedBatchesOnStartupInDb(db: Database): number {
  let reconciled = 0;
  const stuck = db
    .query(
      "SELECT id, status, action_type FROM action_batches WHERE status IN ('executing', 'undoing')"
    )
    .all() as Array<{ id: string; status: BatchStatus; action_type: ActionType }>;

  const tx = db.transaction(() => {
    for (const b of stuck) {
      reconciled++;
      if (b.action_type === "rename_label") {
        db.query("UPDATE action_batches SET status = ? WHERE id = ?").run(
          b.status === "undoing" ? "executed" : "pending",
          b.id
        );
        continue;
      }
      if (b.status === "undoing") {
        finalizeBatchUndoInDb(db, b.id);
        continue;
      }
      db.query(
        `UPDATE action_batch_items
         SET execution_state = 'uncertain',
             last_error = 'Interrupted during execution before confirmation; verify mailbox state'
         WHERE batch_id = ? AND execution_state = 'in_flight'`
      ).run(b.id);

      const touched = db
        .query(
          `SELECT COUNT(*) AS cnt FROM action_batch_items
           WHERE batch_id = ? AND execution_state IN ('executed', 'uncertain', 'failed')`
        )
        .get(b.id) as { cnt: number };

      if (touched.cnt > 0) {
        db.query(
          `UPDATE action_batch_items
           SET execution_state = 'failed',
               last_error = COALESCE(last_error, 'Not attempted before daemon shutdown/crash')
           WHERE batch_id = ? AND excluded = 0 AND execution_state = 'pending'`
        ).run(b.id);
        db.query(
          "UPDATE action_batches SET status = 'executed', executed_at = COALESCE(executed_at, ?) WHERE id = ?"
        ).run(nowIso(), b.id);
      } else {
        db.query(
          "UPDATE action_batches SET status = 'pending' WHERE id = ?"
        ).run(b.id);
      }
    }
    resetStrandedFailedStagedMessagesInDb(db, nowIso());
    const emptyPending = db
      .query(
        `UPDATE action_batches
         SET status = 'dismissed'
         WHERE status = 'pending'
           AND action_type <> 'rename_label'
           AND NOT EXISTS (
             SELECT 1 FROM action_batch_items bi WHERE bi.batch_id = action_batches.id
           )`
      )
      .run();
    reconciled += Number(emptyPending.changes ?? 0);
  });
  tx();
  return reconciled;
}

export function toggleBatchItemExcludedInDb(
  repo: BatchLifecycleRepoDeps,
  batchId: string,
  folder: string,
  uid: number,
  excluded: boolean
): { ok: boolean; error?: string; conflict?: boolean } {
  const batch = repo.getActionBatchDetail(batchId);
  if (!batch) return { ok: false, error: "Batch not found." };
  if (batch.status !== "pending") {
    return {
      ok: false,
      conflict: true,
      error: `Cannot modify items while batch status is '${batch.status}'.`,
    };
  }

  const item = batch.items.find((it) => it.folder === folder && it.uid === uid);
  if (!item || item.execution_state !== "pending") {
    return {
      ok: false,
      error: "Batch item not found or no longer pending.",
    };
  }

  if (!excluded) {
    // Prevent restoring an item that is actively queued in another pending batch (e.g. Manual Trash)
    const activeElsewhere = repo.db
      .query(
        `SELECT b.title FROM action_batch_items bi
         JOIN action_batches b ON b.id = bi.batch_id
         WHERE bi.account_id = ?
           AND bi.folder = ?
           AND bi.uid = ?
           AND bi.uidvalidity = ?
           AND bi.batch_id <> ?
           AND b.status IN ('pending', 'executing')
           AND bi.excluded = 0
           AND bi.execution_state IN ('pending', 'in_flight')
         LIMIT 1`
      )
      .get(batch.account_id, folder, uid, item.uidvalidity, batchId) as {
      title: string;
    } | null;
    if (activeElsewhere) {
      return {
        ok: false,
        conflict: true,
        error: `This message is currently queued in "${activeElsewhere.title}". Exclude or dismiss it there first to restore it here.`,
      };
    }

    const msg = repo.getMessage(batch.account_id, folder, uid);
    if (msg && !(batch.created_by === "user" && item.category === "manual_trash")) {
      const isWl = repo.isSenderWhitelisted(
        batch.account_id,
        msg.sender_address
      );
      const thread = repo.inspectThreadHistory(
        batch.account_id,
        msg.thread_key
      );
      const reasons = collectProtectionReasons({
        msg,
        thread,
        isWhitelisted: isWl,
        actionType: batch.action_type,
        allowExpiredAuthCleanup: Boolean(batch.allow_expired_auth_cleanup),
      });
      if (reasons.length > 0) {
        return {
          ok: false,
          conflict: true,
          error: `Cannot restore protected message to batch: ${reasons.join("; ")}`,
        };
      }
    }
  }

  const tx = repo.db.transaction(() => {
    const res = repo.db
      .query(
        `UPDATE action_batch_items SET excluded = ?, last_error = CASE WHEN ? = 0 THEN NULL ELSE last_error END
         WHERE batch_id = ? AND folder = ? AND uid = ? AND execution_state = 'pending'
           AND batch_id IN (SELECT id FROM action_batches WHERE status = 'pending')`
      )
      .run(excluded ? 1 : 0, excluded ? 1 : 0, batchId, folder, uid);

    if (res.changes > 0) {
      repo.db
        .query(
          `UPDATE messages SET triage_status = ?, updated_at = ?
           WHERE account_id = ? AND folder = ? AND uid = ? AND uidvalidity = ?`
        )
        .run(
          excluded ? "kept" : "staged",
          nowIso(),
          batch.account_id,
          folder,
          uid,
          item.uidvalidity
        );
    }
    return res.changes > 0;
  });

  const changed = tx();
  if (!changed) {
    return {
      ok: false,
      conflict: true,
      error: "Batch is no longer pending.",
    };
  }
  return { ok: true };
}

export function restoreAllExcludedInBatchInDb(
  repo: BatchLifecycleRepoDeps,
  batchId: string
): {
  ok: boolean;
  restored_count: number;
  blocked_count: number;
  error?: string;
  conflict?: boolean;
} {
  const batch = repo.getActionBatchDetail(batchId);
  if (!batch) {
    return {
      ok: false,
      restored_count: 0,
      blocked_count: 0,
      error: "Batch not found.",
    };
  }
  if (batch.status !== "pending") {
    return {
      ok: false,
      restored_count: 0,
      blocked_count: 0,
      conflict: true,
      error: `Cannot modify items while batch status is '${batch.status}'.`,
    };
  }

  const excludedItems = batch.items.filter(
    (it) => it.execution_state === "pending" && it.excluded
  );
  if (excludedItems.length === 0) {
    return { ok: true, restored_count: 0, blocked_count: 0 };
  }

  const updItem = repo.db.query(
    `UPDATE action_batch_items SET excluded = 0, last_error = NULL
     WHERE batch_id = ? AND folder = ? AND uid = ? AND execution_state = 'pending'
       AND batch_id IN (SELECT id FROM action_batches WHERE status = 'pending')`
  );
  const checkActiveElsewhere = repo.db.query(
    `SELECT 1 AS found FROM action_batch_items bi
     JOIN action_batches b ON b.id = bi.batch_id
     WHERE bi.account_id = ?
       AND bi.folder = ?
       AND bi.uid = ?
       AND bi.uidvalidity = ?
       AND bi.batch_id <> ?
       AND b.status IN ('pending', 'executing')
       AND bi.excluded = 0
       AND bi.execution_state IN ('pending', 'in_flight')
     LIMIT 1`
  );
  const updMsg = repo.db.query(
    `UPDATE messages SET triage_status = 'staged', updated_at = ?
     WHERE account_id = ? AND folder = ? AND uid = ? AND uidvalidity = ?`
  );

  let restored = 0;
  let blocked = 0;
  const ts = nowIso();
  const tx = repo.db.transaction(() => {
    for (const item of excludedItems) {
      if (
        checkActiveElsewhere.get(
          batch.account_id,
          item.folder,
          item.uid,
          item.uidvalidity,
          batchId
        )
      ) {
        blocked++;
        continue;
      }
      const msg = repo.getMessage(batch.account_id, item.folder, item.uid);
      if (msg && !(batch.created_by === "user" && item.category === "manual_trash")) {
        const isWl = repo.isSenderWhitelisted(
          batch.account_id,
          msg.sender_address
        );
        const thread = repo.inspectThreadHistory(
          batch.account_id,
          msg.thread_key
        );
        const reasons = collectProtectionReasons({
          msg,
          thread,
          isWhitelisted: isWl,
          actionType: batch.action_type,
          allowExpiredAuthCleanup: Boolean(batch.allow_expired_auth_cleanup),
        });
        if (reasons.length > 0) {
          blocked++;
          continue;
        }
      }
      const res = updItem.run(batchId, item.folder, item.uid);
      if (res.changes > 0) {
        restored++;
        updMsg.run(ts, batch.account_id, item.folder, item.uid, item.uidvalidity);
      }
    }
  });
  tx();

  return { ok: true, restored_count: restored, blocked_count: blocked };
}

export function markBatchDismissedInDb(
  repo: BatchLifecycleRepoDeps,
  batchId: string
): boolean {
  const batch = repo.getActionBatchDetail(batchId);
  if (!batch || batch.status !== "pending") return false;
  const ts = nowIso();
  const tx = repo.db.transaction(() => {
    const res = repo.db
      .query(
        "UPDATE action_batches SET status = 'dismissed' WHERE id = ? AND status = 'pending'"
      )
      .run(batchId);
    if (res.changes !== 1) return false;
    repo.db
      .query(
        `UPDATE messages
         SET triage_status = CASE WHEN decision_score IS NOT NULL THEN 'scored' ELSE 'unprocessed' END,
             staged_at = NULL,
             updated_at = ?
         WHERE account_id = ?
           AND triage_status = 'staged'
           AND EXISTS (
             SELECT 1 FROM action_batch_items bi
             WHERE bi.batch_id = ? AND bi.account_id = messages.account_id
               AND bi.folder = messages.folder AND bi.uid = messages.uid
               AND bi.uidvalidity = messages.uidvalidity
           )`
      )
      .run(ts, batch.account_id, batchId);
    return true;
  });
  return tx();
}

/**
 * Marks matching pending items in other open staged batches as skipped after a message has
 * already been moved/trashed directly from Reader or Shuffle, preventing stale-UID re-execution.
 */
export function markPendingBatchItemsActedInDb(
  db: Database,
  input: {
    account_id: string;
    folder: string;
    uid: number;
    uidvalidity: number;
    exclude_batch_id?: string;
    reason: string;
  }
): string[] {
  const affectedRows = db
    .query(
      `SELECT DISTINCT bi.batch_id
       FROM action_batch_items bi
       JOIN action_batches b ON b.id = bi.batch_id
       WHERE b.status = 'pending'
         AND bi.account_id = ?
         AND bi.folder = ?
         AND bi.uid = ?
         AND bi.uidvalidity = ?
         AND bi.execution_state = 'pending'
         AND (? IS NULL OR bi.batch_id <> ?)`
    )
    .all(
      input.account_id,
      input.folder,
      input.uid,
      input.uidvalidity,
      input.exclude_batch_id ?? null,
      input.exclude_batch_id ?? null
    ) as Array<{ batch_id: string }>;

  if (affectedRows.length === 0) return [];

  db.query(
    `UPDATE action_batch_items
     SET execution_state = 'skipped',
         last_error = ?
     WHERE account_id = ?
       AND folder = ?
       AND uid = ?
       AND uidvalidity = ?
       AND execution_state = 'pending'
       AND batch_id IN (SELECT id FROM action_batches WHERE status = 'pending')
       AND (? IS NULL OR batch_id <> ?)`
  ).run(
    input.reason,
    input.account_id,
    input.folder,
    input.uid,
    input.uidvalidity,
    input.exclude_batch_id ?? null,
    input.exclude_batch_id ?? null
  );

  return affectedRows.map((r) => r.batch_id);
}
