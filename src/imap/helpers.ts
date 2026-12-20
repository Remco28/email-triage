import type { ImapFlow, SearchObject } from "imapflow";
import type { SearchCriteria } from "../shared/types.ts";

export interface AccountSession {
  accountId: string;
  client: ImapFlow | null;
  queue: Promise<unknown>;
  activeOps: number;
  lastActivityAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  capabilities: Set<string>;
  isGmail: boolean;
}

export class ConflictError extends Error {
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

export class PartialMoveError extends Error {
  constructor(
    message: string,
    public readonly destination: string,
    public readonly uidMap: Map<number, number>,
    public readonly uidValidity: number | null
  ) {
    super(message);
    this.name = "PartialMoveError";
  }
}

export const BACKOFF_MS = [400, 1200, 2800];

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${ms}ms`)),
          ms
        );
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function isRetryableImapError(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  return (
    msg.includes("throttl") ||
    msg.includes("too many") ||
    msg.includes("bye") ||
    msg.includes("econnreset") ||
    msg.includes("epipe") ||
    msg.includes("etimedout") ||
    msg.includes("econnaborted") ||
    msg.includes("ehostunreach") ||
    msg.includes("enetunreach") ||
    msg.includes("socket") ||
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    msg.includes("connection closed") ||
    msg.includes("connection not available") ||
    msg.includes("not connected")
  );
}

export function extractDomain(email: string): string {
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1).toLowerCase() : "";
}

interface ImapBodyStructureNode {
  type?: string;
  disposition?: string;
  dispositionParameters?: Record<string, string>;
  parameters?: Record<string, string>;
  id?: string;
  childNodes?: ImapBodyStructureNode[];
}

/**
 * Extracts real (non-inline) attachment filenames from an IMAP BODYSTRUCTURE tree
 * without downloading any attachment bytes. Ignores text/plain, text/html, and inline
 * cid: images unless explicitly marked disposition=attachment.
 */
export function extractAttachmentNamesFromBodyStructure(
  root: unknown
): string[] {
  const names: string[] = [];
  const seen = new Set<string>();

  const pushName = (raw: string) => {
    const cleaned = raw.trim().replace(/[\r\n]+/g, " ");
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key) || names.length >= 20) return;
    seen.add(key);
    names.push(cleaned);
  };

  const walk = (node: ImapBodyStructureNode | undefined) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node.childNodes) && node.childNodes.length > 0) {
      for (const child of node.childNodes) walk(child);
      return;
    }

    const mime = String(node.type ?? "").toLowerCase();
    const disp = String(node.disposition ?? "").toLowerCase();
    const filename =
      node.dispositionParameters?.["filename"] ??
      node.dispositionParameters?.["filename*"] ??
      node.parameters?.["name"] ??
      node.parameters?.["name*"] ??
      "";
    const hasCid = Boolean(node.id && String(node.id).trim().length > 0);

    // Explicit attachment disposition always counts
    if (disp === "attachment") {
      if (filename) {
        pushName(filename);
      } else {
        const sub = mime.split("/")[1] || "file";
        pushName(`attachment.${sub.replace(/[^a-z0-9]/gi, "").slice(0, 8) || "bin"}`);
      }
      return;
    }

    // Skip plain/html email bodies and signature containers
    if (
      !mime ||
      mime === "text/plain" ||
      mime === "text/html" ||
      mime.startsWith("multipart/") ||
      mime === "application/pgp-signature" ||
      mime === "application/pkcs7-signature"
    ) {
      return;
    }

    // Inline cid: images (newsletter logos, signatures) are NOT user attachments
    if (mime.startsWith("image/") && (disp === "inline" || hasCid)) {
      return;
    }

    // Named non-body files or binary application/audio/video parts count as real attachments
    if (filename) {
      pushName(filename);
    } else if (
      mime === "application/pdf" ||
      mime === "text/calendar" ||
      mime.startsWith("application/vnd.") ||
      mime.startsWith("application/msword") ||
      mime.startsWith("application/zip") ||
      mime.startsWith("audio/") ||
      mime.startsWith("video/")
    ) {
      const ext =
        mime === "application/pdf"
          ? "pdf"
          : mime === "text/calendar"
            ? "ics"
            : mime.split("/")[1]?.replace(/[^a-z0-9]/gi, "").slice(0, 8) || "bin";
      pushName(`attachment.${ext}`);
    }
  };

  walk(root as ImapBodyStructureNode | undefined);
  return names;
}

export function extractEmailFromHeader(raw: string | undefined): string | null {
  if (!raw) return null;
  const angle = raw.match(/<([^>\s]+@[^>\s]+)>/);
  if (angle?.[1]) return angle[1].toLowerCase();
  const bare = raw.match(/([^\s<>]+@[^\s<>]+)/);
  return bare?.[1]?.toLowerCase() ?? null;
}

export function parseRawHeaders(rawHeaderBuf: Buffer): Map<string, string> {
  const text = rawHeaderBuf.toString("utf8");
  const unfolded = text.replace(/\r?\n[ \t]+/g, " ");
  const map = new Map<string, string>();
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (!map.has(key)) {
      map.set(key, val);
    } else {
      map.set(key, `${map.get(key)} ${val}`);
    }
  }
  return map;
}

export function parseMessageIdList(raw: string | undefined): string[] {
  if (!raw) return [];
  const matches = raw.match(/<[^>]+>/g);
  if (matches && matches.length > 0) {
    return matches.map((m) => m.trim());
  }
  return raw
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function buildSearchObject(criteria?: SearchCriteria): SearchObject {
  if (!criteria) return { all: true };
  const obj: SearchObject = {};
  let hasAny = false;
  if (criteria.from) {
    obj.from = criteria.from;
    hasAny = true;
  }
  if (criteria.to) {
    obj.to = criteria.to;
    hasAny = true;
  }
  if (criteria.subject) {
    obj.subject = criteria.subject;
    hasAny = true;
  }
  if (criteria.text) {
    obj.text = criteria.text;
    hasAny = true;
  }
  if (criteria.since) {
    obj.since = new Date(criteria.since);
    hasAny = true;
  }
  if (criteria.before) {
    obj.before = new Date(criteria.before);
    hasAny = true;
  }
  if (criteria.unseen === true) {
    obj.seen = false;
    hasAny = true;
  }
  if (criteria.larger_bytes && criteria.larger_bytes > 0) {
    obj.larger = criteria.larger_bytes;
    hasAny = true;
  }
  if (criteria.gmail_raw) {
    obj.gmraw = criteria.gmail_raw;
    hasAny = true;
  }
  return hasAny ? obj : { all: true };
}

export function hasAnySearchCriteria(criteria?: SearchCriteria): boolean {
  if (!criteria) return false;
  return Boolean(
    criteria.from ||
      criteria.to ||
      criteria.subject ||
      criteria.text ||
      criteria.since ||
      criteria.before ||
      criteria.unseen === true ||
      (criteria.larger_bytes && criteria.larger_bytes > 0) ||
      criteria.gmail_raw
  );
}

export function requireLiveUidValidity(client: ImapFlow): number {
  const raw =
    client.mailbox && typeof client.mailbox === "object"
      ? client.mailbox.uidValidity
      : undefined;
  if (raw === undefined || raw === null) {
    throw new Error("IMAP server did not report mailbox UIDVALIDITY.");
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid mailbox UIDVALIDITY: ${String(raw)}`);
  }
  return num;
}

export function chunkArray<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}
