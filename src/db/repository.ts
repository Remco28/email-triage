import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { collectProtectionReasons } from "../shared/protection.ts";
import {
  MAX_BATCH_STAGE_ITEMS,
  type AccountRecord,
  type ActionBatchDetail,
  type ActionBatchSummary,
  type ActionType,
  type AuthType,
  type BatchItemExecutionState,
  type BatchStatus,
  type DecisionBucket,
  type DecisionTier,
  type EphemeralBodyRecord,
  type FolderStateRecord,
  type McpActivityRecord,
  type MessageRecord,
  type ProviderKind,
  type SenderCluster,
  type SenderRuleRecord,
  type SenderRuleType,
  type ShuffleLens,
  type ShuffleSampleResult,
  type ShuffleScope,
  type SyncMetricsRecord,
  type ThreadHistory,
  type TriageStatus,
} from "../shared/types.ts";
import {
  finalizeBatchExecutionInDb,
  finalizeBatchUndoInDb,
  markBatchDismissedInDb,
  markPendingBatchItemsActedInDb,
  reconcileInterruptedBatchesOnStartupInDb,
  recordBatchItemResultsInDb,
  recordUndoItemResultsInDb,
  restoreAllExcludedInBatchInDb,
  toggleBatchItemExcludedInDb,
} from "./batches/lifecycle.ts";
import {
  createDirectSingleActionBatchInDb,
  divertItemToManualTrashInDb,
  renameCachedFolderStateInDb,
  stageActionBatchInDb,
  stageLabelRenameInDb,
} from "./batches/staging.ts";
import {
  getActionBatchDetailInDb,
  listActionBatchSummariesInDb,
} from "./batches/views.ts";
import {
  hourWindowKey,
  mapMessageRow,
  matchesSenderPattern,
  nowIso,
  safeParseArray,
  todayDateKey,
} from "./helpers.ts";
import {
  computeThreadKey,
  getThreadReplyMapInDb,
  inspectThreadHistoryInDb,
  normalizeSubjectForThread,
  reconcileRfcThreadsInDb,
} from "./threads.ts";

export {
  computeThreadKey,
  hourWindowKey,
  matchesSenderPattern,
  normalizeSubjectForThread,
  todayDateKey,
};

export class TriageRepository {
  constructor(public readonly db: Database) {}

  // ---------- Accounts ----------

  listAccounts(): AccountRecord[] {
    const rows = this.db
      .query("SELECT * FROM accounts ORDER BY created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAccount(r));
  }

  getAccount(id: string): AccountRecord | null {
    const row = this.db
      .query("SELECT * FROM accounts WHERE id = ?")
      .get(id) as Record<string, unknown> | null;
    return row ? this.mapAccount(row) : null;
  }

  createAccount(input: {
    id?: string;
    label: string;
    imap_host: string;
    imap_port: number;
    use_tls?: boolean;
    username: string;
    auth_type?: AuthType;
    secret_ref: string;
    provider_kind?: ProviderKind;
    trash_folder?: string | null;
    sent_folder?: string | null;
    archive_folder?: string | null;
  }): AccountRecord {
    const id = input.id ?? randomUUID();
    const createdAt = nowIso();
    this.db
      .query(
        `INSERT INTO accounts (
          id, label, imap_host, imap_port, use_tls, username, auth_type, secret_ref,
          provider_kind, trash_folder, sent_folder, archive_folder, delete_mode, self_addresses_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'trash', '[]', ?)`
      )
      .run(
        id,
        input.label,
        input.imap_host,
        input.imap_port,
        input.use_tls === false ? 0 : 1,
        input.username,
        input.auth_type ?? "app_password",
        input.secret_ref,
        input.provider_kind ?? "generic",
        input.trash_folder ?? null,
        input.sent_folder ?? null,
        input.archive_folder ?? null,
        createdAt
      );
    return this.getAccount(id)!;
  }

  updateAccountDiscovery(
    id: string,
    patch: Partial<{
      provider_kind: ProviderKind;
      trash_folder: string | null;
      sent_folder: string | null;
      archive_folder: string | null;
      last_connected_at: string;
      label: string;
    }>
  ): AccountRecord | null {
    const existing = this.getAccount(id);
    if (!existing) return null;
    this.db
      .query(
        `UPDATE accounts SET
          provider_kind = ?,
          trash_folder = ?,
          sent_folder = ?,
          archive_folder = ?,
          last_connected_at = ?,
          label = ?,
          delete_mode = 'trash'
         WHERE id = ?`
      )
      .run(
        patch.provider_kind ?? existing.provider_kind,
        patch.trash_folder !== undefined
          ? patch.trash_folder
          : existing.trash_folder,
        patch.sent_folder !== undefined
          ? patch.sent_folder
          : existing.sent_folder,
        patch.archive_folder !== undefined
          ? patch.archive_folder
          : existing.archive_folder,
        patch.last_connected_at ?? existing.last_connected_at,
        patch.label ?? existing.label,
        id
      );
    return this.getAccount(id);
  }

  addSelfAddresses(accountId: string, addresses: string[]): void {
    const existing = this.getAccount(accountId);
    if (!existing || addresses.length === 0) return;
    const merged = new Set(existing.self_addresses.map((a) => a.toLowerCase()));
    merged.add(existing.username.trim().toLowerCase());
    let changed = false;
    for (const raw of addresses) {
      const a = raw.trim().toLowerCase();
      if (a && a.includes("@") && !merged.has(a)) {
        merged.add(a);
        changed = true;
      }
    }
    if (changed) {
      this.db
        .query("UPDATE accounts SET self_addresses_json = ? WHERE id = ?")
        .run(JSON.stringify(Array.from(merged).sort()), accountId);
    }
  }

  deleteAccount(id: string): boolean {
    const res = this.db.query("DELETE FROM accounts WHERE id = ?").run(id);
    return res.changes > 0;
  }

  hasActiveBatchForAccount(accountId: string): boolean {
    const row = this.db
      .query(
        "SELECT 1 AS found FROM action_batches WHERE account_id = ? AND status IN ('executing', 'undoing') LIMIT 1"
      )
      .get(accountId) as { found: number } | null;
    return Boolean(row);
  }

  private mapAccount(r: Record<string, unknown>): AccountRecord {
    return {
      id: String(r["id"]),
      label: String(r["label"]),
      imap_host: String(r["imap_host"]),
      imap_port: Number(r["imap_port"]),
      use_tls: Boolean(r["use_tls"]),
      username: String(r["username"]),
      auth_type: String(r["auth_type"]) as AuthType,
      secret_ref: String(r["secret_ref"]),
      provider_kind: String(r["provider_kind"]) as ProviderKind,
      trash_folder: (r["trash_folder"] as string | null) ?? null,
      sent_folder: (r["sent_folder"] as string | null) ?? null,
      archive_folder: (r["archive_folder"] as string | null) ?? null,
      delete_mode: "trash",
      self_addresses: safeParseArray(String(r["self_addresses_json"] ?? "[]")),
      last_connected_at: (r["last_connected_at"] as string | null) ?? null,
      created_at: String(r["created_at"]),
    };
  }

  // ---------- Folder State (UIDVALIDITY & Sent Sync Coverage) ----------

  upsertFolderState(input: {
    account_id: string;
    folder: string;
    uidvalidity: number;
    uidnext?: number | null;
    total_messages?: number;
    unseen_messages?: number;
    last_uid_synced?: number;
    mark_full_sync_complete?: boolean;
    clear_full_sync_complete?: boolean;
  }): { uidvalidityChanged: boolean; state: FolderStateRecord } {
    const existing = this.getFolderState(input.account_id, input.folder);
    const uidvalidityChanged =
      existing !== null && existing.uidvalidity !== input.uidvalidity;

    const updatedAt = nowIso();
    const lastUid = uidvalidityChanged
      ? (input.last_uid_synced ?? 0)
      : Math.max(existing?.last_uid_synced ?? 0, input.last_uid_synced ?? 0);

    const fullSyncUv = input.mark_full_sync_complete
      ? input.uidvalidity
      : uidvalidityChanged || input.clear_full_sync_complete
        ? null
        : (existing?.full_sync_completed_uidvalidity ?? null);
    const fullSyncAt = input.mark_full_sync_complete
      ? updatedAt
      : uidvalidityChanged || input.clear_full_sync_complete
        ? null
        : (existing?.full_sync_completed_at ?? null);

    const tx = this.db.transaction(() => {
      if (uidvalidityChanged) {
        // Safety invariant: if UIDVALIDITY changed, purge stale UIDs and pending items for that folder!
        this.db
          .query("DELETE FROM messages WHERE account_id = ? AND folder = ?")
          .run(input.account_id, input.folder);
        this.db
          .query("DELETE FROM ephemeral_bodies WHERE account_id = ? AND folder = ?")
          .run(input.account_id, input.folder);
        this.db
          .query(
            `UPDATE action_batch_items
             SET execution_state = 'skipped',
                 last_error = 'Folder UIDVALIDITY changed before execution'
             WHERE account_id = ? AND folder = ? AND execution_state = 'pending'`
          )
          .run(input.account_id, input.folder);
      }

      this.db
        .query(
          `INSERT INTO folder_state (
            account_id, folder, uidvalidity, uidnext, total_messages, unseen_messages,
            last_uid_synced, full_sync_completed_uidvalidity, full_sync_completed_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(account_id, folder) DO UPDATE SET
            uidvalidity = excluded.uidvalidity,
            uidnext = COALESCE(excluded.uidnext, folder_state.uidnext),
            total_messages = excluded.total_messages,
            unseen_messages = excluded.unseen_messages,
            last_uid_synced = excluded.last_uid_synced,
            full_sync_completed_uidvalidity = excluded.full_sync_completed_uidvalidity,
            full_sync_completed_at = excluded.full_sync_completed_at,
            updated_at = excluded.updated_at`
        )
        .run(
          input.account_id,
          input.folder,
          input.uidvalidity,
          input.uidnext ?? existing?.uidnext ?? null,
          input.total_messages ?? existing?.total_messages ?? 0,
          input.unseen_messages ?? existing?.unseen_messages ?? 0,
          lastUid,
          fullSyncUv,
          fullSyncAt,
          updatedAt
        );
    });
    tx();

    return {
      uidvalidityChanged,
      state: this.getFolderState(input.account_id, input.folder)!,
    };
  }

  getFolderState(accountId: string, folder: string): FolderStateRecord | null {
    const row = this.db
      .query("SELECT * FROM folder_state WHERE account_id = ? AND folder = ?")
      .get(accountId, folder) as Record<string, unknown> | null;
    if (!row) return null;
    return this.mapFolderState(row);
  }

  listFolderStates(accountId: string): FolderStateRecord[] {
    const rows = this.db
      .query("SELECT * FROM folder_state WHERE account_id = ? ORDER BY folder ASC")
      .all(accountId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapFolderState(row));
  }

  private mapFolderState(row: Record<string, unknown>): FolderStateRecord {
    return {
      account_id: String(row["account_id"]),
      folder: String(row["folder"]),
      uidvalidity: Number(row["uidvalidity"]),
      uidnext: row["uidnext"] !== null ? Number(row["uidnext"]) : null,
      total_messages: Number(row["total_messages"]),
      unseen_messages: Number(row["unseen_messages"]),
      last_uid_synced: Number(row["last_uid_synced"]),
      full_sync_completed_uidvalidity:
        row["full_sync_completed_uidvalidity"] !== null &&
        row["full_sync_completed_uidvalidity"] !== undefined
          ? Number(row["full_sync_completed_uidvalidity"])
          : null,
      full_sync_completed_at:
        (row["full_sync_completed_at"] as string | null) ?? null,
      updated_at: String(row["updated_at"]),
    };
  }

  getSentSyncStatus(accountId: string): {
    verified: boolean;
    sentFolder: string | null;
    syncedAt: string | null;
  } {
    const acct = this.getAccount(accountId);
    if (!acct?.sent_folder) {
      return { verified: false, sentFolder: null, syncedAt: null };
    }
    const fs = this.getFolderState(accountId, acct.sent_folder);
    const verified =
      fs !== null &&
      fs.full_sync_completed_uidvalidity !== null &&
      fs.full_sync_completed_uidvalidity === fs.uidvalidity;
    return {
      verified,
      sentFolder: acct.sent_folder,
      syncedAt: verified ? fs.full_sync_completed_at : null,
    };
  }

  /**
   * Prunes cached messages and ephemeral bodies for UIDs that are no longer present in an
   * unfiltered, verified full-folder UID search. Preserves action_batch_items history.
   */
  pruneMissingFolderUids(
    accountId: string,
    folder: string,
    liveUids: number[]
  ): number {
    const liveSet = new Set(liveUids);
    const existing = this.db
      .query("SELECT uid FROM messages WHERE account_id = ? AND folder = ?")
      .all(accountId, folder) as Array<{ uid: number }>;

    const staleUids = existing
      .map((r) => r.uid)
      .filter((u) => !liveSet.has(u));
    if (staleUids.length === 0) return 0;

    const delMsg = this.db.query(
      "DELETE FROM messages WHERE account_id = ? AND folder = ? AND uid = ?"
    );
    const delBody = this.db.query(
      "DELETE FROM ephemeral_bodies WHERE account_id = ? AND folder = ? AND uid = ?"
    );
    const tx = this.db.transaction(() => {
      for (const uid of staleUids) {
        delMsg.run(accountId, folder, uid);
        delBody.run(accountId, folder, uid);
      }
    });
    tx();
    return staleUids.length;
  }

  /**
   * R2-01: Verifies that every UID returned by an unfiltered IMAP SEARCH actually exists in
   * SQLite for `(accountId, folder, uidvalidity)` before marking full sync complete.
   */
  hasAllFolderUidsSynced(
    accountId: string,
    folder: string,
    uidvalidity: number,
    allLiveUids: number[]
  ): boolean {
    if (allLiveUids.length === 0) return true;
    const rows = this.db
      .query(
        "SELECT uid FROM messages WHERE account_id = ? AND folder = ? AND uidvalidity = ?"
      )
      .all(accountId, folder, uidvalidity) as Array<{ uid: number }>;
    if (rows.length < allLiveUids.length) return false;
    const synced = new Set(rows.map((r) => r.uid));
    for (const u of allLiveUids) {
      if (!synced.has(u)) return false;
    }
    return true;
  }

  // ---------- Messages & Thread Reconstruction ----------

  upsertMessages(
    messages: Array<
      Omit<MessageRecord, "updated_at" | "decision_bucket" | "protected_reason"> & {
        decision_bucket?: DecisionBucket | null;
        protected_reason?: string | null;
      }
    >
  ): number {
    if (messages.length === 0) return 0;
    const stmt = this.db.query(`
      INSERT INTO messages (
        account_id, folder, uid, uidvalidity, gm_thrid, gm_msgid, gm_labels_json,
        thread_key, message_id, in_reply_to, references_json, is_from_self,
        sender_address, sender_domain, to_addresses_json, cc_addresses_json,
        subject, sent_at, size_bytes, flags_json, has_list_unsubscribe,
        has_attachments, attachment_names_json,
        triage_status, decision_score, decision_tier, decision_bucket, decision_reason,
        protected_reason, staged_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(account_id, folder, uid) DO UPDATE SET
        uidvalidity = excluded.uidvalidity,
        gm_thrid = CASE
          WHEN excluded.uidvalidity != messages.uidvalidity THEN excluded.gm_thrid
          ELSE COALESCE(excluded.gm_thrid, messages.gm_thrid)
        END,
        gm_msgid = CASE
          WHEN excluded.uidvalidity != messages.uidvalidity THEN excluded.gm_msgid
          ELSE COALESCE(excluded.gm_msgid, messages.gm_msgid)
        END,
        gm_labels_json = excluded.gm_labels_json,
        thread_key = CASE
          WHEN excluded.uidvalidity != messages.uidvalidity OR excluded.gm_thrid IS NOT NULL THEN excluded.thread_key
          ELSE messages.thread_key
        END,
        message_id = CASE
          WHEN excluded.uidvalidity != messages.uidvalidity THEN excluded.message_id
          ELSE COALESCE(excluded.message_id, messages.message_id)
        END,
        in_reply_to = CASE
          WHEN excluded.uidvalidity != messages.uidvalidity THEN excluded.in_reply_to
          ELSE COALESCE(excluded.in_reply_to, messages.in_reply_to)
        END,
        references_json = excluded.references_json,
        is_from_self = excluded.is_from_self,
        sender_address = excluded.sender_address,
        sender_domain = excluded.sender_domain,
        to_addresses_json = excluded.to_addresses_json,
        cc_addresses_json = excluded.cc_addresses_json,
        subject = excluded.subject,
        sent_at = excluded.sent_at,
        size_bytes = excluded.size_bytes,
        flags_json = excluded.flags_json,
        has_list_unsubscribe = excluded.has_list_unsubscribe,
        has_attachments = CASE
          WHEN excluded.uidvalidity != messages.uidvalidity THEN excluded.has_attachments
          WHEN excluded.has_attachments = 1 THEN 1
          ELSE messages.has_attachments
        END,
        attachment_names_json = CASE
          WHEN excluded.uidvalidity != messages.uidvalidity THEN excluded.attachment_names_json
          WHEN excluded.attachment_names_json != '[]' THEN excluded.attachment_names_json
          ELSE messages.attachment_names_json
        END,
        triage_status = CASE
          WHEN excluded.uidvalidity != messages.uidvalidity THEN excluded.triage_status
          ELSE messages.triage_status
        END,
        decision_score = CASE
          WHEN excluded.uidvalidity != messages.uidvalidity THEN excluded.decision_score
          ELSE messages.decision_score
        END,
        decision_tier = CASE
          WHEN excluded.uidvalidity != messages.uidvalidity THEN excluded.decision_tier
          ELSE messages.decision_tier
        END,
        decision_bucket = CASE
          WHEN excluded.uidvalidity != messages.uidvalidity THEN excluded.decision_bucket
          ELSE messages.decision_bucket
        END,
        decision_action_type = CASE
          WHEN excluded.uidvalidity != messages.uidvalidity THEN NULL
          ELSE messages.decision_action_type
        END,
        decision_reason = CASE
          WHEN excluded.uidvalidity != messages.uidvalidity THEN excluded.decision_reason
          ELSE messages.decision_reason
        END,
        protected_reason = CASE
          WHEN excluded.uidvalidity != messages.uidvalidity THEN excluded.protected_reason
          ELSE COALESCE(excluded.protected_reason, messages.protected_reason)
        END,
        staged_at = CASE
          WHEN excluded.uidvalidity != messages.uidvalidity THEN excluded.staged_at
          ELSE messages.staged_at
        END,
        updated_at = excluded.updated_at
    `);

    const ts = nowIso();
    const tx = this.db.transaction(() => {
      for (const m of messages) {
        stmt.run(
          m.account_id,
          m.folder,
          m.uid,
          m.uidvalidity,
          m.gm_thrid,
          m.gm_msgid,
          JSON.stringify(m.gm_labels ?? []),
          m.thread_key,
          m.message_id,
          m.in_reply_to,
          JSON.stringify(m.references ?? []),
          m.is_from_self ? 1 : 0,
          m.sender_address.toLowerCase(),
          m.sender_domain.toLowerCase(),
          JSON.stringify(m.to_addresses ?? []),
          JSON.stringify(m.cc_addresses ?? []),
          m.subject,
          m.sent_at,
          m.size_bytes,
          JSON.stringify(m.flags ?? []),
          m.has_list_unsubscribe ? 1 : 0,
          m.has_attachments || (m.attachment_names?.length ?? 0) > 0 ? 1 : 0,
          JSON.stringify(m.attachment_names ?? []),
          m.triage_status,
          m.decision_score,
          m.decision_tier,
          m.decision_bucket ?? null,
          m.decision_reason,
          m.protected_reason ?? null,
          m.staged_at,
          ts
        );
      }
    });
    tx();
    this.reconcileRfcThreads(messages[0]!.account_id);
    return messages.length;
  }

  reconcileRfcThreads(accountId: string): void {
    reconcileRfcThreadsInDb(this.db, accountId);
  }

  getMessage(
    accountId: string,
    folder: string,
    uid: number
  ): MessageRecord | null {
    const row = this.db
      .query(
        "SELECT * FROM messages WHERE account_id = ? AND folder = ? AND uid = ?"
      )
      .get(accountId, folder, uid) as Record<string, unknown> | null;
    return row ? this.mapMessage(row) : null;
  }

  getMessagesByUids(
    accountId: string,
    folder: string,
    uids: number[]
  ): MessageRecord[] {
    if (uids.length === 0) return [];
    const placeholders = uids.map(() => "?").join(", ");
    const rows = this.db
      .query(
        `SELECT * FROM messages WHERE account_id = ? AND folder = ? AND uid IN (${placeholders}) ORDER BY sent_at DESC`
      )
      .all(accountId, folder, ...uids) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMessage(r));
  }

  listMessages(
    accountId: string,
    opts?: {
      folder?: string;
      sender?: string;
      sender_domain?: string;
      subject_contains?: string;
      status?: TriageStatus;
      has_attachments?: boolean;
      limit?: number;
      offset?: number;
    }
  ): MessageRecord[] {
    const where: string[] = ["account_id = ?"];
    const params: Array<string | number> = [accountId];
    if (opts?.folder) {
      where.push("folder = ?");
      params.push(opts.folder);
    }
    if (opts?.sender) {
      where.push("LOWER(sender_address) LIKE ?");
      params.push(`%${opts.sender.toLowerCase()}%`);
    }
    if (opts?.sender_domain) {
      where.push("LOWER(sender_domain) LIKE ?");
      params.push(`%${opts.sender_domain.toLowerCase()}%`);
    }
    if (opts?.subject_contains) {
      where.push("LOWER(subject) LIKE ?");
      params.push(`%${opts.subject_contains.toLowerCase()}%`);
    }
    if (opts?.status) {
      where.push("triage_status = ?");
      params.push(opts.status);
    }
    if (opts?.has_attachments !== undefined) {
      where.push("has_attachments = ?");
      params.push(opts.has_attachments ? 1 : 0);
    }
    const limit = Math.min(Math.max(opts?.limit ?? 200, 1), 2000);
    const offset = Math.max(opts?.offset ?? 0, 0);
    const rows = this.db
      .query(
        `SELECT * FROM messages WHERE ${where.join(" AND ")} ORDER BY sent_at DESC LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMessage(r));
  }

  countCachedMessages(
    accountId: string,
    opts?: {
      folder?: string;
      sender?: string;
      sender_domain?: string;
      subject_contains?: string;
      status?: TriageStatus;
      has_attachments?: boolean;
    }
  ): number {
    const where: string[] = ["account_id = ?"];
    const params: Array<string | number> = [accountId];
    if (opts?.folder) {
      where.push("folder = ?");
      params.push(opts.folder);
    }
    if (opts?.sender) {
      where.push("LOWER(sender_address) LIKE ?");
      params.push(`%${opts.sender.toLowerCase()}%`);
    }
    if (opts?.sender_domain) {
      where.push("LOWER(sender_domain) LIKE ?");
      params.push(`%${opts.sender_domain.toLowerCase()}%`);
    }
    if (opts?.subject_contains) {
      where.push("LOWER(subject) LIKE ?");
      params.push(`%${opts.subject_contains.toLowerCase()}%`);
    }
    if (opts?.status) {
      where.push("triage_status = ?");
      params.push(opts.status);
    }
    if (opts?.has_attachments !== undefined) {
      where.push("has_attachments = ?");
      params.push(opts.has_attachments ? 1 : 0);
    }
    const row = this.db
      .query(`SELECT COUNT(*) AS cnt FROM messages WHERE ${where.join(" AND ")}`)
      .get(...params) as { cnt: number };
    return row.cnt;
  }

  updateMessageAttachments(
    accountId: string,
    folder: string,
    uid: number,
    uidvalidity: number,
    attachmentNames: string[]
  ): void {
    const cleaned = attachmentNames.slice(0, 20);
    this.db
      .query(
        `UPDATE messages
         SET has_attachments = ?, attachment_names_json = ?, updated_at = ?
         WHERE account_id = ? AND folder = ? AND uid = ? AND uidvalidity = ?`
      )
      .run(
        cleaned.length > 0 ? 1 : 0,
        JSON.stringify(cleaned),
        nowIso(),
        accountId,
        folder,
        uid,
        uidvalidity
      );
  }

  /**
   * Select up to `limit` (max 1000) eligible un-staged cached messages matching a compact filter
   * so agents can stage large batches (e.g. 1000 newsletter emails) without repeating 1000 JSON objects.
   */
  findStageableMessages(
    accountId: string,
    opts: {
      folder: string;
      sender?: string;
      sender_domain?: string;
      subject_contains?: string;
      decision_bucket?: "high_certainty";
      intended_action?: ActionType;
      exclude_uids?: number[];
      limit?: number;
    }
  ): { messages: MessageRecord[]; total_eligible: number } {
    const where: string[] = [
      "account_id = ?",
      "folder = ?",
      "triage_status NOT IN ('staged', 'kept', 'whitelisted')",
    ];
    const params: Array<string | number> = [accountId, opts.folder];
    if (opts.sender) {
      where.push("LOWER(sender_address) LIKE ?");
      params.push(`%${opts.sender.toLowerCase()}%`);
    }
    if (opts.sender_domain) {
      where.push("LOWER(sender_domain) LIKE ?");
      params.push(`%${opts.sender_domain.toLowerCase()}%`);
    }
    if (opts.subject_contains) {
      where.push("LOWER(subject) LIKE ?");
      params.push(`%${opts.subject_contains.toLowerCase()}%`);
    }
    if (opts.decision_bucket) {
      where.push("decision_bucket = ?");
      params.push(opts.decision_bucket);
      if (opts.intended_action) {
        where.push("decision_action_type = ?");
        params.push(opts.intended_action);
      }
    }
    if (opts.exclude_uids && opts.exclude_uids.length > 0) {
      const cleanExcl = Array.from(
        new Set(opts.exclude_uids.filter((u) => Number.isInteger(u) && u > 0))
      );
      if (cleanExcl.length > 0) {
        where.push(`uid NOT IN (${cleanExcl.map(() => "?").join(", ")})`);
        params.push(...cleanExcl);
      }
    }
    const totalRow = this.db
      .query(`SELECT COUNT(*) AS cnt FROM messages WHERE ${where.join(" AND ")}`)
      .get(...params) as { cnt: number };
    const limit = Math.min(Math.max(opts.limit ?? MAX_BATCH_STAGE_ITEMS, 1), MAX_BATCH_STAGE_ITEMS);
    const rows = this.db
      .query(
        `SELECT * FROM messages WHERE ${where.join(" AND ")} ORDER BY sent_at DESC LIMIT ?`
      )
      .all(...params, limit) as Array<Record<string, unknown>>;
    return {
      messages: rows.map((r) => this.mapMessage(r)),
      total_eligible: totalRow.cnt,
    };
  }

  /**
   * Daemon-owned Decisions provenance writer. Never called by MCP staging!
   */
  updateMessageScore(input: {
    account_id: string;
    folder: string;
    uid: number;
    uidvalidity?: number;
    score: number;
    tier: DecisionTier;
    bucket: DecisionBucket;
    action_type?: ActionType | null;
    reason: string;
    protected_reason?: string | null;
    status?: TriageStatus;
  }): void {
    const params: Array<string | number | null> = [
      input.score,
      input.tier,
      input.bucket,
      input.action_type ?? null,
      input.reason,
      input.protected_reason ?? null,
      input.status ?? "scored",
      nowIso(),
      input.account_id,
      input.folder,
      input.uid,
    ];
    let uvClause = "";
    if (input.uidvalidity !== undefined) {
      uvClause = " AND uidvalidity = ?";
      params.push(input.uidvalidity);
    }
    this.db
      .query(
        `UPDATE messages SET
          decision_score = ?,
          decision_tier = ?,
          decision_bucket = ?,
          decision_action_type = ?,
          decision_reason = ?,
          protected_reason = COALESCE(?, protected_reason),
          triage_status = CASE WHEN triage_status = 'kept' THEN 'kept' ELSE COALESCE(?, triage_status) END,
          updated_at = ?
         WHERE account_id = ? AND folder = ? AND uid = ?${uvClause}`
      )
      .run(...params);
  }

  private mapMessage(r: Record<string, unknown>): MessageRecord {
    return mapMessageRow(r);
  }

  // ---------- Thread History & Protection Analysis ----------

  inspectThreadHistory(accountId: string, threadKey: string): ThreadHistory {
    return inspectThreadHistoryInDb(
      this.db,
      this.getAccount(accountId),
      accountId,
      threadKey
    );
  }

  getThreadReplyMap(
    accountId: string,
    threadKeys: string[]
  ): Map<
    string,
    { hasUserReply: boolean; hasMultiHumanExchange: boolean; count: number }
  > {
    return getThreadReplyMapInDb(
      this.db,
      this.getAccount(accountId),
      accountId,
      threadKeys
    );
  }

  // ---------- Sender Clustering ----------

  clusterSenders(
    accountId: string,
    opts?: {
      folder?: string;
      min_count?: number;
      status_filter?: TriageStatus;
      limit?: number;
    }
  ): SenderCluster[] {
    const folder = opts?.folder ?? "INBOX";
    const minCount = opts?.min_count ?? 1;
    const limit = opts?.limit ?? 100;
    const where = ["account_id = ?", "folder = ?", "is_from_self = 0"];
    const params: Array<string | number> = [accountId, folder];
    if (opts?.status_filter) {
      where.push("triage_status = ?");
      params.push(opts.status_filter);
    }

    const rows = this.db
      .query(
        `SELECT
          sender_address,
          sender_domain,
          COUNT(*) AS cnt,
          SUM(size_bytes) AS total_bytes,
          MAX(has_list_unsubscribe) AS has_unsub
        FROM messages
        WHERE ${where.join(" AND ")}
        GROUP BY sender_address, sender_domain
        HAVING COUNT(*) >= ?
        ORDER BY cnt DESC, total_bytes DESC
        LIMIT ?`
      )
      .all(...params, minCount, limit) as Array<{
      sender_address: string;
      sender_domain: string;
      cnt: number;
      total_bytes: number;
      has_unsub: number;
    }>;

    const rules = this.listSenderRules(accountId).filter(
      (r) => r.rule_type === "whitelist"
    );

    return rows.map((r) => {
      const sampleRows = this.db
        .query(
          `SELECT subject FROM messages
           WHERE account_id = ? AND folder = ? AND sender_address = ?
           ORDER BY sent_at DESC LIMIT 4`
        )
        .all(accountId, folder, r.sender_address) as Array<{ subject: string }>;

      const threadRows = this.db
        .query(
          `SELECT DISTINCT thread_key FROM messages
           WHERE account_id = ? AND folder = ? AND sender_address = ?`
        )
        .all(accountId, folder, r.sender_address) as Array<{
        thread_key: string;
      }>;

      const replyMap = this.getThreadReplyMap(
        accountId,
        threadRows.map((t) => t.thread_key)
      );
      let repliedThreads = 0;
      for (const v of replyMap.values()) {
        if (v.hasUserReply) repliedThreads++;
      }

      const whitelisted = rules.some((rule) =>
        matchesSenderPattern(r.sender_address, rule.pattern)
      );

      return {
        sender_address: r.sender_address,
        sender_domain: r.sender_domain,
        count: r.cnt,
        total_bytes: r.total_bytes ?? 0,
        sample_subjects: sampleRows.map((s) => s.subject),
        has_unsubscribe: r.has_unsub === 1,
        replied_thread_count: repliedThreads,
        whitelisted,
      };
    });
  }

  // ---------- Ephemeral Bodies (UIDVALIDITY-aware) ----------

  upsertEphemeralBody(input: {
    account_id: string;
    folder: string;
    uid: number;
    uidvalidity?: number;
    plain_snippet: string;
    sanitized_html: string;
    blocked_image_count: number;
    ttl_minutes: number;
    fetched_at?: string;
    expires_at?: string;
  }): EphemeralBodyRecord {
    const fetchedAt = input.fetched_at ?? nowIso();
    const expiresAt =
      input.expires_at ??
      new Date(Date.now() + input.ttl_minutes * 60_000).toISOString();
    const uv =
      input.uidvalidity ??
      this.getFolderState(input.account_id, input.folder)?.uidvalidity ??
      0;

    this.db
      .query(
        `INSERT INTO ephemeral_bodies (
          account_id, folder, uid, uidvalidity, plain_snippet, sanitized_html, blocked_image_count, fetched_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, folder, uid) DO UPDATE SET
          uidvalidity = excluded.uidvalidity,
          plain_snippet = excluded.plain_snippet,
          sanitized_html = excluded.sanitized_html,
          blocked_image_count = excluded.blocked_image_count,
          fetched_at = excluded.fetched_at,
          expires_at = excluded.expires_at`
      )
      .run(
        input.account_id,
        input.folder,
        input.uid,
        uv,
        input.plain_snippet,
        input.sanitized_html,
        input.blocked_image_count,
        fetchedAt,
        expiresAt
      );

    return {
      account_id: input.account_id,
      folder: input.folder,
      uid: input.uid,
      uidvalidity: uv,
      plain_snippet: input.plain_snippet,
      sanitized_html: input.sanitized_html,
      blocked_image_count: input.blocked_image_count,
      fetched_at: fetchedAt,
      expires_at: expiresAt,
    };
  }

  getEphemeralBody(
    accountId: string,
    folder: string,
    uid: number,
    expectedUidValidity?: number
  ): EphemeralBodyRecord | null {
    const expectedUv =
      expectedUidValidity ??
      this.getFolderState(accountId, folder)?.uidvalidity;

    const row = this.db
      .query(
        `SELECT * FROM ephemeral_bodies
         WHERE account_id = ? AND folder = ? AND uid = ? AND expires_at > ?`
      )
      .get(accountId, folder, uid, nowIso()) as Record<string, unknown> | null;
    if (!row) return null;
    const rowUv = Number(row["uidvalidity"] ?? 0);
    if (expectedUv !== undefined && expectedUv > 0 && rowUv !== expectedUv) {
      return null;
    }
    return {
      account_id: String(row["account_id"]),
      folder: String(row["folder"]),
      uid: Number(row["uid"]),
      uidvalidity: rowUv,
      plain_snippet: String(row["plain_snippet"]),
      sanitized_html: String(row["sanitized_html"]),
      blocked_image_count: Number(row["blocked_image_count"]),
      fetched_at: String(row["fetched_at"]),
      expires_at: String(row["expires_at"]),
    };
  }

  purgeEphemeralBodies(
    accountId: string | null,
    mode: "expired" | "all_bodies"
  ): number {
    if (mode === "all_bodies") {
      if (accountId) {
        return this.db
          .query("DELETE FROM ephemeral_bodies WHERE account_id = ?")
          .run(accountId).changes;
      }
      return this.db.query("DELETE FROM ephemeral_bodies").run().changes;
    }
    const now = nowIso();
    if (accountId) {
      return this.db
        .query(
          "DELETE FROM ephemeral_bodies WHERE account_id = ? AND expires_at <= ?"
        )
        .run(accountId, now).changes;
    }
    return this.db
      .query("DELETE FROM ephemeral_bodies WHERE expires_at <= ?")
      .run(now).changes;
  }

  purgeEphemeralBodiesForUids(
    accountId: string,
    folder: string,
    uids: number[]
  ): number {
    if (uids.length === 0) return 0;
    const placeholders = uids.map(() => "?").join(", ");
    return this.db
      .query(
        `DELETE FROM ephemeral_bodies WHERE account_id = ? AND folder = ? AND uid IN (${placeholders})`
      )
      .run(accountId, folder, ...uids).changes;
  }

  // ---------- Sender Rules ----------

  listSenderRules(accountId?: string | null): SenderRuleRecord[] {
    const rows = accountId
      ? (this.db
          .query(
            "SELECT * FROM sender_rules WHERE account_id IS NULL OR account_id = ? ORDER BY created_at DESC"
          )
          .all(accountId) as Array<Record<string, unknown>>)
      : (this.db
          .query("SELECT * FROM sender_rules ORDER BY created_at DESC")
          .all() as Array<Record<string, unknown>>);

    return rows.map((r) => ({
      id: Number(r["id"]),
      account_id: (r["account_id"] as string | null) ?? null,
      pattern: String(r["pattern"]),
      rule_type: String(r["rule_type"]) as SenderRuleType,
      note: String(r["note"] ?? ""),
      created_by: String(r["created_by"]) as "user" | "agent",
      created_at: String(r["created_at"]),
    }));
  }

  getSenderRule(id: number): SenderRuleRecord | null {
    const r = this.db
      .query("SELECT * FROM sender_rules WHERE id = ?")
      .get(id) as Record<string, unknown> | null;
    if (!r) return null;
    return {
      id: Number(r["id"]),
      account_id: (r["account_id"] as string | null) ?? null,
      pattern: String(r["pattern"]),
      rule_type: String(r["rule_type"]) as SenderRuleType,
      note: String(r["note"] ?? ""),
      created_by: String(r["created_by"]) as "user" | "agent",
      created_at: String(r["created_at"]),
    };
  }

  addSenderRule(input: {
    account_id?: string | null;
    pattern: string;
    rule_type: SenderRuleType;
    note?: string;
    created_by?: "user" | "agent";
  }): SenderRuleRecord {
    const pat = input.pattern.trim().toLowerCase();
    const acctId = input.account_id ?? null;
    const createdBy = input.created_by ?? "user";
    const createdAt = nowIso();

    // Ownership invariant: user saves upgrade ownership to 'user'; agent upserts never downgrade 'user' ownership
    this.db
      .query(
        `INSERT INTO sender_rules (account_id, pattern, rule_type, note, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET
           note = CASE WHEN sender_rules.created_by = 'user' AND excluded.created_by = 'agent' THEN sender_rules.note ELSE excluded.note END,
           created_by = CASE WHEN sender_rules.created_by = 'user' OR excluded.created_by = 'user' THEN 'user' ELSE 'agent' END`
      )
      .run(acctId, pat, input.rule_type, input.note ?? "", createdBy, createdAt);

    if (input.rule_type === "whitelist") {
      this.applyWhitelistToExisting(acctId, pat);
    }

    const row = this.db
      .query(
        `SELECT * FROM sender_rules
         WHERE COALESCE(account_id, '*') = COALESCE(?, '*')
           AND LOWER(pattern) = LOWER(?)
           AND rule_type = ?`
      )
      .get(acctId, pat, input.rule_type) as Record<string, unknown>;

    return {
      id: Number(row["id"]),
      account_id: (row["account_id"] as string | null) ?? null,
      pattern: String(row["pattern"]),
      rule_type: String(row["rule_type"]) as SenderRuleType,
      note: String(row["note"] ?? ""),
      created_by: String(row["created_by"]) as "user" | "agent",
      created_at: String(row["created_at"]),
    };
  }

  removeSenderRule(
    id: number,
    opts?: { actor?: "user" | "agent" }
  ): boolean {
    const existing = this.getSenderRule(id);
    if (!existing) return false;

    if (opts?.actor === "agent") {
      if (existing.created_by === "user") {
        throw new Error(
          "Forbidden: MCP agents cannot remove user-created sender rules. Remove this rule in the Review UI."
        );
      }
      const deleted =
        this.db
          .query("DELETE FROM sender_rules WHERE id = ? AND created_by = 'agent'")
          .run(id).changes > 0;
      if (deleted && existing.rule_type === "whitelist") {
        this.reconcileAfterWhitelistRemoval(existing.account_id, existing.pattern);
      }
      return deleted;
    }

    const deleted =
      this.db.query("DELETE FROM sender_rules WHERE id = ?").run(id).changes > 0;
    if (deleted && existing.rule_type === "whitelist") {
      this.reconcileAfterWhitelistRemoval(existing.account_id, existing.pattern);
    }
    return deleted;
  }

  /**
   * When a whitelist rule is removed, restore messages that were auto-marked 'whitelisted'
   * (never touching manually 'kept' items!) and un-exclude their pending batch items
   * unless another whitelist or protection rule still applies.
   */
  private reconcileAfterWhitelistRemoval(
    accountId: string | null,
    removedPattern: string
  ): void {
    const rows = accountId
      ? (this.db
          .query(
            "SELECT * FROM messages WHERE account_id = ? AND triage_status = 'whitelisted'"
          )
          .all(accountId) as Array<Record<string, unknown>>)
      : (this.db
          .query("SELECT * FROM messages WHERE triage_status = 'whitelisted'")
          .all() as Array<Record<string, unknown>>);

    if (rows.length === 0) return;

    const ts = nowIso();
    const updMsg = this.db.query(
      "UPDATE messages SET triage_status = ?, updated_at = ? WHERE account_id = ? AND folder = ? AND uid = ?"
    );
    const pendingItemsForMsg = this.db.query(
      `SELECT bi.batch_id, b.action_type, b.allow_expired_auth_cleanup
       FROM action_batch_items bi
       JOIN action_batches b ON b.id = bi.batch_id
       WHERE bi.account_id = ? AND bi.folder = ? AND bi.uid = ?
         AND bi.execution_state = 'pending' AND bi.excluded = 1
         AND b.status = 'pending'`
    );
    const unexcludeItem = this.db.query(
      `UPDATE action_batch_items SET excluded = 0
       WHERE batch_id = ? AND account_id = ? AND folder = ? AND uid = ?
         AND execution_state = 'pending'`
    );

    const tx = this.db.transaction(() => {
      for (const raw of rows) {
        const msg = this.mapMessage(raw);
        if (!matchesSenderPattern(msg.sender_address, removedPattern)) continue;
        if (this.isSenderWhitelisted(msg.account_id, msg.sender_address)) {
          continue;
        }

        const thread = this.inspectThreadHistory(msg.account_id, msg.thread_key);
        const pendingMatches = pendingItemsForMsg.all(
          msg.account_id,
          msg.folder,
          msg.uid
        ) as Array<{
          batch_id: string;
          action_type: ActionType;
          allow_expired_auth_cleanup: number;
        }>;

        let restoredToBatch = false;
        for (const pm of pendingMatches) {
          const reasons = collectProtectionReasons({
            msg,
            thread,
            isWhitelisted: false,
            actionType: pm.action_type,
            allowExpiredAuthCleanup: Boolean(pm.allow_expired_auth_cleanup),
          });
          if (reasons.length === 0) {
            unexcludeItem.run(pm.batch_id, msg.account_id, msg.folder, msg.uid);
            restoredToBatch = true;
          }
        }

        const nextStatus: TriageStatus = restoredToBatch
          ? "staged"
          : msg.decision_score !== null
            ? "scored"
            : "unprocessed";
        updMsg.run(nextStatus, ts, msg.account_id, msg.folder, msg.uid);
      }
    });
    tx();
  }

  isSenderWhitelisted(accountId: string, senderAddress: string): boolean {
    const rules = this.listSenderRules(accountId).filter(
      (r) => r.rule_type === "whitelist"
    );
    return rules.some((r) => matchesSenderPattern(senderAddress, r.pattern));
  }

  private applyWhitelistToExisting(
    accountId: string | null,
    pattern: string
  ): void {
    const msgRows = accountId
      ? (this.db
          .query(
            "SELECT account_id, folder, uid, sender_address FROM messages WHERE account_id = ?"
          )
          .all(accountId) as Array<{
          account_id: string;
          folder: string;
          uid: number;
          sender_address: string;
        }>)
      : (this.db
          .query("SELECT account_id, folder, uid, sender_address FROM messages")
          .all() as Array<{
          account_id: string;
          folder: string;
          uid: number;
          sender_address: string;
        }>);

    const updMsg = this.db.query(
      "UPDATE messages SET triage_status = 'whitelisted', updated_at = ? WHERE account_id = ? AND folder = ? AND uid = ? AND triage_status != 'kept'"
    );
    // Only mutate items belonging to editable 'pending' batches
    const updItem = this.db.query(
      `UPDATE action_batch_items SET excluded = 1
       WHERE account_id = ? AND folder = ? AND uid = ? AND execution_state = 'pending'
         AND batch_id IN (SELECT id FROM action_batches WHERE status = 'pending')`
    );
    const ts = nowIso();
    const tx = this.db.transaction(() => {
      for (const m of msgRows) {
        if (matchesSenderPattern(m.sender_address, pattern)) {
          updMsg.run(ts, m.account_id, m.folder, m.uid);
          updItem.run(m.account_id, m.folder, m.uid);
        }
      }
    });
    tx();
  }

  // ---------- Action Batches (Staging, Views, Claims, Execution & Undo) ----------

  stageActionBatch(input: {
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
  }) {
    return stageActionBatchInDb(this, input);
  }

  stageLabelRename(input: {
    account_id: string;
    source_label: string;
    target_label: string;
    title?: string;
    summary_reason?: string;
    created_by?: "user" | "agent";
  }): ActionBatchDetail {
    return stageLabelRenameInDb(this, input);
  }

  renameCachedFolderState(
    accountId: string,
    oldFolder: string,
    newFolder: string
  ): void {
    renameCachedFolderStateInDb(this.db, accountId, oldFolder, newFolder);
  }

  listActionBatchSummaries(
    accountId?: string | null,
    status?: BatchStatus
  ): ActionBatchSummary[] {
    return listActionBatchSummariesInDb(this, accountId, status);
  }

  listActionBatches(
    accountId?: string | null,
    status?: BatchStatus
  ): ActionBatchDetail[] {
    const where: string[] = [];
    const params: Array<string> = [];
    if (accountId) {
      where.push("account_id = ?");
      params.push(accountId);
    }
    if (status) {
      where.push("status = ?");
      params.push(status);
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .query(
        `SELECT id FROM action_batches ${clause} ORDER BY created_at DESC`
      )
      .all(...params) as Array<{ id: string }>;

    return rows
      .map((r) => this.getActionBatchDetail(r.id))
      .filter((b): b is ActionBatchDetail => b !== null);
  }

  getActionBatchDetail(
    batchId: string,
    opts?: { includeBodies?: boolean }
  ): ActionBatchDetail | null {
    return getActionBatchDetailInDb(this, batchId, opts);
  }

  claimBatchForExecution(batchId: string): boolean {
    const res = this.db
      .query(
        "UPDATE action_batches SET status = 'executing' WHERE id = ? AND status = 'pending'"
      )
      .run(batchId);
    return res.changes === 1;
  }

  claimBatchForUndo(batchId: string): boolean {
    const res = this.db
      .query(
        "UPDATE action_batches SET status = 'undoing' WHERE id = ? AND status = 'executed'"
      )
      .run(batchId);
    return res.changes === 1;
  }

  releaseBatchClaim(batchId: string, toStatus: BatchStatus): void {
    this.db
      .query("UPDATE action_batches SET status = ? WHERE id = ?")
      .run(toStatus, batchId);
  }

  markItemsInFlight(
    batchId: string,
    items: Array<{ folder: string; uid: number }>
  ): void {
    if (items.length === 0) return;
    const stmt = this.db.query(
      "UPDATE action_batch_items SET execution_state = 'in_flight' WHERE batch_id = ? AND folder = ? AND uid = ? AND execution_state = 'pending'"
    );
    const tx = this.db.transaction(() => {
      for (const it of items) {
        stmt.run(batchId, it.folder, it.uid);
      }
    });
    tx();
  }

  recordBatchItemResults(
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
    recordBatchItemResultsInDb(this.db, batchId, itemResults);
  }

  finalizeBatchExecution(batchId: string): void {
    finalizeBatchExecutionInDb(this.db, batchId);
  }

  recordUndoItemResults(
    batchId: string,
    results: Array<{
      folder: string;
      uid: number;
      restored: boolean;
      last_error?: string | null;
    }>
  ): void {
    recordUndoItemResultsInDb(this.db, batchId, results);
  }

  finalizeBatchUndo(batchId: string): {
    fullyUndone: boolean;
    remainingExecuted: number;
  } {
    return finalizeBatchUndoInDb(this.db, batchId);
  }

  reconcileInterruptedBatchesOnStartup(): number {
    return reconcileInterruptedBatchesOnStartupInDb(this.db);
  }

  toggleBatchItemExcluded(
    batchId: string,
    folder: string,
    uid: number,
    excluded: boolean
  ): { ok: boolean; error?: string; conflict?: boolean } {
    return toggleBatchItemExcludedInDb(this, batchId, folder, uid, excluded);
  }

  restoreAllExcludedInBatch(batchId: string): {
    ok: boolean;
    restored_count: number;
    blocked_count: number;
    error?: string;
    conflict?: boolean;
  } {
    return restoreAllExcludedInBatchInDb(this, batchId);
  }

  markBatchDismissed(batchId: string): boolean {
    return markBatchDismissedInDb(this, batchId);
  }

  createDirectSingleActionBatch(input: {
    account_id: string;
    folder: string;
    uid: number;
    expected_uidvalidity: number;
    action_type: "trash" | "archive" | "label" | "label_and_archive";
    target_label?: string | null;
    origin: "reader" | "shuffle";
  }): ActionBatchDetail {
    return createDirectSingleActionBatchInDb(this, input);
  }

  divertItemToManualTrash(input: {
    account_id: string;
    source_batch_id: string;
    folder: string;
    uid: number;
    expected_uidvalidity: number;
  }): {
    source_batch: ActionBatchDetail;
    manual_trash_batch: ActionBatchDetail;
    already_in_manual_trash: boolean;
  } {
    return divertItemToManualTrashInDb(this, input);
  }

  markPendingBatchItemsActed(input: {
    account_id: string;
    folder: string;
    uid: number;
    uidvalidity: number;
    exclude_batch_id?: string;
    reason: string;
  }): string[] {
    return markPendingBatchItemsActedInDb(this.db, input);
  }

  /**
   * Samples a single random email from the local header cache for Shuffle slow-triage
   * ($0 AI tokens, 0 IMAP round-trips).
   */
  pickShuffleMessage(
    accountId: string,
    opts?: {
      lens?: ShuffleLens;
      scope?: ShuffleScope;
      exclude_keys?: string[];
      now?: Date;
    }
  ): ShuffleSampleResult {
    const account = this.getAccount(accountId);
    const lens: ShuffleLens = opts?.lens ?? "worth_a_look";
    const scope: ShuffleScope = opts?.scope ?? "inbox";
    const now = opts?.now ?? new Date();
    const excludeSet = new Set(
      (opts?.exclude_keys ?? []).map((k) => k.trim()).filter(Boolean)
    );

    const syncedFolders = this.listFolderStates(accountId).map((f) => f.folder);
    const excludedSystemFolders = new Set<string>([
      "[gmail]/trash",
      "[google mail]/trash",
      "[gmail]/spam",
      "[google mail]/spam",
      "trash",
      "spam",
      "junk",
      "deleted items",
      "deleted messages",
    ]);
    if (account?.trash_folder) {
      excludedSystemFolders.add(account.trash_folder.toLowerCase());
    }
    if (account?.sent_folder) {
      excludedSystemFolders.add(account.sent_folder.toLowerCase());
    }

    const baseWhere: string[] = [
      "account_id = ?",
      "is_from_self = 0",
      "triage_status != 'executed'",
    ];
    const baseParams: Array<string | number> = [accountId];

    let scopeNote = "Inbox (Slow Triage)";
    if (scope === "inbox") {
      baseWhere.push("UPPER(folder) = 'INBOX'");
    } else {
      const nonSystemSynced = syncedFolders.filter(
        (f) => !excludedSystemFolders.has(f.toLowerCase())
      );
      if (excludedSystemFolders.size > 0) {
        const ph = Array.from(excludedSystemFolders)
          .map(() => "?")
          .join(", ");
        baseWhere.push(`LOWER(folder) NOT IN (${ph})`);
        baseParams.push(...Array.from(excludedSystemFolders));
      }
      const hasArchive =
        account?.archive_folder &&
        syncedFolders.some(
          (f) => f.toLowerCase() === account.archive_folder!.toLowerCase()
        );
      scopeNote = hasArchive
        ? `All Mail (${nonSystemSynced.length} synced folders)`
        : nonSystemSynced.length <= 1
          ? "All synced mail (sync [Gmail]/All Mail for full archive)"
          : `All synced mail (${nonSystemSynced.length} folders)`;
    }

    const worthALookClause = `
      has_list_unsubscribe = 0
      AND LOWER(sender_address) NOT LIKE 'noreply@%'
      AND LOWER(sender_address) NOT LIKE 'no-reply@%'
      AND LOWER(sender_address) NOT LIKE 'donotreply@%'
      AND LOWER(sender_address) NOT LIKE 'do-not-reply@%'
      AND LOWER(sender_address) NOT LIKE 'newsletter@%'
      AND LOWER(sender_address) NOT LIKE 'newsletters@%'
      AND LOWER(sender_address) NOT LIKE 'marketing@%'
      AND LOWER(sender_address) NOT LIKE 'promo@%'
      AND LOWER(sender_address) NOT LIKE 'promotions@%'
      AND LOWER(sender_address) NOT LIKE 'notifications@%'
      AND LOWER(sender_address) NOT LIKE 'notification@%'
      AND LOWER(sender_address) NOT LIKE 'alerts@%'
      AND LOWER(sender_address) NOT LIKE 'mailer-daemon@%'
      AND LOWER(sender_address) NOT LIKE 'postmaster@%'
      AND LOWER(sender_address) NOT LIKE 'bounce%@%'
      AND LOWER(subject) NOT LIKE '%verification code%'
      AND LOWER(subject) NOT LIKE '%one-time passcode%'
      AND LOWER(subject) NOT LIKE '%security code%'
      AND LOWER(subject) NOT LIKE '%your login code%'
    `;

    const pad2 = (n: number) => String(n).padStart(2, "0");
    const currentYear = now.getFullYear();
    const todayMd = `${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;

    const runQuery = (
      extraWhere: string[],
      extraParams: Array<string | number>
    ): MessageRecord[] => {
      const clause = [...baseWhere, ...extraWhere].join(" AND ");
      const rows = this.db
        .query(`SELECT * FROM messages WHERE ${clause}`)
        .all(...baseParams, ...extraParams) as Array<Record<string, unknown>>;

      // Deduplicate cross-folder Gmail messages by gm_msgid (preferring INBOX copy)
      const dedup = new Map<string, MessageRecord>();
      for (const r of rows) {
        const msg = mapMessageRow(r);
        const key = msg.gm_msgid ? `gm:${msg.gm_msgid}` : `${msg.folder}:${msg.uid}`;
        const existing = dedup.get(key);
        if (!existing || msg.folder.toUpperCase() === "INBOX") {
          dedup.set(key, msg);
        }
      }
      return Array.from(dedup.values());
    };

    let candidates: MessageRecord[] = [];
    let matchNote = "";

    if (lens === "worth_a_look") {
      candidates = runQuery([worthALookClause], []);
      matchNote = "Worth a Look · Direct / non-bulk";
    } else if (lens === "on_this_day") {
      candidates = runQuery(
        ["substr(sent_at, 6, 5) = ?", "CAST(substr(sent_at, 1, 4) AS INTEGER) < ?"],
        [todayMd, currentYear]
      );
      if (candidates.length > 0) {
        const monthShort = now.toLocaleDateString("en-US", {
          month: "short",
          day: "numeric",
        });
        matchNote = `On This Day · ${monthShort}`;
      } else {
        // Widen gracefully to ±3 calendar days around today
        const windowMds: string[] = [];
        for (let d = -3; d <= 3; d++) {
          const dt = new Date(now.getTime() + d * 86_400_000);
          windowMds.push(`${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`);
        }
        const ph = windowMds.map(() => "?").join(", ");
        candidates = runQuery(
          [
            `substr(sent_at, 6, 5) IN (${ph})`,
            "CAST(substr(sent_at, 1, 4) AS INTEGER) < ?",
          ],
          [...windowMds, currentYear]
        );
        matchNote = "On This Day · Around this week (±3 days)";
      }
    } else if (lens === "five_plus_years") {
      const fiveYearsAgo = new Date(
        Date.UTC(
          now.getUTCFullYear() - 5,
          now.getUTCMonth(),
          now.getUTCDate(),
          23,
          59,
          59
        )
      ).toISOString();
      candidates = runQuery(["sent_at <= ?"], [fiveYearsAgo]);
      matchNote = `5+ Years Ago · ${currentYear - 5} or earlier`;
    } else {
      candidates = runQuery([], []);
      matchNote = "Surprise Me · Random pick";
    }

    const poolCount = candidates.length;
    if (poolCount === 0) {
      return {
        message: null,
        pool_count: 0,
        lens_used: lens,
        match_note: matchNote,
        scope_note: scopeNote,
      };
    }

    const unseenCandidates = candidates.filter(
      (m) => !excludeSet.has(`${m.folder}:${m.uid}`)
    );
    const pickPool = unseenCandidates.length > 0 ? unseenCandidates : candidates;
    const chosen = pickPool[Math.floor(Math.random() * pickPool.length)]!;

    const replyInfo = this.getThreadReplyMap(accountId, [chosen.thread_key]).get(
      chosen.thread_key
    );
    const parsedMs = Date.parse(chosen.sent_at);
    const year = Number.isFinite(parsedMs)
      ? new Date(parsedMs).getFullYear()
      : null;
    const yearsAgo =
      year !== null ? Math.max(0, currentYear - year) : null;

    return {
      message: {
        ...chosen,
        has_user_reply: Boolean(replyInfo?.hasUserReply),
        thread_message_count: replyInfo?.count ?? 1,
        year,
        years_ago: yearsAgo,
      },
      pool_count: poolCount,
      lens_used: lens,
      match_note: matchNote,
      scope_note: scopeNote,
    };
  }

  markBatchExecuted(
    batchId: string,
    itemResults: Array<{
      folder: string;
      uid: number;
      state: BatchItemExecutionState;
      result_uid?: number | null;
      result_uidvalidity?: number | null;
      dest_folder?: string | null;
      last_error?: string | null;
    }>
  ): void {
    this.recordBatchItemResults(batchId, itemResults);
    this.finalizeBatchExecution(batchId);
  }

  // ---------- Rolling 24-Hour Sync Metrics & Decisions Cost ----------

  recordMetrics(
    accountId: string,
    delta: {
      bytes_downloaded?: number;
      headers_fetched?: number;
      bodies_fetched?: number;
      decisions_calls?: number;
      decisions_input_tokens?: number;
      decisions_cost_usd?: number;
    },
    windowKey = hourWindowKey()
  ): SyncMetricsRecord {
    this.db
      .query(
        `INSERT INTO sync_metrics (
          account_id, window_date, bytes_downloaded, headers_fetched, bodies_fetched,
          decisions_calls, decisions_input_tokens, decisions_cost_usd
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, window_date) DO UPDATE SET
          bytes_downloaded = bytes_downloaded + excluded.bytes_downloaded,
          headers_fetched = headers_fetched + excluded.headers_fetched,
          bodies_fetched = bodies_fetched + excluded.bodies_fetched,
          decisions_calls = decisions_calls + excluded.decisions_calls,
          decisions_input_tokens = decisions_input_tokens + excluded.decisions_input_tokens,
          decisions_cost_usd = decisions_cost_usd + excluded.decisions_cost_usd`
      )
      .run(
        accountId,
        windowKey,
        delta.bytes_downloaded ?? 0,
        delta.headers_fetched ?? 0,
        delta.bodies_fetched ?? 0,
        delta.decisions_calls ?? 0,
        delta.decisions_input_tokens ?? 0,
        delta.decisions_cost_usd ?? 0
      );
    return this.getTodayMetrics(accountId);
  }

  /**
   * Rolling 24-hour metrics (sums hourly buckets from the past 24 hours).
   */
  getTodayMetrics(
    accountId: string,
    now = new Date()
  ): SyncMetricsRecord {
    const cutoffHour = hourWindowKey(
      new Date(now.getTime() - 24 * 60 * 60_000)
    );
    const todayKey = todayDateKey(now);
    const row = this.db
      .query(
        `SELECT
          COALESCE(SUM(bytes_downloaded), 0) AS bytes_downloaded,
          COALESCE(SUM(headers_fetched), 0) AS headers_fetched,
          COALESCE(SUM(bodies_fetched), 0) AS bodies_fetched,
          COALESCE(SUM(decisions_calls), 0) AS decisions_calls,
          COALESCE(SUM(decisions_input_tokens), 0) AS decisions_input_tokens,
          COALESCE(SUM(decisions_cost_usd), 0) AS decisions_cost_usd
         FROM sync_metrics
         WHERE account_id = ?
           AND (
             (LENGTH(window_date) >= 13 AND window_date >= ?)
             OR (LENGTH(window_date) = 10 AND window_date = ?)
           )`
      )
      .get(accountId, cutoffHour, todayKey) as Record<string, unknown> | null;

    return {
      account_id: accountId,
      window_date: hourWindowKey(now),
      bytes_downloaded: Number(row?.["bytes_downloaded"] ?? 0),
      headers_fetched: Number(row?.["headers_fetched"] ?? 0),
      bodies_fetched: Number(row?.["bodies_fetched"] ?? 0),
      decisions_calls: Number(row?.["decisions_calls"] ?? 0),
      decisions_input_tokens: Number(row?.["decisions_input_tokens"] ?? 0),
      decisions_cost_usd: Number(row?.["decisions_cost_usd"] ?? 0),
    };
  }

  // ---------- Settings & MCP Activity ----------

  getSetting<T>(key: string, fallback: T): T {
    const row = this.db
      .query("SELECT value_json FROM app_settings WHERE key = ?")
      .get(key) as { value_json: string } | null;
    if (!row) return fallback;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return fallback;
    }
  }

  setSetting(key: string, value: unknown): void {
    this.db
      .query(
        `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(value), nowIso());
  }

  logMcpActivity(input: {
    client_name: string;
    tool_name: string;
    account_id?: string | null;
    summary: string;
  }): void {
    this.db
      .query(
        "INSERT INTO mcp_activity (client_name, tool_name, account_id, summary, created_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(
        input.client_name,
        input.tool_name,
        input.account_id ?? null,
        input.summary,
        nowIso()
      );
    this.db.exec(
      "DELETE FROM mcp_activity WHERE id NOT IN (SELECT id FROM mcp_activity ORDER BY id DESC LIMIT 200)"
    );
  }

  listMcpActivity(limit = 20): McpActivityRecord[] {
    const rows = this.db
      .query("SELECT * FROM mcp_activity ORDER BY id DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r["id"]),
      client_name: String(r["client_name"]),
      tool_name: String(r["tool_name"]),
      account_id: (r["account_id"] as string | null) ?? null,
      summary: String(r["summary"]),
      created_at: String(r["created_at"]),
    }));
  }
}
