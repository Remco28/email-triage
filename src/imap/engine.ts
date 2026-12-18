import { ImapFlow, type SearchObject } from "imapflow";
import { simpleParser } from "mailparser";
import type { TriageRepository } from "../db/repository.ts";
import { computeThreadKey } from "../db/repository.ts";
import { accountSecretKey, type SecretStore } from "../platform/secrets.ts";
import {
  collectProtectionReasons,
  getLabelParentPrefixes,
  isDescendantLabel,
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
  ImapFolderInfo,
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

class PartialMoveError extends Error {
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
      chunkDelayMs?: number;
      moveRetryDelaysMs?: number[];
    }
  ) {}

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
        `Forbidden label target "${label}": cannot target INBOX, a system/special-use folder, or a malformed nested path.`
      );
    }
    const boxes = await client.list();
    const byLower = new Map(boxes.map((b) => [b.path.toLowerCase(), b]));
    const trimmed = label.trim();
    const match = byLower.get(trimmed.toLowerCase());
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
    for (const parent of getLabelParentPrefixes(trimmed)) {
      const parentBox = byLower.get(parent.toLowerCase());
      if (parentBox?.specialUse) {
        throw new Error(
          `Forbidden label target "${label}": parent "${parent}" is a special-use folder (${parentBox.specialUse}).`
        );
      }
    }
  }

  /**
   * Ensures missing ancestor parent labels (e.g. "Kids" for "Kids/Nico") exist so Gmail
   * and standard IMAP servers create a true nested sub-label hierarchy.
   */
  private async ensureNestedLabelHierarchy(
    client: ImapFlow,
    session: AccountSession,
    targetLabel: string,
    createLeaf = true
  ): Promise<void> {
    const trimmed = targetLabel.trim();
    const parents = getLabelParentPrefixes(trimmed);
    const shouldCreateLeaf =
      createLeaf && (!session.isGmail || parents.length > 0);
    if (parents.length === 0 && !shouldCreateLeaf) {
      return;
    }

    const boxes = await client.list();
    const existingLower = new Set(boxes.map((b) => b.path.toLowerCase()));

    for (const parent of parents) {
      if (!existingLower.has(parent.toLowerCase())) {
        try {
          await client.mailboxCreate(parent);
          existingLower.add(parent.toLowerCase());
        } catch {
          // Ignore if concurrently created or server auto-provisions parent
        }
      }
    }

    if (shouldCreateLeaf && !existingLower.has(trimmed.toLowerCase())) {
      try {
        await client.mailboxCreate(trimmed);
      } catch {
        // Ignore if already exists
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
      const retryDelays = this.getMoveRetryDelaysMs();
      const targetUids = uidSeq
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);

      for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
        const res = await client.messageMove(uidSeq, destination, { uid: true });
        if (res && typeof res === "object") {
          const uv =
            "uidValidity" in res && res.uidValidity !== undefined
              ? Number(res.uidValidity)
              : null;
          return {
            uidMap:
              "uidMap" in res
                ? (res.uidMap as Map<number, number> | undefined)
                : undefined,
            uidValidity: uv && Number.isFinite(uv) ? uv : null,
          };
        }

        // ImapFlow.messageMove catches IMAP NO (e.g. Gmail transient throttle/[TRYAGAIN])
        // and returns false. Only retry if the connection is still usable AND live UID SEARCH
        // proves EVERY target UID is still untouched in the source folder (zero double-moves).
        if (
          attempt < retryDelays.length &&
          client.usable &&
          targetUids.length > 0
        ) {
          await sleep(retryDelays[attempt]!);
          if (!client.usable) break;
          const stillPresent = await client.search(
            { uid: uidSeq },
            { uid: true }
          );
          if (Array.isArray(stillPresent)) {
            const presentSet = new Set(stillPresent);
            if (
              presentSet.size === targetUids.length &&
              targetUids.every((u) => presentSet.has(u))
            ) {
              continue;
            }
          }
        }
        break;
      }

      throw new Error(
        `IMAP UID MOVE to "${destination}" was rejected by server.`
      );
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
    const uv =
      "uidValidity" in copyRes && copyRes.uidValidity !== undefined
        ? Number(copyRes.uidValidity)
        : null;
    const validUv = uv && Number.isFinite(uv) ? uv : null;
    try {
      await this.safeDelete(client, session, copiedSourceSeq);
    } catch (delErr) {
      // R2-12a: Copy already succeeded; best-effort clear \Deleted on originals and surface PartialMoveError
      try {
        await client.messageFlagsRemove(copiedSourceSeq, ["\\Deleted"], {
          uid: true,
        });
      } catch {
        // ignore rollback failure
      }
      const delMsg = delErr instanceof Error ? delErr.message : String(delErr);
      throw new PartialMoveError(
        `COPY to "${destination}" succeeded but removing originals failed (${delMsg}).`,
        destination,
        uidMap,
        validUv
      );
    }

    return {
      uidMap,
      uidValidity: validUv,
    };
  }

  private async safeArchive(
    client: ImapFlow,
    session: AccountSession,
    uids: number[],
    archiveFolder: string
  ): Promise<{
    uidMap?: Map<number, number>;
    uidValidity: number | null;
    stuckUids: Set<number>;
  }> {
    const selectedPath =
      client.mailbox && typeof client.mailbox === "object"
        ? String(client.mailbox.path ?? "")
        : "";
    if (
      selectedPath &&
      selectedPath.trim().toLowerCase() === archiveFolder.trim().toLowerCase()
    ) {
      throw new Error(
        `Refusing unsafe archive: source folder "${selectedPath}" is already the archive folder "${archiveFolder}".`
      );
    }

    const uidSeq = uids.join(",");
    const moveRes = await this.safeMove(client, session, uidSeq, archiveFolder);
    const stuckUids = new Set<number>();

    // Real Gmail IMAP quirk (verified live): `UID MOVE <uids> "[Gmail]/All Mail"`
    // returns `[COPYUID <allMailUv> <srcUids> <allMailUids>]` without removing the
    // messages from INBOX. Verify with live UID SEARCH; for any UID explicitly
    // confirmed in visible [Gmail]/All Mail by COPYUID that is still in the source
    // folder, run `UID STORE +FLAGS (\Deleted)` + `UID EXPUNGE` to strip the source
    // folder label (archiving cleanly while keeping the message in All Mail).
    if (session.isGmail && moveRes.uidMap && moveRes.uidMap.size > 0) {
      const confirmedSrcUids = uids.filter((u) => moveRes.uidMap!.has(u));
      if (confirmedSrcUids.length > 0) {
        const stillPresent = await client.search(
          { uid: confirmedSrcUids.join(",") },
          { uid: true }
        );
        if (stillPresent === false || !Array.isArray(stillPresent)) {
          throw new Error(
            `Gmail archive verification UID SEARCH failed in "${selectedPath || "source"}"; state uncertain.`
          );
        }
        if (stillPresent.length > 0) {
          await this.safeDelete(client, session, stillPresent.join(","));
          const afterExpunge = await client.search(
            { uid: stillPresent.join(",") },
            { uid: true }
          );
          if (afterExpunge === false || !Array.isArray(afterExpunge)) {
            throw new Error(
              `Gmail archive post-EXPUNGE UID SEARCH verification failed in "${selectedPath || "source"}"; state uncertain.`
            );
          }
          for (const u of afterExpunge) stuckUids.add(u);
        }
      }
    }

    return { ...moveRes, stuckUids };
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
      if (!client.usable) {
        throw new Error(
          `Connection closed during Gmail label ${mode} (${labels.join(", ")}); mutation state uncertain.`
        );
      }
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
        const fetchUids = missingUids.slice(0, maxMsgsForBudget);
        if (fetchUids.length < missingUids.length) {
          paused = true;
        }
        const seq = fetchUids.join(",");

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
    batchOrId: string | ActionBatchDetail,
    opts?: {
      expectedRevision?: string;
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
    const batchId = typeof batchOrId === "string" ? batchOrId : batchOrId.id;
    const preDetail = this.repo.getActionBatchDetail(batchId);
    if (!preDetail) {
      throw new Error(`Batch not found: ${batchId}`);
    }
    const expectedRevision =
      opts?.expectedRevision ??
      (typeof batchOrId === "object" ? batchOrId.approval_revision : undefined);
    if (expectedRevision && preDetail.approval_revision !== expectedRevision) {
      throw new ConflictError(
        "Batch contents changed since you reviewed it. Refresh and review the updated batch before approving."
      );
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
        // Reload authoritative batch detail AFTER claim (B3) and re-verify approval_revision
        const batch = this.repo.getActionBatchDetail(batchId)!;
        if (expectedRevision && batch.approval_revision !== expectedRevision) {
          this.repo.releaseBatchClaim(batchId, "pending");
          throw new ConflictError(
            "Batch contents changed since you reviewed it. Refresh and review the updated batch before approving."
          );
        }
        const freshAccount = this.requireAccount(batch.account_id);

        // Whole-label rename / re-parent (e.g. "Nico" -> "Kids/Nico") via IMAP RENAME
        if (batch.action_type === "rename_label") {
          const sourceLabel = (batch.source_label || "").trim();
          const targetLabel = (batch.target_label || "").trim();
          const client = await this.ensureConnected(session, freshAccount);
          try {
            await this.assertSafeLabelTarget(client, freshAccount, sourceLabel);
            await this.assertSafeLabelTarget(client, freshAccount, targetLabel);
            if (sourceLabel.toLowerCase() === targetLabel.toLowerCase()) {
              throw new Error(
                `source_label and target_label must differ ("${sourceLabel}").`
              );
            }
            if (isDescendantLabel(targetLabel, sourceLabel)) {
              throw new Error(
                `Cannot rename "${sourceLabel}" into its own sub-label "${targetLabel}".`
              );
            }
            const boxes = await client.list();
            const sourceBox = boxes.find(
              (b) => b.path.toLowerCase() === sourceLabel.toLowerCase()
            );
            if (!sourceBox) {
              throw new Error(
                `Source label "${sourceLabel}" was not found on the IMAP server.`
              );
            }
            const targetExists = boxes.some(
              (b) => b.path.toLowerCase() === targetLabel.toLowerCase()
            );
            if (targetExists) {
              throw new Error(
                `Destination label "${targetLabel}" already exists on the IMAP server; refusing to overwrite or merge.`
              );
            }
            await this.ensureNestedLabelHierarchy(
              client,
              session,
              targetLabel,
              false
            );
            await client.mailboxRename(sourceBox.path, targetLabel);
            this.repo.renameCachedFolderState(
              freshAccount.id,
              sourceBox.path,
              targetLabel
            );
            executedCount = 1;
            this.repo.finalizeBatchExecution(batchId);
            return;
          } catch (renameErr) {
            this.repo.releaseBatchClaim(batchId, "pending");
            throw renameErr;
          }
        }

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
          // F03a / F03b / R2-03: Require verified Sent folder & complete Sent top-up loop before Trash!
          if (!freshAccount.sent_folder) {
            this.repo.releaseBatchClaim(batchId, "pending");
            throw new ConflictError(
              "Sent folder is not verified for this account; cannot execute Trash safely."
            );
          }
          const sentStatusBefore = this.repo.getSentSyncStatus(freshAccount.id);
          if (!sentStatusBefore.verified) {
            this.repo.releaseBatchClaim(batchId, "pending");
            throw new ConflictError(
              `Cannot execute Trash before Sent folder ("${freshAccount.sent_folder}") has completed a full header sync.`
            );
          }
          const sentFs = this.repo.getFolderState(
            freshAccount.id,
            freshAccount.sent_folder
          );
          let topUpCursor: number | null = sentFs ? sentFs.last_uid_synced : null;
          let topUpCompleted = false;
          for (let page = 0; page < 200; page++) {
            const topUp = await this.syncHeadersOnClient(
              client,
              session,
              freshAccount,
              freshAccount.sent_folder,
              {
                cursor_uid: topUpCursor,
                batch_size: 500,
              }
            );
            if (topUp.next_cursor_uid === null) {
              topUpCompleted = true;
              break;
            }
            topUpCursor = topUp.next_cursor_uid;
          }
          const sentStatusAfter = this.repo.getSentSyncStatus(freshAccount.id);
          if (!topUpCompleted || !sentStatusAfter.verified) {
            this.repo.releaseBatchClaim(batchId, "pending");
            throw new ConflictError(
              `Sent folder ("${freshAccount.sent_folder}") did not complete full synchronization (e.g. UIDVALIDITY changed or >100k new messages); re-sync Sent before executing Trash.`
            );
          }
        }

        if (
          (batch.action_type === "archive" ||
            (batch.action_type === "label_and_archive" && session.isGmail)) &&
          !freshAccount.archive_folder
        ) {
          this.repo.releaseBatchClaim(batchId, "pending");
          throw new Error(
            "Archive folder ([Gmail]/All Mail on Gmail, or Archive) is not verified for this account; cannot execute Archive."
          );
        }

        if (
          batch.action_type === "label" ||
          batch.action_type === "remove_label" ||
          batch.action_type === "relabel" ||
          batch.action_type === "label_and_archive"
        ) {
          const targetLabel = (
            batch.target_label ||
            (batch.action_type === "remove_label" ||
            batch.action_type === "relabel"
              ? ""
              : "Triaged")
          ).trim();
          await this.assertSafeLabelTarget(client, freshAccount, targetLabel);
          if (batch.action_type === "remove_label") {
            if (!session.isGmail) {
              this.repo.releaseBatchClaim(batchId, "pending");
              throw new Error(
                "remove_label is only supported on Gmail accounts (X-GM-EXT-1); on standard IMAP folders are physical copies."
              );
            }
            const removingFromSelfFolder = activeItems.some(
              (it) => it.folder.toLowerCase() === targetLabel.toLowerCase()
            );
            if (removingFromSelfFolder && !freshAccount.archive_folder) {
              this.repo.releaseBatchClaim(batchId, "pending");
              throw new Error(
                "Archive folder ([Gmail]/All Mail) must be verified to safely remove a label from messages synced from that label's folder."
              );
            }
          } else if (batch.action_type === "relabel") {
            const explicitSource = (batch.source_label || "").trim();
            const sourceLabelsToCheck = new Set<string>(
              explicitSource
                ? [explicitSource]
                : activeItems.map((it) => it.folder.trim())
            );
            for (const srcLabel of sourceLabelsToCheck) {
              await this.assertSafeLabelTarget(client, freshAccount, srcLabel);
              if (srcLabel.toLowerCase() === targetLabel.toLowerCase()) {
                this.repo.releaseBatchClaim(batchId, "pending");
                throw new Error(
                  `source_label and target_label cannot be the same ("${targetLabel}").`
                );
              }
            }
            if (session.isGmail) {
              const removingFromSelfFolder = activeItems.some((it) => {
                const effSrc = (explicitSource || it.folder).trim();
                return it.folder.toLowerCase() === effSrc.toLowerCase();
              });
              if (removingFromSelfFolder && !freshAccount.archive_folder) {
                this.repo.releaseBatchClaim(batchId, "pending");
                throw new Error(
                  "Archive folder ([Gmail]/All Mail) must be verified to safely relabel messages synced from their source label folder."
                );
              }
            } else {
              const crossFolder = activeItems.some((it) => {
                const effSrc = (explicitSource || it.folder).trim();
                return it.folder.toLowerCase() !== effSrc.toLowerCase();
              });
              if (crossFolder) {
                this.repo.releaseBatchClaim(batchId, "pending");
                throw new Error(
                  "Cross-folder relabel is only supported on Gmail; on standard IMAP sync messages directly from the source folder."
                );
              }
            }
            await this.ensureNestedLabelHierarchy(
              client,
              session,
              targetLabel,
              true
            );
          } else {
            await this.ensureNestedLabelHierarchy(
              client,
              session,
              targetLabel,
              true
            );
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

        const chunkDelayMs = this.getChunkDelayMs();
        let processedChunks = 0;

        for (const [folder, folderItems] of byFolder.entries()) {
          const chunks = chunkArray(folderItems, IMAP_MUTATION_CHUNK_SIZE);

          for (const chunk of chunks) {
            if (processedChunks > 0 && chunkDelayMs > 0) {
              await sleep(chunkDelayMs);
            }
            processedChunks++;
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

              // R2-07 / R3-05a: For Trash, fetch live IMAP flags on the chunk inside the mailbox lock
              // and fail CLOSED if the flag check fails so replied messages are never trashed blindly!
              if (batch.action_type === "trash") {
                const liveAnswered = new Set<number>();
                for await (const fMsg of liveClient.fetch(
                  validChunk.map((i) => i.uid).join(","),
                  { uid: true, flags: true },
                  { uid: true }
                )) {
                  if (
                    fMsg.flags &&
                    Array.from(fMsg.flags).some(
                      (f) => f.toLowerCase() === "\\answered"
                    )
                  ) {
                    liveAnswered.add(fMsg.uid);
                  }
                }
                if (liveAnswered.size > 0) {
                  const ansSkipped: Array<{
                    folder: string;
                    uid: number;
                    state: BatchItemExecutionState;
                    last_error: string;
                  }> = [];
                  for (let i = validChunk.length - 1; i >= 0; i--) {
                    const it = validChunk[i]!;
                    if (liveAnswered.has(it.uid)) {
                      skippedCount++;
                      ansSkipped.push({
                        folder,
                        uid: it.uid,
                        state: "skipped",
                        last_error:
                          "Skipped at execute time: live IMAP \\Answered flag detected",
                      });
                      validChunk.splice(i, 1);
                    }
                  }
                  this.repo.recordBatchItemResults(batchId, ansSkipped);
                  if (validChunk.length === 0) continue;
                }
              }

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
              let chunkHadBeforeMap: Map<number, boolean> | null = null;

              const pushMappedMoveResult = (
                it: ActionBatchItemView,
                moveRes: { uidMap?: Map<number, number>; uidValidity: number | null },
                dest: string,
                hadBefore?: boolean
              ) => {
                // R2-11c: If server returned a COPYUID/MOVE map, only mark UIDs present in it as executed!
                if (moveRes.uidMap && moveRes.uidMap.size > 0 && !moveRes.uidMap.has(it.uid)) {
                  failedCount++;
                  chunkResults.push({
                    folder,
                    uid: it.uid,
                    state: "failed",
                    last_error: `Server COPYUID/MOVE mapping omitted UID ${it.uid} (message may already be absent).`,
                  });
                  return;
                }
                chunkResults.push({
                  folder,
                  uid: it.uid,
                  state: "executed",
                  result_uid: moveRes.uidMap?.get(it.uid) ?? null,
                  result_uidvalidity: moveRes.uidValidity,
                  dest_folder: dest,
                  ...(hadBefore !== undefined
                    ? { had_target_label_before: hadBefore }
                    : {}),
                });
                executedCount++;
              };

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
                    pushMappedMoveResult(it, moveRes, trashFolder);
                  }
                } else if (batch.action_type === "archive") {
                  const archiveFolder = freshAccount.archive_folder!;
                  if (folder.toLowerCase() === archiveFolder.toLowerCase()) {
                    for (const it of validChunk) {
                      chunkResults.push({
                        folder,
                        uid: it.uid,
                        state: "skipped",
                        last_error: `Message is already in "${archiveFolder}".`,
                      });
                      skippedCount++;
                    }
                  } else {
                    const archRes = await this.safeArchive(
                      liveClient,
                      session,
                      uids,
                      archiveFolder
                    );
                    for (const it of validChunk) {
                      if (archRes.stuckUids.has(it.uid)) {
                        failedCount++;
                        chunkResults.push({
                          folder,
                          uid: it.uid,
                          state: "failed",
                          last_error: `Message UID ${it.uid} remained in "${folder}" after archive attempt.`,
                        });
                      } else {
                        pushMappedMoveResult(it, archRes, archiveFolder);
                      }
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
                    chunkHadBeforeMap = hadBeforeMap;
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
                      pushMappedMoveResult(it, copyRes, target, false);
                    }
                  }
                } else if (batch.action_type === "remove_label") {
                  const target = (batch.target_label || "").trim();
                  if (folder.toLowerCase() === target.toLowerCase()) {
                    // Removing label X while locked on folder X: on Gmail, `-X-GM-LABELS (X)`
                    // on the selected folder can be ignored, whereas verified COPYUID in All Mail
                    // + UID EXPUNGE on folder X cleanly strips label X (keeping INBOX & All Mail intact).
                    const allMail = freshAccount.archive_folder!;
                    const archRes = await this.safeArchive(
                      liveClient,
                      session,
                      uids,
                      allMail
                    );
                    for (const it of validChunk) {
                      if (archRes.stuckUids.has(it.uid)) {
                        failedCount++;
                        chunkResults.push({
                          folder,
                          uid: it.uid,
                          state: "failed",
                          last_error: `Message UID ${it.uid} remained in label folder "${folder}" after remove_label attempt.`,
                        });
                      } else {
                        pushMappedMoveResult(it, archRes, allMail, true);
                      }
                    }
                  } else {
                    const hadBeforeMap = await this.fetchLiveLabelPresence(
                      liveClient,
                      uidSeq,
                      target
                    );
                    chunkHadBeforeMap = hadBeforeMap;
                    const toRemove = validChunk
                      .filter((it) => Boolean(hadBeforeMap.get(it.uid)))
                      .map((it) => it.uid);
                    if (toRemove.length > 0) {
                      await this.safeGmailLabels(
                        liveClient,
                        session,
                        toRemove.join(","),
                        [target],
                        "remove"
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
                  }
                } else if (batch.action_type === "relabel") {
                  const target = (batch.target_label || "").trim();
                  const sourceLabel = (batch.source_label || folder).trim();
                  if (session.isGmail) {
                    const hadBeforeMap = await this.fetchLiveLabelPresence(
                      liveClient,
                      uidSeq,
                      target
                    );
                    chunkHadBeforeMap = hadBeforeMap;
                    const removingFromOwnFolder =
                      folder.toLowerCase() === sourceLabel.toLowerCase();

                    if (removingFromOwnFolder) {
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
                      const allMail =
                        freshAccount.archive_folder ?? "[Gmail]/All Mail";
                      try {
                        const archRes = await this.safeArchive(
                          liveClient,
                          session,
                          uids,
                          allMail
                        );
                        for (const it of validChunk) {
                          if (archRes.stuckUids.has(it.uid)) {
                            failedCount++;
                            chunkResults.push({
                              folder,
                              uid: it.uid,
                              state: "failed",
                              last_error: `Message UID ${it.uid} remained in source label folder "${folder}" after relabel attempt.`,
                            });
                          } else {
                            pushMappedMoveResult(
                              it,
                              archRes,
                              allMail,
                              Boolean(hadBeforeMap.get(it.uid))
                            );
                          }
                        }
                      } catch (step2Err) {
                        if (toAdd.length > 0) {
                          try {
                            await this.safeGmailLabels(
                              liveClient,
                              session,
                              toAdd.join(","),
                              [target],
                              "remove"
                            );
                          } catch {
                            const s2msg =
                              step2Err instanceof Error
                                ? step2Err.message
                                : String(step2Err);
                            throw new Error(
                              `Connection/partial failure after adding Gmail label "${target}" (${s2msg}); state uncertain.`
                            );
                          }
                        }
                        throw step2Err;
                      }
                    } else {
                      // Cross-folder relabel on Gmail (e.g. synced from INBOX, replacing sourceLabel -> target)
                      const hadSourceMap = await this.fetchLiveLabelPresence(
                        liveClient,
                        uidSeq,
                        sourceLabel
                      );
                      const eligible = validChunk.filter((it) =>
                        Boolean(hadSourceMap.get(it.uid))
                      );
                      const missingSource = validChunk.filter(
                        (it) => !hadSourceMap.get(it.uid)
                      );
                      for (const it of missingSource) {
                        skippedCount++;
                        chunkResults.push({
                          folder,
                          uid: it.uid,
                          state: "skipped",
                          last_error: `Message does not have source label "${sourceLabel}".`,
                        });
                      }
                      if (eligible.length > 0) {
                        const toAdd = eligible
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
                        try {
                          await this.safeGmailLabels(
                            liveClient,
                            session,
                            eligible.map((it) => it.uid).join(","),
                            [sourceLabel],
                            "remove"
                          );
                        } catch (step2Err) {
                          if (toAdd.length > 0) {
                            try {
                              await this.safeGmailLabels(
                                liveClient,
                                session,
                                toAdd.join(","),
                                [target],
                                "remove"
                              );
                            } catch {
                              const s2msg =
                                step2Err instanceof Error
                                  ? step2Err.message
                                  : String(step2Err);
                              throw new Error(
                                `Connection/partial failure after adding Gmail label "${target}" (${s2msg}); state uncertain.`
                              );
                            }
                          }
                          throw step2Err;
                        }
                        for (const it of eligible) {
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
                      }
                    }
                  } else {
                    // Generic IMAP: moving from source folder to target folder IS relabel
                    const moveRes = await this.safeMove(
                      liveClient,
                      session,
                      uidSeq,
                      target
                    );
                    for (const it of validChunk) {
                      pushMappedMoveResult(it, moveRes, target, false);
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
                    chunkHadBeforeMap = hadBeforeMap;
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
                    // Step 2: Archive via UID MOVE to [Gmail]/All Mail (which removes \Inbox on Gmail
                    // while preserving the newly added target label & all other labels, and returns COPYUID).
                    // If already executing from the target label folder itself, skip moving out of target
                    // (which would drop the label) and instead archive any matching messages in INBOX.
                    const allMail =
                      freshAccount.archive_folder ?? "[Gmail]/All Mail";
                    try {
                      if (
                        folder.toLowerCase() === allMail.toLowerCase() ||
                        folder.toLowerCase() === target.toLowerCase()
                      ) {
                        // Already in All Mail (or target label folder): label is applied; do not
                        // invoke safeArchive against All Mail (which would expunge All Mail!).
                        for (const it of validChunk) {
                          chunkResults.push({
                            folder,
                            uid: it.uid,
                            state: "executed",
                            result_uid:
                              folder.toLowerCase() === allMail.toLowerCase()
                                ? it.uid
                                : null,
                            result_uidvalidity:
                              folder.toLowerCase() === allMail.toLowerCase()
                                ? liveUidValidity
                                : null,
                            dest_folder: allMail,
                            had_target_label_before: Boolean(
                              hadBeforeMap.get(it.uid)
                            ),
                          });
                          executedCount++;
                        }
                      } else {
                        const archRes = await this.safeArchive(
                          liveClient,
                          session,
                          uids,
                          allMail
                        );
                        for (const it of validChunk) {
                          if (archRes.stuckUids.has(it.uid)) {
                            failedCount++;
                            chunkResults.push({
                              folder,
                              uid: it.uid,
                              state: "failed",
                              last_error: `Message UID ${it.uid} remained in "${folder}" after archive attempt.`,
                            });
                          } else {
                            pushMappedMoveResult(
                              it,
                              archRes,
                              allMail,
                              Boolean(hadBeforeMap.get(it.uid))
                            );
                          }
                        }
                      }
                    } catch (step2Err) {
                      // R2-12b: Best-effort roll back newly added target label if archive step failed
                      if (toAdd.length > 0) {
                        try {
                          await this.safeGmailLabels(
                            liveClient,
                            session,
                            toAdd.join(","),
                            [target],
                            "remove"
                          );
                        } catch {
                          const s2msg =
                            step2Err instanceof Error
                              ? step2Err.message
                              : String(step2Err);
                          throw new Error(
                            `Connection/partial failure after adding Gmail label "${target}" (${s2msg}); state uncertain.`
                          );
                        }
                      }
                      throw step2Err;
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
                      pushMappedMoveResult(it, moveRes, target, false);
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

                // R2-12a: Partial UIDPLUS copy+delete failure leaves a verified destination copy; mark uncertain with destination details
                if (err instanceof PartialMoveError) {
                  for (const it of validChunk) {
                    const destUid = err.uidMap.get(it.uid) ?? null;
                    uncertainCount++;
                    chunkResults.push({
                      folder,
                      uid: it.uid,
                      state: "uncertain",
                      result_uid: destUid,
                      result_uidvalidity: err.uidValidity,
                      dest_folder: err.destination,
                      ...(chunkHadBeforeMap
                        ? {
                            had_target_label_before: Boolean(
                              chunkHadBeforeMap.get(it.uid)
                            ),
                          }
                        : {}),
                      last_error: msg,
                    });
                  }
                  this.repo.recordBatchItemResults(batchId, chunkResults);
                  continue;
                }

                // B2 / R2-20 / R2-11b / R3-05c: For move-based operations, reconcile source folder via UID SEARCH,
                // UNLESS a compound Gmail label rollback already failed (which leaves the added label uncertain!).
                const removingOwnLabelFolder =
                  batch.action_type === "remove_label" &&
                  folder.toLowerCase() ===
                    (batch.target_label || "").trim().toLowerCase();
                const relabelMovesFolder =
                  batch.action_type === "relabel" &&
                  (!session.isGmail ||
                    folder.toLowerCase() ===
                      (batch.source_label || folder).trim().toLowerCase());
                const isMoveAction =
                  batch.action_type === "trash" ||
                  batch.action_type === "archive" ||
                  batch.action_type === "label_and_archive" ||
                  removingOwnLabelFolder ||
                  relabelMovesFolder;

                let reconciledBySearch = false;
                if (isMoveAction && !/state uncertain/i.test(msg)) {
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
                              uncertainCount++;
                              chunkResults.push({
                                folder,
                                uid: it.uid,
                                state: "uncertain",
                                result_uid: null,
                                result_uidvalidity: null,
                                dest_folder: dest,
                                ...(chunkHadBeforeMap
                                  ? {
                                      had_target_label_before: Boolean(
                                        chunkHadBeforeMap.get(it.uid)
                                      ),
                                    }
                                  : {}),
                                last_error:
                                  "Source UID absent after execution error; verify or use Undo to reconcile",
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
                  const fallbackDest =
                    batch.action_type === "trash"
                      ? freshAccount.trash_folder
                      : batch.action_type === "archive"
                        ? freshAccount.archive_folder
                        : batch.action_type === "label"
                          ? session.isGmail
                            ? folder
                            : (batch.target_label || "Triaged").trim()
                          : batch.action_type === "remove_label"
                            ? removingOwnLabelFolder
                              ? freshAccount.archive_folder ?? "[Gmail]/All Mail"
                              : folder
                            : batch.action_type === "relabel"
                              ? session.isGmail
                                ? relabelMovesFolder
                                  ? freshAccount.archive_folder ??
                                    "[Gmail]/All Mail"
                                  : folder
                                : (batch.target_label || "").trim()
                              : session.isGmail
                                ? freshAccount.archive_folder ??
                                  "[Gmail]/All Mail"
                                : (batch.target_label || "Triaged").trim();
                  const isUncertain =
                    isRetryableImapError(err) || /uncertain/i.test(msg);
                  for (const it of validChunk) {
                    if (isUncertain) {
                      uncertainCount++;
                      chunkResults.push({
                        folder,
                        uid: it.uid,
                        state: "uncertain",
                        dest_folder: fallbackDest,
                        ...(chunkHadBeforeMap
                          ? {
                              had_target_label_before: Boolean(
                                chunkHadBeforeMap.get(it.uid)
                              ),
                            }
                          : {}),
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
              opts?.onProgress?.({
                batch_id: batchId,
                processed:
                  executedCount +
                  failedCount +
                  uncertainCount +
                  Math.max(0, skippedCount - excludedItems.length),
                total: activeItems.length,
                executed: executedCount,
                skipped: Math.max(0, skippedCount - excludedItems.length),
                failed: failedCount,
                uncertain: uncertainCount,
              });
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
    let handledExplicitFinalization = false;
    try {
      await this.enqueue(account.id, async (session) => {
        const batch = this.repo.getActionBatchDetail(batchId)!;
        const freshAccount = this.requireAccount(batch.account_id);

        // Undo whole-label rename via reverse IMAP RENAME (target -> source)
        if (batch.action_type === "rename_label") {
          handledExplicitFinalization = true;
          const sourceLabel = (batch.source_label || "").trim();
          const targetLabel = (batch.target_label || "").trim();
          const client = await this.ensureConnected(session, freshAccount);
          try {
            const boxes = await client.list();
            const targetBox = boxes.find(
              (b) => b.path.toLowerCase() === targetLabel.toLowerCase()
            );
            if (!targetBox) {
              throw new Error(
                `Label "${targetLabel}" was not found on the IMAP server; cannot undo rename.`
              );
            }
            const sourceExists = boxes.some(
              (b) => b.path.toLowerCase() === sourceLabel.toLowerCase()
            );
            if (sourceExists) {
              throw new Error(
                `Original label "${sourceLabel}" already exists on the IMAP server; refusing to overwrite during undo.`
              );
            }
            await this.ensureNestedLabelHierarchy(
              client,
              session,
              sourceLabel,
              false
            );
            await client.mailboxRename(targetBox.path, sourceLabel);
            this.repo.renameCachedFolderState(
              freshAccount.id,
              targetBox.path,
              sourceLabel
            );
            restoredCount = 1;
            finalState = this.repo.finalizeBatchUndo(batchId);
            return;
          } catch (undoRenameErr) {
            const msg =
              undoRenameErr instanceof Error
                ? undoRenameErr.message
                : String(undoRenameErr);
            failedCount = 1;
            errors.push(msg);
            this.repo.releaseBatchClaim(batchId, "executed");
            finalState = { fullyUndone: false, remainingExecuted: 1 };
            return;
          }
        }

        // R2-06: Include both `executed` and `uncertain` items so crash/drop victims can be reconciled & undone!
        const executedItems = batch.items.filter(
          (it) =>
            it.execution_state === "executed" ||
            it.execution_state === "uncertain"
        );

        if (executedItems.length === 0) {
          this.repo.finalizeBatchUndo(batchId);
          return;
        }

        // Pre-check original-folder presence for:
        // (a) uncertain move/trash/archive items (if still in original folder, mark undone without touching dest)
        // (b) generic IMAP label items (R2-10: verify original copy still exists before expunging label copy!)
        const originalPresentSet = new Set<string>();
        const isSameFolderRemoveLabel = (it: ActionBatchItemView) =>
          (batch.action_type === "remove_label" &&
            it.original_folder.toLowerCase() !==
              (batch.target_label || "").trim().toLowerCase()) ||
          (batch.action_type === "relabel" &&
            session.isGmail &&
            it.original_folder.toLowerCase() !==
              (batch.source_label || it.original_folder).trim().toLowerCase());
        const needOrigCheck = executedItems.filter(
          (it) =>
            (it.execution_state === "uncertain" &&
              batch.action_type !== "label" &&
              !isSameFolderRemoveLabel(it)) ||
            (batch.action_type === "label" && !session.isGmail)
        );
        if (needOrigCheck.length > 0) {
          const byOrig = new Map<string, ActionBatchItemView[]>();
          for (const it of needOrigCheck) {
            const arr = byOrig.get(it.original_folder) ?? [];
            arr.push(it);
            byOrig.set(it.original_folder, arr);
          }
          for (const [origFolder, origItems] of byOrig.entries()) {
            try {
              const checkClient = await this.ensureConnected(
                session,
                freshAccount
              );
              const origLock = await checkClient.getMailboxLock(origFolder);
              try {
                const origUv = requireLiveUidValidity(checkClient);
                const sameUv = origItems.filter(
                  (it) => it.uidvalidity === origUv
                );
                if (sameUv.length > 0) {
                  const found = await checkClient.search(
                    { uid: sameUv.map((i) => i.uid).join(",") },
                    { uid: true }
                  );
                  if (found !== false && Array.isArray(found)) {
                    for (const u of found) {
                      originalPresentSet.add(`${origFolder}:${u}`);
                    }
                  }
                }
              } finally {
                origLock.release();
              }
            } catch {
              // If original check fails, err on the safe side (do not expunge label copy!)
            }
          }
        }

        const remainingToUndo: ActionBatchItemView[] = [];
        for (const it of executedItems) {
          if (
            it.execution_state === "uncertain" &&
            batch.action_type !== "label" &&
            !isSameFolderRemoveLabel(it) &&
            originalPresentSet.has(`${it.original_folder}:${it.uid}`)
          ) {
            // Message never left its original folder — reconcile cleanly as undone!
            restoredCount++;
            this.repo.recordUndoItemResults(batchId, [
              { folder: it.folder, uid: it.uid, restored: true },
            ]);
            continue;
          }
          remainingToUndo.push(it);
        }

        // Group remaining items by their recorded destination folder (never guess from mutable account settings!)
        const byDest = new Map<string, ActionBatchItemView[]>();
        for (const it of remainingToUndo) {
          const dest =
            it.dest_folder ??
            (batch.action_type === "trash"
              ? freshAccount.trash_folder
              : batch.action_type === "label"
                ? batch.target_label || "Triaged"
                : batch.action_type === "relabel"
                  ? session.isGmail
                    ? it.original_folder.toLowerCase() ===
                      (batch.source_label || it.original_folder)
                        .trim()
                        .toLowerCase()
                      ? freshAccount.archive_folder
                      : it.original_folder
                    : batch.target_label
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

        const undoChunkDelayMs = this.getChunkDelayMs();
        let undoProcessedChunks = 0;

        for (const [sourceFolder, items] of byDest.entries()) {
          const chunks = chunkArray(items, IMAP_MUTATION_CHUNK_SIZE);

          for (const chunk of chunks) {
            if (undoProcessedChunks > 0 && undoChunkDelayMs > 0) {
              await sleep(undoChunkDelayMs);
            }
            undoProcessedChunks++;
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

            let lock = await liveClient.getMailboxLock(sourceFolder);
            try {
              const liveDestUv = requireLiveUidValidity(liveClient);

              for (const it of chunk) {
                try {
                  // Gmail label-only where message already had the label before our batch
                  // (or remove_label where message did NOT have the label): safe no-op!
                  if (
                    (batch.action_type === "label" &&
                      it.had_target_label_before) ||
                    (batch.action_type === "remove_label" &&
                      !it.had_target_label_before)
                  ) {
                    restoredCount++;
                    this.repo.recordUndoItemResults(batchId, [
                      { folder: it.folder, uid: it.uid, restored: true },
                    ]);
                    continue;
                  }

                  const allowInPlaceGmailAllMailFallback =
                    session.isGmail &&
                    (batch.action_type === "label" ||
                      (batch.action_type === "remove_label" &&
                        it.original_folder.toLowerCase() !==
                          (batch.target_label || "").trim().toLowerCase()) ||
                      (batch.action_type === "relabel" &&
                        it.original_folder.toLowerCase() !==
                          (batch.source_label || it.original_folder)
                            .trim()
                            .toLowerCase()));

                  const uidToRestore = await this.resolveUndoTargetUid(
                    liveClient,
                    session,
                    it,
                    liveDestUv,
                    batch.action_type === "label" && !session.isGmail,
                    allowInPlaceGmailAllMailFallback
                  );

                  if (batch.action_type === "label") {
                    const targetLabel = (batch.target_label || "Triaged").trim();
                    if (session.isGmail) {
                      // R2-17: Confirm UID is still present in sourceFolder; if archived via another client,
                      // fall back to locating by X-GM-MSGID in [Gmail]/All Mail and removing the label there!
                      const presentHere = await liveClient.search(
                        { uid: String(uidToRestore) },
                        { uid: true }
                      );
                      if (Array.isArray(presentHere) && presentHere.includes(uidToRestore)) {
                        await this.safeGmailLabels(
                          liveClient,
                          session,
                          String(uidToRestore),
                          [targetLabel],
                          "remove"
                        );
                      } else {
                        const allMail =
                          freshAccount.archive_folder ?? "[Gmail]/All Mail";
                        if (
                          !it.gm_msgid ||
                          allMail.toLowerCase() === sourceFolder.toLowerCase()
                        ) {
                          throw new Error(
                            `Gmail UID ${uidToRestore} is no longer in "${sourceFolder}" and cannot be located for label undo.`
                          );
                        }
                        lock.release();
                        try {
                          const amLock = await liveClient.getMailboxLock(allMail);
                          try {
                            const foundAm = await liveClient.search(
                              { emailId: it.gm_msgid },
                              { uid: true }
                            );
                            if (!Array.isArray(foundAm) || foundAm.length !== 1) {
                              throw new Error(
                                `Gmail message ${it.gm_msgid} not uniquely found in "${allMail}" for label undo.`
                              );
                            }
                            await this.safeGmailLabels(
                              liveClient,
                              session,
                              String(foundAm[0]!),
                              [targetLabel],
                              "remove"
                            );
                          } finally {
                            amLock.release();
                          }
                        } finally {
                          lock = await liveClient.getMailboxLock(sourceFolder);
                        }
                      }
                    } else if (
                      originalPresentSet.has(`${it.original_folder}:${it.uid}`)
                    ) {
                      // Original confirmed still intact in original_folder -> safe to delete label copy
                      await this.safeDelete(
                        liveClient,
                        session,
                        String(uidToRestore)
                      );
                    } else {
                      // R2-10: Original copy is missing from original_folder; move copy back instead of expunging!
                      await this.safeMove(
                        liveClient,
                        session,
                        String(uidToRestore),
                        it.original_folder
                      );
                    }
                  } else if (
                    batch.action_type === "remove_label" &&
                    session.isGmail
                  ) {
                    const targetLabel = (batch.target_label || "").trim();
                    if (
                      it.original_folder.toLowerCase() ===
                      targetLabel.toLowerCase()
                    ) {
                      // Was removed by expunging from label folder -> dest_folder is All Mail.
                      // UID COPY from All Mail back to targetLabel re-applies the label cleanly!
                      await this.safeCopy(
                        liveClient,
                        String(uidToRestore),
                        targetLabel
                      );
                    } else {
                      const presentHere = await liveClient.search(
                        { uid: String(uidToRestore) },
                        { uid: true }
                      );
                      if (
                        Array.isArray(presentHere) &&
                        presentHere.includes(uidToRestore)
                      ) {
                        await this.safeGmailLabels(
                          liveClient,
                          session,
                          String(uidToRestore),
                          [targetLabel],
                          "add"
                        );
                      } else {
                        const allMail =
                          freshAccount.archive_folder ?? "[Gmail]/All Mail";
                        if (
                          !it.gm_msgid ||
                          allMail.toLowerCase() === sourceFolder.toLowerCase()
                        ) {
                          throw new Error(
                            `Gmail UID ${uidToRestore} is no longer in "${sourceFolder}" and cannot be located for remove_label undo.`
                          );
                        }
                        lock.release();
                        try {
                          const amLock = await liveClient.getMailboxLock(allMail);
                          try {
                            const foundAm = await liveClient.search(
                              { emailId: it.gm_msgid },
                              { uid: true }
                            );
                            if (!Array.isArray(foundAm) || foundAm.length !== 1) {
                              throw new Error(
                                `Gmail message ${it.gm_msgid} not uniquely found in "${allMail}" for remove_label undo.`
                              );
                            }
                            await this.safeGmailLabels(
                              liveClient,
                              session,
                              String(foundAm[0]!),
                              [targetLabel],
                              "add"
                            );
                          } finally {
                            amLock.release();
                          }
                        } finally {
                          lock = await liveClient.getMailboxLock(sourceFolder);
                        }
                      }
                    }
                  } else if (
                    batch.action_type === "relabel" &&
                    session.isGmail
                  ) {
                    const targetLabel = (batch.target_label || "").trim();
                    const sourceLabel = (
                      batch.source_label || it.original_folder
                    ).trim();
                    if (
                      it.original_folder.toLowerCase() ===
                      sourceLabel.toLowerCase()
                    ) {
                      // Relabeled from source label folder -> dest_folder is All Mail.
                      // Restore original label first via UID COPY from All Mail, then strip targetLabel if newly added.
                      await this.safeCopy(
                        liveClient,
                        String(uidToRestore),
                        sourceLabel
                      );
                      if (!it.had_target_label_before) {
                        await this.safeGmailLabels(
                          liveClient,
                          session,
                          String(uidToRestore),
                          [targetLabel],
                          "remove"
                        );
                      }
                    } else {
                      // Cross-folder relabel (e.g. from INBOX): re-add sourceLabel, then remove targetLabel if newly added.
                      const presentHere = await liveClient.search(
                        { uid: String(uidToRestore) },
                        { uid: true }
                      );
                      if (
                        Array.isArray(presentHere) &&
                        presentHere.includes(uidToRestore)
                      ) {
                        await this.safeGmailLabels(
                          liveClient,
                          session,
                          String(uidToRestore),
                          [sourceLabel],
                          "add"
                        );
                        if (!it.had_target_label_before) {
                          await this.safeGmailLabels(
                            liveClient,
                            session,
                            String(uidToRestore),
                            [targetLabel],
                            "remove"
                          );
                        }
                      } else {
                        const allMail =
                          freshAccount.archive_folder ?? "[Gmail]/All Mail";
                        if (
                          !it.gm_msgid ||
                          allMail.toLowerCase() === sourceFolder.toLowerCase()
                        ) {
                          throw new Error(
                            `Gmail UID ${uidToRestore} is no longer in "${sourceFolder}" and cannot be located for relabel undo.`
                          );
                        }
                        lock.release();
                        try {
                          const amLock = await liveClient.getMailboxLock(allMail);
                          try {
                            const foundAm = await liveClient.search(
                              { emailId: it.gm_msgid },
                              { uid: true }
                            );
                            if (!Array.isArray(foundAm) || foundAm.length !== 1) {
                              throw new Error(
                                `Gmail message ${it.gm_msgid} not uniquely found in "${allMail}" for relabel undo.`
                              );
                            }
                            await this.safeGmailLabels(
                              liveClient,
                              session,
                              String(foundAm[0]!),
                              [sourceLabel],
                              "add"
                            );
                            if (!it.had_target_label_before) {
                              await this.safeGmailLabels(
                                liveClient,
                                session,
                                String(foundAm[0]!),
                                [targetLabel],
                                "remove"
                              );
                            }
                          } finally {
                            amLock.release();
                          }
                        } finally {
                          lock = await liveClient.getMailboxLock(sourceFolder);
                        }
                      }
                    }
                  } else if (
                    batch.action_type === "archive" &&
                    session.isGmail
                  ) {
                    // On Gmail, UID COPY from [Gmail]/All Mail back to original_folder (e.g. INBOX)
                    // natively re-applies the \Inbox label without creating duplicates or removing
                    // the message from All Mail! (Never MOVE out of [Gmail]/All Mail.)
                    await this.safeCopy(
                      liveClient,
                      String(uidToRestore),
                      it.original_folder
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
                    // Restore to original folder via UID COPY from [Gmail]/All Mail (skip if original was already All Mail)
                    if (
                      it.original_folder.toLowerCase() !==
                      sourceFolder.toLowerCase()
                    ) {
                      const copyRes = await this.safeCopy(
                        liveClient,
                        String(uidToRestore),
                        it.original_folder
                      );
                      if (
                        copyRes.uidMap &&
                        copyRes.uidMap.size > 0 &&
                        !copyRes.uidMap.has(uidToRestore)
                      ) {
                        throw new Error(
                          `Undo COPY to "${it.original_folder}" omitted UID ${uidToRestore}.`
                        );
                      }
                    }
                  } else {
                    const moveRes = await this.safeMove(
                      liveClient,
                      session,
                      String(uidToRestore),
                      it.original_folder
                    );
                    if (
                      moveRes.uidMap &&
                      moveRes.uidMap.size > 0 &&
                      !moveRes.uidMap.has(uidToRestore)
                    ) {
                      throw new Error(
                        `Undo MOVE to "${it.original_folder}" omitted UID ${uidToRestore}.`
                      );
                    }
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
      // Finalize undo status (only transitions to 'undone' if 0 executed items remain;
      // folder-level rename_label finalizes explicitly inside its own branch).
      if (!handledExplicitFinalization) {
        finalState = this.repo.finalizeBatchUndo(batchId);
      }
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
    requireExactCopyUid: boolean,
    allowInPlaceGmailAllMailFallback = false
  ): Promise<number> {
    if (
      it.result_uid !== null &&
      it.result_uidvalidity !== null &&
      it.result_uidvalidity === liveDestUv
    ) {
      if (!allowInPlaceGmailAllMailFallback) {
        const present = await client.search(
          { uid: String(it.result_uid) },
          { uid: true }
        );
        if (present === false || !Array.isArray(present)) {
          throw new Error(
            `Could not verify presence of UID ${it.result_uid} in destination mailbox during undo.`
          );
        }
        if (!present.includes(it.result_uid)) {
          throw new Error(
            `Message UID ${it.result_uid} no longer exists in destination mailbox (may have been permanently removed or moved by another client).`
          );
        }
      }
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
      // R2-11a: When Gmail X-GM-MSGID is recorded, a 0-match result is decisive — NEVER fall back to RFC Message-ID!
      throw new Error(
        `Gmail message ${it.gm_msgid} (UID ${it.uid}) not found in destination mailbox; refusing Message-ID fallback.`
      );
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
