import type { ImapFlow } from "imapflow";
import {
  getLabelParentPrefixes,
  isReservedSystemLabel,
} from "../shared/protection.ts";
import type { AccountRecord, ActionBatchItemView } from "../shared/types.ts";
import { PartialMoveError, sleep, type AccountSession } from "./helpers.ts";

export async function assertSafeLabelTarget(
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
export async function ensureNestedLabelHierarchy(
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

export async function safeDelete(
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

export async function safeMove(
  client: ImapFlow,
  session: AccountSession,
  uidSeq: string,
  destination: string,
  moveRetryDelaysMs: number[]
): Promise<{ uidMap?: Map<number, number>; uidValidity: number | null }> {
  if (session.capabilities.has("MOVE")) {
    const targetUids = uidSeq
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);

    for (let attempt = 0; attempt <= moveRetryDelaysMs.length; attempt++) {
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
        attempt < moveRetryDelaysMs.length &&
        client.usable &&
        targetUids.length > 0
      ) {
        await sleep(moveRetryDelaysMs[attempt]!);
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
    await safeDelete(client, session, copiedSourceSeq);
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

export async function safeArchive(
  client: ImapFlow,
  session: AccountSession,
  uids: number[],
  archiveFolder: string,
  moveRetryDelaysMs: number[]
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
  const moveRes = await safeMove(
    client,
    session,
    uidSeq,
    archiveFolder,
    moveRetryDelaysMs
  );
  const stuckUids = new Set<number>();

  // Real Gmail IMAP quirk (verified live): `UID MOVE <uids> "[Gmail]/All Mail"`
  // returns `[COPYUID <allMailUv> <srcUids> <allMailUids>]` without removing the
  // messages from INBOX. Verify with live UID SEARCH; for any UID explicitly
  // confirmed in visible [Gmail]/All Mail by COPYUID that is still in the source
  // folder, run `UID STORE +FLAGS (\Deleted)` + `UID EXPUNGE` to strip the source
  // folder label (archiving cleanly while keeping the message in All Mail).
  if (session.isGmail) {
    if (!moveRes.uidMap || moveRes.uidMap.size === 0) {
      throw new Error(
        `Gmail archive to "${archiveFolder}" returned no COPYUID mapping; state uncertain.`
      );
    }
    const confirmedSrcUids = uids.filter((u) => moveRes.uidMap!.has(u));
    if (confirmedSrcUids.length === 0) {
      throw new Error(
        `Gmail archive to "${archiveFolder}" COPYUID mapping confirmed 0 requested UIDs; state uncertain.`
      );
    }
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
      await safeDelete(client, session, stillPresent.join(","));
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

  return { ...moveRes, stuckUids };
}

export async function safeCopy(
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
    uidMap:
      "uidMap" in res
        ? (res.uidMap as Map<number, number> | undefined)
        : undefined,
    uidValidity: uv && Number.isFinite(uv) ? uv : null,
  };
}

export async function safeGmailLabels(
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

export async function fetchLiveLabelPresence(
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

/**
 * Resolves the exact live UID of a moved/copied message inside the currently selected destination mailbox.
 * Never guesses when UIDVALIDITY mismatches and identity is ambiguous.
 */
export async function resolveUndoTargetUid(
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
