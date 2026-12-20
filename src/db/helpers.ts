import { createHash } from "node:crypto";
import type {
  ActionType,
  DecisionBucket,
  DecisionTier,
  MessageRecord,
  TriageStatus,
} from "../shared/types.ts";

export function nowIso(): string {
  return new Date().toISOString();
}

export function todayDateKey(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function hourWindowKey(date = new Date()): string {
  return date.toISOString().slice(0, 13); // YYYY-MM-DDTHH
}

export function safeParseArray(json: string): string[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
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

export function mapMessageRow(r: Record<string, unknown>): MessageRecord {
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
    has_attachments: Boolean(r["has_attachments"]),
    attachment_names: safeParseArray(String(r["attachment_names_json"] ?? "[]")),
    triage_status: String(r["triage_status"]) as TriageStatus,
    decision_score:
      r["decision_score"] !== null && r["decision_score"] !== undefined
        ? Number(r["decision_score"])
        : null,
    decision_tier: (r["decision_tier"] as DecisionTier | null) ?? null,
    decision_bucket: (r["decision_bucket"] as DecisionBucket | null) ?? null,
    decision_action_type:
      (r["decision_action_type"] as ActionType | null) ?? null,
    decision_reason: (r["decision_reason"] as string | null) ?? null,
    protected_reason: (r["protected_reason"] as string | null) ?? null,
    staged_at: (r["staged_at"] as string | null) ?? null,
    updated_at: String(r["updated_at"]),
  };
}

/**
 * Computes the deterministic SHA-256 approval revision fingerprint over a batch's
 * action metadata and sorted active item set (`folder:uidvalidity:uid`).
 */
export function computeApprovalRevision(input: {
  id: string;
  action_type: ActionType;
  source_label: string | null;
  target_label: string | null;
  active: string[];
}): string {
  return createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex")
    .slice(0, 24);
}
