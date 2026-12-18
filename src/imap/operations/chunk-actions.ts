import type { ImapFlow } from "imapflow";
import type {
  AccountRecord,
  ActionBatchDetail,
  ActionBatchItemView,
  BatchItemExecutionState,
} from "../../shared/types.ts";
import type { AccountSession } from "../helpers.ts";
import {
  fetchLiveLabelPresence,
  safeArchive,
  safeCopy,
  safeGmailLabels,
  safeMove,
} from "../primitives.ts";

export interface ChunkResultRow {
  folder: string;
  uid: number;
  state: BatchItemExecutionState;
  result_uid?: number | null;
  result_uidvalidity?: number | null;
  dest_folder?: string | null;
  had_target_label_before?: boolean;
  last_error?: string | null;
}

export interface ChunkActionInput {
  batch: ActionBatchDetail;
  account: AccountRecord;
  client: ImapFlow;
  session: AccountSession;
  folder: string;
  liveUidValidity: number;
  validChunk: ActionBatchItemView[];
  uids: number[];
  uidSeq: string;
  moveRetryDelaysMs: number[];
  /** Mutable holder so error recovery still knows pre-mutation label membership and already-skipped UIDs if a step throws. */
  state: {
    hadBeforeMap: Map<number, boolean> | null;
    skippedResults: ChunkResultRow[];
  };
}

export interface ChunkActionOutput {
  results: ChunkResultRow[];
  executed: number;
  skipped: number;
  failed: number;
  uncertain: number;
}

/**
 * Executes a single validated folder chunk for any message-level batch action
 * (`trash`, `archive`, `label`, `remove_label`, `relabel`, `label_and_archive`).
 */
export async function runChunkAction(
  input: ChunkActionInput
): Promise<ChunkActionOutput> {
  const {
    batch,
    account,
    client,
    session,
    folder,
    liveUidValidity,
    validChunk,
    uids,
    uidSeq,
    moveRetryDelaysMs,
    state,
  } = input;

  const results: ChunkResultRow[] = [];
  let executed = 0;
  let skipped = 0;
  let failed = 0;
  let uncertain = 0;

  const pushMappedMoveResult = (
    it: ActionBatchItemView,
    moveRes: { uidMap?: Map<number, number>; uidValidity: number | null },
    dest: string,
    hadBefore?: boolean
  ) => {
    // R2-11c: If server returned a non-empty COPYUID/MOVE map that omits this UID, it failed cleanly.
    if (
      moveRes.uidMap &&
      moveRes.uidMap.size > 0 &&
      !moveRes.uidMap.has(it.uid)
    ) {
      failed++;
      results.push({
        folder,
        uid: it.uid,
        state: "failed",
        last_error: `Server COPYUID/MOVE mapping omitted UID ${it.uid} (message may already be absent).`,
      });
      return;
    }
    // Missing or empty COPYUID mapping on Gmail/UIDPLUS (or an explicitly empty uidMap):
    // never falsely report executed when destination delivery was not positively confirmed!
    if (
      (!moveRes.uidMap || moveRes.uidMap.size === 0) &&
      (session.isGmail ||
        session.capabilities.has("UIDPLUS") ||
        moveRes.uidMap !== undefined)
    ) {
      uncertain++;
      results.push({
        folder,
        uid: it.uid,
        state: "uncertain",
        result_uid: null,
        result_uidvalidity: moveRes.uidValidity,
        dest_folder: dest,
        ...(hadBefore !== undefined ? { had_target_label_before: hadBefore } : {}),
        last_error: `Server returned no COPYUID confirmation for UID ${it.uid} in "${dest}"; state uncertain.`,
      });
      return;
    }
    results.push({
      folder,
      uid: it.uid,
      state: "executed",
      result_uid: moveRes.uidMap?.get(it.uid) ?? null,
      result_uidvalidity: moveRes.uidValidity,
      dest_folder: dest,
      ...(hadBefore !== undefined ? { had_target_label_before: hadBefore } : {}),
    });
    executed++;
  };

  const rollbackAddedGmailLabel = async (
    toAdd: number[],
    target: string,
    step2Err: unknown
  ): Promise<never> => {
    if (toAdd.length > 0) {
      try {
        await safeGmailLabels(
          client,
          session,
          toAdd.join(","),
          [target],
          "remove"
        );
      } catch {
        const s2msg =
          step2Err instanceof Error ? step2Err.message : String(step2Err);
        throw new Error(
          `Connection/partial failure after adding Gmail label "${target}" (${s2msg}); state uncertain.`
        );
      }
    }
    throw step2Err;
  };

  const recordSkipped = (row: ChunkResultRow) => {
    skipped++;
    results.push(row);
    state.skippedResults.push(row);
  };

  const partitionPresent = (
    items: ActionBatchItemView[],
    presenceMap: Map<number, boolean>
  ): ActionBatchItemView[] => {
    const present: ActionBatchItemView[] = [];
    for (const it of items) {
      if (!presenceMap.has(it.uid)) {
        recordSkipped({
          folder,
          uid: it.uid,
          state: "skipped",
          last_error: `Message UID ${it.uid} is no longer in "${folder}"; skipped to preserve existing labels.`,
        });
      } else {
        present.push(it);
      }
    }
    return present;
  };

  if (batch.action_type === "trash") {
    const trashFolder = account.trash_folder!;
    const moveRes = await safeMove(
      client,
      session,
      uidSeq,
      trashFolder,
      moveRetryDelaysMs
    );
    for (const it of validChunk) {
      pushMappedMoveResult(it, moveRes, trashFolder);
    }
  } else if (batch.action_type === "archive") {
    const archiveFolder = account.archive_folder!;
    if (folder.toLowerCase() === archiveFolder.toLowerCase()) {
      for (const it of validChunk) {
        results.push({
          folder,
          uid: it.uid,
          state: "skipped",
          last_error: `Message is already in "${archiveFolder}".`,
        });
        skipped++;
      }
    } else {
      const archRes = await safeArchive(
        client,
        session,
        uids,
        archiveFolder,
        moveRetryDelaysMs
      );
      for (const it of validChunk) {
        if (archRes.stuckUids.has(it.uid)) {
          failed++;
          results.push({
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
      const hadBeforeMap = await fetchLiveLabelPresence(client, uidSeq, target);
      state.hadBeforeMap = hadBeforeMap;
      const presentItems = partitionPresent(validChunk, hadBeforeMap);
      const toAdd = presentItems
        .filter((it) => !hadBeforeMap.get(it.uid))
        .map((it) => it.uid);
      if (toAdd.length > 0) {
        await safeGmailLabels(
          client,
          session,
          toAdd.join(","),
          [target],
          "add"
        );
      }
      for (const it of presentItems) {
        results.push({
          folder,
          uid: it.uid,
          state: "executed",
          result_uid: it.uid,
          result_uidvalidity: liveUidValidity,
          dest_folder: folder,
          had_target_label_before: Boolean(hadBeforeMap.get(it.uid)),
        });
        executed++;
      }
    } else {
      if (!session.capabilities.has("UIDPLUS")) {
        throw new Error(
          "Generic IMAP label requires UIDPLUS for safe COPYUID Undo."
        );
      }
      const copyRes = await safeCopy(client, uidSeq, target);
      for (const it of validChunk) {
        pushMappedMoveResult(it, copyRes, target, false);
      }
    }
  } else if (batch.action_type === "remove_label") {
    const target = (batch.target_label || "").trim();
    if (folder.toLowerCase() === target.toLowerCase()) {
      const allMail = account.archive_folder!;
      const archRes = await safeArchive(
        client,
        session,
        uids,
        allMail,
        moveRetryDelaysMs
      );
      for (const it of validChunk) {
        if (archRes.stuckUids.has(it.uid)) {
          failed++;
          results.push({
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
      const hadBeforeMap = await fetchLiveLabelPresence(client, uidSeq, target);
      state.hadBeforeMap = hadBeforeMap;
      const presentItems = partitionPresent(validChunk, hadBeforeMap);
      const toRemove = presentItems
        .filter((it) => Boolean(hadBeforeMap.get(it.uid)))
        .map((it) => it.uid);
      if (toRemove.length > 0) {
        await safeGmailLabels(
          client,
          session,
          toRemove.join(","),
          [target],
          "remove"
        );
      }
      for (const it of presentItems) {
        results.push({
          folder,
          uid: it.uid,
          state: "executed",
          result_uid: it.uid,
          result_uidvalidity: liveUidValidity,
          dest_folder: folder,
          had_target_label_before: Boolean(hadBeforeMap.get(it.uid)),
        });
        executed++;
      }
    }
  } else if (batch.action_type === "relabel") {
    const target = (batch.target_label || "").trim();
    const sourceLabel = (batch.source_label || folder).trim();
    if (session.isGmail) {
      const hadBeforeMap = await fetchLiveLabelPresence(client, uidSeq, target);
      state.hadBeforeMap = hadBeforeMap;
      const presentItems = partitionPresent(validChunk, hadBeforeMap);
      const removingFromOwnFolder =
        folder.toLowerCase() === sourceLabel.toLowerCase();

      if (presentItems.length === 0) {
        // All UIDs vanished from folder; already recorded as skipped.
      } else if (removingFromOwnFolder) {
        const presentUids = presentItems.map((it) => it.uid);
        const toAdd = presentItems
          .filter((it) => !hadBeforeMap.get(it.uid))
          .map((it) => it.uid);
        if (toAdd.length > 0) {
          await safeGmailLabels(
            client,
            session,
            toAdd.join(","),
            [target],
            "add"
          );
        }
        const allMail = account.archive_folder ?? "[Gmail]/All Mail";
        try {
          const archRes = await safeArchive(
            client,
            session,
            presentUids,
            allMail,
            moveRetryDelaysMs
          );
          for (const it of presentItems) {
            if (archRes.stuckUids.has(it.uid)) {
              failed++;
              results.push({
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
          await rollbackAddedGmailLabel(toAdd, target, step2Err);
        }
      } else {
        const hadSourceMap = await fetchLiveLabelPresence(
          client,
          presentItems.map((it) => it.uid).join(","),
          sourceLabel
        );
        const eligible = presentItems.filter((it) =>
          Boolean(hadSourceMap.get(it.uid))
        );
        const missingSource = presentItems.filter(
          (it) => !hadSourceMap.get(it.uid)
        );
        for (const it of missingSource) {
          recordSkipped({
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
            await safeGmailLabels(
              client,
              session,
              toAdd.join(","),
              [target],
              "add"
            );
          }
          try {
            await safeGmailLabels(
              client,
              session,
              eligible.map((it) => it.uid).join(","),
              [sourceLabel],
              "remove"
            );
          } catch (step2Err) {
            await rollbackAddedGmailLabel(toAdd, target, step2Err);
          }
          for (const it of eligible) {
            results.push({
              folder,
              uid: it.uid,
              state: "executed",
              result_uid: it.uid,
              result_uidvalidity: liveUidValidity,
              dest_folder: folder,
              had_target_label_before: Boolean(hadBeforeMap.get(it.uid)),
            });
            executed++;
          }
        }
      }
    } else {
      const moveRes = await safeMove(
        client,
        session,
        uidSeq,
        target,
        moveRetryDelaysMs
      );
      for (const it of validChunk) {
        pushMappedMoveResult(it, moveRes, target, false);
      }
    }
  } else if (batch.action_type === "label_and_archive") {
    const target = (batch.target_label || "Triaged").trim();
    if (session.isGmail) {
      const hadBeforeMap = await fetchLiveLabelPresence(client, uidSeq, target);
      state.hadBeforeMap = hadBeforeMap;
      const presentItems = partitionPresent(validChunk, hadBeforeMap);
      if (presentItems.length > 0) {
        const presentUids = presentItems.map((it) => it.uid);
        const toAdd = presentItems
          .filter((it) => !hadBeforeMap.get(it.uid))
          .map((it) => it.uid);
        if (toAdd.length > 0) {
          await safeGmailLabels(
            client,
            session,
            toAdd.join(","),
            [target],
            "add"
          );
        }
        const allMail = account.archive_folder ?? "[Gmail]/All Mail";
        try {
          const archRes = await safeArchive(
            client,
            session,
            presentUids,
            allMail,
            moveRetryDelaysMs
          );
          for (const it of presentItems) {
            if (archRes.stuckUids.has(it.uid)) {
              failed++;
              results.push({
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
        } catch (step2Err) {
          await rollbackAddedGmailLabel(toAdd, target, step2Err);
        }
      }
    } else {
      const moveRes = await safeMove(
        client,
        session,
        uidSeq,
        target,
        moveRetryDelaysMs
      );
      for (const it of validChunk) {
        pushMappedMoveResult(it, moveRes, target, false);
      }
    }
  }

  return { results, executed, skipped, failed, uncertain };
}
