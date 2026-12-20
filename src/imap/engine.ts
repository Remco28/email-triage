import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import type { TriageRepository } from "../db/repository.ts";
import { computeThreadKey } from "../db/repository.ts";
import { accountSecretKey, type SecretStore } from "../platform/secrets.ts";
import {
  BANDWIDTH_HARD_PAUSE_BYTES,
  BANDWIDTH_WARN_BYTES,
  DEFAULT_PREFLIGHT_COUNT_GATE,
  DEFAULT_SNIPPET_TTL_MINUTES,
  MAX_BODY_FETCH_BYTES,
  MAX_SNIPPET_CHARS,
  type AccountRecord,
  type ActionBatchDetail,
  type EphemeralBodyRecord,
  type MessageRecord,
  type ProviderKind,
  type SearchCriteria,
} from "../shared/types.ts";
import {
  BACKOFF_MS,
  ConflictError,
  buildSearchObject,
  extractAttachmentNamesFromBodyStructure,
  extractDomain,
  extractEmailFromHeader,
  hasAnySearchCriteria,
  isRetryableImapError,
  parseMessageIdList,
  parseRawHeaders,
  requireLiveUidValidity,
  sleep,
  withTimeout,
  type AccountSession,
} from "./helpers.ts";
import { executeActionBatchOperation } from "./operations/execute.ts";
import type { ImapOperationContext } from "./operations/rename.ts";
import { undoActionBatchOperation } from "./operations/undo.ts";
import { sanitizeEmailBody, sanitizeEmailBodyForReader } from "./sanitizer.ts";
import type {
  ImapBatchExecutionResult,
  ImapBatchUndoResult,
  ImapCountResult,
  ImapEngineInterface,
  ImapFolderInfo,
  ImapHeaderSyncResult,
  ImapReaderBodyResult,
  ImapVerifyResult,
} from "./types.ts";

export { ConflictError };

/**
 * Guardrailed, single-connection-per-account IMAP engine.
 * - Strictly 1 active IMAP connection per account via serialized FIFO command queue.
 * - Mandatory TLS or STARTTLS (plaintext fallback forbidden outside explicit local test fixtures).
 * - Capability-checked mutations (never uses ImapFlow's unsafe COPY+DELETE fallback or mailbox-wide EXPUNGE).
 * - Per-chunk SQLite persistence, live UIDVALIDITY verification, exact identity Undo, and execute-time protection rechecks.
 */
export class ImapEngine implements ImapEngineInterface {
  private readonly sessions = new Map<string, AccountSession>();
  private readonly closingAccounts = new Set<string>();
  // Tracks unfiltered sync runs that began from cursor_uid === null for a given (account, folder, uidvalidity)
  private readonly unfilteredSyncOrigins = new Set<string>();

  constructor(
    private readonly repo: TriageRepository,
    private readonly secrets: SecretStore,
    private readonly opts?: {
      rejectUnauthorized?: boolean;
      allowInsecureLocalTest?: boolean;
      preflightThreshold?: number;
      bandwidthWarnBytes?: number;
      bandwidthPauseBytes?: number;
      chunkDelayMs?: number;
      moveRetryDelaysMs?: number[];
      idleDisconnectMs?: number;
      wakeProbeIdleMs?: number;
      wakeProbeTimeoutMs?: number;
      logoutTimeoutMs?: number;
    }
  ) {}

  private getIdleDisconnectMs(): number {
    if (typeof this.opts?.idleDisconnectMs === "number") {
      return Math.max(0, this.opts.idleDisconnectMs);
    }
    return 120_000;
  }

  private getWakeProbeIdleMs(): number {
    if (typeof this.opts?.wakeProbeIdleMs === "number") {
      return Math.max(0, this.opts.wakeProbeIdleMs);
    }
    return 15_000;
  }

  private getWakeProbeTimeoutMs(): number {
    if (typeof this.opts?.wakeProbeTimeoutMs === "number") {
      return Math.max(200, this.opts.wakeProbeTimeoutMs);
    }
    return 5_000;
  }

  private getLogoutTimeoutMs(): number {
    if (typeof this.opts?.logoutTimeoutMs === "number") {
      return Math.max(200, this.opts.logoutTimeoutMs);
    }
    return 3_000;
  }

  private clearIdleTimer(session: AccountSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
  }

  private scheduleIdleDisconnect(session: AccountSession): void {
    this.clearIdleTimer(session);
    const idleMs = this.getIdleDisconnectMs();
    if (idleMs <= 0 || !session.client || this.closingAccounts.has(session.accountId)) {
      return;
    }
    const timer = setTimeout(() => {
      session.idleTimer = null;
      if (session.activeOps > 0 || !session.client) return;
      const stale = session.client;
      session.client = null;
      void this.safeCloseClient(stale);
    }, idleMs);
    (timer as { unref?: () => void }).unref?.();
    session.idleTimer = timer;
  }

  private async safeCloseClient(client: ImapFlow): Promise<void> {
    try {
      await withTimeout(
        client.logout(),
        this.getLogoutTimeoutMs(),
        "IMAP LOGOUT"
      );
    } catch {
      try {
        client.close();
      } catch {
        // ignore
      }
    }
  }

  private getChunkDelayMs(): number {
    if (typeof this.opts?.chunkDelayMs === "number") {
      return Math.max(0, this.opts.chunkDelayMs);
    }
    return this.opts?.allowInsecureLocalTest ? 0 : 250;
  }

  private getMoveRetryDelaysMs(): number[] {
    if (Array.isArray(this.opts?.moveRetryDelaysMs)) {
      return this.opts.moveRetryDelaysMs;
    }
    return this.opts?.allowInsecureLocalTest ? [10, 20] : [1500, 4000];
  }

  private getSession(accountId: string): AccountSession {
    let s = this.sessions.get(accountId);
    if (!s) {
      s = {
        accountId,
        client: null,
        queue: Promise.resolve(),
        activeOps: 0,
        lastActivityAt: 0,
        idleTimer: null,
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
  private enqueue<T>(
    accountId: string,
    fn: (session: AccountSession) => Promise<T>,
    allowWhileClosing = false
  ): Promise<T> {
    if (!allowWhileClosing && this.closingAccounts.has(accountId)) {
      return Promise.reject(
        new ConflictError(`Account ${accountId} is currently closing.`)
      );
    }
    const session = this.getSession(accountId);
    const wrapped = async () => {
      this.clearIdleTimer(session);
      session.activeOps++;
      try {
        return await fn(session);
      } finally {
        session.activeOps = Math.max(0, session.activeOps - 1);
        session.lastActivityAt = Date.now();
        if (session.activeOps === 0 && session.client) {
          this.scheduleIdleDisconnect(session);
        }
      }
    };
    const run = session.queue.then(wrapped, wrapped);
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
      const idleGapMs =
        session.lastActivityAt > 0 ? Date.now() - session.lastActivityAt : 0;
      const wakeProbeThreshold = this.getWakeProbeIdleMs();
      if (idleGapMs < wakeProbeThreshold) {
        return session.client;
      }
      // After an idle gap or system sleep/wake, verify the socket is alive with a bounded NOOP
      try {
        await withTimeout(
          session.client.noop(),
          this.getWakeProbeTimeoutMs(),
          "IMAP NOOP liveness check"
        );
        session.lastActivityAt = Date.now();
        return session.client;
      } catch {
        // Half-open or dropped post-sleep socket — force-close and reconnect cleanly
        try {
          session.client.close();
        } catch {
          // ignore
        }
        session.client = null;
      }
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

    // F17: Mandatory TLS or STARTTLS. Never silently downgrade to plaintext!
    const isLocalTest =
      this.opts?.allowInsecureLocalTest === true &&
      (account.imap_host === "127.0.0.1" || account.imap_host === "localhost");
    const useImplicitTls = account.use_tls || (!isLocalTest && account.imap_port === 993);

    const client = new ImapFlow({
      host: account.imap_host,
      port: account.imap_port,
      secure: useImplicitTls,
      ...(useImplicitTls
        ? {}
        : isLocalTest
          ? {}
          : { doSTARTTLS: true }),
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
      // Errors are surfaced through active promises
    });

    await client.connect();
    session.client = client;
    session.lastActivityAt = Date.now();
    session.capabilities = new Set(Array.from(client.capabilities.keys()));
    // Require advertised X-GM-EXT-1 capability for Gmail-specific mutations
    session.isGmail = session.capabilities.has("X-GM-EXT-1");

    return client;
  }

  /**
   * Retry wrapper ONLY for read-only IMAP operations (verify, count, header sync).
   * Mutations NEVER run inside withRetry.
   */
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

  // ---------- Discovery, Count, Header Sync ----------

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

        const selectableByLower = new Map<string, string>();
        const keyFoldersToStat: Array<{
          path: string;
          specialUse: string | null;
        }> = [];

        for (const box of list) {
          const isNoSelect = Boolean(box.flags && box.flags.has("\\Noselect"));
          if (!isNoSelect) {
            selectableByLower.set(box.path.toLowerCase(), box.path);
          }

          // Prefer extension-reported SPECIAL-USE (not name guesses)
          const su = box.specialUse ?? null;
          const isExtension =
            "specialUseSource" in box
              ? (box as { specialUseSource?: string }).specialUseSource === "extension"
              : true;

          if (!isNoSelect && su === "\\Trash" && (isExtension || !trashFolder)) {
            trashFolder = box.path;
          }
          if (!isNoSelect && su === "\\Sent" && (isExtension || !sentFolder)) {
            sentFolder = box.path;
          }
          if (
            !isNoSelect &&
            (su === "\\Archive" || su === "\\All") &&
            (isExtension || !archiveFolder)
          ) {
            if (!archiveFolder || su === "\\Archive") {
              archiveFolder = box.path;
            }
          }
          if (
            !isNoSelect &&
            (box.path.toUpperCase() === "INBOX" ||
              su === "\\Trash" ||
              su === "\\Sent" ||
              su === "\\Archive" ||
              su === "\\All")
          ) {
            keyFoldersToStat.push({ path: box.path, specialUse: su });
          }
        }

        // F26c / B7: Only fall back to well-known names if that exact selectable folder EXISTS in LIST!
        if (!trashFolder) {
          for (const candidate of isGmail
            ? ["[Gmail]/Trash", "[Google Mail]/Trash"]
            : ["Trash", "Deleted Items", "Deleted Messages"]) {
            const found = selectableByLower.get(candidate.toLowerCase());
            if (found) {
              trashFolder = found;
              break;
            }
          }
        }
        if (!sentFolder) {
          for (const candidate of isGmail
            ? ["[Gmail]/Sent Mail", "[Google Mail]/Sent Mail"]
            : ["Sent", "Sent Items", "Sent Messages"]) {
            const found = selectableByLower.get(candidate.toLowerCase());
            if (found) {
              sentFolder = found;
              break;
            }
          }
        }
        if (!archiveFolder) {
          for (const candidate of isGmail
            ? ["[Gmail]/All Mail", "[Google Mail]/All Mail"]
            : ["Archive"]) {
            const found = selectableByLower.get(candidate.toLowerCase());
            if (found) {
              archiveFolder = found;
              break;
            }
          }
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
            const uidvalidity = Number(st.uidValidity ?? 0);
            const total = Number(st.messages ?? 0);
            const unseen = Number(st.unseen ?? 0);
            const uidnext = st.uidNext ? Number(st.uidNext) : null;

            if (uidvalidity > 0 && this.repo.getAccount(account.id)) {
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

  async listFolders(accountId: string): Promise<{
    account_id: string;
    provider_kind: ProviderKind;
    folders: ImapFolderInfo[];
  }> {
    const account = this.requireAccount(accountId);
    const cachedStates = new Map(
      this.repo.listFolderStates(accountId).map((fs) => [fs.folder.toLowerCase(), fs])
    );

    return this.withRetry(accountId, account, async (client, session) => {
      const mailboxes = await client.list();
      const folders: ImapFolderInfo[] = [];

      for (const box of mailboxes) {
        if (box.flags?.has("\\Noselect")) continue;
        const specialUse = box.specialUse ?? null;
        const lowerPath = box.path.toLowerCase();
        const isSystem =
          lowerPath === "inbox" ||
          Boolean(specialUse) ||
          lowerPath.startsWith("[gmail]/") ||
          lowerPath.startsWith("[google mail]/");
        const cached = cachedStates.get(lowerPath);
        folders.push({
          path: box.path,
          name: box.name || box.path,
          special_use: specialUse,
          is_system: isSystem,
          cached_total_messages: cached ? cached.total_messages : null,
          last_synced_at: cached ? cached.updated_at : null,
        });
      }

      // Sort: INBOX first, then custom labels/folders alphabetically, then system folders
      folders.sort((a, b) => {
        const rank = (f: ImapFolderInfo) =>
          f.path.toLowerCase() === "inbox" ? 0 : f.is_system ? 2 : 1;
        const diff = rank(a) - rank(b);
        return diff !== 0 ? diff : a.path.localeCompare(b.path);
      });

      return {
        account_id: accountId,
        provider_kind: session.isGmail ? "gmail" : account.provider_kind,
        folders,
      };
    });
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
        const uidvalidity = requireLiveUidValidity(client);
        const totalInFolder = Number(
          client.mailbox && typeof client.mailbox === "object"
            ? client.mailbox.exists ?? 0
            : 0
        );
        this.repo.upsertFolderState({
          account_id: accountId,
          folder,
          uidvalidity,
          total_messages: totalInFolder,
        });

        const searchObj = buildSearchObject(criteria);
        const rawUids = await client.search(searchObj, { uid: true });
        if (rawUids === false) {
          throw new Error(`IMAP SEARCH failed in folder "${folder}".`);
        }
        const sorted = Array.isArray(rawUids)
          ? [...rawUids].sort((a, b) => a - b)
          : [];

        return {
          account_id: accountId,
          folder,
          count: sorted.length,
          estimated_header_bytes: sorted.length * 1400,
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

  private async syncHeadersOnClient(
    client: ImapFlow,
    session: AccountSession,
    account: AccountRecord,
    folder: string,
    opts?: {
      batch_size?: number;
      cursor_uid?: number | null;
      criteria?: SearchCriteria;
    }
  ): Promise<ImapHeaderSyncResult> {
    const batchSize = Math.min(Math.max(opts?.batch_size ?? 500, 1), 1000);
    const warnLimit = this.opts?.bandwidthWarnBytes ?? BANDWIDTH_WARN_BYTES;
    const pauseLimit =
      this.opts?.bandwidthPauseBytes ?? BANDWIDTH_HARD_PAUSE_BYTES;
    const isUnfiltered = !hasAnySearchCriteria(opts?.criteria);

    const lock = await client.getMailboxLock(folder);
    try {
      const uidvalidity = requireLiveUidValidity(client);
      const totalInFolder = Number(
        client.mailbox && typeof client.mailbox === "object"
          ? client.mailbox.exists ?? 0
          : 0
      );

      const fsResult = this.repo.upsertFolderState({
        account_id: account.id,
        folder,
        uidvalidity,
        total_messages: totalInFolder,
      });

      const syncOriginKey = `${account.id}:${folder}:${uidvalidity}`;
      let effectiveCursor = opts?.cursor_uid ?? null;
      let cursorReset = false;

      // F22: Reset stale cursor automatically when UIDVALIDITY changed!
      if (fsResult.uidvalidityChanged && effectiveCursor !== null) {
        effectiveCursor = null;
        cursorReset = true;
        this.unfilteredSyncOrigins.delete(syncOriginKey);
      }

      if (isUnfiltered && effectiveCursor === null) {
        this.unfilteredSyncOrigins.add(syncOriginKey);
      }

      const searchObj = buildSearchObject(opts?.criteria);
      const rawUids = await client.search(searchObj, { uid: true });
      // F22 safety: search() returns false on failure — NEVER treat false as an empty mailbox!
      if (rawUids === false) {
        throw new Error(`IMAP SEARCH failed in folder "${folder}".`);
      }
      const allUids = Array.isArray(rawUids)
        ? [...rawUids].sort((a, b) => a - b)
        : [];

      const remainingUids =
        effectiveCursor !== null
          ? allUids.filter((u) => u > effectiveCursor)
          : allUids;
      const pageUids = remainingUids.slice(0, batchSize);
      const nextCursor =
        remainingUids.length > batchSize
          ? pageUids[pageUids.length - 1] ?? null
          : null;

      // R2-01: Never trust cursor pagination alone for full-sync completion!
      // Only mark full sync complete when every UID in `allUids` actually exists in SQLite
      // for `(account.id, folder, uidvalidity)` after upserting `pageUids`.
      const prevFullSync =
        fsResult.state.full_sync_completed_uidvalidity === uidvalidity;
      const canFinishUnfiltered =
        isUnfiltered &&
        nextCursor === null &&
        (this.unfilteredSyncOrigins.has(syncOriginKey) ||
          effectiveCursor === null ||
          prevFullSync);

      let prunedCount = 0;
      if (pageUids.length === 0) {
        let completesFullSync = false;
        if (canFinishUnfiltered) {
          prunedCount = this.repo.pruneMissingFolderUids(
            account.id,
            folder,
            allUids
          );
          completesFullSync = this.repo.hasAllFolderUidsSynced(
            account.id,
            folder,
            uidvalidity,
            allUids
          );
        }
        if (completesFullSync) {
          this.repo.upsertFolderState({
            account_id: account.id,
            folder,
            uidvalidity,
            total_messages: totalInFolder,
            mark_full_sync_complete: true,
          });
        }
        const metrics = this.repo.getTodayMetrics(account.id);
        return {
          account_id: account.id,
          folder,
          fetched_count: 0,
          synced_uids: [],
          next_cursor_uid: null,
          total_matching: allUids.length,
          uidvalidity,
          uidvalidity_changed: fsResult.uidvalidityChanged,
          cursor_reset: cursorReset,
          pruned_count: prunedCount,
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
      const records: Array<
        Omit<MessageRecord, "updated_at" | "decision_bucket" | "protected_reason">
      > = [];
      const selfEmails = new Set(
        [
          account.username.trim().toLowerCase(),
          ...account.self_addresses.map((a) => a.toLowerCase()),
        ].filter(Boolean)
      );
      const isSentFolder =
        account.sent_folder !== null
          ? folder === account.sent_folder
          : folder.toLowerCase().includes("sent");
      const learnedSentSenders: string[] = [];

      const fetchQuery: Record<string, unknown> = {
        uid: true,
        flags: true,
        size: true,
        envelope: true,
        bodyStructure: true,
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

      try {
        for await (const msg of client.fetch(uidSeq, fetchQuery, {
          uid: true,
        })) {
          const headerBuf = Buffer.isBuffer(msg.headers)
            ? msg.headers
            : Buffer.alloc(0);
          bytesDownloaded += headerBuf.length + 256;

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
          const attachmentNames = extractAttachmentNamesFromBodyStructure(
            msg.bodyStructure
          );
          const hasSentLabel = gmLabels.some(
            (l) => l.toLowerCase() === "\\sent"
          );
          if (isSentFolder && fromAddr !== "unknown@unknown") {
            learnedSentSenders.push(fromAddr);
          }
          const isFromSelf =
            selfEmails.has(fromAddr) || isSentFolder || hasSentLabel;

          records.push({
            account_id: account.id,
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
            has_attachments: attachmentNames.length > 0,
            attachment_names: attachmentNames,
            triage_status: "unprocessed",
            decision_score: null,
            decision_tier: null,
            decision_reason: null,
            staged_at: null,
          });
        }
      } finally {
        if (bytesDownloaded > 0 || records.length > 0) {
          this.repo.recordMetrics(account.id, {
            bytes_downloaded: bytesDownloaded,
            headers_fetched: records.length,
          });
        }
      }

      if (learnedSentSenders.length > 0) {
        this.repo.addSelfAddresses(account.id, learnedSentSenders);
      }

      this.repo.upsertMessages(records);
      let completesFullSync = false;
      if (canFinishUnfiltered) {
        prunedCount = this.repo.pruneMissingFolderUids(
          account.id,
          folder,
          allUids
        );
        completesFullSync = this.repo.hasAllFolderUidsSynced(
          account.id,
          folder,
          uidvalidity,
          allUids
        );
      }

      // R3-02: Only advance `last_uid_synced` along actually fetched contiguous UIDs,
      // and clear stale full-sync completeness if a skipped cursor or omitted server UID leaves gaps!
      const fetchedUidSet = new Set(records.map((r) => r.uid));
      let contiguousMaxUid = fsResult.state.last_uid_synced;
      const cursorSkippedGap =
        isUnfiltered &&
        effectiveCursor !== null &&
        effectiveCursor > fsResult.state.last_uid_synced &&
        allUids.some(
          (u) => u > fsResult.state.last_uid_synced && u <= effectiveCursor!
        );
      const serverOmittedUid = pageUids.some((u) => !fetchedUidSet.has(u));
      if (isUnfiltered && !cursorSkippedGap) {
        for (const u of pageUids) {
          if (!fetchedUidSet.has(u)) break;
          if (u > contiguousMaxUid) contiguousMaxUid = u;
        }
      }
      const clearFullSync =
        isUnfiltered &&
        !completesFullSync &&
        (cursorSkippedGap || serverOmittedUid);

      this.repo.upsertFolderState({
        account_id: account.id,
        folder,
        uidvalidity,
        total_messages: totalInFolder,
        last_uid_synced: isUnfiltered ? contiguousMaxUid : undefined,
        mark_full_sync_complete: completesFullSync,
        clear_full_sync_complete: clearFullSync,
      });

      const metrics = this.repo.getTodayMetrics(account.id);

      return {
        account_id: account.id,
        folder,
        fetched_count: records.length,
        synced_uids: records.map((r) => r.uid),
        next_cursor_uid: nextCursor,
        total_matching: allUids.length,
        uidvalidity,
        uidvalidity_changed: fsResult.uidvalidityChanged,
        cursor_reset: cursorReset,
        pruned_count: prunedCount,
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
    return this.withRetry(accountId, account, (client, session) =>
      this.syncHeadersOnClient(client, session, account, folder, opts)
    );
  }

  // ---------- Bounded, UIDVALIDITY-Guarded Ephemeral Snippets (F14, F18) ----------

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

    // F18: Cache check, bandwidth admission, and download ALL run inside the per-account queue!
    return this.enqueue(accountId, async (session) => {
      const folderState = this.repo.getFolderState(accountId, folder);
      const expectedUv = folderState?.uidvalidity;

      const snippets: EphemeralBodyRecord[] = [];
      const missingUids: number[] = [];

      for (const uid of uids) {
        if (!opts?.force_refresh) {
          const cached = this.repo.getEphemeralBody(
            accountId,
            folder,
            uid,
            expectedUv
          );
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

      const startMetrics = this.repo.getTodayMetrics(accountId);
      if (startMetrics.bytes_downloaded >= pauseLimit) {
        return {
          snippets,
          bytes_downloaded: 0,
          daily_bytes_remaining: 0,
          paused_for_bandwidth: true,
        };
      }

      const stillMissing = new Set<number>(missingUids);
      let totalBytesDownloaded = 0;
      let paused = false;
      let lastErr: unknown;

      for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt++) {
        if (stillMissing.size === 0) break;
        const currentMetrics = this.repo.getTodayMetrics(accountId);
        const remainingBudget = Math.max(
          0,
          pauseLimit - currentMetrics.bytes_downloaded
        );
        if (remainingBudget <= 0) {
          paused = true;
          break;
        }

        let bytesDownloaded = 0;
        let fetchedBodies = 0;
        let lock: Awaited<ReturnType<ImapFlow["getMailboxLock"]>> | null = null;

        try {
          const client = await this.ensureConnected(session, account);
          lock = await client.getMailboxLock(folder);

          // F14: Verify live mailbox UIDVALIDITY before fetching bodies!
          const liveUidValidity = requireLiveUidValidity(client);
          const fsRes = this.repo.upsertFolderState({
            account_id: accountId,
            folder,
            uidvalidity: liveUidValidity,
          });
          if (fsRes.uidvalidityChanged) {
            // Stale UIDs were invalidated; do not pair replacement messages with old headers
            return {
              snippets: [],
              bytes_downloaded: totalBytesDownloaded,
              daily_bytes_remaining: Math.max(
                0,
                pauseLimit - currentMetrics.bytes_downloaded
              ),
              paused_for_bandwidth: false,
            };
          }

          // Fetch bounded prefix per message (MAX_BODY_FETCH_BYTES = 64 KiB) to avoid pulling giant attachments!
          // R2-08: Also cap the number of UIDs sent in one FETCH to fit remainingBudget so ImapFlow
          // does not drain extra responses beyond the daily pause limit.
          const perMsgCap = Math.max(
            1024,
            Math.min(MAX_BODY_FETCH_BYTES, remainingBudget)
          );
          const maxMsgsForBudget = Math.max(
            1,
            Math.floor(remainingBudget / perMsgCap)
          );
          const targetList = Array.from(stillMissing);
          const fetchUids = targetList.slice(0, maxMsgsForBudget);
          if (fetchUids.length < targetList.length) {
            paused = true;
          }
          const seq = fetchUids.join(",");

          const parseAndSanitize = async (rawBuf: Buffer) => {
            let parsedHtml: string | null = null;
            let parsedText: string | null = null;
            try {
              const parsed = await simpleParser(rawBuf);
              parsedHtml = typeof parsed.html === "string" ? parsed.html : null;
              parsedText = typeof parsed.text === "string" ? parsed.text : null;
            } catch {
              parsedText = rawBuf.toString("utf8");
            }
            return sanitizeEmailBody({
              html: parsedHtml,
              text: parsedText,
              maxChars,
            });
          };

          const singleRetryQueue: number[] = [];

          for await (const msg of client.fetch(
            seq,
            {
              uid: true,
              source: { start: 0, maxLength: perMsgCap },
            },
            { uid: true }
          )) {
            const rawBuf = Buffer.isBuffer(msg.source)
              ? msg.source
              : Buffer.alloc(0);
            bytesDownloaded += rawBuf.length;
            fetchedBodies++;

            const sanitized = await parseAndSanitize(rawBuf);

            // Interactive single-email "Load email" fallback: if a 64 KiB prefix was consumed
            // by large headers/leading MIME parts and produced an empty body, retry once with 256 KiB.
            const extendedCap = 256 * 1024;
            if (
              uids.length === 1 &&
              sanitized.plain_snippet === "(Empty message body)" &&
              rawBuf.length >= perMsgCap &&
              perMsgCap < extendedCap &&
              currentMetrics.bytes_downloaded + bytesDownloaded + extendedCap <=
                pauseLimit
            ) {
              singleRetryQueue.push(msg.uid);
              continue;
            }

            const saved = this.repo.upsertEphemeralBody({
              account_id: accountId,
              folder,
              uid: msg.uid,
              uidvalidity: liveUidValidity,
              plain_snippet: sanitized.plain_snippet,
              sanitized_html: sanitized.sanitized_html,
              blocked_image_count: sanitized.blocked_image_count,
              ttl_minutes: ttlMinutes,
            });
            snippets.push(saved);
            stillMissing.delete(msg.uid);

            if (currentMetrics.bytes_downloaded + bytesDownloaded >= pauseLimit) {
              paused = true;
              break;
            }
          }

          if (singleRetryQueue.length > 0 && !paused) {
            const extendedCap = Math.min(
              256 * 1024,
              Math.max(
                perMsgCap,
                pauseLimit - (currentMetrics.bytes_downloaded + bytesDownloaded)
              )
            );
            for await (const msg of client.fetch(
              singleRetryQueue.join(","),
              {
                uid: true,
                source: { start: 0, maxLength: extendedCap },
              },
              { uid: true }
            )) {
              const rawBuf = Buffer.isBuffer(msg.source)
                ? msg.source
                : Buffer.alloc(0);
              bytesDownloaded += rawBuf.length;
              fetchedBodies++;
              const sanitized = await parseAndSanitize(rawBuf);
              const saved = this.repo.upsertEphemeralBody({
                account_id: accountId,
                folder,
                uid: msg.uid,
                uidvalidity: liveUidValidity,
                plain_snippet: sanitized.plain_snippet,
                sanitized_html: sanitized.sanitized_html,
                blocked_image_count: sanitized.blocked_image_count,
                ttl_minutes: ttlMinutes,
              });
              snippets.push(saved);
              stillMissing.delete(msg.uid);
            }
          }

          lastErr = undefined;
          break;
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
        } finally {
          if (lock) {
            try {
              lock.release();
            } catch {
              // ignore release on dropped socket
            }
          }
          if (bytesDownloaded > 0 || fetchedBodies > 0) {
            totalBytesDownloaded += bytesDownloaded;
            this.repo.recordMetrics(accountId, {
              bytes_downloaded: bytesDownloaded,
              bodies_fetched: fetchedBodies,
            });
          }
        }
      }

      if (lastErr) {
        throw lastErr;
      }

      const updatedMetrics = this.repo.getTodayMetrics(accountId);
      return {
        snippets,
        bytes_downloaded: totalBytesDownloaded,
        daily_bytes_remaining: Math.max(
          0,
          pauseLimit - updatedMetrics.bytes_downloaded
        ),
        paused_for_bandwidth:
          paused || updatedMetrics.bytes_downloaded >= pauseLimit,
      };
    });
  }

  /**
   * Full-body HTML + inline cid: image fetch for Reader & Shuffle views.
   * Downloads up to 512 KB raw source for typical emails, or selectively downloads ONLY
   * text/html, text/plain, and small inline cid: images via BODYSTRUCTURE for larger emails
   * (avoiding multi-megabyte binary attachments). Never persists large HTML into SQLite.
   */
  async fetchReaderBody(
    accountId: string,
    folder = "INBOX",
    uid: number,
    expectedUidValidity?: number
  ): Promise<ImapReaderBodyResult> {
    const account = this.requireAccount(accountId);
    const pauseLimit =
      this.opts?.bandwidthPauseBytes ?? BANDWIDTH_HARD_PAUSE_BYTES;
    const MAX_DIRECT_SOURCE_BYTES = 512 * 1024;
    const MAX_INLINE_IMAGE_BYTES = 512 * 1024;
    const MAX_READER_TOTAL_BYTES = 1536 * 1024;

    const extractFromParsed = async (rawBuf: Buffer) => {
      let parsedHtml: string | null = null;
      let parsedText: string | null = null;
      const cidImages = new Map<string, string>();
      const attachmentNames: string[] = [];
      let totalCidBytes = 0;

      try {
        const parsed = await simpleParser(rawBuf);
        parsedHtml = typeof parsed.html === "string" ? parsed.html : null;
        parsedText = typeof parsed.text === "string" ? parsed.text : null;

        for (const att of parsed.attachments ?? []) {
          const mime = (att.contentType ?? "").toLowerCase();
          const cidRaw = (att.cid ?? att.contentId ?? "")
            .trim()
            .replace(/^<|>$/g, "")
            .toLowerCase();
          const isAllowedImg = /^image\/(png|jpeg|jpg|gif|webp)$/.test(mime);
          if (
            cidRaw &&
            isAllowedImg &&
            Buffer.isBuffer(att.content) &&
            att.content.length <= MAX_INLINE_IMAGE_BYTES &&
            totalCidBytes + att.content.length <= MAX_READER_TOTAL_BYTES
          ) {
            totalCidBytes += att.content.length;
            const normMime = mime === "image/jpg" ? "image/jpeg" : mime;
            cidImages.set(
              cidRaw,
              `data:${normMime};base64,${att.content.toString("base64")}`
            );
          } else if (att.filename) {
            attachmentNames.push(att.filename);
          }
        }
      } catch {
        parsedText = rawBuf.toString("utf8");
      }

      const reader = sanitizeEmailBodyForReader({
        html: parsedHtml,
        text: parsedText,
        cidImages,
      });
      return { reader, attachmentNames };
    };

    const readStreamToBuffer = async (
      stream: NodeJS.ReadableStream,
      maxBytes: number
    ): Promise<Buffer> => {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const take = Math.min(buf.length, Math.max(0, maxBytes - total));
        if (take > 0) {
          chunks.push(take === buf.length ? buf : buf.subarray(0, take));
          total += take;
        }
        if (total >= maxBytes) break;
      }
      return Buffer.concat(chunks);
    };

    type BodyNode = {
      part?: string;
      type?: string;
      disposition?: string;
      dispositionParameters?: Record<string, string>;
      parameters?: Record<string, string>;
      id?: string;
      size?: number;
      childNodes?: BodyNode[];
    };

    const collectBodyParts = (root: BodyNode | undefined) => {
      const htmlParts: BodyNode[] = [];
      const textParts: BodyNode[] = [];
      const inlineImages: BodyNode[] = [];
      const attachments: string[] = [];

      const walk = (node: BodyNode | undefined) => {
        if (!node) return;
        const mime = (node.type ?? "").toLowerCase();
        const disp = (node.disposition ?? "").toLowerCase();
        const fname =
          node.dispositionParameters?.["filename"] ??
          node.parameters?.["name"] ??
          "";

        if (node.childNodes && node.childNodes.length > 0) {
          for (const child of node.childNodes) walk(child);
          return;
        }
        if (!node.part) return;

        if (mime === "text/html" && disp !== "attachment") {
          htmlParts.push(node);
        } else if (mime === "text/plain" && disp !== "attachment") {
          textParts.push(node);
        } else if (
          /^image\/(png|jpeg|jpg|gif|webp)$/.test(mime) &&
          (node.id || disp === "inline") &&
          (node.size ?? 0) <= MAX_INLINE_IMAGE_BYTES
        ) {
          inlineImages.push(node);
        } else if (fname) {
          attachments.push(fname);
        }
      };

      walk(root);
      return { htmlParts, textParts, inlineImages, attachments };
    };

    return this.enqueue(accountId, async (session) => {
      const startMetrics = this.repo.getTodayMetrics(accountId);
      const cachedFs = this.repo.getFolderState(accountId, folder);
      if (
        expectedUidValidity !== undefined &&
        expectedUidValidity > 0 &&
        cachedFs &&
        cachedFs.uidvalidity !== expectedUidValidity
      ) {
        return {
          account_id: accountId,
          folder,
          uid,
          uidvalidity: cachedFs.uidvalidity,
          plain_text: "",
          sanitized_html: "",
          external_image_count: 0,
          trackers_blocked: 0,
          inline_image_count: 0,
          truncated: false,
          attachment_names: [],
          bytes_downloaded: 0,
          daily_bytes_remaining: Math.max(
            0,
            pauseLimit - startMetrics.bytes_downloaded
          ),
          paused_for_bandwidth: false,
          not_found_in_folder: false,
          uidvalidity_mismatch: true,
        };
      }
      if (startMetrics.bytes_downloaded >= pauseLimit) {
        return {
          account_id: accountId,
          folder,
          uid,
          uidvalidity: this.repo.getFolderState(accountId, folder)?.uidvalidity ?? 0,
          plain_text: "",
          sanitized_html: "",
          external_image_count: 0,
          trackers_blocked: 0,
          inline_image_count: 0,
          truncated: false,
          attachment_names: [],
          bytes_downloaded: 0,
          daily_bytes_remaining: 0,
          paused_for_bandwidth: true,
          not_found_in_folder: false,
        };
      }

      let lastErr: unknown;
      for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt++) {
        const currentMetrics = this.repo.getTodayMetrics(accountId);
        const remainingBudget = Math.max(
          0,
          pauseLimit - currentMetrics.bytes_downloaded
        );
        if (remainingBudget <= 0) {
          return {
            account_id: accountId,
            folder,
            uid,
            uidvalidity: this.repo.getFolderState(accountId, folder)?.uidvalidity ?? 0,
            plain_text: "",
            sanitized_html: "",
            external_image_count: 0,
            trackers_blocked: 0,
            inline_image_count: 0,
            truncated: false,
            attachment_names: [],
            bytes_downloaded: 0,
            daily_bytes_remaining: 0,
            paused_for_bandwidth: true,
            not_found_in_folder: false,
          };
        }

        let bytesDownloaded = 0;
        let fetchedBody = 0;
        let lock: Awaited<ReturnType<ImapFlow["getMailboxLock"]>> | null = null;

        try {
          const client = await this.ensureConnected(session, account);
          lock = await client.getMailboxLock(folder);
          const liveUidValidity = requireLiveUidValidity(client);
          const fsRes = this.repo.upsertFolderState({
            account_id: accountId,
            folder,
            uidvalidity: liveUidValidity,
          });
          if (
            fsRes.uidvalidityChanged ||
            (expectedUidValidity !== undefined &&
              expectedUidValidity > 0 &&
              liveUidValidity !== expectedUidValidity)
          ) {
            return {
              account_id: accountId,
              folder,
              uid,
              uidvalidity: liveUidValidity,
              plain_text: "",
              sanitized_html: "",
              external_image_count: 0,
              trackers_blocked: 0,
              inline_image_count: 0,
              truncated: false,
              attachment_names: [],
              bytes_downloaded: 0,
              daily_bytes_remaining: Math.max(
                0,
                pauseLimit - currentMetrics.bytes_downloaded
              ),
              paused_for_bandwidth: false,
              not_found_in_folder: false,
              uidvalidity_mismatch: true,
            };
          }

          const cachedMsg = this.repo.getMessage(accountId, folder, uid);
          const knownLarge =
            cachedMsg !== null && cachedMsg.size_bytes > MAX_DIRECT_SOURCE_BYTES;

          // For large messages (>512 KB), inspect BODYSTRUCTURE first so giant attachments are skipped
          if (knownLarge) {
            let bodyStruct: BodyNode | undefined;
            let foundMeta = false;
            try {
              for await (const meta of client.fetch(
                String(uid),
                { uid: true, bodyStructure: true, size: true },
                { uid: true }
              )) {
                foundMeta = true;
                bodyStruct = meta.bodyStructure as BodyNode | undefined;
              }
            } catch {
              // Fallback to bounded direct source fetch below if BODYSTRUCTURE is unsupported
            }

            if (foundMeta && bodyStruct) {
              const parts = collectBodyParts(bodyStruct);
              if (parts.htmlParts.length > 0 || parts.textParts.length > 0) {
                let htmlStr: string | null = null;
                let textStr: string | null = null;
                const cidImages = new Map<string, string>();
                const maxBudget = Math.min(MAX_READER_TOTAL_BYTES, remainingBudget);

                const htmlPart = parts.htmlParts[0];
                if (htmlPart?.part && bytesDownloaded < maxBudget) {
                  const dl = await client.download(String(uid), htmlPart.part, {
                    uid: true,
                    maxBytes: Math.min(512 * 1024, maxBudget - bytesDownloaded),
                  });
                  if (dl?.content) {
                    const buf = await readStreamToBuffer(
                      dl.content,
                      Math.min(512 * 1024, maxBudget - bytesDownloaded)
                    );
                    bytesDownloaded += buf.length;
                    htmlStr = buf.toString("utf8");
                  }
                }

                const textPart = parts.textParts[0];
                if (!htmlStr && textPart?.part && bytesDownloaded < maxBudget) {
                  const dl = await client.download(String(uid), textPart.part, {
                    uid: true,
                    maxBytes: Math.min(128 * 1024, maxBudget - bytesDownloaded),
                  });
                  if (dl?.content) {
                    const buf = await readStreamToBuffer(
                      dl.content,
                      Math.min(128 * 1024, maxBudget - bytesDownloaded)
                    );
                    bytesDownloaded += buf.length;
                    textStr = buf.toString("utf8");
                  }
                }

                for (const imgPart of parts.inlineImages) {
                  if (!imgPart.part || !imgPart.id) continue;
                  const avail = maxBudget - bytesDownloaded;
                  if (avail <= 1024) break;
                  try {
                    const dl = await client.download(String(uid), imgPart.part, {
                      uid: true,
                      maxBytes: Math.min(MAX_INLINE_IMAGE_BYTES, avail),
                    });
                    if (dl?.content) {
                      const buf = await readStreamToBuffer(
                        dl.content,
                        Math.min(MAX_INLINE_IMAGE_BYTES, avail)
                      );
                      bytesDownloaded += buf.length;
                      const cidKey = imgPart.id
                        .trim()
                        .replace(/^<|>$/g, "")
                        .toLowerCase();
                      const rawMime = (imgPart.type ?? "image/png").toLowerCase();
                      const normMime =
                        rawMime === "image/jpg" ? "image/jpeg" : rawMime;
                      cidImages.set(
                        cidKey,
                        `data:${normMime};base64,${buf.toString("base64")}`
                      );
                    }
                  } catch {
                    // Skip broken inline image part
                  }
                }

                fetchedBody = 1;
                if (parts.attachments.length > 0) {
                  this.repo.updateMessageAttachments(
                    accountId,
                    folder,
                    uid,
                    liveUidValidity,
                    parts.attachments
                  );
                }
                const reader = sanitizeEmailBodyForReader({
                  html: htmlStr,
                  text: textStr,
                  cidImages,
                });
                const updatedMetrics = this.repo.getTodayMetrics(accountId);
                return {
                  account_id: accountId,
                  folder,
                  uid,
                  uidvalidity: liveUidValidity,
                  ...reader,
                  attachment_names: parts.attachments,
                  bytes_downloaded: bytesDownloaded,
                  daily_bytes_remaining: Math.max(
                    0,
                    pauseLimit - (updatedMetrics.bytes_downloaded + bytesDownloaded)
                  ),
                  paused_for_bandwidth: false,
                  not_found_in_folder: false,
                };
              }
            }
          }

          // Standard single-round-trip fetch bounded at 512 KB (or remaining daily budget)
          const cap = Math.max(
            4096,
            Math.min(MAX_DIRECT_SOURCE_BYTES, remainingBudget)
          );
          let rawBuf: Buffer | null = null;
          for await (const msg of client.fetch(
            String(uid),
            { uid: true, source: { start: 0, maxLength: cap } },
            { uid: true }
          )) {
            rawBuf = Buffer.isBuffer(msg.source)
              ? msg.source
              : Buffer.alloc(0);
            bytesDownloaded += rawBuf.length;
            fetchedBody = 1;
          }

          if (!rawBuf) {
            const updatedMetrics = this.repo.getTodayMetrics(accountId);
            return {
              account_id: accountId,
              folder,
              uid,
              uidvalidity: liveUidValidity,
              plain_text: "",
              sanitized_html: "",
              external_image_count: 0,
              trackers_blocked: 0,
              inline_image_count: 0,
              truncated: false,
              attachment_names: [],
              bytes_downloaded: bytesDownloaded,
              daily_bytes_remaining: Math.max(
                0,
                pauseLimit - updatedMetrics.bytes_downloaded
              ),
              paused_for_bandwidth: false,
              not_found_in_folder: true,
            };
          }

          const { reader, attachmentNames } = await extractFromParsed(rawBuf);
          if (attachmentNames.length > 0) {
            this.repo.updateMessageAttachments(
              accountId,
              folder,
              uid,
              liveUidValidity,
              attachmentNames
            );
          }
          const updatedMetrics = this.repo.getTodayMetrics(accountId);
          return {
            account_id: accountId,
            folder,
            uid,
            uidvalidity: liveUidValidity,
            ...reader,
            attachment_names: attachmentNames,
            bytes_downloaded: bytesDownloaded,
            daily_bytes_remaining: Math.max(
              0,
              pauseLimit - (updatedMetrics.bytes_downloaded + bytesDownloaded)
            ),
            paused_for_bandwidth: false,
            not_found_in_folder: false,
          };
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
        } finally {
          if (lock) {
            try {
              lock.release();
            } catch {
              // ignore
            }
          }
          if (bytesDownloaded > 0 || fetchedBody > 0) {
            this.repo.recordMetrics(accountId, {
              bytes_downloaded: bytesDownloaded,
              bodies_fetched: fetchedBody,
            });
          }
        }
      }

      throw lastErr;
    });
  }

  // ---------- Safe, Chunked, Persisted Execution & Undo ----------

  private getOperationContext(): ImapOperationContext {
    return {
      repo: this.repo,
      requireAccount: (accountId) => this.requireAccount(accountId),
      enqueue: (accountId, fn, allowWhileClosing) =>
        this.enqueue(accountId, fn, allowWhileClosing),
      ensureConnected: (session, account) =>
        this.ensureConnected(session, account),
      syncHeadersOnClient: (client, session, account, folder, opts) =>
        this.syncHeadersOnClient(client, session, account, folder, opts),
      getChunkDelayMs: () => this.getChunkDelayMs(),
      getMoveRetryDelaysMs: () => this.getMoveRetryDelaysMs(),
    };
  }

  async executeActionBatch(
    batchOrId: string | ActionBatchDetail,
    opts?: {
      expectedRevision?: string;
      bypassAiProtection?: boolean;
      onProgress?: (progress: {
        batch_id: string;
        processed: number;
        total: number;
        executed: number;
        skipped: number;
        failed: number;
        uncertain: number;
      }) => void;
    }
  ): Promise<ImapBatchExecutionResult> {
    return executeActionBatchOperation(
      this.getOperationContext(),
      batchOrId,
      opts
    );
  }

  async undoActionBatch(
    batchOrId: string | ActionBatchDetail
  ): Promise<ImapBatchUndoResult> {
    return undoActionBatchOperation(this.getOperationContext(), batchOrId);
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

  /**
   * F21: Serializes account disconnect through the per-account queue so in-flight operations drain cleanly,
   * while bounding LOGOUT so a dead post-sleep TCP socket can never hang shutdown forever.
   */
  async closeAccount(accountId: string): Promise<void> {
    const existing = this.sessions.get(accountId);
    if (!existing) return;
    this.clearIdleTimer(existing);
    this.closingAccounts.add(accountId);
    try {
      await this.enqueue(
        accountId,
        async (s) => {
          this.clearIdleTimer(s);
          if (s.client) {
            const client = s.client;
            s.client = null;
            await this.safeCloseClient(client);
          }
        },
        true
      );
      this.sessions.delete(accountId);
    } finally {
      this.closingAccounts.delete(accountId);
    }
  }

  async closeAll(): Promise<void> {
    const ids = Array.from(this.sessions.keys());
    await Promise.all(ids.map((id) => this.closeAccount(id)));
  }

  /**
   * Immediate non-blocking socket teardown used as a last-resort safety net during daemon shutdown
   * if an in-flight IMAP operation is wedged on a dead post-sleep TCP socket.
   */
  forceCloseAll(): void {
    for (const s of this.sessions.values()) {
      this.clearIdleTimer(s);
      if (s.client) {
        try {
          s.client.close();
        } catch {
          // ignore
        }
        s.client = null;
      }
    }
    this.sessions.clear();
  }
}
