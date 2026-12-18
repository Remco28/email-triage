import { ImapFlow, type SearchObject } from "imapflow";
import { simpleParser } from "mailparser";
import type { TriageRepository } from "../db/repository.ts";
import { computeThreadKey } from "../db/repository.ts";
import { accountSecretKey, type SecretStore } from "../platform/secrets.ts";
import {
  collectProtectionReasons,
  isReservedSystemLabel,
} from "../shared/protection.ts";
import {
  BANDWIDTH_HARD_PAUSE_BYTES,
  BANDWIDTH_WARN_BYTES,
  DEFAULT_PREFLIGHT_COUNT_GATE,
  DEFAULT_SNIPPET_TTL_MINUTES,
  IMAP_MUTATION_CHUNK_SIZE,
  MAX_BODY_FETCH_BYTES,
  MAX_SNIPPET_CHARS,
  type AccountRecord,
  type ActionBatchDetail,
  type ActionBatchItemView,
  type BatchItemExecutionState,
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

export class ConflictError extends Error {
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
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

function hasAnySearchCriteria(criteria?: SearchCriteria): boolean {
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

function requireLiveUidValidity(client: ImapFlow): number {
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

function chunkArray<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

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

  // ---------- Safe IMAP Mutation Primitives (F04, F05, F10) ----------

  private async assertSafeLabelTarget(
    client: ImapFlow,
    account: AccountRecord,
    label: string
  ): Promise<void> {
    if (isReservedSystemLabel(label, account)) {
      throw new Error(
        `Forbidden label target "${label}": cannot target INBOX or a system/special-use folder.`
      );
    }
    const boxes = await client.list();
    const match = boxes.find(
      (b) => b.path.toLowerCase() === label.trim().toLowerCase()
    );
    if (match) {
      if (match.specialUse) {
        throw new Error(
          `Forbidden label target "${label}": server marks it as special-use (${match.specialUse}).`
        );
      }
      if (match.flags && match.flags.has("\\Noselect")) {
        throw new Error(
          `Forbidden label target "${label}": folder is non-selectable.`
        );
      }
    }
  }

  private async safeMove(
    client: ImapFlow,
    session: AccountSession,
    uidSeq: string,
    destination: string
  ): Promise<{ uidMap?: Map<number, number>; uidValidity: number | null }> {
    if (session.capabilities.has("MOVE")) {
      const res = await client.messageMove(uidSeq, destination, { uid: true });
      if (!res || typeof res !== "object") {
        throw new Error(
          `IMAP UID MOVE to "${destination}" was rejected by server.`
        );
      }
      const uv =
        "uidValidity" in res && res.uidValidity !== undefined
          ? Number(res.uidValidity)
          : null;
      return {
        uidMap: "uidMap" in res ? (res.uidMap as Map<number, number> | undefined) : undefined,
        uidValidity: uv && Number.isFinite(uv) ? uv : null,
      };
    }

    // Explicit safe fallback ONLY when UIDPLUS is supported (never rely on ImapFlow's unsafe move.js fallback!)
    if (!session.capabilities.has("UIDPLUS")) {
      throw new Error(
        `Server supports neither MOVE nor UIDPLUS; refusing unsafe move to "${destination}".`
      );
    }

    const copyRes = await client.messageCopy(uidSeq, destination, { uid: true });
    if (!copyRes || typeof copyRes !== "object") {
      throw new Error(
        `IMAP UID COPY to "${destination}" failed; originals left untouched.`
      );
    }
    const uidMap =
      "uidMap" in copyRes
        ? (copyRes.uidMap as Map<number, number> | undefined)
        : undefined;
    if (!uidMap || uidMap.size === 0) {
      throw new Error(
        `IMAP UID COPY to "${destination}" returned no COPYUID mapping; refusing to delete originals.`
      );
    }

    const copiedSourceSeq = Array.from(uidMap.keys()).join(",");
    await this.safeDelete(client, session, copiedSourceSeq);

    const uv =
      "uidValidity" in copyRes && copyRes.uidValidity !== undefined
        ? Number(copyRes.uidValidity)
        : null;
    return {
      uidMap,
      uidValidity: uv && Number.isFinite(uv) ? uv : null,
    };
  }

  private async safeCopy(
    client: ImapFlow,
    uidSeq: string,
    destination: string
  ): Promise<{ uidMap?: Map<number, number>; uidValidity: number | null }> {
    const res = await client.messageCopy(uidSeq, destination, { uid: true });
    if (!res || typeof res !== "object") {
      throw new Error(
        `IMAP UID COPY to "${destination}" was rejected by server.`
      );
    }
    const uv =
      "uidValidity" in res && res.uidValidity !== undefined
        ? Number(res.uidValidity)
        : null;
    return {
      uidMap: "uidMap" in res ? (res.uidMap as Map<number, number> | undefined) : undefined,
      uidValidity: uv && Number.isFinite(uv) ? uv : null,
    };
  }

  private async safeDelete(
    client: ImapFlow,
    session: AccountSession,
    uidSeq: string
  ): Promise<void> {
    if (!session.capabilities.has("UIDPLUS")) {
      throw new Error(
        "Server lacks UIDPLUS; refusing delete to prevent mailbox-wide EXPUNGE."
      );
    }
    const flagged = await client.messageFlagsAdd(uidSeq, ["\\Deleted"], {
      uid: true,
    });
    if (!flagged) {
      throw new Error("Failed to flag messages \\Deleted before UID EXPUNGE.");
    }
    const deleted = await client.messageDelete(uidSeq, { uid: true });
    if (!deleted) {
      throw new Error("IMAP UID EXPUNGE rejected by server.");
    }
  }

  private async safeGmailLabels(
    client: ImapFlow,
    session: AccountSession,
    uidSeq: string,
    labels: string[],
    mode: "add" | "remove"
  ): Promise<void> {
    if (!session.capabilities.has("X-GM-EXT-1")) {
      throw new Error("Gmail X-GM-EXT-1 capability is required for label operations.");
    }
    const ok =
      mode === "add"
        ? await client.messageFlagsAdd(uidSeq, labels, {
            uid: true,
            useLabels: true,
          })
        : await client.messageFlagsRemove(uidSeq, labels, {
            uid: true,
            useLabels: true,
          });
    if (!ok) {
      throw new Error(
        `Gmail label ${mode} (${labels.join(", ")}) rejected by server.`
      );
    }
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

      // Determine whether this completes a full unfiltered sweep from the start (or incremental top-up after one)
      const prevFullSync =
        fsResult.state.full_sync_completed_uidvalidity === uidvalidity;
      const completesFullSync =
        isUnfiltered &&
        nextCursor === null &&
        (this.unfilteredSyncOrigins.has(syncOriginKey) ||
          effectiveCursor === null ||
          prevFullSync);

      let prunedCount = 0;
      if (completesFullSync) {
        prunedCount = this.repo.pruneMissingFolderUids(
          account.id,
          folder,
          allUids
        );
      }

      if (pageUids.length === 0) {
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
      const maxUid = pageUids[pageUids.length - 1] ?? 0;
      this.repo.upsertFolderState({
        account_id: account.id,
        folder,
        uidvalidity,
        total_messages: totalInFolder,
        last_uid_synced: isUnfiltered ? maxUid : undefined,
        mark_full_sync_complete: completesFullSync,
      });

      const metrics = this.repo.getTodayMetrics(account.id);

      return {
        account_id: account.id,
        folder,
        fetched_count: records.length,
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

      const client = await this.ensureConnected(session, account);
      const lock = await client.getMailboxLock(folder);
      let bytesDownloaded = 0;
      let fetchedBodies = 0;
      let paused = false;

      try {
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
            bytes_downloaded: 0,
            daily_bytes_remaining: Math.max(
              0,
              pauseLimit - startMetrics.bytes_downloaded
            ),
            paused_for_bandwidth: false,
          };
        }

        const remainingBudget = Math.max(
          0,
          pauseLimit - startMetrics.bytes_downloaded
        );
        if (remainingBudget <= 0) {
          return {
            snippets,
            bytes_downloaded: 0,
            daily_bytes_remaining: 0,
            paused_for_bandwidth: true,
          };
        }

        // Fetch bounded prefix per message (MAX_BODY_FETCH_BYTES = 64 KiB) to avoid pulling giant attachments!
        const perMsgCap = Math.max(
          1024,
          Math.min(MAX_BODY_FETCH_BYTES, remainingBudget)
        );
        const seq = missingUids.join(",");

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
            uidvalidity: liveUidValidity,
            plain_snippet: sanitized.plain_snippet,
            sanitized_html: sanitized.sanitized_html,
            blocked_image_count: sanitized.blocked_image_count,
            ttl_minutes: ttlMinutes,
          });
          snippets.push(saved);

          if (startMetrics.bytes_downloaded + bytesDownloaded >= pauseLimit) {
            paused = true;
            break;
          }
        }
      } finally {
        lock.release();
        // Always record transferred bytes even if the fetch loop failed mid-way!
        if (bytesDownloaded > 0 || fetchedBodies > 0) {
          this.repo.recordMetrics(accountId, {
            bytes_downloaded: bytesDownloaded,
            bodies_fetched: fetchedBodies,
          });
        }
      }

      const updatedMetrics = this.repo.getTodayMetrics(accountId);
      return {
        snippets,
        bytes_downloaded: bytesDownloaded,
        daily_bytes_remaining: Math.max(
          0,
          pauseLimit - updatedMetrics.bytes_downloaded
        ),
        paused_for_bandwidth:
          paused || updatedMetrics.bytes_downloaded >= pauseLimit,
      };
    });
  }

  // ---------- Safe, Chunked, Persisted Execution (F03b, F04–F09, F12, F13) ----------

  async executeActionBatch(
    batchOrId: string | ActionBatchDetail
  ): Promise<ImapBatchExecutionResult> {
    const batchId = typeof batchOrId === "string" ? batchOrId : batchOrId.id;
    const preDetail = this.repo.getActionBatchDetail(batchId);
    if (!preDetail) {
      throw new Error(`Batch not found: ${batchId}`);
    }
    const account = this.requireAccount(preDetail.account_id);

    // F13: Atomic claim pending -> executing BEFORE entering queue or snapshotting items!
    if (!this.repo.claimBatchForExecution(batchId)) {
      throw new ConflictError(
        `Batch ${batchId} is already ${preDetail.status} and cannot be executed.`
      );
    }

    const errors: string[] = [];
    let executedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let uncertainCount = 0;
    let purgedBodyRows = 0;
    let uidvalidityMismatch = false;

    let finalState = { fullyUndone: false, remainingExecuted: 0 };
    try {
      await this.enqueue(account.id, async (session) => {
        // Reload authoritative batch detail AFTER claim (B3)
        const batch = this.repo.getActionBatchDetail(batchId)!;
        const freshAccount = this.requireAccount(batch.account_id);

        const activeItems = batch.items.filter(
          (it) => !it.excluded && it.execution_state === "pending"
        );
        const excludedItems = batch.items.filter(
          (it) => it.excluded && it.execution_state === "pending"
        );

        if (excludedItems.length > 0) {
          this.repo.recordBatchItemResults(
            batchId,
            excludedItems.map((it) => ({
              folder: it.folder,
              uid: it.uid,
              state: "skipped" as const,
              last_error: "Excluded by user",
            }))
          );
          skippedCount += excludedItems.length;
        }

        if (activeItems.length === 0) {
          this.repo.finalizeBatchExecution(batchId);
          return;
        }

        const client = await this.ensureConnected(session, freshAccount);

        // Pre-flight destination & capability verification before mutating anything
        if (batch.action_type === "trash") {
          if (!freshAccount.trash_folder) {
            this.repo.releaseBatchClaim(batchId, "pending");
            throw new Error(
              "Trash folder is not verified for this account; cannot execute Trash."
            );
          }
          // F03a / F03b: Require full Sent sync and run quick incremental Sent top-up before Trash!
          if (freshAccount.sent_folder) {
            const sentStatus = this.repo.getSentSyncStatus(freshAccount.id);
            if (!sentStatus.verified) {
              this.repo.releaseBatchClaim(batchId, "pending");
              throw new ConflictError(
                `Cannot execute Trash before Sent folder ("${freshAccount.sent_folder}") has completed a full header sync.`
              );
            }
            const sentFs = this.repo.getFolderState(
              freshAccount.id,
              freshAccount.sent_folder
            );
            if (sentFs) {
              await this.syncHeadersOnClient(
                client,
                session,
                freshAccount,
                freshAccount.sent_folder,
                {
                  cursor_uid: sentFs.last_uid_synced,
                  batch_size: 500,
                }
              );
            }
          }
        }

        if (
          batch.action_type === "archive" &&
          !session.isGmail &&
          !freshAccount.archive_folder
        ) {
          this.repo.releaseBatchClaim(batchId, "pending");
          throw new Error(
            "Archive folder is not verified for this account; cannot execute Archive."
          );
        }

        if (
          batch.action_type === "label" ||
          batch.action_type === "label_and_archive"
        ) {
          const targetLabel = (batch.target_label || "Triaged").trim();
          await this.assertSafeLabelTarget(client, freshAccount, targetLabel);
          if (!session.isGmail) {
            try {
              await client.mailboxCreate(targetLabel);
            } catch {
              // Folder already exists
            }
          }
        }

        // F03b: Execute-time re-check of whitelist, replied threads & critical protections!
        const allowedItems: ActionBatchItemView[] = [];
        const newlyProtectedResults: Array<{
          folder: string;
          uid: number;
          state: BatchItemExecutionState;
          last_error: string;
        }> = [];

        for (const it of activeItems) {
          const msg = this.repo.getMessage(
            freshAccount.id,
            it.folder,
            it.uid
          );
          const isWl = this.repo.isSenderWhitelisted(
            freshAccount.id,
            msg?.sender_address ?? it.sender_address
          );
          const thread = msg
            ? this.repo.inspectThreadHistory(freshAccount.id, msg.thread_key)
            : null;
          const cachedBody = this.repo.getEphemeralBody(
            freshAccount.id,
            it.folder,
            it.uid,
            it.uidvalidity
          );
          const reasons = collectProtectionReasons({
            msg: msg ?? {
              subject: it.subject,
              protected_reason: null,
              flags: [],
            },
            thread,
            snippet: cachedBody?.plain_snippet ?? null,
            isWhitelisted: isWl,
            actionType: batch.action_type,
          });
          if (reasons.length > 0) {
            skippedCount++;
            const reasonText = `Skipped by execute-time protection: ${reasons.join("; ")}`;
            errors.push(`UID ${it.uid}: ${reasonText}`);
            newlyProtectedResults.push({
              folder: it.folder,
              uid: it.uid,
              state: "skipped",
              last_error: reasonText,
            });
          } else {
            allowedItems.push(it);
          }
        }

        if (newlyProtectedResults.length > 0) {
          this.repo.recordBatchItemResults(batchId, newlyProtectedResults);
        }

        // Group allowed items by source folder and run in bounded chunks of 50
        const byFolder = new Map<string, ActionBatchItemView[]>();
        for (const it of allowedItems) {
          const arr = byFolder.get(it.folder) ?? [];
          arr.push(it);
          byFolder.set(it.folder, arr);
        }

        for (const [folder, folderItems] of byFolder.entries()) {
          const chunks = chunkArray(folderItems, IMAP_MUTATION_CHUNK_SIZE);

          for (const chunk of chunks) {
            // Reconnect cleanly before starting a new chunk if connection dropped
            const liveClient = await this.ensureConnected(session, freshAccount);
            const lock = await liveClient.getMailboxLock(folder);
            try {
              const liveUidValidity = requireLiveUidValidity(liveClient);

              const validChunk: ActionBatchItemView[] = [];
              const uvSkipped: Array<{
                folder: string;
                uid: number;
                state: BatchItemExecutionState;
                last_error: string;
              }> = [];

              for (const it of chunk) {
                if (it.uidvalidity !== liveUidValidity) {
                  uidvalidityMismatch = true;
                  skippedCount++;
                  const errMsg = `UIDVALIDITY mismatch in ${folder} for UID ${it.uid} (expected ${it.uidvalidity}, server has ${liveUidValidity}). Skipped for safety.`;
                  errors.push(errMsg);
                  uvSkipped.push({
                    folder,
                    uid: it.uid,
                    state: "skipped",
                    last_error: errMsg,
                  });
                } else {
                  validChunk.push(it);
                }
              }

              if (uvSkipped.length > 0) {
                this.repo.recordBatchItemResults(batchId, uvSkipped);
              }
              if (validChunk.length === 0) continue;

              // Mark chunk in_flight before sending IMAP mutation
              this.repo.markItemsInFlight(
                batchId,
                validChunk.map((i) => ({ folder, uid: i.uid }))
              );

              const uids = validChunk.map((i) => i.uid);
              const uidSeq = uids.join(",");
              const chunkResults: Array<{
                folder: string;
                uid: number;
                state: BatchItemExecutionState;
                result_uid?: number | null;
                result_uidvalidity?: number | null;
                dest_folder?: string | null;
                had_target_label_before?: boolean;
                last_error?: string | null;
              }> = [];

              try {
                if (batch.action_type === "trash") {
                  const trashFolder = freshAccount.trash_folder!;
                  const moveRes = await this.safeMove(
                    liveClient,
                    session,
                    uidSeq,
                    trashFolder
                  );
                  for (const it of validChunk) {
                    chunkResults.push({
                      folder,
                      uid: it.uid,
                      state: "executed",
                      result_uid: moveRes.uidMap?.get(it.uid) ?? null,
                      result_uidvalidity: moveRes.uidValidity,
                      dest_folder: trashFolder,
                    });
                    executedCount++;
                  }
                } else if (batch.action_type === "archive") {
                  if (session.isGmail && folder.toUpperCase() === "INBOX") {
                    // Gmail archive: remove \Inbox label (preserves all other Gmail labels!)
                    await this.safeGmailLabels(
                      liveClient,
                      session,
                      uidSeq,
                      ["\\Inbox"],
                      "remove"
                    );
                    const allMail =
                      freshAccount.archive_folder ?? "[Gmail]/All Mail";
                    for (const it of validChunk) {
                      chunkResults.push({
                        folder,
                        uid: it.uid,
                        state: "executed",
                        result_uid: null,
                        result_uidvalidity: null,
                        dest_folder: allMail,
                      });
                      executedCount++;
                    }
                  } else {
                    const archiveFolder = freshAccount.archive_folder!;
                    const moveRes = await this.safeMove(
                      liveClient,
                      session,
                      uidSeq,
                      archiveFolder
                    );
                    for (const it of validChunk) {
                      chunkResults.push({
                        folder,
                        uid: it.uid,
                        state: "executed",
                        result_uid: moveRes.uidMap?.get(it.uid) ?? null,
                        result_uidvalidity: moveRes.uidValidity,
                        dest_folder: archiveFolder,
                      });
                      executedCount++;
                    }
                  }
                } else if (batch.action_type === "label") {
                  const target = (batch.target_label || "Triaged").trim();
                  if (session.isGmail) {
                    // Capture live label membership immediately before mutating (C3)
                    const hadBeforeMap = await this.fetchLiveLabelPresence(
                      liveClient,
                      uidSeq,
                      target
                    );
                    const toAdd = validChunk
                      .filter((it) => !hadBeforeMap.get(it.uid))
                      .map((it) => it.uid);
                    if (toAdd.length > 0) {
                      await this.safeGmailLabels(
                        liveClient,
                        session,
                        toAdd.join(","),
                        [target],
                        "add"
                      );
                    }
                    for (const it of validChunk) {
                      chunkResults.push({
                        folder,
                        uid: it.uid,
                        state: "executed",
                        result_uid: it.uid,
                        result_uidvalidity: liveUidValidity,
                        dest_folder: folder,
                        had_target_label_before: Boolean(
                          hadBeforeMap.get(it.uid)
                        ),
                      });
                      executedCount++;
                    }
                  } else {
                    if (!session.capabilities.has("UIDPLUS")) {
                      throw new Error(
                        "Generic IMAP label requires UIDPLUS for safe COPYUID Undo."
                      );
                    }
                    const copyRes = await this.safeCopy(
                      liveClient,
                      uidSeq,
                      target
                    );
                    for (const it of validChunk) {
                      chunkResults.push({
                        folder,
                        uid: it.uid,
                        state: "executed",
                        result_uid: copyRes.uidMap?.get(it.uid) ?? null,
                        result_uidvalidity: copyRes.uidValidity,
                        dest_folder: target,
                        had_target_label_before: false,
                      });
                      executedCount++;
                    }
                  }
                } else if (batch.action_type === "label_and_archive") {
                  const target = (batch.target_label || "Triaged").trim();
                  if (session.isGmail) {
                    const hadBeforeMap = await this.fetchLiveLabelPresence(
                      liveClient,
                      uidSeq,
                      target
                    );
                    const toAdd = validChunk
                      .filter((it) => !hadBeforeMap.get(it.uid))
                      .map((it) => it.uid);
                    if (toAdd.length > 0) {
                      await this.safeGmailLabels(
                        liveClient,
                        session,
                        toAdd.join(","),
                        [target],
                        "add"
                      );
                    }
                    // Step 2: Archive (remove \Inbox on INBOX, else move to All Mail)
                    const allMail =
                      freshAccount.archive_folder ?? "[Gmail]/All Mail";
                    if (folder.toUpperCase() === "INBOX") {
                      await this.safeGmailLabels(
                        liveClient,
                        session,
                        uidSeq,
                        ["\\Inbox"],
                        "remove"
                      );
                      for (const it of validChunk) {
                        chunkResults.push({
                          folder,
                          uid: it.uid,
                          state: "executed",
                          result_uid: null,
                          result_uidvalidity: null,
                          dest_folder: allMail,
                          had_target_label_before: Boolean(
                            hadBeforeMap.get(it.uid)
                          ),
                        });
                        executedCount++;
                      }
                    } else {
                      const moveRes = await this.safeMove(
                        liveClient,
                        session,
                        uidSeq,
                        allMail
                      );
                      for (const it of validChunk) {
                        chunkResults.push({
                          folder,
                          uid: it.uid,
                          state: "executed",
                          result_uid: moveRes.uidMap?.get(it.uid) ?? null,
                          result_uidvalidity: moveRes.uidValidity,
                          dest_folder: allMail,
                          had_target_label_before: Boolean(
                            hadBeforeMap.get(it.uid)
                          ),
                        });
                        executedCount++;
                      }
                    }
                  } else {
                    // Generic IMAP: filing into target folder IS label + archive (no duplicate copies!)
                    const moveRes = await this.safeMove(
                      liveClient,
                      session,
                      uidSeq,
                      target
                    );
                    for (const it of validChunk) {
                      chunkResults.push({
                        folder,
                        uid: it.uid,
                        state: "executed",
                        result_uid: moveRes.uidMap?.get(it.uid) ?? null,
                        result_uidvalidity: moveRes.uidValidity,
                        dest_folder: target,
                        had_target_label_before: false,
                      });
                      executedCount++;
                    }
                  }
                }

                // Persist chunk immediately & purge bodies of confirmed executed messages
                this.repo.recordBatchItemResults(batchId, chunkResults);
                const executedUids = chunkResults
                  .filter((r) => r.state === "executed")
                  .map((r) => r.uid);
                purgedBodyRows += this.repo.purgeEphemeralBodiesForUids(
                  freshAccount.id,
                  folder,
                  executedUids
                );
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                errors.push(`Execution error in ${folder}: ${msg}`);

                // B2: For move-based operations, reconcile source folder via UID SEARCH to see
                // which UIDs actually moved vs stayed!
                const isMoveAction =
                  batch.action_type === "trash" ||
                  batch.action_type === "archive" ||
                  batch.action_type === "label_and_archive";

                let reconciledBySearch = false;
                if (isMoveAction) {
                  try {
                    lock.release();
                  } catch {
                    // ignore double-release
                  }
                  try {
                    const recClient = await this.ensureConnected(
                      session,
                      freshAccount
                    );
                    const recLock = await recClient.getMailboxLock(folder);
                    try {
                      const recUv = requireLiveUidValidity(recClient);
                      if (recUv === liveUidValidity) {
                        const stillThere = await recClient.search(
                          { uid: uidSeq },
                          { uid: true }
                        );
                        if (stillThere !== false && Array.isArray(stillThere)) {
                          const presentSet = new Set(stillThere);
                          const dest =
                            batch.action_type === "trash"
                              ? freshAccount.trash_folder
                              : batch.action_type === "archive"
                                ? freshAccount.archive_folder
                                : session.isGmail
                                  ? freshAccount.archive_folder ??
                                    "[Gmail]/All Mail"
                                  : (batch.target_label || "Triaged").trim();
                          for (const it of validChunk) {
                            if (!presentSet.has(it.uid)) {
                              executedCount++;
                              chunkResults.push({
                                folder,
                                uid: it.uid,
                                state: "executed",
                                result_uid: null,
                                result_uidvalidity: null,
                                dest_folder: dest,
                                last_error:
                                  "Moved before connection drop (reconciled by UID SEARCH)",
                              });
                            } else {
                              failedCount++;
                              chunkResults.push({
                                folder,
                                uid: it.uid,
                                state: "failed",
                                last_error: msg,
                              });
                            }
                          }
                          reconciledBySearch = true;
                        }
                      }
                    } finally {
                      recLock.release();
                    }
                  } catch {
                    // Fall through to uncertain marking
                  }
                }

                if (!reconciledBySearch) {
                  for (const it of validChunk) {
                    if (isRetryableImapError(err)) {
                      uncertainCount++;
                      chunkResults.push({
                        folder,
                        uid: it.uid,
                        state: "uncertain",
                        last_error: msg,
                      });
                    } else {
                      failedCount++;
                      chunkResults.push({
                        folder,
                        uid: it.uid,
                        state: "failed",
                        last_error: msg,
                      });
                    }
                  }
                }

                this.repo.recordBatchItemResults(batchId, chunkResults);
              }
            } finally {
              try {
                lock.release();
              } catch {
                // Already released during reconnect reconcile
              }
            }
          }
        }

        this.repo.finalizeBatchExecution(batchId);
      });
    } catch (err) {
      // If pre-flight threw after claim, ensure claim isn't left stuck in 'executing'
      const cur = this.repo.getActionBatchDetail(batchId);
      if (cur && cur.status === "executing") {
        if (executedCount > 0 || failedCount > 0 || uncertainCount > 0) {
          this.repo.finalizeBatchExecution(batchId);
        } else {
          this.repo.releaseBatchClaim(batchId, "pending");
        }
      }
      throw err;
    }

    return {
      batch_id: batchId,
      executed_count: executedCount,
      skipped_count: skippedCount,
      failed_count: failedCount,
      uncertain_count: uncertainCount,
      purged_body_rows: purgedBodyRows,
      uidvalidity_mismatch: uidvalidityMismatch,
      errors,
    };
  }

  private async fetchLiveLabelPresence(
    client: ImapFlow,
    uidSeq: string,
    targetLabel: string
  ): Promise<Map<number, boolean>> {
    const map = new Map<number, boolean>();
    const lowerTarget = targetLabel.toLowerCase();
    for await (const msg of client.fetch(
      uidSeq,
      { uid: true, labels: true },
      { uid: true }
    )) {
      const labels = msg.labels ? Array.from(msg.labels) : [];
      map.set(
        msg.uid,
        labels.some((l) => l.toLowerCase() === lowerTarget)
      );
    }
    return map;
  }

  // ---------- Exact, Retryable, Non-Destructive Undo (F06, F08, F09) ----------

  async undoActionBatch(
    batchOrId: string | ActionBatchDetail
  ): Promise<ImapBatchUndoResult> {
    const batchId = typeof batchOrId === "string" ? batchOrId : batchOrId.id;
    const preDetail = this.repo.getActionBatchDetail(batchId);
    if (!preDetail) {
      throw new Error(`Batch not found: ${batchId}`);
    }
    const account = this.requireAccount(preDetail.account_id);

    if (!this.repo.claimBatchForUndo(batchId)) {
      throw new ConflictError(
        `Batch ${batchId} is currently '${preDetail.status}' and cannot be undone.`
      );
    }

    let restoredCount = 0;
    let failedCount = 0;
    const errors: string[] = [];

    let finalState = { fullyUndone: false, remainingExecuted: 0 };
    try {
      await this.enqueue(account.id, async (session) => {
        const batch = this.repo.getActionBatchDetail(batchId)!;
        const freshAccount = this.requireAccount(batch.account_id);
        const executedItems = batch.items.filter(
          (it) => it.execution_state === "executed"
        );

        if (executedItems.length === 0) {
          this.repo.finalizeBatchUndo(batchId);
          return;
        }

        // Group items by their recorded destination folder (never guess from mutable account settings!)
        const byDest = new Map<string, ActionBatchItemView[]>();
        for (const it of executedItems) {
          const dest =
            it.dest_folder ??
            (batch.action_type === "trash"
              ? freshAccount.trash_folder
              : batch.action_type === "label"
                ? batch.target_label || "Triaged"
                : freshAccount.archive_folder);
          if (!dest) {
            failedCount++;
            const errMsg = `No recorded destination folder for UID ${it.uid}; cannot undo safely.`;
            errors.push(errMsg);
            this.repo.recordUndoItemResults(batchId, [
              { folder: it.folder, uid: it.uid, restored: false, last_error: errMsg },
            ]);
            continue;
          }
          const arr = byDest.get(dest) ?? [];
          arr.push(it);
          byDest.set(dest, arr);
        }

        for (const [sourceFolder, items] of byDest.entries()) {
          const chunks = chunkArray(items, IMAP_MUTATION_CHUNK_SIZE);

          for (const chunk of chunks) {
            let liveClient: ImapFlow;
            try {
              liveClient = await this.ensureConnected(session, freshAccount);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              errors.push(`Reconnect failed during undo: ${msg}`);
              for (const it of chunk) {
                failedCount++;
                this.repo.recordUndoItemResults(batchId, [
                  { folder: it.folder, uid: it.uid, restored: false, last_error: msg },
                ]);
              }
              continue;
            }

            const lock = await liveClient.getMailboxLock(sourceFolder);
            try {
              const liveDestUv = requireLiveUidValidity(liveClient);

              for (const it of chunk) {
                try {
                  // Gmail label-only where message already had the label before our batch:
                  // nothing was added, so restore is a safe no-op!
                  if (
                    batch.action_type === "label" &&
                    it.had_target_label_before
                  ) {
                    restoredCount++;
                    this.repo.recordUndoItemResults(batchId, [
                      { folder: it.folder, uid: it.uid, restored: true },
                    ]);
                    continue;
                  }

                  const uidToRestore = await this.resolveUndoTargetUid(
                    liveClient,
                    session,
                    it,
                    liveDestUv,
                    batch.action_type === "label" && !session.isGmail
                  );

                  if (batch.action_type === "label") {
                    const targetLabel = (batch.target_label || "Triaged").trim();
                    if (session.isGmail) {
                      await this.safeGmailLabels(
                        liveClient,
                        session,
                        String(uidToRestore),
                        [targetLabel],
                        "remove"
                      );
                    } else {
                      await this.safeDelete(
                        liveClient,
                        session,
                        String(uidToRestore)
                      );
                    }
                  } else if (
                    batch.action_type === "archive" &&
                    session.isGmail &&
                    it.original_folder.toUpperCase() === "INBOX"
                  ) {
                    await this.safeGmailLabels(
                      liveClient,
                      session,
                      String(uidToRestore),
                      ["\\Inbox"],
                      "add"
                    );
                  } else if (
                    batch.action_type === "label_and_archive" &&
                    session.isGmail
                  ) {
                    const targetLabel = (batch.target_label || "Triaged").trim();
                    if (!it.had_target_label_before) {
                      await this.safeGmailLabels(
                        liveClient,
                        session,
                        String(uidToRestore),
                        [targetLabel],
                        "remove"
                      );
                    }
                    if (it.original_folder.toUpperCase() === "INBOX") {
                      await this.safeGmailLabels(
                        liveClient,
                        session,
                        String(uidToRestore),
                        ["\\Inbox"],
                        "add"
                      );
                    } else {
                      await this.safeMove(
                        liveClient,
                        session,
                        String(uidToRestore),
                        it.original_folder
                      );
                    }
                  } else {
                    await this.safeMove(
                      liveClient,
                      session,
                      String(uidToRestore),
                      it.original_folder
                    );
                  }

                  restoredCount++;
                  this.repo.recordUndoItemResults(batchId, [
                    { folder: it.folder, uid: it.uid, restored: true },
                  ]);
                } catch (err) {
                  failedCount++;
                  const msg = err instanceof Error ? err.message : String(err);
                  errors.push(`Undo failed for UID ${it.uid}: ${msg}`);
                  this.repo.recordUndoItemResults(batchId, [
                    {
                      folder: it.folder,
                      uid: it.uid,
                      restored: false,
                      last_error: msg,
                    },
                  ]);
                  // If the connection dropped, break out of inner loop so next chunk reconnects cleanly!
                  if (isRetryableImapError(err)) {
                    break;
                  }
                }
              }
            } finally {
              lock.release();
            }
          }
        }
      });
    } finally {
      // Finalize undo status (only transitions to 'undone' if 0 executed items remain!)
      finalState = this.repo.finalizeBatchUndo(batchId);
    }

    return {
      batch_id: batchId,
      restored_count: restoredCount,
      failed_count: failedCount,
      remaining_executed_count: finalState.remainingExecuted,
      errors,
    };
  }

  /**
   * F08: Exact Undo target resolution.
   * 1. Use `result_uid` ONLY if `result_uidvalidity` is recorded and matches live mailbox UIDVALIDITY.
   * 2. Otherwise search by Gmail `emailId` (X-GM-MSGID), requiring EXACTLY 1 match.
   * 3. Otherwise (unless forbidden for generic destructive label-copy delete) search by Message-ID,
   *    requiring EXACTLY 1 match AND exact envelope Message-ID verification (not substring!).
   */
  private async resolveUndoTargetUid(
    client: ImapFlow,
    session: AccountSession,
    it: ActionBatchItemView,
    liveDestUv: number,
    requireExactCopyUid: boolean
  ): Promise<number> {
    if (
      it.result_uid !== null &&
      it.result_uidvalidity !== null &&
      it.result_uidvalidity === liveDestUv
    ) {
      return it.result_uid;
    }

    if (requireExactCopyUid) {
      throw new Error(
        `Refusing generic label Undo for UID ${it.uid}: destination UIDVALIDITY changed or COPYUID missing.`
      );
    }

    // Gmail exact identity search via X-GM-MSGID
    if (session.isGmail && it.gm_msgid) {
      const found = await client.search(
        { emailId: it.gm_msgid },
        { uid: true }
      );
      if (found === false || !Array.isArray(found)) {
        throw new Error(`Gmail emailId search failed for UID ${it.uid}.`);
      }
      if (found.length === 1) {
        return found[0]!;
      }
      if (found.length > 1) {
        throw new Error(
          `Ambiguous Gmail emailId match (${found.length} messages) for UID ${it.uid}; refusing unsafe undo.`
        );
      }
    }

    // Exact unique Message-ID fallback (verify exact header equality, never blindly take found[0]!)
    if (it.message_id) {
      const found = await client.search(
        { header: { "message-id": it.message_id } },
        { uid: true }
      );
      if (found === false || !Array.isArray(found) || found.length === 0) {
        throw new Error(
          `Could not locate UID ${it.uid} in destination mailbox for undo.`
        );
      }
      if (found.length > 1) {
        throw new Error(
          `Ambiguous Message-ID match (${found.length} candidates) for UID ${it.uid}; refusing unsafe undo.`
        );
      }
      const candidateUid = found[0]!;
      let exactMatch = false;
      for await (const msg of client.fetch(
        String(candidateUid),
        { uid: true, envelope: true },
        { uid: true }
      )) {
        const envMid = msg.envelope?.messageId?.trim().toLowerCase();
        if (envMid && envMid === it.message_id.trim().toLowerCase()) {
          exactMatch = true;
        }
      }
      if (!exactMatch) {
        throw new Error(
          `Message-ID substring search did not match exact Message-ID for UID ${it.uid}; refusing unsafe undo.`
        );
      }
      return candidateUid;
    }

    throw new Error(
      `Could not verify exact destination identity for UID ${it.uid} (missing matching UIDVALIDITY/gm_msgid/Message-ID).`
    );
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
   * F21: Serializes account disconnect through the per-account queue so in-flight operations drain cleanly.
   */
  async closeAccount(accountId: string): Promise<void> {
    if (!this.sessions.has(accountId)) return;
    this.closingAccounts.add(accountId);
    try {
      await this.enqueue(
        accountId,
        async (s) => {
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
}

function extractEmailFromHeader(raw: string | undefined): string | null {
  if (!raw) return null;
  const angle = raw.match(/<([^>\s]+@[^>\s]+)>/);
  if (angle?.[1]) return angle[1].toLowerCase();
  const bare = raw.match(/([^\s<>]+@[^\s<>]+)/);
  return bare?.[1]?.toLowerCase() ?? null;
}
