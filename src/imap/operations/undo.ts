import type { ImapFlow } from "imapflow";
import {
  IMAP_MUTATION_CHUNK_SIZE,
  type ActionBatchDetail,
  type ActionBatchItemView,
} from "../../shared/types.ts";
import {
  ConflictError,
  chunkArray,
  isRetryableImapError,
  requireLiveUidValidity,
  sleep,
} from "../helpers.ts";
import {
  resolveUndoTargetUid,
  safeCopy,
  safeDelete,
  safeGmailLabels,
  safeMove,
} from "../primitives.ts";
import type { ImapBatchUndoResult } from "../types.ts";
import { undoLabelRename, type ImapOperationContext } from "./rename.ts";

export async function undoActionBatchOperation(
  ctx: ImapOperationContext,
  batchOrId: string | ActionBatchDetail
): Promise<ImapBatchUndoResult> {
  const batchId = typeof batchOrId === "string" ? batchOrId : batchOrId.id;
  const preDetail = ctx.repo.getActionBatchDetail(batchId);
  if (!preDetail) {
    throw new Error(`Batch not found: ${batchId}`);
  }
  const account = ctx.requireAccount(preDetail.account_id);

  if (!ctx.repo.claimBatchForUndo(batchId)) {
    throw new ConflictError(
      `Batch ${batchId} is currently '${preDetail.status}' and cannot be undone.`
    );
  }

  let restoredCount = 0;
  let failedCount = 0;
  const errors: string[] = [];
  const moveRetryDelaysMs = ctx.getMoveRetryDelaysMs();

  let finalState = { fullyUndone: false, remainingExecuted: 0 };
  let handledExplicitFinalization = false;
  const isRenameLabel = preDetail.action_type === "rename_label";
  try {
    await ctx.enqueue(account.id, async (session) => {
      const batch = ctx.repo.getActionBatchDetail(batchId)!;
      const freshAccount = ctx.requireAccount(batch.account_id);

      // Undo whole-label rename via reverse IMAP RENAME (target -> source)
      if (batch.action_type === "rename_label") {
        handledExplicitFinalization = true;
        const res = await undoLabelRename(ctx, session, freshAccount, batch);
        restoredCount = res.restoredCount;
        failedCount = res.failedCount;
        if (res.error) errors.push(res.error);
        finalState = res.finalState;
        return;
      }

      // R2-06: Include both `executed` and `uncertain` items so crash/drop victims can be reconciled & undone!
      const executedItems = batch.items.filter(
        (it) =>
          it.execution_state === "executed" ||
          it.execution_state === "uncertain"
      );

      if (executedItems.length === 0) {
        ctx.repo.finalizeBatchUndo(batchId);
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
            const checkClient = await ctx.ensureConnected(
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
          restoredCount++;
          ctx.repo.recordUndoItemResults(batchId, [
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
          ctx.repo.recordUndoItemResults(batchId, [
            { folder: it.folder, uid: it.uid, restored: false, last_error: errMsg },
          ]);
          continue;
        }
        const arr = byDest.get(dest) ?? [];
        arr.push(it);
        byDest.set(dest, arr);
      }

      const undoChunkDelayMs = ctx.getChunkDelayMs();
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
            liveClient = await ctx.ensureConnected(session, freshAccount);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            errors.push(`Reconnect failed during undo: ${msg}`);
            /**
             * Requires positive server confirmation (COPYUID containing uidToRestore) for every
             * Undo MOVE or COPY, or independent destination verification on non-UIDPLUS servers.
             * Prevents silent false-positive Undo when a message vanishes right after presence SEARCH.
             */
            const confirmUndoTransfer = async (
              it: ActionBatchItemView,
              uidToRestore: number,
              res: { uidMap?: Map<number, number>; uidValidity: number | null },
              destFolder: string,
              opName: "MOVE" | "COPY"
            ): Promise<void> => {
              if (res.uidMap && res.uidMap.has(uidToRestore)) {
                return;
              }
              if (
                res.uidMap &&
                res.uidMap.size > 0 &&
                !res.uidMap.has(uidToRestore)
              ) {
                throw new Error(
                  `Undo ${opName} to "${destFolder}" omitted UID ${uidToRestore}.`
                );
              }
              if (session.isGmail || session.capabilities.has("UIDPLUS")) {
                throw new Error(
                  `Undo ${opName} to "${destFolder}" returned no COPYUID confirmation for UID ${uidToRestore}.`
                );
              }
              // Non-UIDPLUS fallback: independently verify the restored message exists in destFolder
              if (
                destFolder.toLowerCase() !== sourceFolder.toLowerCase() &&
                (it.gm_msgid || it.message_id)
              ) {
                lock.release();
                try {
                  const destLock = await liveClient.getMailboxLock(destFolder);
                  try {
                    const found = it.gm_msgid
                      ? await liveClient.search(
                          { emailId: it.gm_msgid },
                          { uid: true }
                        )
                      : await liveClient.search(
                          { header: { "message-id": it.message_id! } },
                          { uid: true }
                        );
                    if (Array.isArray(found) && found.length > 0) {
                      return;
                    }
                  } finally {
                    destLock.release();
                  }
                } finally {
                  lock = await liveClient.getMailboxLock(sourceFolder);
                }
              }
              throw new Error(
                `Undo ${opName} to "${destFolder}" could not confirm restoration of UID ${uidToRestore}.`
              );
            };

            for (const it of chunk) {
              failedCount++;
              ctx.repo.recordUndoItemResults(batchId, [
                { folder: it.folder, uid: it.uid, restored: false, last_error: msg },
              ]);
            }
            continue;
          }

          let lock = await liveClient.getMailboxLock(sourceFolder);
          try {
            const liveDestUv = requireLiveUidValidity(liveClient);

            /**
             * Runs an in-place Gmail label undo on `uidToRestore` in `sourceFolder`;
             * if the user archived the message elsewhere, transparently falls back to
             * locating it by exact X-GM-MSGID in `[Gmail]/All Mail`.
             */
            const runGmailInPlaceOrAllMail = async (
              it: ActionBatchItemView,
              uidToRestore: number,
              actionLabel: string,
              applyOnUid: (targetUid: number) => Promise<void>
            ): Promise<void> => {
              const presentHere = await liveClient.search(
                { uid: String(uidToRestore) },
                { uid: true }
              );
              if (
                Array.isArray(presentHere) &&
                presentHere.includes(uidToRestore)
              ) {
                await applyOnUid(uidToRestore);
                return;
              }
              const allMail =
                freshAccount.archive_folder ?? "[Gmail]/All Mail";
              if (
                !it.gm_msgid ||
                allMail.toLowerCase() === sourceFolder.toLowerCase()
              ) {
                throw new Error(
                  `Gmail UID ${uidToRestore} is no longer in "${sourceFolder}" and cannot be located for ${actionLabel} undo.`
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
                      `Gmail message ${it.gm_msgid} not uniquely found in "${allMail}" for ${actionLabel} undo.`
                    );
                  }
                  await applyOnUid(foundAm[0]!);
                } finally {
                  amLock.release();
                }
              } finally {
                lock = await liveClient.getMailboxLock(sourceFolder);
              }
            };

            /**
             * Requires positive server confirmation (COPYUID containing uidToRestore) for every
             * Undo MOVE or COPY, or independent destination verification on non-UIDPLUS servers.
             * Prevents silent false-positive Undo when a message vanishes right after presence SEARCH.
             */
            const confirmUndoTransfer = async (
              it: ActionBatchItemView,
              uidToRestore: number,
              res: { uidMap?: Map<number, number>; uidValidity: number | null },
              destFolder: string,
              opName: "MOVE" | "COPY"
            ): Promise<void> => {
              if (res.uidMap && res.uidMap.has(uidToRestore)) {
                return;
              }
              if (
                res.uidMap &&
                res.uidMap.size > 0 &&
                !res.uidMap.has(uidToRestore)
              ) {
                throw new Error(
                  `Undo ${opName} to "${destFolder}" omitted UID ${uidToRestore}.`
                );
              }
              if (session.isGmail || session.capabilities.has("UIDPLUS")) {
                throw new Error(
                  `Undo ${opName} to "${destFolder}" returned no COPYUID confirmation for UID ${uidToRestore}.`
                );
              }
              // Non-UIDPLUS fallback: independently verify the restored message exists in destFolder
              if (
                destFolder.toLowerCase() !== sourceFolder.toLowerCase() &&
                (it.gm_msgid || it.message_id)
              ) {
                lock.release();
                try {
                  const destLock = await liveClient.getMailboxLock(destFolder);
                  try {
                    const found = it.gm_msgid
                      ? await liveClient.search(
                          { emailId: it.gm_msgid },
                          { uid: true }
                        )
                      : await liveClient.search(
                          { header: { "message-id": it.message_id! } },
                          { uid: true }
                        );
                    if (Array.isArray(found) && found.length > 0) {
                      return;
                    }
                  } finally {
                    destLock.release();
                  }
                } finally {
                  lock = await liveClient.getMailboxLock(sourceFolder);
                }
              }
              throw new Error(
                `Undo ${opName} to "${destFolder}" could not confirm restoration of UID ${uidToRestore}.`
              );
            };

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
                  ctx.repo.recordUndoItemResults(batchId, [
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

                const uidToRestore = await resolveUndoTargetUid(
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
                    await runGmailInPlaceOrAllMail(
                      it,
                      uidToRestore,
                      "label",
                      async (targetUid) => {
                        await safeGmailLabels(
                          liveClient,
                          session,
                          String(targetUid),
                          [targetLabel],
                          "remove"
                        );
                      }
                    );
                  } else if (
                    originalPresentSet.has(`${it.original_folder}:${it.uid}`)
                  ) {
                    await safeDelete(
                      liveClient,
                      session,
                      String(uidToRestore)
                    );
                  } else {
                    const moveRes = await safeMove(
                      liveClient,
                      session,
                      String(uidToRestore),
                      it.original_folder,
                      moveRetryDelaysMs
                    );
                    await confirmUndoTransfer(
                      it,
                      uidToRestore,
                      moveRes,
                      it.original_folder,
                      "MOVE"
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
                    const copyRes = await safeCopy(
                      liveClient,
                      String(uidToRestore),
                      targetLabel
                    );
                    await confirmUndoTransfer(
                      it,
                      uidToRestore,
                      copyRes,
                      targetLabel,
                      "COPY"
                    );
                  } else {
                    await runGmailInPlaceOrAllMail(
                      it,
                      uidToRestore,
                      "remove_label",
                      async (targetUid) => {
                        await safeGmailLabels(
                          liveClient,
                          session,
                          String(targetUid),
                          [targetLabel],
                          "add"
                        );
                      }
                    );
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
                    const copyRes = await safeCopy(
                      liveClient,
                      String(uidToRestore),
                      sourceLabel
                    );
                    await confirmUndoTransfer(
                      it,
                      uidToRestore,
                      copyRes,
                      sourceLabel,
                      "COPY"
                    );
                    if (!it.had_target_label_before) {
                      await safeGmailLabels(
                        liveClient,
                        session,
                        String(uidToRestore),
                        [targetLabel],
                        "remove"
                      );
                    }
                  } else {
                    await runGmailInPlaceOrAllMail(
                      it,
                      uidToRestore,
                      "relabel",
                      async (targetUid) => {
                        await safeGmailLabels(
                          liveClient,
                          session,
                          String(targetUid),
                          [sourceLabel],
                          "add"
                        );
                        if (!it.had_target_label_before) {
                          await safeGmailLabels(
                            liveClient,
                            session,
                            String(targetUid),
                            [targetLabel],
                            "remove"
                          );
                        }
                      }
                    );
                  }
                } else if (
                  batch.action_type === "archive" &&
                  session.isGmail
                ) {
                  const copyRes = await safeCopy(
                    liveClient,
                    String(uidToRestore),
                    it.original_folder
                  );
                  await confirmUndoTransfer(
                    it,
                    uidToRestore,
                    copyRes,
                    it.original_folder,
                    "COPY"
                  );
                } else if (
                  batch.action_type === "label_and_archive" &&
                  session.isGmail
                ) {
                  const targetLabel = (batch.target_label || "Triaged").trim();
                  if (!it.had_target_label_before) {
                    await safeGmailLabels(
                      liveClient,
                      session,
                      String(uidToRestore),
                      [targetLabel],
                      "remove"
                    );
                  }
                  if (
                    it.original_folder.toLowerCase() !==
                    sourceFolder.toLowerCase()
                  ) {
                    const copyRes = await safeCopy(
                      liveClient,
                      String(uidToRestore),
                      it.original_folder
                    );
                    await confirmUndoTransfer(
                      it,
                      uidToRestore,
                      copyRes,
                      it.original_folder,
                      "COPY"
                    );
                  }
                } else {
                  const moveRes = await safeMove(
                    liveClient,
                    session,
                    String(uidToRestore),
                    it.original_folder,
                    moveRetryDelaysMs
                  );
                  await confirmUndoTransfer(
                    it,
                    uidToRestore,
                    moveRes,
                    it.original_folder,
                    "MOVE"
                  );
                }

                restoredCount++;
                ctx.repo.recordUndoItemResults(batchId, [
                  { folder: it.folder, uid: it.uid, restored: true },
                ]);
              } catch (err) {
                failedCount++;
                const msg = err instanceof Error ? err.message : String(err);
                errors.push(`Undo failed for UID ${it.uid}: ${msg}`);
                ctx.repo.recordUndoItemResults(batchId, [
                  {
                    folder: it.folder,
                    uid: it.uid,
                    restored: false,
                    last_error: msg,
                  },
                ]);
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
    if (!handledExplicitFinalization) {
      if (isRenameLabel) {
        ctx.repo.releaseBatchClaim(batchId, "executed");
        finalState = { fullyUndone: false, remainingExecuted: 1 };
      } else {
        finalState = ctx.repo.finalizeBatchUndo(batchId);
      }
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
