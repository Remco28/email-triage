import { ImapFlow, type SearchObject } from "imapflow";
import { simpleParser } from "mailparser";
import type { TriageRepository } from "../db/repository.ts";
import { computeThreadKey } from "../db/repository.ts";
import { accountSecretKey, type SecretStore } from "../platform/secrets.ts";
import {
  BANDWIDTH_HARD_PAUSE_BYTES,
  BANDWIDTH_WARN_BYTES,
  DEFAULT_PREFLIGHT_COUNT_GATE,
  DEFAULT_SNIPPET_TTL_MINUTES,
  MAX_SNIPPET_CHARS,
  type AccountRecord,
  type ActionBatchDetail,
  type EphemeralBodyRecord,
  type MessageRecord,
  type ProviderKind,
  type SearchCriteria,
} from "../shared/types.ts";
import { sanitizeEmailBody } from "./sanitizer.ts";
import type {
  ImapBatchExecutionResult,
  ImapBatchUndoResult,
  ImapCountResult,
  ImapEngineInterface,
  ImapHeaderSyncResult,
  ImapVerifyResult,
} from "./types.ts";

interface AccountSession {
  accountId: string;
  client: ImapFlow | null;
  queue: Promise<unknown>;
  capabilities: Set<string>;
  isGmail: boolean;
}

const BACKOFF_MS = [400, 1200, 2800];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isRetryableImapError(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  return (
    msg.includes("throttl") ||
    msg.includes("too many") ||
    msg.includes("bye") ||
    msg.includes("econnreset") ||
    msg.includes("socket") ||
    msg.includes("timed out") ||
    msg.includes("connection closed") ||
    msg.includes("not connected")
  );
}

function extractDomain(email: string): string {
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1).toLowerCase() : "";
}

function parseRawHeaders(rawHeaderBuf: Buffer): Map<string, string> {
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

function parseMessageIdList(raw: string | undefined): string[] {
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

function buildSearchObject(criteria?: SearchCriteria): SearchObject {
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

/**
 * Guardrailed, single-connection-per-account IMAP engine.
 * - Strictly 1 active IMAP connection per account via serialized FIFO command queue.
 * - Header-only default sync with RFC 5322 + Gmail X-GM-THRID threading capture.
 * - UIDVALIDITY verification prior to any destructive or label mutation.
 * - Rolling 24h bandwidth tracking with warn (500 MB) and body-fetch pause (1,500 MB).
 */
export class ImapEngine implements ImapEngineInterface {
  private readonly sessions = new Map<string, AccountSession>();

  constructor(
    private readonly repo: TriageRepository,
    private readonly secrets: SecretStore,
    private readonly opts?: {
      rejectUnauthorized?: boolean;
      preflightThreshold?: number;
      bandwidthWarnBytes?: number;
      bandwidthPauseBytes?: number;
    }
  ) {}

  private getSession(accountId: string): AccountSession {
    let s = this.sessions.get(accountId);
    if (!s) {
      s = {
        accountId,
        client: null,
        queue: Promise.resolve(),
        capabilities: new Set(),
        isGmail: false,
      };
      this.sessions.set(accountId, s);
    }
    return s;
  }

  /**
   * Serializes every IMAP command for a given account through its single connection.
   */
  private enqueue<T>(accountId: string, fn: (session: AccountSession) => Promise<T>): Promise<T> {
    const session = this.getSession(accountId);
    const run = session.queue.then(
      () => fn(session),
      () => fn(session)
    );
    session.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async ensureConnected(
    session: AccountSession,
    account: AccountRecord,
    secretOverride?: string
  ): Promise<ImapFlow> {
    if (session.client && session.client.usable) {
      return session.client;
    }

    if (session.client) {
      try {
        session.client.close();
      } catch {
        // ignore
      }
      session.client = null;
    }

    const secret =
      secretOverride ??
      (await this.secrets.get(account.secret_ref)) ??
      (await this.secrets.get(accountSecretKey(account.id)));
    if (!secret) {
      throw new Error(
        `No credential found in encrypted store for account "${account.label}" (${account.username}).`
      );
    }

    const auth =
      account.auth_type === "xoauth2"
        ? { user: account.username, accessToken: secret }
        : { user: account.username, pass: secret };

    const client = new ImapFlow({
      host: account.imap_host,
      port: account.imap_port,
      secure: account.use_tls,
      auth,
      logger: false,
      tls: {
        rejectUnauthorized: this.opts?.rejectUnauthorized ?? true,
      },
      socketTimeout: 30_000,
      greetingTimeout: 15_000,
    });

    client.on("close", () => {
      if (session.client === client) {
        session.client = null;
      }
    });
    client.on("error", () => {
      // Errors are surfaced through active promises; prevent unhandled emitter crash
    });

    await client.connect();
    session.client = client;
    session.capabilities = new Set(Array.from(client.capabilities.keys()));
    session.isGmail =
      session.capabilities.has("X-GM-EXT-1") ||
      account.imap_host.toLowerCase().includes("gmail.com");

    return client;
  }

  private async withRetry<T>(
    accountId: string,
    account: AccountRecord,
    operation: (client: ImapFlow, session: AccountSession) => Promise<T>,
    secretOverride?: string
  ): Promise<T> {
    return this.enqueue(accountId, async (session) => {
      let lastErr: unknown;
      for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt++) {
        try {
          const client = await this.ensureConnected(
            session,
            account,
            secretOverride
          );
          return await operation(client, session);
        } catch (err) {
          lastErr = err;
          if (attempt < BACKOFF_MS.length && isRetryableImapError(err)) {
            if (session.client) {
              try {
                session.client.close();
              } catch {
                // ignore
              }
              session.client = null;
            }
            await sleep(BACKOFF_MS[attempt]!);
            continue;
          }
          throw err;
        }
      }
      throw lastErr;
    });
  }

  private requireAccount(accountId: string): AccountRecord {
    const account = this.repo.getAccount(accountId);
    if (!account) {
      throw new Error(`Account not found: ${accountId}`);
    }
    return account;
  }

  async verifyAndDiscover(
    account: AccountRecord,
    secretOverride?: string
  ): Promise<ImapVerifyResult> {
    return this.withRetry(
      account.id,
      account,
      async (client, session) => {
        const list = await client.list();
        let trashFolder: string | null = null;
        let sentFolder: string | null = null;
        let archiveFolder: string | null = null;

        const isGmail = session.isGmail;
        const providerKind: ProviderKind = isGmail
          ? "gmail"
          : account.imap_host.toLowerCase().includes("outlook") ||
              account.imap_host.toLowerCase().includes("office365")
            ? "outlook"
            : "generic";

        const keyFoldersToStat: Array<{
          path: string;
          specialUse: string | null;
        }> = [];

        for (const box of list) {
          const su = box.specialUse ?? null;
          if (su === "\\Trash") trashFolder = box.path;
          if (su === "\\Sent") sentFolder = box.path;
          if (su === "\\Archive" || su === "\\All") {
            if (!archiveFolder || su === "\\Archive") {
              archiveFolder = box.path;
            }
          }
          if (
            box.path.toUpperCase() === "INBOX" ||
            su === "\\Trash" ||
            su === "\\Sent" ||
            su === "\\Archive" ||
            su === "\\All"
          ) {
            keyFoldersToStat.push({ path: box.path, specialUse: su });
          }
        }

        // Fallbacks when server omits SPECIAL-USE attributes
        if (!trashFolder) {
          trashFolder = isGmail ? "[Gmail]/Trash" : "Trash";
        }
        if (!sentFolder) {
          sentFolder = isGmail ? "[Gmail]/Sent Mail" : "Sent";
        }
        if (!archiveFolder) {
          archiveFolder = isGmail ? "[Gmail]/All Mail" : "Archive";
        }

        if (keyFoldersToStat.length === 0) {
          keyFoldersToStat.push({ path: "INBOX", specialUse: null });
        }

        const folders: ImapVerifyResult["folders"] = [];
        for (const item of keyFoldersToStat) {
          try {
            const st = await client.status(item.path, {
              messages: true,
              unseen: true,
              uidValidity: true,
              uidNext: true,
            });
            const uidvalidity = Number(st.uidValidity ?? 1);
            const total = Number(st.messages ?? 0);
            const unseen = Number(st.unseen ?? 0);
            const uidnext = st.uidNext ? Number(st.uidNext) : null;

            if (this.repo.getAccount(account.id)) {
              this.repo.upsertFolderState({
                account_id: account.id,
                folder: item.path,
                uidvalidity,
                uidnext,
                total_messages: total,
                unseen_messages: unseen,
              });
            }

            folders.push({
              path: item.path,
              special_use: item.specialUse,
              total_messages: total,
              unseen_messages: unseen,
              uidvalidity,
            });
          } catch {
            // Skip non-selectable container folders like [Gmail]
          }
        }

        if (this.repo.getAccount(account.id)) {
          this.repo.updateAccountDiscovery(account.id, {
            provider_kind: providerKind,
            trash_folder: trashFolder,
            sent_folder: sentFolder,
            archive_folder: archiveFolder,
            last_connected_at: new Date().toISOString(),
          });
        }

        return {
          ok: true,
          provider_kind: providerKind,
          trash_folder: trashFolder,
          sent_folder: sentFolder,
          archive_folder: archiveFolder,
          capabilities: Array.from(session.capabilities),
          folders,
        };
      },
      secretOverride
    );
  }

  async countMessages(
    accountId: string,
    folder = "INBOX",
    criteria?: SearchCriteria
  ): Promise<ImapCountResult> {
    const account = this.requireAccount(accountId);
    const threshold =
      this.opts?.preflightThreshold ?? DEFAULT_PREFLIGHT_COUNT_GATE;

    return this.withRetry(accountId, account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const uidvalidity = Number(client.mailbox && typeof client.mailbox === "object" ? client.mailbox.uidValidity ?? 1 : 1);
        const totalInFolder = Number(client.mailbox && typeof client.mailbox === "object" ? client.mailbox.exists ?? 0 : 0);
        this.repo.upsertFolderState({
          account_id: accountId,
          folder,
          uidvalidity,
          total_messages: totalInFolder,
        });

        const searchObj = buildSearchObject(criteria);
        const uids = (await client.search(searchObj, { uid: true })) || [];
        const sorted = Array.isArray(uids) ? [...uids].sort((a, b) => a - b) : [];

        return {
          account_id: accountId,
          folder,
          count: sorted.length,
          estimated_header_bytes: sorted.length * 1400, // ~1.4 KB average header payload
          uidvalidity,
          exceeds_preflight_gate: sorted.length > threshold,
          preflight_threshold: threshold,
          matching_uids_sample: sorted.slice(-10),
        };
      } finally {
        lock.release();
      }
    });
  }

  async syncHeadersBatch(
    accountId: string,
    folder = "INBOX",
    opts?: {
      batch_size?: number;
      cursor_uid?: number | null;
      criteria?: SearchCriteria;
    }
  ): Promise<ImapHeaderSyncResult> {
    const account = this.requireAccount(accountId);
    const batchSize = Math.min(Math.max(opts?.batch_size ?? 500, 1), 1000);
    const cursorUid = opts?.cursor_uid ?? null;
    const warnLimit = this.opts?.bandwidthWarnBytes ?? BANDWIDTH_WARN_BYTES;
    const pauseLimit =
      this.opts?.bandwidthPauseBytes ?? BANDWIDTH_HARD_PAUSE_BYTES;

    return this.withRetry(accountId, account, async (client, session) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const uidvalidity = Number(
          client.mailbox && typeof client.mailbox === "object"
            ? client.mailbox.uidValidity ?? 1
            : 1
        );
        const totalInFolder = Number(
          client.mailbox && typeof client.mailbox === "object"
            ? client.mailbox.exists ?? 0
            : 0
        );

        const fsResult = this.repo.upsertFolderState({
          account_id: accountId,
          folder,
          uidvalidity,
          total_messages: totalInFolder,
        });

        const searchObj = buildSearchObject(opts?.criteria);
        const rawUids = (await client.search(searchObj, { uid: true })) || [];
        const allUids = Array.isArray(rawUids)
          ? [...rawUids].sort((a, b) => a - b)
          : [];

        const remainingUids =
          cursorUid !== null ? allUids.filter((u) => u > cursorUid) : allUids;
        const pageUids = remainingUids.slice(0, batchSize);
        const nextCursor =
          remainingUids.length > batchSize
            ? pageUids[pageUids.length - 1] ?? null
            : null;

        if (pageUids.length === 0) {
          const metrics = this.repo.getTodayMetrics(accountId);
          return {
            account_id: accountId,
            folder,
            fetched_count: 0,
            next_cursor_uid: null,
            total_matching: allUids.length,
            uidvalidity,
            uidvalidity_changed: fsResult.uidvalidityChanged,
            bytes_downloaded: 0,
            daily_bytes_used: metrics.bytes_downloaded,
            daily_bytes_remaining: Math.max(
              0,
              pauseLimit - metrics.bytes_downloaded
            ),
            bandwidth_warning: metrics.bytes_downloaded >= warnLimit,
          };
        }

        const uidSeq = pageUids.join(",");
        let bytesDownloaded = 0;
        const records: Array<Omit<MessageRecord, "updated_at">> = [];
        const selfEmail = account.username.trim().toLowerCase();

        const fetchQuery: Record<string, unknown> = {
          uid: true,
          flags: true,
          size: true,
          envelope: true,
          headers: [
            "from",
            "to",
            "cc",
            "subject",
            "date",
            "message-id",
            "in-reply-to",
            "references",
            "list-unsubscribe",
          ],
        };
        if (session.isGmail) {
          fetchQuery["threadId"] = true;
          fetchQuery["emailId"] = true;
          fetchQuery["labels"] = true;
        }

        for await (const msg of client.fetch(uidSeq, fetchQuery, {
          uid: true,
        })) {
          const headerBuf = Buffer.isBuffer(msg.headers)
            ? msg.headers
            : Buffer.alloc(0);
          bytesDownloaded += headerBuf.length + 256; // envelope + framing overhead

          const hdrMap = parseRawHeaders(headerBuf);
          const env = msg.envelope;
          const fromAddr =
            env?.from?.[0]?.address?.trim().toLowerCase() ||
            extractEmailFromHeader(hdrMap.get("from")) ||
            "unknown@unknown";
          const toAddrs = (env?.to ?? [])
            .map((a) => a.address?.trim().toLowerCase())
            .filter((x): x is string => Boolean(x));
          const ccAddrs = (env?.cc ?? [])
            .map((a) => a.address?.trim().toLowerCase())
            .filter((x): x is string => Boolean(x));

          const subject = env?.subject ?? hdrMap.get("subject") ?? "";
          const messageId =
            env?.messageId?.trim() ||
            parseMessageIdList(hdrMap.get("message-id"))[0] ||
            null;
          const inReplyTo =
            env?.inReplyTo?.trim() ||
            parseMessageIdList(hdrMap.get("in-reply-to"))[0] ||
            null;
          const references = parseMessageIdList(hdrMap.get("references"));
          const gmThrid = msg.threadId ? String(msg.threadId) : null;
          const gmMsgid = msg.emailId ? String(msg.emailId) : null;
          const gmLabels = msg.labels ? Array.from(msg.labels) : [];

          const threadKey = computeThreadKey({
            gm_thrid: gmThrid,
            references,
            in_reply_to: inReplyTo,
            message_id: messageId,
            subject,
          });

          const sentAt = env?.date
            ? new Date(env.date).toISOString()
            : new Date().toISOString();
          const hasListUnsub = hdrMap.has("list-unsubscribe");
          const isFromSelf =
            fromAddr === selfEmail ||
            folder.toLowerCase().includes("sent") ||
            (account.sent_folder !== null && folder === account.sent_folder);

          records.push({
            account_id: accountId,
            folder,
            uid: msg.uid,
            uidvalidity,
            gm_thrid: gmThrid,
            gm_msgid: gmMsgid,
            gm_labels: gmLabels,
            thread_key: threadKey,
            message_id: messageId,
            in_reply_to: inReplyTo,
            references,
            is_from_self: isFromSelf,
            sender_address: fromAddr,
            sender_domain: extractDomain(fromAddr),
            to_addresses: toAddrs,
            cc_addresses: ccAddrs,
            subject,
            sent_at: sentAt,
            size_bytes: Number(msg.size ?? 0),
            flags: msg.flags ? Array.from(msg.flags) : [],
            has_list_unsubscribe: hasListUnsub,
            triage_status: "unprocessed",
            decision_score: null,
            decision_tier: null,
            decision_reason: null,
            staged_at: null,
          });
        }

        this.repo.upsertMessages(records);
        const maxUid = pageUids[pageUids.length - 1] ?? 0;
        this.repo.upsertFolderState({
          account_id: accountId,
          folder,
          uidvalidity,
          total_messages: totalInFolder,
          last_uid_synced: maxUid,
        });

        const metrics = this.repo.recordMetrics(accountId, {
          bytes_downloaded: bytesDownloaded,
          headers_fetched: records.length,
        });

        return {
          account_id: accountId,
          folder,
          fetched_count: records.length,
          next_cursor_uid: nextCursor,
          total_matching: allUids.length,
          uidvalidity,
          uidvalidity_changed: fsResult.uidvalidityChanged,
          bytes_downloaded: bytesDownloaded,
          daily_bytes_used: metrics.bytes_downloaded,
          daily_bytes_remaining: Math.max(
            0,
            pauseLimit - metrics.bytes_downloaded
          ),
          bandwidth_warning: metrics.bytes_downloaded >= warnLimit,
        };
      } finally {
        lock.release();
      }
    });
  }

  async fetchEphemeralSnippets(
    accountId: string,
    folder = "INBOX",
    uids: number[],
    opts?: {
      max_chars?: number;
      ttl_minutes?: number;
      force_refresh?: boolean;
    }
  ): Promise<{
    snippets: EphemeralBodyRecord[];
    bytes_downloaded: number;
    daily_bytes_remaining: number;
    paused_for_bandwidth: boolean;
  }> {
    const account = this.requireAccount(accountId);
    const maxChars = Math.min(
      Math.max(opts?.max_chars ?? 1500, 100),
      MAX_SNIPPET_CHARS
    );
    const ttlMinutes = Math.min(
      Math.max(opts?.ttl_minutes ?? DEFAULT_SNIPPET_TTL_MINUTES, 1),
      48 * 60
    );
    const pauseLimit =
      this.opts?.bandwidthPauseBytes ?? BANDWIDTH_HARD_PAUSE_BYTES;

    const snippets: EphemeralBodyRecord[] = [];
    const missingUids: number[] = [];

    for (const uid of uids) {
      if (!opts?.force_refresh) {
        const cached = this.repo.getEphemeralBody(accountId, folder, uid);
        if (cached) {
          snippets.push(cached);
          continue;
        }
      }
      missingUids.push(uid);
    }

    if (missingUids.length === 0) {
      const m = this.repo.getTodayMetrics(accountId);
      return {
        snippets,
        bytes_downloaded: 0,
        daily_bytes_remaining: Math.max(0, pauseLimit - m.bytes_downloaded),
        paused_for_bandwidth: m.bytes_downloaded >= pauseLimit,
      };
    }

    const currentMetrics = this.repo.getTodayMetrics(accountId);
    if (currentMetrics.bytes_downloaded >= pauseLimit) {
      return {
        snippets,
        bytes_downloaded: 0,
        daily_bytes_remaining: 0,
        paused_for_bandwidth: true,
      };
    }

    return this.withRetry(accountId, account, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        let bytesDownloaded = 0;
        let fetchedBodies = 0;
        const seq = missingUids.join(",");

        for await (const msg of client.fetch(
          seq,
          { uid: true, source: true },
          { uid: true }
        )) {
          const rawBuf = Buffer.isBuffer(msg.source)
            ? msg.source
            : Buffer.alloc(0);
          bytesDownloaded += rawBuf.length;
          fetchedBodies++;

          let parsedHtml: string | null = null;
          let parsedText: string | null = null;
          try {
            const parsed = await simpleParser(rawBuf);
            parsedHtml = typeof parsed.html === "string" ? parsed.html : null;
            parsedText = typeof parsed.text === "string" ? parsed.text : null;
          } catch {
            parsedText = rawBuf.toString("utf8");
          }

          const sanitized = sanitizeEmailBody({
            html: parsedHtml,
            text: parsedText,
            maxChars,
          });

          const saved = this.repo.upsertEphemeralBody({
            account_id: accountId,
            folder,
            uid: msg.uid,
            plain_snippet: sanitized.plain_snippet,
            sanitized_html: sanitized.sanitized_html,
            blocked_image_count: sanitized.blocked_image_count,
            ttl_minutes: ttlMinutes,
          });
          snippets.push(saved);

          if (
            currentMetrics.bytes_downloaded + bytesDownloaded >=
            pauseLimit
          ) {
            break;
          }
        }

        const updatedMetrics = this.repo.recordMetrics(accountId, {
          bytes_downloaded: bytesDownloaded,
          bodies_fetched: fetchedBodies,
        });

        return {
          snippets,
          bytes_downloaded: bytesDownloaded,
          daily_bytes_remaining: Math.max(
            0,
            pauseLimit - updatedMetrics.bytes_downloaded
          ),
          paused_for_bandwidth: updatedMetrics.bytes_downloaded >= pauseLimit,
        };
      } finally {
        lock.release();
      }
    });
  }

  async executeActionBatch(
    batch: ActionBatchDetail
  ): Promise<ImapBatchExecutionResult> {
    const account = this.requireAccount(batch.account_id);
    const activeItems = batch.items.filter(
      (it) => !it.excluded && it.execution_state === "pending"
    );

    if (activeItems.length === 0) {
      return {
        batch_id: batch.id,
        executed_count: 0,
        skipped_count: batch.items.length,
        failed_count: 0,
        purged_body_rows: 0,
        uidvalidity_mismatch: false,
        errors: [],
      };
    }

    // Group active items by source folder
    const byFolder = new Map<string, typeof activeItems>();
    for (const it of activeItems) {
      const arr = byFolder.get(it.folder) ?? [];
      arr.push(it);
      byFolder.set(it.folder, arr);
    }

    const errors: string[] = [];
    let executedCount = 0;
    let skippedCount = batch.items.length - activeItems.length;
    let failedCount = 0;
    let purgedBodyRows = 0;
    let uidvalidityMismatch = false;

    const itemResults: Array<{
      folder: string;
      uid: number;
      state: "executed" | "skipped" | "failed";
      result_uid?: number | null;
    }> = [];

    for (const it of batch.items) {
      if (it.excluded) {
        itemResults.push({ folder: it.folder, uid: it.uid, state: "skipped" });
      }
    }

    await this.withRetry(account.id, account, async (client, session) => {
      const trashFolder =
        account.trash_folder ??
        (session.isGmail ? "[Gmail]/Trash" : "Trash");
      const archiveFolder =
        account.archive_folder ??
        (session.isGmail ? "[Gmail]/All Mail" : "Archive");

      // Ensure label folder exists if labeling
      if (
        (batch.action_type === "label" ||
          batch.action_type === "label_and_archive") &&
        batch.target_label
      ) {
        try {
          await client.mailboxCreate(batch.target_label);
        } catch {
          // Folder/label already exists
        }
      }

      for (const [folder, items] of byFolder.entries()) {
        const lock = await client.getMailboxLock(folder);
        try {
          const liveUidValidity = Number(
            client.mailbox && typeof client.mailbox === "object"
              ? client.mailbox.uidValidity ?? 1
              : 1
          );

          const validItems: typeof items = [];
          for (const it of items) {
            if (it.uidvalidity !== liveUidValidity) {
              uidvalidityMismatch = true;
              skippedCount++;
              itemResults.push({
                folder,
                uid: it.uid,
                state: "skipped",
              });
              errors.push(
                `UIDVALIDITY mismatch in ${folder} for UID ${it.uid} (expected ${it.uidvalidity}, server has ${liveUidValidity}). Skipped for safety.`
              );
            } else {
              validItems.push(it);
            }
          }

          if (validItems.length === 0) continue;

          const uids = validItems.map((i) => i.uid);
          const uidSeq = uids.join(",");

          try {
            if (batch.action_type === "trash") {
              if (account.delete_mode === "expunge") {
                await client.messageDelete(uidSeq, { uid: true });
                for (const it of validItems) {
                  itemResults.push({
                    folder,
                    uid: it.uid,
                    state: "executed",
                  });
                  executedCount++;
                }
              } else {
                const moveRes = await client.messageMove(uidSeq, trashFolder, {
                  uid: true,
                });
                const uidMap =
                  moveRes && typeof moveRes === "object" && "uidMap" in moveRes
                    ? (moveRes.uidMap as Map<number, number> | undefined)
                    : undefined;
                for (const it of validItems) {
                  itemResults.push({
                    folder,
                    uid: it.uid,
                    state: "executed",
                    result_uid: uidMap?.get(it.uid) ?? null,
                  });
                  executedCount++;
                }
              }
            } else if (batch.action_type === "archive") {
              const moveRes = await client.messageMove(uidSeq, archiveFolder, {
                uid: true,
              });
              const uidMap =
                moveRes && typeof moveRes === "object" && "uidMap" in moveRes
                  ? (moveRes.uidMap as Map<number, number> | undefined)
                  : undefined;
              for (const it of validItems) {
                itemResults.push({
                  folder,
                  uid: it.uid,
                  state: "executed",
                  result_uid: uidMap?.get(it.uid) ?? null,
                });
                executedCount++;
              }
            } else if (batch.action_type === "label") {
              const target = batch.target_label || "Triaged";
              const copyRes = await client.messageCopy(uidSeq, target, {
                uid: true,
              });
              const uidMap =
                copyRes && typeof copyRes === "object" && "uidMap" in copyRes
                  ? (copyRes.uidMap as Map<number, number> | undefined)
                  : undefined;
              for (const it of validItems) {
                itemResults.push({
                  folder,
                  uid: it.uid,
                  state: "executed",
                  result_uid: uidMap?.get(it.uid) ?? null,
                });
                executedCount++;
              }
            } else if (batch.action_type === "label_and_archive") {
              const target = batch.target_label || "Triaged";
              await client.messageCopy(uidSeq, target, { uid: true });
              const moveRes = await client.messageMove(uidSeq, archiveFolder, {
                uid: true,
              });
              const uidMap =
                moveRes && typeof moveRes === "object" && "uidMap" in moveRes
                  ? (moveRes.uidMap as Map<number, number> | undefined)
                  : undefined;
              for (const it of validItems) {
                itemResults.push({
                  folder,
                  uid: it.uid,
                  state: "executed",
                  result_uid: uidMap?.get(it.uid) ?? null,
                });
                executedCount++;
              }
            }

            // Immediately purge ephemeral bodies for executed messages
            purgedBodyRows += this.repo.purgeEphemeralBodiesForUids(
              account.id,
              folder,
              uids
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            errors.push(`Execution error in ${folder}: ${msg}`);
            for (const it of validItems) {
              itemResults.push({ folder, uid: it.uid, state: "failed" });
              failedCount++;
            }
          }
        } finally {
          lock.release();
        }
      }
    });

    if (executedCount > 0 || failedCount === 0) {
      this.repo.markBatchExecuted(batch.id, itemResults);
    }

    return {
      batch_id: batch.id,
      executed_count: executedCount,
      skipped_count: skippedCount,
      failed_count: failedCount,
      purged_body_rows: purgedBodyRows,
      uidvalidity_mismatch: uidvalidityMismatch,
      errors,
    };
  }

  async undoActionBatch(
    batch: ActionBatchDetail
  ): Promise<ImapBatchUndoResult> {
    const account = this.requireAccount(batch.account_id);
    const executedItems = batch.items.filter(
      (it) => it.execution_state === "executed"
    );

    if (executedItems.length === 0) {
      return {
        batch_id: batch.id,
        restored_count: 0,
        failed_count: 0,
        errors: [],
      };
    }

    let restoredCount = 0;
    let failedCount = 0;
    const errors: string[] = [];

    await this.withRetry(account.id, account, async (client, session) => {
      const trashFolder =
        account.trash_folder ??
        (session.isGmail ? "[Gmail]/Trash" : "Trash");
      const archiveFolder =
        account.archive_folder ??
        (session.isGmail ? "[Gmail]/All Mail" : "Archive");

      const sourceFolder =
        batch.action_type === "trash"
          ? trashFolder
          : batch.action_type === "label"
            ? batch.target_label || "Triaged"
            : archiveFolder;

      const lock = await client.getMailboxLock(sourceFolder);
      try {
        for (const it of executedItems) {
          try {
            let uidToRestore: number | null = it.result_uid;
            if (!uidToRestore && it.message_id) {
              const found = await client.search(
                { header: { "message-id": it.message_id } },
                { uid: true }
              );
              if (Array.isArray(found) && found.length > 0) {
                uidToRestore = found[0]!;
              }
            }
            if (!uidToRestore) {
              failedCount++;
              errors.push(
                `Could not locate UID ${it.uid} in ${sourceFolder} for undo.`
              );
              continue;
            }

            if (batch.action_type === "label") {
              // Remove the copied label entry
              await client.messageDelete(String(uidToRestore), { uid: true });
            } else {
              await client.messageMove(
                String(uidToRestore),
                it.original_folder,
                { uid: true }
              );
            }
            restoredCount++;
          } catch (err) {
            failedCount++;
            errors.push(
              `Undo failed for UID ${it.uid}: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
      } finally {
        lock.release();
      }
    });

    if (restoredCount > 0) {
      this.repo.markBatchUndone(batch.id);
    }

    return {
      batch_id: batch.id,
      restored_count: restoredCount,
      failed_count: failedCount,
      errors,
    };
  }

  getActiveConnectionCount(accountId?: string): number {
    if (accountId) {
      const s = this.sessions.get(accountId);
      return s?.client && s.client.usable ? 1 : 0;
    }
    let count = 0;
    for (const s of this.sessions.values()) {
      if (s.client && s.client.usable) count++;
    }
    return count;
  }

  async closeAccount(accountId: string): Promise<void> {
    const s = this.sessions.get(accountId);
    if (!s) return;
    if (s.client) {
      try {
        await s.client.logout();
      } catch {
        try {
          s.client.close();
        } catch {
          // ignore
        }
      }
      s.client = null;
    }
    this.sessions.delete(accountId);
  }

  async closeAll(): Promise<void> {
    const ids = Array.from(this.sessions.keys());
    await Promise.all(ids.map((id) => this.closeAccount(id)));
  }
}

function extractEmailFromHeader(raw: string | undefined): string | null {
  if (!raw) return null;
  const angle = raw.match(/<([^>\s]+@[^>\s]+)>/);
  if (angle?.[1]) return angle[1].toLowerCase();
  const bare = raw.match(/([^\s<>]+@[^\s<>]+)/);
  return bare?.[1]?.toLowerCase() ?? null;
}
