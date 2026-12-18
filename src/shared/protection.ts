import type {
  AccountRecord,
  ActionType,
  MessageRecord,
  ThreadHistory,
} from "./types.ts";

export const EXPIRED_AUTH_CODE_MIN_AGE_DAYS = 7;
export const EXPIRED_AUTH_ALERT_MIN_AGE_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Permanent account-recovery credentials — NEVER bypassable for Trash. */
export const PERMANENT_SECURITY_PATTERNS = [
  /\b(backup codes?|recovery codes?|recovery keys?|recovery phrases?|seed phrases?|master password|2fa recovery)\b/i,
];

/** Ephemeral one-time login/verification codes — protected by default; opt-in cleanup allowed at >= 7 days old. */
export const EPHEMERAL_AUTH_CODE_PATTERNS = [
  /\b(2fa|two[- ]factor|verification code|security code|one[- ]time (pass)?code|otp)\b/i,
];

/** Automated sign-in & password-reset alerts — protected by default; opt-in cleanup allowed at >= 30 days old. */
export const EPHEMERAL_AUTH_ALERT_PATTERNS = [
  /\b(security alert|new sign[- ]in|unusual sign[- ]in|password reset|reset (your )?password)\b/i,
];

/** Financial, order, and tax records — NEVER bypassable for Trash. */
export const TRANSACTIONAL_FINANCE_PATTERNS = [
  /\b(order confirmation|order\s*#|receipt for|invoice\s*#|tax document|1099|w-2)\b/i,
];

export const CRITICAL_PROTECT_PATTERNS = [
  ...PERMANENT_SECURITY_PATTERNS,
  ...EPHEMERAL_AUTH_CODE_PATTERNS,
  ...EPHEMERAL_AUTH_ALERT_PATTERNS,
  ...TRANSACTIONAL_FINANCE_PATTERNS,
];

const RESERVED_SYSTEM_NAMES = new Set([
  "inbox",
  "trash",
  "deleted",
  "deleted items",
  "deleted messages",
  "bin",
  "sent",
  "sent mail",
  "sent items",
  "sent messages",
  "all mail",
  "archive",
  "spam",
  "junk",
  "junk e-mail",
  "drafts",
  "important",
  "starred",
]);

/**
 * Advisory + static guard against using system, special-use, or malformed nested
 * folder/label paths as a custom label target or source.
 * Must be paired with live IMAP LIST `specialUse` verification at execution time.
 */
export function isReservedSystemLabel(
  label: string,
  account?: Pick<
    AccountRecord,
    "trash_folder" | "sent_folder" | "archive_folder"
  > | null
): boolean {
  const trimmed = label.trim();
  if (!trimmed) return true;
  if (/[\r\n\0]/.test(trimmed)) return true;
  if (trimmed.startsWith("/") || trimmed.endsWith("/") || trimmed.includes("//")) {
    return true;
  }

  const segments = trimmed.split("/").map((s) => s.trim());
  if (segments.some((s) => s.length === 0)) return true;

  const lower = trimmed.toLowerCase();
  const rootLower = segments[0]!.toLowerCase();

  if (lower.startsWith("\\") || segments.some((s) => s.startsWith("\\"))) {
    return true;
  }
  if (
    lower.startsWith("[gmail]") ||
    lower.startsWith("[google mail]") ||
    rootLower === "[gmail]" ||
    rootLower === "[google mail]"
  ) {
    return true;
  }
  if (RESERVED_SYSTEM_NAMES.has(lower) || RESERVED_SYSTEM_NAMES.has(rootLower)) {
    return true;
  }

  if (account) {
    const known = [
      account.trash_folder,
      account.sent_folder,
      account.archive_folder,
    ]
      .filter((x): x is string => Boolean(x))
      .map((x) => x.trim().toLowerCase());
    if (known.includes(lower) || known.includes(rootLower)) return true;
  }
  return false;
}

/**
 * Returns ancestor label prefixes for a nested sub-label path (e.g. "Kids/Nico" -> ["Kids"]).
 */
export function getLabelParentPrefixes(label: string): string[] {
  const segments = label
    .trim()
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  const prefixes: string[] = [];
  for (let i = 1; i < segments.length; i++) {
    prefixes.push(segments.slice(0, i).join("/"));
  }
  return prefixes;
}

/**
 * True if `candidate` is strictly inside `ancestor` (e.g. "Nico/Sub" is a descendant of "Nico").
 */
export function isDescendantLabel(candidate: string, ancestor: string): boolean {
  const cand = candidate.trim().toLowerCase();
  const anc = ancestor.trim().toLowerCase();
  if (!cand || !anc) return false;
  return cand.startsWith(`${anc}/`);
}

function getMessageAgeDays(
  sentAt: string | null | undefined,
  nowMs = Date.now()
): number | null {
  if (!sentAt) return null;
  const parsed = Date.parse(sentAt);
  if (!Number.isFinite(parsed)) return null;
  return (nowMs - parsed) / MS_PER_DAY;
}

function classifyStoredEphemeralAuthReason(
  clause: string
): "code" | "alert" | null {
  const c = clause.trim();
  if (
    c.startsWith("Recent auth code (") ||
    c.includes("(\\b(2fa|two[- ]factor")
  ) {
    return "code";
  }
  if (
    c.startsWith("Recent security alert (") ||
    c.includes("(\\b(security alert|new sign")
  ) {
    return "alert";
  }
  return null;
}

export function matchCriticalProtectPattern(
  subject: string,
  snippet?: string | null,
  opts?: {
    sentAt?: string | null;
    allowExpiredAuthCleanup?: boolean;
    nowMs?: number;
  }
): string | null {
  const textToScan = `${subject}\n${snippet ?? ""}`;

  for (const pat of PERMANENT_SECURITY_PATTERNS) {
    if (pat.test(textToScan)) {
      return `Permanent security credential keyword matched (${pat.source.slice(0, 32)})`;
    }
  }

  for (const pat of TRANSACTIONAL_FINANCE_PATTERNS) {
    if (pat.test(textToScan)) {
      return `Critical transactional/security keyword matched (${pat.source.slice(0, 32)})`;
    }
  }

  const allowExpired = Boolean(opts?.allowExpiredAuthCleanup);
  const ageDays = allowExpired
    ? getMessageAgeDays(opts?.sentAt, opts?.nowMs)
    : null;

  for (const pat of EPHEMERAL_AUTH_CODE_PATTERNS) {
    if (pat.test(textToScan)) {
      if (
        allowExpired &&
        ageDays !== null &&
        ageDays >= EXPIRED_AUTH_CODE_MIN_AGE_DAYS
      ) {
        continue;
      }
      return allowExpired
        ? `Recent auth code (<${EXPIRED_AUTH_CODE_MIN_AGE_DAYS} days old) protected (${pat.source.slice(0, 32)})`
        : `Critical transactional/security keyword matched (${pat.source.slice(0, 32)})`;
    }
  }

  for (const pat of EPHEMERAL_AUTH_ALERT_PATTERNS) {
    if (pat.test(textToScan)) {
      if (
        allowExpired &&
        ageDays !== null &&
        ageDays >= EXPIRED_AUTH_ALERT_MIN_AGE_DAYS
      ) {
        continue;
      }
      return allowExpired
        ? `Recent security alert (<${EXPIRED_AUTH_ALERT_MIN_AGE_DAYS} days old) protected (${pat.source.slice(0, 32)})`
        : `Critical transactional/security keyword matched (${pat.source.slice(0, 32)})`;
    }
  }

  return null;
}

/**
 * Shared deterministic protection policy used across Decisions evaluation,
 * batch staging, Restore validation, and execution preflight.
 */
export function collectProtectionReasons(input: {
  msg: Pick<MessageRecord, "subject" | "protected_reason" | "flags"> & {
    sent_at?: string | null;
  };
  thread?: Pick<ThreadHistory, "has_user_reply" | "has_multi_human_exchange"> | null;
  snippet?: string | null;
  isWhitelisted: boolean;
  actionType?: ActionType | "evaluate";
  allowExpiredAuthCleanup?: boolean;
  nowMs?: number;
}): string[] {
  const reasons: string[] = [];

  if (input.isWhitelisted) {
    reasons.push("Sender matches whitelist rule");
  }

  // Reply, multi-human, and critical transactional guards apply to evaluation and destructive Trash
  // (allowing proactive "Label Receipts & Archive" workflows).
  const checkTrashGuards =
    !input.actionType ||
    input.actionType === "evaluate" ||
    input.actionType === "trash";

  if (checkTrashGuards) {
    const hasAnsweredFlag = input.msg.flags.some(
      (f) => f.toLowerCase() === "\\answered"
    );
    if (input.thread?.has_user_reply || hasAnsweredFlag) {
      reasons.push("Thread contains a user reply");
    }
    if (
      input.thread?.has_multi_human_exchange &&
      !input.thread.has_user_reply
    ) {
      reasons.push("Multi-party human conversation detected across thread");
    }

    const allowExpired = Boolean(input.allowExpiredAuthCleanup);
    const liveCrit = matchCriticalProtectPattern(
      input.msg.subject,
      input.snippet,
      {
        sentAt: input.msg.sent_at,
        allowExpiredAuthCleanup: allowExpired,
        nowMs: input.nowMs,
      }
    );

    if (input.msg.protected_reason) {
      if (!allowExpired) {
        reasons.push(input.msg.protected_reason);
      } else {
        const ageDays = getMessageAgeDays(input.msg.sent_at, input.nowMs);
        const clauses = input.msg.protected_reason
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean);
        for (const clause of clauses) {
          const ephem = classifyStoredEphemeralAuthReason(clause);
          if (ephem === "code") {
            if (
              ageDays === null ||
              ageDays < EXPIRED_AUTH_CODE_MIN_AGE_DAYS
            ) {
              reasons.push(
                `Recent auth code (<${EXPIRED_AUTH_CODE_MIN_AGE_DAYS} days old) protected`
              );
            }
          } else if (ephem === "alert") {
            if (
              ageDays === null ||
              ageDays < EXPIRED_AUTH_ALERT_MIN_AGE_DAYS
            ) {
              reasons.push(
                `Recent security alert (<${EXPIRED_AUTH_ALERT_MIN_AGE_DAYS} days old) protected`
              );
            }
          } else if (!reasons.includes(clause)) {
            reasons.push(clause);
          }
        }
        if (liveCrit && !reasons.includes(liveCrit)) {
          reasons.push(liveCrit);
        }
      }
    } else if (liveCrit) {
      reasons.push(liveCrit);
    }
  }

  return reasons;
}
