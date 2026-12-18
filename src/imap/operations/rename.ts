import type { ImapFlow } from "imapflow";
import type { TriageRepository } from "../../db/repository.ts";
import { isDescendantLabel } from "../../shared/protection.ts";
import type {
  AccountRecord,
  ActionBatchDetail,
  SearchCriteria,
} from "../../shared/types.ts";
import type { AccountSession } from "../helpers.ts";
import {
  assertSafeLabelTarget,
  ensureNestedLabelHierarchy,
} from "../primitives.ts";
import type { ImapHeaderSyncResult } from "../types.ts";

export interface ImapOperationContext {
  repo: TriageRepository;
  requireAccount(accountId: string): AccountRecord;
  enqueue<T>(
    accountId: string,
    fn: (session: AccountSession) => Promise<T>,
    allowWhileClosing?: boolean
  ): Promise<T>;
  ensureConnected(
    session: AccountSession,
    account: AccountRecord
  ): Promise<ImapFlow>;
  syncHeadersOnClient(
    client: ImapFlow,
    session: AccountSession,
    account: AccountRecord,
    folder: string,
    opts?: {
      batch_size?: number;
      cursor_uid?: number | null;
      criteria?: SearchCriteria;
    }
  ): Promise<ImapHeaderSyncResult>;
  getChunkDelayMs(): number;
  getMoveRetryDelaysMs(): number[];
}

/**
 * Executes a whole-label rename / re-parent (e.g. "Nico" -> "Kids/Nico") via IMAP RENAME.
 */
export async function executeLabelRename(
  ctx: ImapOperationContext,
  session: AccountSession,
  account: AccountRecord,
  batch: ActionBatchDetail
): Promise<void> {
  const sourceLabel = (batch.source_label || "").trim();
  const targetLabel = (batch.target_label || "").trim();
  try {
    const client = await ctx.ensureConnected(session, account);
    await assertSafeLabelTarget(client, account, sourceLabel);
    await assertSafeLabelTarget(client, account, targetLabel);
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
    await ensureNestedLabelHierarchy(client, session, targetLabel, false);
    await client.mailboxRename(sourceBox.path, targetLabel);
    ctx.repo.renameCachedFolderState(account.id, sourceBox.path, targetLabel);
    ctx.repo.finalizeBatchExecution(batch.id);
  } catch (renameErr) {
    ctx.repo.releaseBatchClaim(batch.id, "pending");
    throw renameErr;
  }
}

/**
 * Undoes a whole-label rename via reverse IMAP RENAME (target -> source).
 * Finalizes explicitly so failed renames stay 'executed' and retryable.
 */
export async function undoLabelRename(
  ctx: ImapOperationContext,
  session: AccountSession,
  account: AccountRecord,
  batch: ActionBatchDetail
): Promise<{
  restoredCount: number;
  failedCount: number;
  error?: string;
  finalState: { fullyUndone: boolean; remainingExecuted: number };
}> {
  const sourceLabel = (batch.source_label || "").trim();
  const targetLabel = (batch.target_label || "").trim();
  try {
    const client = await ctx.ensureConnected(session, account);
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
    await ensureNestedLabelHierarchy(client, session, sourceLabel, false);
    await client.mailboxRename(targetBox.path, sourceLabel);
    ctx.repo.renameCachedFolderState(account.id, targetBox.path, sourceLabel);
    const finalState = ctx.repo.finalizeBatchUndo(batch.id);
    return {
      restoredCount: 1,
      failedCount: 0,
      finalState,
    };
  } catch (undoRenameErr) {
    const msg =
      undoRenameErr instanceof Error
        ? undoRenameErr.message
        : String(undoRenameErr);
    ctx.repo.releaseBatchClaim(batch.id, "executed");
    return {
      restoredCount: 0,
      failedCount: 1,
      error: msg,
      finalState: { fullyUndone: false, remainingExecuted: 1 },
    };
  }
}
