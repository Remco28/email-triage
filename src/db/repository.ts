import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type {
  AccountRecord,
  ActionBatchDetail,
  ActionBatchItemRecord,
  ActionBatchItemView,
  ActionBatchRecord,
  ActionType,
  AuthType,
  BatchStatus,
  DecisionTier,
  DeleteMode,
  EphemeralBodyRecord,
  FolderStateRecord,
  McpActivityRecord,
  MessageRecord,
  ProviderKind,
  SenderCluster,
  SenderRuleRecord,
  SenderRuleType,
  SyncMetricsRecord,
  ThreadHistory,
  TriageStatus,
} from "../shared/types.ts";

function nowIso(): string {
  return new Date().toISOString();
}

export function todayDateKey(date = new Date()): string {
  return date.toISOString().slice(0, 10);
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
    delete_mode?: DeleteMode;
  }): AccountRecord {
    const id = input.id ?? randomUUID();
    const createdAt = nowIso();
    this.db
      .query(
        `INSERT INTO accounts (
          id, label, imap_host, imap_port, use_tls, username, auth_type, secret_ref,
          provider_kind, trash_folder, sent_folder, archive_folder, delete_mode, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        input.delete_mode ?? "trash",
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
      delete_mode: DeleteMode;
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
          delete_mode = ?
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
        patch.delete_mode ?? existing.delete_mode,
        id
      );
    return this.getAccount(id);
  }

  deleteAccount(id: string): boolean {
    const res = this.db.query("DELETE FROM accounts WHERE id = ?").run(id);
    return res.changes > 0;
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
      delete_mode: String(r["delete_mode"]) as DeleteMode,
      last_connected_at: (r["last_connected_at"] as string | null) ?? null,
      created_at: String(r["created_at"]),
    };
  }

  // ---------- Folder State (UIDVALIDITY) ----------

  upsertFolderState(input: {
    account_id: string;
    folder: string;
    uidvalidity: number;
    uidnext?: number | null;
    total_messages?: number;
    unseen_messages?: number;
    last_uid_synced?: number;
  }): { uidvalidityChanged: boolean; state: FolderStateRecord } {
    const existing = this.getFolderState(input.account_id, input.folder);
    const uidvalidityChanged =
      existing !== null && existing.uidvalidity !== input.uidvalidity;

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
          "UPDATE action_batch_items SET execution_state = 'skipped' WHERE account_id = ? AND folder = ? AND execution_state = 'pending'"
        )
        .run(input.account_id, input.folder);
    }

    const updatedAt = nowIso();
    const lastUid = uidvalidityChanged
      ? (input.last_uid_synced ?? 0)
      : Math.max(existing?.last_uid_synced ?? 0, input.last_uid_synced ?? 0);

    this.db
      .query(
        `INSERT INTO folder_state (
          account_id, folder, uidvalidity, uidnext, total_messages, unseen_messages, last_uid_synced, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, folder) DO UPDATE SET
          uidvalidity = excluded.uidvalidity,
          uidnext = COALESCE(excluded.uidnext, folder_state.uidnext),
          total_messages = excluded.total_messages,
          unseen_messages = excluded.unseen_messages,
          last_uid_synced = ?,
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
        updatedAt,
        lastUid
      );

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
    return {
      account_id: String(row["account_id"]),
      folder: String(row["folder"]),
      uidvalidity: Number(row["uidvalidity"]),
      uidnext: row["uidnext"] !== null ? Number(row["uidnext"]) : null,
      total_messages: Number(row["total_messages"]),
      unseen_messages: Number(row["unseen_messages"]),
      last_uid_synced: Number(row["last_uid_synced"]),
      updated_at: String(row["updated_at"]),
    };
  }

  listFolderStates(accountId: string): FolderStateRecord[] {
    const rows = this.db
      .query("SELECT * FROM folder_state WHERE account_id = ? ORDER BY folder ASC")
      .all(accountId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      account_id: String(row["account_id"]),
      folder: String(row["folder"]),
      uidvalidity: Number(row["uidvalidity"]),
      uidnext: row["uidnext"] !== null ? Number(row["uidnext"]) : null,
      total_messages: Number(row["total_messages"]),
      unseen_messages: Number(row["unseen_messages"]),
      last_uid_synced: Number(row["last_uid_synced"]),
      updated_at: String(row["updated_at"]),
    }));
  }

  // ---------- Messages & Thread Reconstruction ----------

  upsertMessages(messages: Array<Omit<MessageRecord, "updated_at">>): number {
    if (messages.length === 0) return 0;
    const stmt = this.db.query(`
      INSERT INTO messages (
        account_id, folder, uid, uidvalidity, gm_thrid, gm_msgid, gm_labels_json,
        thread_key, message_id, in_reply_to, references_json, is_from_self,
        sender_address, sender_domain, to_addresses_json, cc_addresses_json,
        subject, sent_at, size_bytes, flags_json, has_list_unsubscribe,
        triage_status, decision_score, decision_tier, decision_reason, staged_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(account_id, folder, uid) DO UPDATE SET
        uidvalidity = excluded.uidvalidity,
        gm_thrid = COALESCE(excluded.gm_thrid, messages.gm_thrid),
        gm_msgid = COALESCE(excluded.gm_msgid, messages.gm_msgid),
        gm_labels_json = excluded.gm_labels_json,
        thread_key = excluded.thread_key,
        message_id = COALESCE(excluded.message_id, messages.message_id),
        in_reply_to = COALESCE(excluded.in_reply_to, messages.in_reply_to),
        references_json = excluded.references_json,
        is_from_self = excluded.is_from_self,
        flags_json = excluded.flags_json,
        has_list_unsubscribe = excluded.has_list_unsubscribe,
        updated_at = excluded.updated_at
    `);

    const ts = nowIso();
    const tx = this.db.transaction(
      (rows: Array<Omit<MessageRecord, "updated_at">>) => {
        for (const m of rows) {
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
            m.decision_reason,
            m.staged_at,
            ts
          );
        }
      }
    );
    tx(messages);
    this.reconcileRfcThreads(messages[0]!.account_id);
    return messages.length;
  }

  /**
   * Unifies thread_key across Inbox and Sent messages linked via In-Reply-To / References
   * when Gmail's native X-GM-THRID is not present.
   */
  reconcileRfcThreads(accountId: string): void {
    const rows = this.db
      .query(
        `SELECT folder, uid, gm_thrid, thread_key, message_id, in_reply_to, references_json
         FROM messages WHERE account_id = ?`
      )
      .all(accountId) as Array<{
      folder: string;
      uid: number;
      gm_thrid: string | null;
      thread_key: string;
      message_id: string | null;
      in_reply_to: string | null;
      references_json: string;
    }>;

    // Map any Message-ID to a canonical thread_key
    const msgIdToThread = new Map<string, string>();
    for (const r of rows) {
      if (r.message_id) {
        msgIdToThread.set(r.message_id, r.thread_key);
      }
    }

    const updates: Array<{ folder: string; uid: number; thread_key: string }> =
      [];
    for (const r of rows) {
      if (r.gm_thrid) continue; // Gmail X-GM-THRID is already authoritative
      const refs = safeParseArray(r.references_json);
      const candidates = [...refs, ...(r.in_reply_to ? [r.in_reply_to] : [])];
      let targetKey: string | null = null;
      for (const cid of candidates) {
        const found = msgIdToThread.get(cid);
        if (found) {
          targetKey = found;
          break;
        }
      }
      if (targetKey && targetKey !== r.thread_key) {
        updates.push({ folder: r.folder, uid: r.uid, thread_key: targetKey });
        if (r.message_id) msgIdToThread.set(r.message_id, targetKey);
      }
    }

    if (updates.length > 0) {
      const upd = this.db.query(
        "UPDATE messages SET thread_key = ? WHERE account_id = ? AND folder = ? AND uid = ?"
      );
      const tx = this.db.transaction((u: typeof updates) => {
        for (const item of u) {
          upd.run(item.thread_key, accountId, item.folder, item.uid);
        }
      });
      tx(updates);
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

  updateMessageScore(input: {
    account_id: string;
    folder: string;
    uid: number;
    score: number;
    tier: DecisionTier;
    reason: string;
    status?: TriageStatus;
  }): void {
    this.db
      .query(
        `UPDATE messages SET
          decision_score = ?,
          decision_tier = ?,
          decision_reason = ?,
          triage_status = COALESCE(?, triage_status),
          updated_at = ?
         WHERE account_id = ? AND folder = ? AND uid = ?`
      )
      .run(
        input.score,
        input.tier,
        input.reason,
        input.status ?? "scored",
        nowIso(),
        input.account_id,
        input.folder,
        input.uid
      );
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
        r["decision_score"] !== null ? Number(r["decision_score"]) : null,
      decision_tier:
        (r["decision_tier"] as DecisionTier | null) ?? null,
      decision_reason: (r["decision_reason"] as string | null) ?? null,
      staged_at: (r["staged_at"] as string | null) ?? null,
      updated_at: String(r["updated_at"]),
    };
  }

  // ---------- Thread History & Protection Analysis ----------

  inspectThreadHistory(accountId: string, threadKey: string): ThreadHistory {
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
      if (m.is_from_self) {
        hasUserReply = true;
      } else {
        nonSelfSenders.add(m.sender_address);
      }
      // Also detect Sent folder messages as user replies
      if (m.folder.toLowerCase().includes("sent")) {
        hasUserReply = true;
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
      chain: msgs.map((m) => ({
        uid: m.uid,
        folder: m.folder,
        sent_at: m.sent_at,
        from: m.sender_address,
        to: m.to_addresses,
        subject: m.subject,
        is_from_self: m.is_from_self || m.folder.toLowerCase().includes("sent"),
        triage_status: m.triage_status,
      })),
    };
  }

  getThreadReplyMap(accountId: string, threadKeys: string[]): Map<string, { hasUserReply: boolean; count: number }> {
    const map = new Map<string, { hasUserReply: boolean; count: number }>();
    if (threadKeys.length === 0) return map;
    const unique = Array.from(new Set(threadKeys));
    const placeholders = unique.map(() => "?").join(", ");
    const rows = this.db
      .query(
        `SELECT thread_key,
                COUNT(*) AS cnt,
                MAX(CASE WHEN is_from_self = 1 OR LOWER(folder) LIKE '%sent%' THEN 1 ELSE 0 END) AS has_reply
         FROM messages
         WHERE account_id = ? AND thread_key IN (${placeholders})
         GROUP BY thread_key`
      )
      .all(accountId, ...unique) as Array<{
      thread_key: string;
      cnt: number;
      has_reply: number;
    }>;

    for (const r of rows) {
      map.set(r.thread_key, {
        hasUserReply: r.has_reply === 1,
        count: r.cnt,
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

  // ---------- Ephemeral Bodies ----------

  upsertEphemeralBody(input: {
    account_id: string;
    folder: string;
    uid: number;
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

    this.db
      .query(
        `INSERT INTO ephemeral_bodies (
          account_id, folder, uid, plain_snippet, sanitized_html, blocked_image_count, fetched_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, folder, uid) DO UPDATE SET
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
    uid: number
  ): EphemeralBodyRecord | null {
    const row = this.db
      .query(
        `SELECT * FROM ephemeral_bodies
         WHERE account_id = ? AND folder = ? AND uid = ? AND expires_at > ?`
      )
      .get(accountId, folder, uid, nowIso()) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      account_id: String(row["account_id"]),
      folder: String(row["folder"]),
      uid: Number(row["uid"]),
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

  addSenderRule(input: {
    account_id?: string | null;
    pattern: string;
    rule_type: SenderRuleType;
    note?: string;
    created_by?: "user" | "agent";
  }): SenderRuleRecord {
    const pat = input.pattern.trim().toLowerCase();
    const acctId = input.account_id ?? null;
    const createdAt = nowIso();
    this.db
      .query(
        `INSERT INTO sender_rules (account_id, pattern, rule_type, note, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET note = excluded.note`
      )
      .run(
        acctId,
        pat,
        input.rule_type,
        input.note ?? "",
        input.created_by ?? "user",
        createdAt
      );

    // If whitelisting, also mark matching staged items excluded & messages whitelisted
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

  removeSenderRule(id: number): boolean {
    return (
      this.db.query("DELETE FROM sender_rules WHERE id = ?").run(id).changes > 0
    );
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
      "UPDATE messages SET triage_status = 'whitelisted', updated_at = ? WHERE account_id = ? AND folder = ? AND uid = ?"
    );
    const updItem = this.db.query(
      "UPDATE action_batch_items SET excluded = 1 WHERE account_id = ? AND folder = ? AND uid = ? AND execution_state = 'pending'"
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

  // ---------- Action Batches (Staging, Review, Execution, Undo) ----------

  stageActionBatch(input: {
    account_id: string;
    title: string;
    action_type: ActionType;
    target_label?: string | null;
    summary_reason: string;
    folder?: string;
    created_by?: "user" | "agent";
    items: Array<{
      uid: number;
      folder?: string;
      confidence: number;
      tier?: DecisionTier;
      category?: string;
      reason: string;
    }>;
  }): {
    batch: ActionBatchDetail;
    staged_count: number;
    skipped_whitelisted_count: number;
    skipped_replied_trash_count: number;
    skipped_missing_count: number;
  } {
    const batchId = randomUUID();
    const createdAt = nowIso();
    const defaultFolder = input.folder ?? "INBOX";

    let stagedCount = 0;
    let skippedWhitelisted = 0;
    let skippedRepliedTrash = 0;
    let skippedMissing = 0;

    const toInsert: Array<{
      msg: MessageRecord;
      confidence: number;
      tier: DecisionTier;
      category: string;
      reason: string;
    }> = [];

    const fetchedMsgs: MessageRecord[] = [];
    for (const item of input.items) {
      const folder = item.folder ?? defaultFolder;
      const msg = this.getMessage(input.account_id, folder, item.uid);
      if (!msg) {
        skippedMissing++;
        continue;
      }
      fetchedMsgs.push(msg);
    }

    const replyMap = this.getThreadReplyMap(
      input.account_id,
      fetchedMsgs.map((m) => m.thread_key)
    );

    for (const item of input.items) {
      const folder = item.folder ?? defaultFolder;
      const msg = this.getMessage(input.account_id, folder, item.uid);
      if (!msg) continue;

      if (this.isSenderWhitelisted(input.account_id, msg.sender_address)) {
        skippedWhitelisted++;
        continue;
      }

      // Hard safety guardrail: never stage replied threads for destructive Trash
      const threadInfo = replyMap.get(msg.thread_key);
      if (input.action_type === "trash" && threadInfo?.hasUserReply) {
        skippedRepliedTrash++;
        continue;
      }

      toInsert.push({
        msg,
        confidence: Math.max(0, Math.min(1, item.confidence)),
        tier: item.tier ?? "tier1_decisions",
        category: item.category ?? "",
        reason: item.reason,
      });
    }

    const tx = this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO action_batches (
            id, account_id, title, action_type, target_label, summary_reason, status, created_by, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
        )
        .run(
          batchId,
          input.account_id,
          input.title,
          input.action_type,
          input.target_label ?? null,
          input.summary_reason,
          input.created_by ?? "agent",
          createdAt
        );

      const insItem = this.db.query(
        `INSERT OR REPLACE INTO action_batch_items (
          batch_id, account_id, folder, uid, uidvalidity, confidence, tier, category, reason,
          excluded, execution_state, original_folder, message_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?)`
      );
      const updMsg = this.db.query(
        `UPDATE messages SET
          triage_status = 'staged',
          decision_score = ?,
          decision_tier = ?,
          decision_reason = ?,
          staged_at = ?,
          updated_at = ?
         WHERE account_id = ? AND folder = ? AND uid = ?`
      );

      for (const row of toInsert) {
        insItem.run(
          batchId,
          input.account_id,
          row.msg.folder,
          row.msg.uid,
          row.msg.uidvalidity,
          row.confidence,
          row.tier,
          row.category,
          row.reason,
          row.msg.folder,
          row.msg.message_id
        );
        updMsg.run(
          row.confidence,
          row.tier,
          row.reason,
          createdAt,
          createdAt,
          input.account_id,
          row.msg.folder,
          row.msg.uid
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
      skipped_missing_count: skippedMissing,
    };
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

  getActionBatchDetail(batchId: string): ActionBatchDetail | null {
    const bRow = this.db
      .query("SELECT * FROM action_batches WHERE id = ?")
      .get(batchId) as Record<string, unknown> | null;
    if (!bRow) return null;

    const batch: ActionBatchRecord = {
      id: String(bRow["id"]),
      account_id: String(bRow["account_id"]),
      title: String(bRow["title"]),
      action_type: String(bRow["action_type"]) as ActionType,
      target_label: (bRow["target_label"] as string | null) ?? null,
      summary_reason: String(bRow["summary_reason"]),
      status: String(bRow["status"]) as BatchStatus,
      created_by: String(bRow["created_by"]) as "user" | "agent",
      created_at: String(bRow["created_at"]),
      executed_at: (bRow["executed_at"] as string | null) ?? null,
      undone_at: (bRow["undone_at"] as string | null) ?? null,
    };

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
          eb.plain_snippet AS eb_plain_snippet,
          eb.sanitized_html AS eb_sanitized_html,
          eb.blocked_image_count AS eb_blocked_image_count,
          eb.expires_at AS eb_expires_at
        FROM action_batch_items bi
        LEFT JOIN messages m
          ON m.account_id = bi.account_id AND m.folder = bi.folder AND m.uid = bi.uid
        LEFT JOIN ephemeral_bodies eb
          ON eb.account_id = bi.account_id AND eb.folder = bi.folder AND eb.uid = bi.uid AND eb.expires_at > ?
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

    let uidvalidityVerified = true;
    let activeCount = 0;
    let excludedCount = 0;
    let highCertainty = 0;
    let escalated = 0;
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
      const confidence = Number(r["confidence"]);
      const tier = String(r["tier"]) as DecisionTier;
      const threadKey = String(r["m_thread_key"] ?? "");
      const threadInfo = replyMap.get(threadKey);
      const hasUserReply = threadInfo?.hasUserReply ?? false;
      const senderAddr = String(r["m_sender_address"] ?? "unknown");

      if (excluded) excludedCount++;
      else activeCount++;

      if (confidence >= 0.9 && tier === "tier1_decisions") highCertainty++;
      else escalated++;

      if (hasUserReply) repliedCount++;
      senderCounts.set(senderAddr, (senderCounts.get(senderAddr) ?? 0) + 1);

      const hasCached = r["eb_plain_snippet"] !== null && r["eb_plain_snippet"] !== undefined;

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
        execution_state: String(
          r["execution_state"]
        ) as ActionBatchItemRecord["execution_state"],
        result_uid: r["result_uid"] !== null ? Number(r["result_uid"]) : null,
        original_folder: String(r["original_folder"]),
        message_id: (r["message_id"] as string | null) ?? null,
        subject: String(r["m_subject"] ?? "(Header unavailable)"),
        sender_address: senderAddr,
        sender_domain: String(r["m_sender_domain"] ?? ""),
        sent_at: String(r["m_sent_at"] ?? ""),
        size_bytes: Number(r["m_size_bytes"] ?? 0),
        thread_key: threadKey,
        has_user_reply: hasUserReply,
        thread_message_count: threadInfo?.count ?? 1,
        has_cached_body: hasCached,
        ...(hasCached
          ? {
              plain_snippet: String(r["eb_plain_snippet"]),
              sanitized_html: String(r["eb_sanitized_html"]),
              blocked_image_count: Number(r["eb_blocked_image_count"] ?? 0),
            }
          : {}),
      };
    });

    let primarySender = "multiple senders";
    if (senderCounts.size === 1) {
      primarySender = Array.from(senderCounts.keys())[0]!;
    } else if (senderCounts.size > 1) {
      const sorted = Array.from(senderCounts.entries()).sort(
        (a, b) => b[1] - a[1]
      );
      primarySender = `${sorted[0]![0]} (+${senderCounts.size - 1} more)`;
    }

    return {
      ...batch,
      total_count: items.length,
      active_count: activeCount,
      excluded_count: excludedCount,
      high_certainty_count: highCertainty,
      escalated_count: escalated,
      replied_thread_count: repliedCount,
      primary_sender: primarySender,
      uidvalidity_verified: uidvalidityVerified,
      items,
    };
  }

  toggleBatchItemExcluded(
    batchId: string,
    folder: string,
    uid: number,
    excluded: boolean
  ): boolean {
    const res = this.db
      .query(
        "UPDATE action_batch_items SET excluded = ? WHERE batch_id = ? AND folder = ? AND uid = ? AND execution_state = 'pending'"
      )
      .run(excluded ? 1 : 0, batchId, folder, uid);
    return res.changes > 0;
  }

  markBatchDismissed(batchId: string): boolean {
    const res = this.db
      .query(
        "UPDATE action_batches SET status = 'dismissed' WHERE id = ? AND status = 'pending'"
      )
      .run(batchId);
    return res.changes > 0;
  }

  markBatchExecuted(
    batchId: string,
    itemResults: Array<{
      folder: string;
      uid: number;
      state: "executed" | "skipped" | "failed";
      result_uid?: number | null;
    }>
  ): void {
    const ts = nowIso();
    const tx = this.db.transaction(() => {
      this.db
        .query(
          "UPDATE action_batches SET status = 'executed', executed_at = ? WHERE id = ?"
        )
        .run(ts, batchId);

      const updItem = this.db.query(
        "UPDATE action_batch_items SET execution_state = ?, result_uid = COALESCE(?, result_uid) WHERE batch_id = ? AND folder = ? AND uid = ?"
      );
      const updMsg = this.db.query(
        "UPDATE messages SET triage_status = 'executed', updated_at = ? WHERE account_id = (SELECT account_id FROM action_batches WHERE id = ?) AND folder = ? AND uid = ?"
      );

      for (const r of itemResults) {
        updItem.run(r.state, r.result_uid ?? null, batchId, r.folder, r.uid);
        if (r.state === "executed") {
          updMsg.run(ts, batchId, r.folder, r.uid);
        }
      }
    });
    tx();
  }

  markBatchUndone(batchId: string): void {
    const ts = nowIso();
    const tx = this.db.transaction(() => {
      this.db
        .query(
          "UPDATE action_batches SET status = 'undone', undone_at = ? WHERE id = ?"
        )
        .run(ts, batchId);
      this.db
        .query(
          "UPDATE action_batch_items SET execution_state = 'undone' WHERE batch_id = ? AND execution_state = 'executed'"
        )
        .run(batchId);
    });
    tx();
  }

  // ---------- Sync Metrics & Decisions Cost ----------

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
    windowDate = todayDateKey()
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
        windowDate,
        delta.bytes_downloaded ?? 0,
        delta.headers_fetched ?? 0,
        delta.bodies_fetched ?? 0,
        delta.decisions_calls ?? 0,
        delta.decisions_input_tokens ?? 0,
        delta.decisions_cost_usd ?? 0
      );
    return this.getTodayMetrics(accountId, windowDate);
  }

  getTodayMetrics(
    accountId: string,
    windowDate = todayDateKey()
  ): SyncMetricsRecord {
    const row = this.db
      .query(
        "SELECT * FROM sync_metrics WHERE account_id = ? AND window_date = ?"
      )
      .get(accountId, windowDate) as Record<string, unknown> | null;
    if (!row) {
      return {
        account_id: accountId,
        window_date: windowDate,
        bytes_downloaded: 0,
        headers_fetched: 0,
        bodies_fetched: 0,
        decisions_calls: 0,
        decisions_input_tokens: 0,
        decisions_cost_usd: 0,
      };
    }
    return {
      account_id: String(row["account_id"]),
      window_date: String(row["window_date"]),
      bytes_downloaded: Number(row["bytes_downloaded"]),
      headers_fetched: Number(row["headers_fetched"]),
      bodies_fetched: Number(row["bodies_fetched"]),
      decisions_calls: Number(row["decisions_calls"]),
      decisions_input_tokens: Number(row["decisions_input_tokens"]),
      decisions_cost_usd: Number(row["decisions_cost_usd"]),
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
    // Keep only the most recent 200 MCP events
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
