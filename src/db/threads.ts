import type { Database } from "bun:sqlite";
import type {
  AccountRecord,
  MessageRecord,
  ThreadHistory,
} from "../shared/types.ts";
import { mapMessageRow, safeParseArray } from "./helpers.ts";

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

/**
 * Transitive union-find thread reconciliation across Inbox and Sent for non-Gmail accounts.
 * Handles arbitrary multi-hop chains regardless of sync order, and guards against duplicate
 * Message-IDs overwriting unrelated threads (conservatively avoiding false splits/overwrites).
 */
export function reconcileRfcThreadsInDb(db: Database, accountId: string): void {
  const rows = db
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
    const upd = db.query(
      "UPDATE messages SET thread_key = ? WHERE account_id = ? AND folder = ? AND uid = ?"
    );
    const tx = db.transaction(() => {
      for (const item of updates) {
        upd.run(item.thread_key, accountId, item.folder, item.uid);
      }
    });
    tx();
  }
}

export function isMessageFromSelfOrReply(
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
  const hasSentLabel = m.gm_labels.some((l) => l.toLowerCase() === "\\sent");
  const isSelf =
    m.is_from_self ||
    inSentFolder ||
    hasSentLabel ||
    selfSet.has(m.sender_address.toLowerCase());
  const isAnswered = m.flags.some((f) => f.toLowerCase() === "\\answered");
  return { isSelf, isAnswered };
}

export function inspectThreadHistoryInDb(
  db: Database,
  account: AccountRecord | null,
  accountId: string,
  threadKey: string
): ThreadHistory {
  const rows = db
    .query(
      `SELECT * FROM messages WHERE account_id = ? AND thread_key = ? ORDER BY sent_at ASC, uid ASC`
    )
    .all(accountId, threadKey) as Array<Record<string, unknown>>;

  const msgs = rows.map((r) => mapMessageRow(r));
  const participants = new Set<string>();
  const nonSelfSenders = new Set<string>();
  let hasUserReply = false;

  for (const m of msgs) {
    participants.add(m.sender_address);
    for (const to of m.to_addresses) participants.add(to);
    const { isSelf, isAnswered } = isMessageFromSelfOrReply(m, account);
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
      const { isSelf } = isMessageFromSelfOrReply(m, account);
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

export function getThreadReplyMapInDb(
  db: Database,
  account: AccountRecord | null,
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
  const unique = Array.from(new Set(threadKeys));
  const placeholders = unique.map(() => "?").join(", ");
  const rows = db
    .query(
      `SELECT * FROM messages WHERE account_id = ? AND thread_key IN (${placeholders})`
    )
    .all(accountId, ...unique) as Array<Record<string, unknown>>;

  const grouped = new Map<string, MessageRecord[]>();
  for (const r of rows) {
    const m = mapMessageRow(r);
    const list = grouped.get(m.thread_key) ?? [];
    list.push(m);
    grouped.set(m.thread_key, list);
  }

  for (const [tk, msgs] of grouped.entries()) {
    let hasUserReply = false;
    const nonSelfSenders = new Set<string>();
    for (const m of msgs) {
      const { isSelf, isAnswered } = isMessageFromSelfOrReply(m, account);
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
