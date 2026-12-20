import { collectProtectionReasons } from "../../shared/protection.ts";
import {
  IMAP_MUTATION_CHUNK_SIZE,
  type ActionBatchDetail,
  type ActionBatchItemView,
  type BatchItemExecutionState,
} from "../../shared/types.ts";
import {
  ConflictError,
  PartialMoveError,
  chunkArray,
  isRetryableImapError,
  requireLiveUidValidity,
  sleep,
} from "../helpers.ts";
import {
  assertSafeLabelTarget,
  ensureNestedLabelHierarchy,
} from "../primitives.ts";
import type { ImapBatchExecutionResult } from "../types.ts";
import { runChunkAction, type ChunkResultRow } from "./chunk-actions.ts";
import { executeLabelRename, type ImapOperationContext } from "./rename.ts";

export async function executeActionBatchOperation(
  ctx: ImapOperationContext,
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
  const batchId = typeof batchOrId === "string" ? batchOrId : batchOrId.id;
  const preDetail = ctx.repo.getActionBatchDetail(batchId);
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
  const account = ctx.requireAccount(preDetail.account_id);

  // F13: Atomic claim pending -> executing BEFORE entering queue or snapshotting items!
  if (!ctx.repo.claimBatchForExecution(batchId)) {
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
  const moveRetryDelaysMs = ctx.getMoveRetryDelaysMs();

  try {
    await ctx.enqueue(account.id, async (session) => {
      // Reload authoritative batch detail AFTER claim (B3) and re-verify approval_revision
      const batch = ctx.repo.getActionBatchDetail(batchId)!;
      if (expectedRevision && batch.approval_revision !== expectedRevision) {
        ctx.repo.releaseBatchClaim(batchId, "pending");
        throw new ConflictError(
          "Batch contents changed since you reviewed it. Refresh and review the updated batch before approving."
        );
      }
      const freshAccount = ctx.requireAccount(batch.account_id);

      // Whole-label rename / re-parent (e.g. "Nico" -> "Kids/Nico") via IMAP RENAME
      if (batch.action_type === "rename_label") {
        await executeLabelRename(ctx, session, freshAccount, batch);
        executedCount = 1;
        return;
      }

      const activeItems = batch.items.filter(
        (it) => !it.excluded && it.execution_state === "pending"
      );
      const excludedItems = batch.items.filter(
        (it) => it.excluded && it.execution_state === "pending"
      );

      if (excludedItems.length > 0) {
        ctx.repo.recordBatchItemResults(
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
        ctx.repo.finalizeBatchExecution(batchId);
        return;
      }

      const client = await ctx.ensureConnected(session, freshAccount);

      // Pre-flight destination & capability verification before mutating anything
      if (batch.action_type === "trash") {
        if (!freshAccount.trash_folder) {
          ctx.repo.releaseBatchClaim(batchId, "pending");
          throw new Error(
            "Trash folder is not verified for this account; cannot execute Trash."
          );
        }
        // F03a / F03b / R2-03: Require verified Sent folder & complete Sent top-up loop before Trash!
        if (!freshAccount.sent_folder) {
          ctx.repo.releaseBatchClaim(batchId, "pending");
          throw new ConflictError(
            "Sent folder is not verified for this account; cannot execute Trash safely."
          );
        }
        const sentStatusBefore = ctx.repo.getSentSyncStatus(freshAccount.id);
        if (!sentStatusBefore.verified) {
          ctx.repo.releaseBatchClaim(batchId, "pending");
          throw new ConflictError(
            `Cannot execute Trash before Sent folder ("${freshAccount.sent_folder}") has completed a full header sync.`
          );
        }
        const sentFs = ctx.repo.getFolderState(
          freshAccount.id,
          freshAccount.sent_folder
        );
        let topUpCursor: number | null = sentFs ? sentFs.last_uid_synced : null;
        let topUpCompleted = false;
        for (let page = 0; page < 200; page++) {
          const topUp = await ctx.syncHeadersOnClient(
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
        const sentStatusAfter = ctx.repo.getSentSyncStatus(freshAccount.id);
        if (!topUpCompleted || !sentStatusAfter.verified) {
          ctx.repo.releaseBatchClaim(batchId, "pending");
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
        ctx.repo.releaseBatchClaim(batchId, "pending");
        throw new Error(
          "Archive folder ([Gmail]/All Mail on Gmail, or Archive) is not verified for this account; cannot execute Archive."
        );
      }

      if (
        session.isGmail &&
        (batch.action_type === "archive" ||
          batch.action_type === "label_and_archive")
      ) {
        const nonInbox = activeItems.find(
          (it) => it.folder.trim().toLowerCase() !== "inbox"
        );
        if (nonInbox) {
          ctx.repo.releaseBatchClaim(batchId, "pending");
          throw new Error(
            `Cannot execute Gmail "${batch.action_type}" for folder "${nonInbox.folder}": on Gmail, Archive only applies to INBOX messages. Use "label", "remove_label", or "relabel" for non-INBOX folders.`
          );
        }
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
        await assertSafeLabelTarget(client, freshAccount, targetLabel);
        if (batch.action_type === "remove_label") {
          if (!session.isGmail) {
            ctx.repo.releaseBatchClaim(batchId, "pending");
            throw new Error(
              "remove_label is only supported on Gmail accounts (X-GM-EXT-1); on standard IMAP folders are physical copies."
            );
          }
          const removingFromSelfFolder = activeItems.some(
            (it) => it.folder.toLowerCase() === targetLabel.toLowerCase()
          );
          if (removingFromSelfFolder && !freshAccount.archive_folder) {
            ctx.repo.releaseBatchClaim(batchId, "pending");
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
            await assertSafeLabelTarget(client, freshAccount, srcLabel);
            if (srcLabel.toLowerCase() === targetLabel.toLowerCase()) {
              ctx.repo.releaseBatchClaim(batchId, "pending");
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
              ctx.repo.releaseBatchClaim(batchId, "pending");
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
              ctx.repo.releaseBatchClaim(batchId, "pending");
              throw new Error(
                "Cross-folder relabel is only supported on Gmail; on standard IMAP sync messages directly from the source folder."
              );
            }
          }
          await ensureNestedLabelHierarchy(client, session, targetLabel, true);
        } else {
          await ensureNestedLabelHierarchy(client, session, targetLabel, true);
        }
      }

      // F03b: Execute-time re-check of whitelist, replied threads & critical protections!
      // Only a direct 1-message human action (Reader/Shuffle) or a user-curated Manual Trash batch
      // (created_by='user', every item explicitly placed via category='manual_trash') may bypass
      // AI-bulk protection guards; agent-staged batches NEVER bypass protection.
      const allowDirectHumanSingle =
        opts?.bypassAiProtection === true &&
        batch.created_by === "user" &&
        activeItems.length === 1;
      const allowUserManualTrash =
        opts?.bypassAiProtection === true &&
        batch.created_by === "user" &&
        batch.action_type === "trash" &&
        activeItems.every((it) => it.category === "manual_trash");
      const bypassAiGuards = allowDirectHumanSingle || allowUserManualTrash;
      const allowedItems: ActionBatchItemView[] = [];
      const newlyProtectedResults: Array<{
        folder: string;
        uid: number;
        state: BatchItemExecutionState;
        last_error: string;
      }> = [];

      for (const it of activeItems) {
        if (bypassAiGuards) {
          allowedItems.push(it);
          continue;
        }
        const msg = ctx.repo.getMessage(freshAccount.id, it.folder, it.uid);
        const isWl = ctx.repo.isSenderWhitelisted(
          freshAccount.id,
          msg?.sender_address ?? it.sender_address
        );
        const thread = msg
          ? ctx.repo.inspectThreadHistory(freshAccount.id, msg.thread_key)
          : null;
        const cachedBody = ctx.repo.getEphemeralBody(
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
            sent_at: it.sent_at,
          },
          thread,
          snippet: cachedBody?.plain_snippet ?? null,
          isWhitelisted: isWl,
          actionType: batch.action_type,
          allowExpiredAuthCleanup: Boolean(batch.allow_expired_auth_cleanup),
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
        ctx.repo.recordBatchItemResults(batchId, newlyProtectedResults);
      }

      // Group allowed items by source folder and run in bounded chunks of 50
      const byFolder = new Map<string, ActionBatchItemView[]>();
      for (const it of allowedItems) {
        const arr = byFolder.get(it.folder) ?? [];
        arr.push(it);
        byFolder.set(it.folder, arr);
      }

      const chunkDelayMs = ctx.getChunkDelayMs();
      let processedChunks = 0;

      for (const [folder, folderItems] of byFolder.entries()) {
        const chunks = chunkArray(folderItems, IMAP_MUTATION_CHUNK_SIZE);

        for (const chunk of chunks) {
          if (processedChunks > 0 && chunkDelayMs > 0) {
            await sleep(chunkDelayMs);
          }
          processedChunks++;
          // Reconnect cleanly before starting a new chunk if connection dropped
          const liveClient = await ctx.ensureConnected(session, freshAccount);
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
              ctx.repo.recordBatchItemResults(batchId, uvSkipped);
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
                ctx.repo.recordBatchItemResults(batchId, ansSkipped);
                if (validChunk.length === 0) continue;
              }
            }

            // Mark chunk in_flight before sending IMAP mutation
            ctx.repo.markItemsInFlight(
              batchId,
              validChunk.map((i) => ({ folder, uid: i.uid }))
            );

            const uids = validChunk.map((i) => i.uid);
            const uidSeq = uids.join(",");
            let chunkResults: ChunkResultRow[] = [];
            const chunkState: {
              hadBeforeMap: Map<number, boolean> | null;
              skippedResults: ChunkResultRow[];
            } = {
              hadBeforeMap: null,
              skippedResults: [],
            };

            try {
              const out = await runChunkAction({
                batch,
                account: freshAccount,
                client: liveClient,
                session,
                folder,
                liveUidValidity,
                validChunk,
                uids,
                uidSeq,
                moveRetryDelaysMs,
                state: chunkState,
              });
              chunkResults = out.results;
              executedCount += out.executed;
              skippedCount += out.skipped;
              failedCount += out.failed;
              uncertainCount += out.uncertain;

              // Persist chunk immediately & purge bodies of confirmed executed messages
              ctx.repo.recordBatchItemResults(batchId, chunkResults);
              const executedUids = chunkResults
                .filter((r) => r.state === "executed")
                .map((r) => r.uid);
              purgedBodyRows += ctx.repo.purgeEphemeralBodiesForUids(
                freshAccount.id,
                folder,
                executedUids
              );
            } catch (err) {
              const chunkHadBeforeMap = chunkState.hadBeforeMap;
              const skippedUids = new Set(
                chunkState.skippedResults.map((r) => r.uid)
              );
              if (chunkState.skippedResults.length > 0) {
                chunkResults.push(...chunkState.skippedResults);
                skippedCount += chunkState.skippedResults.length;
              }
              const attemptedChunk = validChunk.filter(
                (it) => !skippedUids.has(it.uid)
              );
              const attemptedUidSeq = attemptedChunk
                .map((it) => it.uid)
                .join(",");
              const msg = err instanceof Error ? err.message : String(err);
              errors.push(`Execution error in ${folder}: ${msg}`);

              if (attemptedChunk.length === 0) {
                ctx.repo.recordBatchItemResults(batchId, chunkResults);
                continue;
              }

              if (err instanceof PartialMoveError) {
                for (const it of attemptedChunk) {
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
                ctx.repo.recordBatchItemResults(batchId, chunkResults);
                continue;
              }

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
                  const recClient = await ctx.ensureConnected(
                    session,
                    freshAccount
                  );
                  const recLock = await recClient.getMailboxLock(folder);
                  try {
                    const recUv = requireLiveUidValidity(recClient);
                    if (recUv === liveUidValidity) {
                      const stillThere = await recClient.search(
                        { uid: attemptedUidSeq },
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
                        for (const it of attemptedChunk) {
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
                for (const it of attemptedChunk) {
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

              ctx.repo.recordBatchItemResults(batchId, chunkResults);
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

      ctx.repo.finalizeBatchExecution(batchId);
    });
  } catch (err) {
    // If pre-flight threw after claim, ensure claim isn't left stuck in 'executing'
    const cur = ctx.repo.getActionBatchDetail(batchId);
    if (cur && cur.status === "executing") {
      if (executedCount > 0 || failedCount > 0 || uncertainCount > 0) {
        ctx.repo.finalizeBatchExecution(batchId);
      } else {
        ctx.repo.releaseBatchClaim(batchId, "pending");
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
