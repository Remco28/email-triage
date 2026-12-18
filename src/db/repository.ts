import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  collectProtectionReasons,
  isDescendantLabel,
  isReservedSystemLabel,
} from "../shared/protection.ts";
import {
  MAX_BATCH_STAGE_ITEMS,
  type AccountRecord,
  type ActionBatchDetail,
  type ActionBatchItemRecord,
  type ActionBatchItemView,
  type ActionBatchRecord,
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
  type SyncMetricsRecord,
  type ThreadHistory,
  type TriageStatus,
} from "../shared/types.ts";

function nowIso(): string {
  return new Date().toISOString();
}

export function todayDateKey(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function hourWindowKey(date = new Date()): string {
  return date.toISOString().slice(0, 13); // YYYY-MM-DDTHH
}

export function normalizeSubjectForThread(subject: string): string {
  return subject
    .trim()
    .replace(/^((re|fw|fwd|aw|sv)(\[\d+\])?:\s*)+/i, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

export function computeThreadKey(input: {
  gm_thrid?: string | null;
  references?: string[];
  in_reply_to?: string | null;
  message_id?: string | null;
  subject: string;
}): string {
  if (input.gm_thrid && input.gm_thrid.trim()) {
    return `gm:${input.gm_thrid.trim()}`;
  }
  const refs = (input.references ?? []).map((r) => r.trim()).filter(Boolean);
  if (refs.length > 0 && refs[0]) {
    return `rfc:${refs[0]}`;
  }
  if (input.in_reply_to && input.in_reply_to.trim()) {
    return `rfc:${input.in_reply_to.trim()}`;
  }
  if (input.message_id && input.message_id.trim()) {
    return `rfc:${input.message_id.trim()}`;
  }
  return `subj:${normalizeSubjectForThread(input.subject) || "no-subject"}`;
}

export function matchesSenderPattern(
  senderAddress: string,
  pattern: string
): boolean {
  const addr = senderAddress.trim().toLowerCase();
  const pat = pattern.trim().toLowerCase();
  if (!pat) return false;
  if (pat.startsWith("*@")) {
    const domain = pat.slice(2);
    return addr.endsWith(`@${domain}`);
  }
  if (pat.startsWith("@")) {
    return addr.endsWith(pat);
  }
  return addr === pat;
}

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
        triage_status, decision_score, decision_tier, decision_bucket, decision_reason,
        protected_reason, staged_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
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

  /**
   * Transitive union-find thread reconciliation across Inbox and Sent for non-Gmail accounts.
   * Handles arbitrary multi-hop chains regardless of sync order, and guards against duplicate
   * Message-IDs overwriting unrelated threads (conservatively avoiding false splits/overwrites).
   */
  reconcileRfcThreads(accountId: string): void {
    const rows = this.db
      .query(
        `SELECT folder, uid, gm_thrid, thread_key, message_id, in_reply_to, references_json, subject
         FROM messages WHERE account_id = ? AND gm_thrid IS NULL`
      )
      .all(accountId) as Array<{
      folder: string;
      uid: number;
      gm_thrid: string | null;
      thread_key: string;
      message_id: string | null;
      in_reply_to: string | null;
      references_json: string;
      subject: string;
    }>;

    if (rows.length === 0) return;

    // Detect duplicate Message-IDs across distinct messages (same message_id in two different rows
    // that don't share the same subject/date or are unrelated). If a message_id appears >1 time
    // across distinct messages in the same folder, mark it ambiguous so we don't silently clobber.
    const msgIdOccurrences = new Map<string, number>();
    for (const r of rows) {
      const mid = r.message_id?.trim();
      if (mid) {
        msgIdOccurrences.set(mid, (msgIdOccurrences.get(mid) ?? 0) + 1);
      }
    }

    // Union-Find over string node IDs (RFC Message-IDs + row fallback IDs)
    const parent = new Map<string, string>();
    const find = (x: string): string => {
      let cur = x;
      while (parent.has(cur) && parent.get(cur) !== cur) {
        const p = parent.get(cur)!;
        const gp = parent.get(p) ?? p;
        parent.set(cur, gp);
        cur = p;
      }
      if (!parent.has(cur)) parent.set(cur, cur);
      return cur;
    };
    const union = (a: string, b: string) => {
      const ra = find(a);
      const rb = find(b);
      if (ra === rb) return;
      // Deterministic root: lexicographically smaller RFC ID wins
      if (ra < rb) parent.set(rb, ra);
      else parent.set(ra, rb);
    };

    const rowNodes: Array<{
      row: (typeof rows)[number];
      node: string;
      hasRfcId: boolean;
    }> = [];

    for (const r of rows) {
      const mid = r.message_id?.trim() || null;
      const inReply = r.in_reply_to?.trim() || null;
      const refs = safeParseArray(r.references_json)
        .map((x) => x.trim())
        .filter(Boolean);

      const ids: string[] = [];
      if (mid) ids.push(mid);
      if (inReply) ids.push(inReply);
      for (const ref of refs) ids.push(ref);

      if (ids.length === 0) {
        rowNodes.push({
          row: r,
          node: `subj:${normalizeSubjectForThread(r.subject) || "no-subject"}`,
          hasRfcId: false,
        });
        continue;
      }

      // Link all RFC IDs referenced by this message (conservative union: duplicate Message-IDs
      // still stay connected to their references rather than silently overwriting a single Map entry).
      const anchor = ids[0]!;
      find(anchor);
      for (let i = 1; i < ids.length; i++) {
        union(anchor, ids[i]!);
      }
      rowNodes.push({ row: r, node: anchor, hasRfcId: true });
    }

    const updates: Array<{ folder: string; uid: number; thread_key: string }> =
      [];
    for (const entry of rowNodes) {
      const newKey = entry.hasRfcId ? `rfc:${find(entry.node)}` : entry.node;
      if (newKey !== entry.row.thread_key) {
        updates.push({
          folder: entry.row.folder,
          uid: entry.row.uid,
          thread_key: newKey,
        });
      }
    }

    if (updates.length > 0) {
      const upd = this.db.query(
        "UPDATE messages SET thread_key = ? WHERE account_id = ? AND folder = ? AND uid = ?"
      );
      const tx = this.db.transaction(() => {
        for (const item of updates) {
          upd.run(item.thread_key, accountId, item.folder, item.uid);
        }
      });
      tx();
    }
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
    const row = this.db
      .query(`SELECT COUNT(*) AS cnt FROM messages WHERE ${where.join(" AND ")}`)
      .get(...params) as { cnt: number };
    return row.cnt;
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
    return {
      account_id: String(r["account_id"]),
      folder: String(r["folder"]),
      uid: Number(r["uid"]),
      uidvalidity: Number(r["uidvalidity"]),
      gm_thrid: (r["gm_thrid"] as string | null) ?? null,
      gm_msgid: (r["gm_msgid"] as string | null) ?? null,
      gm_labels: safeParseArray(String(r["gm_labels_json"] ?? "[]")),
      thread_key: String(r["thread_key"]),
      message_id: (r["message_id"] as string | null) ?? null,
      in_reply_to: (r["in_reply_to"] as string | null) ?? null,
      references: safeParseArray(String(r["references_json"] ?? "[]")),
      is_from_self: Boolean(r["is_from_self"]),
      sender_address: String(r["sender_address"]),
      sender_domain: String(r["sender_domain"]),
      to_addresses: safeParseArray(String(r["to_addresses_json"] ?? "[]")),
      cc_addresses: safeParseArray(String(r["cc_addresses_json"] ?? "[]")),
      subject: String(r["subject"]),
      sent_at: String(r["sent_at"]),
      size_bytes: Number(r["size_bytes"]),
      flags: safeParseArray(String(r["flags_json"] ?? "[]")),
      has_list_unsubscribe: Boolean(r["has_list_unsubscribe"]),
      triage_status: String(r["triage_status"]) as TriageStatus,
      decision_score:
        r["decision_score"] !== null && r["decision_score"] !== undefined
          ? Number(r["decision_score"])
          : null,
      decision_tier:
        (r["decision_tier"] as DecisionTier | null) ?? null,
      decision_bucket:
        (r["decision_bucket"] as DecisionBucket | null) ?? null,
      decision_action_type:
        (r["decision_action_type"] as ActionType | null) ?? null,
      decision_reason: (r["decision_reason"] as string | null) ?? null,
      protected_reason: (r["protected_reason"] as string | null) ?? null,
      staged_at: (r["staged_at"] as string | null) ?? null,
      updated_at: String(r["updated_at"]),
    };
  }

  // ---------- Thread History & Protection Analysis ----------

  private isMessageFromSelfOrReply(
    m: MessageRecord,
    account: AccountRecord | null
  ): { isSelf: boolean; isAnswered: boolean } {
    const selfSet = new Set(
      [
        account?.username?.trim().toLowerCase(),
        ...(account?.self_addresses ?? []).map((a) => a.toLowerCase()),
      ].filter((x): x is string => Boolean(x))
    );
    const inSentFolder = account?.sent_folder
      ? m.folder === account.sent_folder
      : m.folder.toLowerCase().includes("sent");
    const hasSentLabel = m.gm_labels.some(
      (l) => l.toLowerCase() === "\\sent"
    );
    const isSelf =
      m.is_from_self ||
      inSentFolder ||
      hasSentLabel ||
      selfSet.has(m.sender_address.toLowerCase());
    const isAnswered = m.flags.some((f) => f.toLowerCase() === "\\answered");
    return { isSelf, isAnswered };
  }

  inspectThreadHistory(accountId: string, threadKey: string): ThreadHistory {
    const account = this.getAccount(accountId);
    const rows = this.db
      .query(
        `SELECT * FROM messages WHERE account_id = ? AND thread_key = ? ORDER BY sent_at ASC, uid ASC`
      )
      .all(accountId, threadKey) as Array<Record<string, unknown>>;

    const msgs = rows.map((r) => this.mapMessage(r));
    const participants = new Set<string>();
    const nonSelfSenders = new Set<string>();
    let hasUserReply = false;

    for (const m of msgs) {
      participants.add(m.sender_address);
      for (const to of m.to_addresses) participants.add(to);
      const { isSelf, isAnswered } = this.isMessageFromSelfOrReply(m, account);
      if (isSelf || isAnswered) {
        hasUserReply = true;
      }
      if (!isSelf) {
        nonSelfSenders.add(m.sender_address);
      }
    }

    const hasMultiHumanExchange =
      hasUserReply || (msgs.length > 1 && nonSelfSenders.size > 1);

    return {
      thread_key: threadKey,
      message_count: msgs.length,
      has_user_reply: hasUserReply,
      has_multi_human_exchange: hasMultiHumanExchange,
      participants: Array.from(participants),
      chain: msgs.map((m) => {
        const { isSelf } = this.isMessageFromSelfOrReply(m, account);
        return {
          uid: m.uid,
          folder: m.folder,
          sent_at: m.sent_at,
          from: m.sender_address,
          to: m.to_addresses,
          subject: m.subject,
          is_from_self: isSelf,
          triage_status: m.triage_status,
        };
      }),
    };
  }

  getThreadReplyMap(
    accountId: string,
    threadKeys: string[]
  ): Map<
    string,
    { hasUserReply: boolean; hasMultiHumanExchange: boolean; count: number }
  > {
    const map = new Map<
      string,
      { hasUserReply: boolean; hasMultiHumanExchange: boolean; count: number }
    >();
    if (threadKeys.length === 0) return map;
    const account = this.getAccount(accountId);
    const unique = Array.from(new Set(threadKeys));
    const placeholders = unique.map(() => "?").join(", ");
    const rows = this.db
      .query(
        `SELECT * FROM messages WHERE account_id = ? AND thread_key IN (${placeholders})`
      )
      .all(accountId, ...unique) as Array<Record<string, unknown>>;

    const grouped = new Map<string, MessageRecord[]>();
    for (const r of rows) {
      const m = this.mapMessage(r);
      const list = grouped.get(m.thread_key) ?? [];
      list.push(m);
      grouped.set(m.thread_key, list);
    }

    for (const [tk, msgs] of grouped.entries()) {
      let hasUserReply = false;
      const nonSelfSenders = new Set<string>();
      for (const m of msgs) {
        const { isSelf, isAnswered } = this.isMessageFromSelfOrReply(
          m,
          account
        );
        if (isSelf || isAnswered) hasUserReply = true;
        if (!isSelf) nonSelfSenders.add(m.sender_address);
      }
      map.set(tk, {
        hasUserReply,
        hasMultiHumanExchange:
          hasUserReply || (msgs.length > 1 && nonSelfSenders.size > 1),
        count: msgs.length,
      });
    }
    return map;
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
      `SELECT bi.batch_id, b.action_type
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
        ) as Array<{ batch_id: string; action_type: ActionType }>;

        let restoredToBatch = false;
        for (const pm of pendingMatches) {
          const reasons = collectProtectionReasons({
            msg,
            thread,
            isWhitelisted: false,
            actionType: pm.action_type,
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

  // ---------- Action Batches (Staging, Claims, Per-Chunk Execution, Undo) ----------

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
    items: Array<{
      uid: number;
      folder?: string;
      confidence?: number | null;
      tier?: DecisionTier;
      category?: string;
      reason: string;
    }>;
  }): {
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

    const account = this.getAccount(input.account_id);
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

    // Require complete Sent-folder synchronization before staging destructive Trash (F03a)
    if (input.action_type === "trash" && input.require_sent_sync) {
      const sentStatus = this.getSentSyncStatus(input.account_id);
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
    const activeRows = this.db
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
        this.db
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

      const msg = this.getMessage(input.account_id, folder, item.uid);
      if (!msg) {
        skippedMissing++;
        continue;
      }
      candidates.push({ item, msg });
    }

    const replyMap = this.getThreadReplyMap(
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
      // User-kept check (F20b)
      if (
        msg.triage_status === "kept" ||
        (msg.gm_msgid && keptGmIds.has(msg.gm_msgid))
      ) {
        skippedKept++;
        continue;
      }

      // Duplicate active staging check (F20b)
      const uidKey = `${msg.folder}:${msg.uidvalidity}:${msg.uid}`;
      if (
        activeByUid.has(uidKey) ||
        (msg.gm_msgid && activeByGmId.has(msg.gm_msgid))
      ) {
        skippedAlreadyStaged++;
        continue;
      }

      const isWl = this.isSenderWhitelisted(input.account_id, msg.sender_address);
      const threadInfo = replyMap.get(msg.thread_key);
      const cachedBody = this.getEphemeralBody(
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

      // Provenance invariant (F16, R2-19, R3-01, P1-B2): Tier 1 status & score ONLY come from
      // daemon-recorded Decisions evaluations with bucket='high_certainty', score >= 0.7, AND explicit
      // matching intended_action. Unscored items stay honestly 'unscored' (confidence: null) rather than
      // inheriting a synthetic percentage or a score recorded for a different action.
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
        if (msg.decision_reason && !effectiveReason.includes(msg.decision_reason)) {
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

    const tx = this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO action_batches (
            id, account_id, title, action_type, source_label, target_label, summary_reason, status, created_by, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
        )
        .run(
          batchId,
          input.account_id,
          input.title,
          input.action_type,
          normalizedSourceLabel,
          input.target_label ? input.target_label.trim() : null,
          input.summary_reason,
          input.created_by ?? "agent",
          createdAt
        );

      const insItem = this.db.query(
        `INSERT OR REPLACE INTO action_batch_items (
          batch_id, account_id, folder, uid, uidvalidity, confidence, tier, category, reason,
          excluded, execution_state, original_folder, message_id, gm_msgid
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?, ?)`
      );
      // IMPORTANT (F16): Never overwrite messages.decision_score / decision_tier / decision_bucket here!
      const updMsg = this.db.query(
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
      batch: this.getActionBatchDetail(batchId)!,
      staged_count: stagedCount,
      skipped_whitelisted_count: skippedWhitelisted,
      skipped_replied_trash_count: skippedRepliedTrash,
      skipped_protected_count: skippedProtected,
      skipped_kept_count: skippedKept,
      skipped_already_staged_count: skippedAlreadyStaged,
      skipped_missing_count: skippedMissing,
    };
  }

  stageLabelRename(input: {
    account_id: string;
    source_label: string;
    target_label: string;
    title?: string;
    summary_reason?: string;
    created_by?: "user" | "agent";
  }): ActionBatchDetail {
    const account = this.getAccount(input.account_id);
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

    // Prevent duplicate pending/executing rename for the same source or target label
    const existing = this.db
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

    this.db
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

    return this.getActionBatchDetail(batchId)!;
  }

  renameCachedFolderState(
    accountId: string,
    oldFolder: string,
    newFolder: string
  ): void {
    const escapeLike = (s: string) =>
      s.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
    const invalidateOne = (folderPath: string, skipPendingReason: string) => {
      const descLike = `${escapeLike(folderPath)}/%`;
      this.db
        .query(
          `DELETE FROM folder_state
           WHERE account_id = ?
             AND (LOWER(folder) = LOWER(?) OR LOWER(folder) LIKE LOWER(?) ESCAPE '\\')`
        )
        .run(accountId, folderPath, descLike);
      this.db
        .query(
          `DELETE FROM messages
           WHERE account_id = ?
             AND (LOWER(folder) = LOWER(?) OR LOWER(folder) LIKE LOWER(?) ESCAPE '\\')`
        )
        .run(accountId, folderPath, descLike);
      this.db
        .query(
          `DELETE FROM ephemeral_bodies
           WHERE account_id = ?
             AND (LOWER(folder) = LOWER(?) OR LOWER(folder) LIKE LOWER(?) ESCAPE '\\')`
        )
        .run(accountId, folderPath, descLike);
      this.db
        .query(
          `UPDATE action_batch_items
           SET execution_state = 'skipped',
               last_error = ?
           WHERE account_id = ?
             AND execution_state = 'pending'
             AND (LOWER(folder) = LOWER(?) OR LOWER(folder) LIKE LOWER(?) ESCAPE '\\')`
        )
        .run(skipPendingReason, accountId, folderPath, descLike);
    };

    const tx = this.db.transaction(() => {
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
   * Lightweight batch list returning metadata, counts, and approval_revision WITHOUT
   * loading per-item rows or cached HTML bodies (scales smoothly to 20,000+ staged messages).
   */
  listActionBatchSummaries(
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

    const batchRows = this.db
      .query(
        `SELECT
          b.*,
          COUNT(bi.uid) AS total_count,
          COALESCE(SUM(CASE WHEN bi.excluded = 0 THEN 1 ELSE 0 END), 0) AS active_count,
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

    // Pre-fetch per-account Sent sync status and folder UIDVALIDITY maps once
    const sentStatusByAccount = new Map<
      string,
      ReturnType<TriageRepository["getSentSyncStatus"]>
    >();
    const folderUvByAccount = new Map<string, Map<string, number>>();
    for (const r of batchRows) {
      const aid = String(r["account_id"]);
      if (!sentStatusByAccount.has(aid)) {
        sentStatusByAccount.set(aid, this.getSentSyncStatus(aid));
        folderUvByAccount.set(
          aid,
          new Map(
            this.listFolderStates(aid).map((fs) => [fs.folder, fs.uidvalidity])
          )
        );
      }
    }

    const batchIds = batchRows.map((r) => String(r["id"]));
    const idPlaceholders = batchIds.map(() => "?").join(", ");

    // Top sender + distinct sender count per batch in a single grouped query
    const senderRows = this.db
      .query(
        `SELECT bi.batch_id, COALESCE(m.sender_address, 'unknown') AS sender_address, COUNT(*) AS cnt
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
    }>;
    const sendersByBatch = new Map<
      string,
      Array<{ sender_address: string; cnt: number }>
    >();
    for (const sr of senderRows) {
      const list = sendersByBatch.get(sr.batch_id) ?? [];
      list.push({ sender_address: sr.sender_address, cnt: sr.cnt });
      sendersByBatch.set(sr.batch_id, list);
    }

    // Check UIDVALIDITY per batch & compute approval_revision for pending batches cleanly
    const uvMismatchRows = this.db
      .query(
        `SELECT DISTINCT bi.batch_id, bi.account_id, bi.folder, bi.uidvalidity
         FROM action_batch_items bi
         WHERE bi.batch_id IN (${idPlaceholders})`
      )
      .all(...batchIds) as Array<{
      batch_id: string;
      account_id: string;
      folder: string;
      uidvalidity: number;
    }>;
    const uvFailedBatches = new Set<string>();
    for (const ur of uvMismatchRows) {
      const liveUv = folderUvByAccount.get(ur.account_id)?.get(ur.folder);
      if (liveUv !== undefined && liveUv !== ur.uidvalidity) {
        uvFailedBatches.add(ur.batch_id);
      }
    }

    // Active fingerprint rows ONLY for pending/executing batches (so historical executed batches do zero work)
    const pendingIds = batchRows
      .filter((r) => {
        const st = String(r["status"]);
        return st === "pending" || st === "executing";
      })
      .map((r) => String(r["id"]));
    const activeItemsByBatch = new Map<string, string[]>();
    if (pendingIds.length > 0) {
      const pHolders = pendingIds.map(() => "?").join(", ");
      const fpRows = this.db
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
      const approvalRevision = createHash("sha256")
        .update(
          JSON.stringify({
            id,
            action_type: actionType,
            source_label: sourceLabel,
            target_label: targetLabel,
            active: activeFp,
          })
        )
        .digest("hex")
        .slice(0, 24);

      const sentStatus = sentStatusByAccount.get(aid)!;

      return {
        id,
        account_id: aid,
        title: String(bRow["title"]),
        action_type: actionType,
        source_label: sourceLabel,
        target_label: targetLabel,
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
        approval_revision: approvalRevision,
        uidvalidity_verified: !uvFailedBatches.has(id),
        sent_sync_verified: sentStatus.verified,
        sent_synced_at: sentStatus.syncedAt,
      };
    });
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
    const includeBodies = opts?.includeBodies ?? true;
    const bRow = this.db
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
      summary_reason: String(bRow["summary_reason"]),
      status: String(bRow["status"]) as BatchStatus,
      created_by: String(bRow["created_by"]) as "user" | "agent",
      created_at: String(bRow["created_at"]),
      executed_at: (bRow["executed_at"] as string | null) ?? null,
      undone_at: (bRow["undone_at"] as string | null) ?? null,
    };

    // UIDVALIDITY-guarded joins (F14) so reused UIDs never attach mismatched headers or bodies.
    // When includeBodies=false, return only has_cached_body boolean + expires_at without transferring HTML!
    const bodySelect = includeBodies
      ? `eb.plain_snippet AS eb_plain_snippet,
          eb.sanitized_html AS eb_sanitized_html,
          eb.blocked_image_count AS eb_blocked_image_count,
          eb.expires_at AS eb_expires_at`
      : `CASE WHEN eb.uid IS NOT NULL THEN 1 ELSE 0 END AS eb_has_cached,
          eb.expires_at AS eb_expires_at`;

    const itemRows = this.db
      .query(
        `SELECT
          bi.*,
          m.subject AS m_subject,
          m.sender_address AS m_sender_address,
          m.sender_domain AS m_sender_domain,
          m.sent_at AS m_sent_at,
          m.size_bytes AS m_size_bytes,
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
    const replyMap = this.getThreadReplyMap(batch.account_id, threadKeys);

    const folderStates = new Map(
      this.listFolderStates(batch.account_id).map((fs) => [fs.folder, fs])
    );
    const sentStatus = this.getSentSyncStatus(batch.account_id);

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
      else activeCount++;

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
    const approvalRevision = createHash("sha256")
      .update(
        JSON.stringify({
          id: batch.id,
          action_type: batch.action_type,
          source_label: batch.source_label,
          target_label: batch.target_label,
          active: activeFingerprint,
        })
      )
      .digest("hex")
      .slice(0, 24);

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
      approval_revision: approvalRevision,
      uidvalidity_verified: uidvalidityVerified,
      sent_sync_verified: sentStatus.verified,
      sent_synced_at: sentStatus.syncedAt,
      items,
    };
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
    if (itemResults.length === 0) return;
    const ts = nowIso();
    const updItem = this.db.query(
      `UPDATE action_batch_items
       SET execution_state = ?,
           result_uid = COALESCE(?, result_uid),
           result_uidvalidity = COALESCE(?, result_uidvalidity),
           dest_folder = COALESCE(?, dest_folder),
           had_target_label_before = COALESCE(?, had_target_label_before),
           last_error = ?
       WHERE batch_id = ? AND folder = ? AND uid = ?`
    );
    const updMsg = this.db.query(
      `UPDATE messages
       SET triage_status = 'executed', updated_at = ?
       WHERE account_id = (SELECT account_id FROM action_batches WHERE id = ?)
         AND folder = ? AND uid = ?`
    );
    const resetFailedMsg = this.db.query(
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

    const tx = this.db.transaction(() => {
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

  private resetStrandedFailedStagedMessages(ts: string, batchId?: string): number {
    if (batchId) {
      const res = this.db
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

    const res = this.db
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

  finalizeBatchExecution(batchId: string): void {
    const ts = nowIso();
    const tx = this.db.transaction(() => {
      // Mark any unattempted non-excluded pending items as failed so they are not stranded in an executed batch (R2-12c)
      this.db
        .query(
          `UPDATE action_batch_items
           SET execution_state = 'failed',
               last_error = COALESCE(last_error, 'Not attempted after earlier chunk failure or interruption')
           WHERE batch_id = ? AND excluded = 0 AND execution_state = 'pending'`
        )
        .run(batchId);
      this.db
        .query(
          "UPDATE action_batches SET status = 'executed', executed_at = COALESCE(executed_at, ?) WHERE id = ?"
        )
        .run(ts, batchId);
      this.resetStrandedFailedStagedMessages(ts, batchId);
    });
    tx();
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
    if (results.length === 0) return;
    const stmtRestored = this.db.query(
      `UPDATE action_batch_items
       SET execution_state = 'undone', last_error = NULL
       WHERE batch_id = ? AND folder = ? AND uid = ?`
    );
    // R3-05b: Preserve 'uncertain' on failed Undo so uncertain reconciliation & duplicate staging guard stay intact!
    const stmtFailed = this.db.query(
      `UPDATE action_batch_items
       SET execution_state = CASE WHEN execution_state = 'uncertain' THEN 'uncertain' ELSE 'executed' END,
           last_error = ?
       WHERE batch_id = ? AND folder = ? AND uid = ?`
    );
    const tx = this.db.transaction(() => {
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

  finalizeBatchUndo(batchId: string): {
    fullyUndone: boolean;
    remainingExecuted: number;
  } {
    const row = this.db
      .query(
        `SELECT COUNT(*) AS cnt FROM action_batch_items
         WHERE batch_id = ? AND execution_state IN ('executed', 'in_flight', 'uncertain')`
      )
      .get(batchId) as { cnt: number };
    const remaining = row.cnt;
    if (remaining === 0) {
      this.db
        .query(
          "UPDATE action_batches SET status = 'undone', undone_at = ? WHERE id = ?"
        )
        .run(nowIso(), batchId);
      return { fullyUndone: true, remainingExecuted: 0 };
    }
    // Keep batch in 'executed' so Undo stays retryable for remaining items! (F06)
    this.db
      .query("UPDATE action_batches SET status = 'executed' WHERE id = ?")
      .run(batchId);
    return { fullyUndone: false, remainingExecuted: remaining };
  }

  /**
   * Startup crash recovery: never blindly reset uncertain in-flight batches back to pending.
   */
  reconcileInterruptedBatchesOnStartup(): number {
    let reconciled = 0;
    const stuck = this.db
      .query(
        "SELECT id, status, action_type FROM action_batches WHERE status IN ('executing', 'undoing')"
      )
      .all() as Array<{ id: string; status: BatchStatus; action_type: ActionType }>;

    const tx = this.db.transaction(() => {
      for (const b of stuck) {
        reconciled++;
        if (b.action_type === "rename_label") {
          // Folder-level rename has 0 item rows; never falsely mark undone on crash during undo,
          // and return interrupted execution to pending (re-execution verifies source exists before RENAME).
          this.db
            .query("UPDATE action_batches SET status = ? WHERE id = ?")
            .run(b.status === "undoing" ? "executed" : "pending", b.id);
          continue;
        }
        if (b.status === "undoing") {
          // Any items already persisted as 'undone' stay 'undone'; remaining stay retryable
          this.finalizeBatchUndo(b.id);
          continue;
        }
        // Executing batch interrupted: mark any in_flight items as uncertain
        this.db
          .query(
            `UPDATE action_batch_items
             SET execution_state = 'uncertain',
                 last_error = 'Interrupted during execution before confirmation; verify mailbox state'
             WHERE batch_id = ? AND execution_state = 'in_flight'`
          )
          .run(b.id);

        const touched = this.db
          .query(
            `SELECT COUNT(*) AS cnt FROM action_batch_items
             WHERE batch_id = ? AND execution_state IN ('executed', 'uncertain', 'failed')`
          )
          .get(b.id) as { cnt: number };

        if (touched.cnt > 0) {
          this.db
            .query(
              `UPDATE action_batch_items
               SET execution_state = 'failed',
                   last_error = COALESCE(last_error, 'Not attempted before daemon shutdown/crash')
               WHERE batch_id = ? AND excluded = 0 AND execution_state = 'pending'`
            )
            .run(b.id);
          this.db
            .query(
              "UPDATE action_batches SET status = 'executed', executed_at = COALESCE(executed_at, ?) WHERE id = ?"
            )
            .run(nowIso(), b.id);
        } else {
          // Zero items were ever sent; safe to return to pending
          this.db
            .query("UPDATE action_batches SET status = 'pending' WHERE id = ?")
            .run(b.id);
        }
      }
      // Heal any messages still marked 'staged' after a cleanly failed execution
      // (while leaving 'uncertain', 'in_flight', 'kept', 'whitelisted', and active batches untouched).
      this.resetStrandedFailedStagedMessages(nowIso());
    });
    tx();
    return reconciled;
  }

  toggleBatchItemExcluded(
    batchId: string,
    folder: string,
    uid: number,
    excluded: boolean
  ): { ok: boolean; error?: string; conflict?: boolean } {
    const batch = this.getActionBatchDetail(batchId);
    if (!batch) return { ok: false, error: "Batch not found." };
    if (batch.status !== "pending") {
      return {
        ok: false,
        conflict: true,
        error: `Cannot modify items while batch status is '${batch.status}'.`,
      };
    }

    const item = batch.items.find(
      (it) => it.folder === folder && it.uid === uid
    );
    if (!item || item.execution_state !== "pending") {
      return {
        ok: false,
        error: "Batch item not found or no longer pending.",
      };
    }

    // Block Restore on whitelisted senders or protected trash items (F03b)
    if (!excluded) {
      const msg = this.getMessage(batch.account_id, folder, uid);
      if (msg) {
        const isWl = this.isSenderWhitelisted(
          batch.account_id,
          msg.sender_address
        );
        const thread = this.inspectThreadHistory(
          batch.account_id,
          msg.thread_key
        );
        const reasons = collectProtectionReasons({
          msg,
          thread,
          isWhitelisted: isWl,
          actionType: batch.action_type,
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

    const tx = this.db.transaction(() => {
      const res = this.db
        .query(
          `UPDATE action_batch_items SET excluded = ?
           WHERE batch_id = ? AND folder = ? AND uid = ? AND execution_state = 'pending'
             AND batch_id IN (SELECT id FROM action_batches WHERE status = 'pending')`
        )
        .run(excluded ? 1 : 0, batchId, folder, uid);

      if (res.changes > 0) {
        // Persist user's Keep choice on messages table (F20b)
        this.db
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

  restoreAllExcludedInBatch(batchId: string): {
    ok: boolean;
    restored_count: number;
    blocked_count: number;
    error?: string;
    conflict?: boolean;
  } {
    const batch = this.getActionBatchDetail(batchId);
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

    const updItem = this.db.query(
      `UPDATE action_batch_items SET excluded = 0
       WHERE batch_id = ? AND folder = ? AND uid = ? AND execution_state = 'pending'
         AND batch_id IN (SELECT id FROM action_batches WHERE status = 'pending')`
    );
    const updMsg = this.db.query(
      `UPDATE messages SET triage_status = 'staged', updated_at = ?
       WHERE account_id = ? AND folder = ? AND uid = ? AND uidvalidity = ?`
    );

    let restored = 0;
    let blocked = 0;
    const ts = nowIso();
    const tx = this.db.transaction(() => {
      for (const item of excludedItems) {
        const msg = this.getMessage(batch.account_id, item.folder, item.uid);
        if (msg) {
          const isWl = this.isSenderWhitelisted(
            batch.account_id,
            msg.sender_address
          );
          const thread = this.inspectThreadHistory(
            batch.account_id,
            msg.thread_key
          );
          const reasons = collectProtectionReasons({
            msg,
            thread,
            isWhitelisted: isWl,
            actionType: batch.action_type,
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

  markBatchDismissed(batchId: string): boolean {
    const batch = this.getActionBatchDetail(batchId);
    if (!batch || batch.status !== "pending") return false;
    const ts = nowIso();
    const tx = this.db.transaction(() => {
      const res = this.db
        .query(
          "UPDATE action_batches SET status = 'dismissed' WHERE id = ? AND status = 'pending'"
        )
        .run(batchId);
      if (res.changes !== 1) return false;
      // Reset messages that were 'staged' for this batch back to 'scored' or 'unprocessed'
      // (preserving 'kept' and 'whitelisted' choices!)
      this.db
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
             )`
        )
        .run(ts, batch.account_id, batchId);
      return true;
    });
    return tx();
  }

  /**
   * Backward-compatible helper (used by legacy callers if any).
   */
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

function safeParseArray(json: string): string[] {
  try {
    const val = JSON.parse(json);
    return Array.isArray(val) ? val.map(String) : [];
  } catch {
    return [];
  }
}
