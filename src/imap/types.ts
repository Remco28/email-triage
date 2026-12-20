import type {
  AccountRecord,
  ActionBatchDetail,
  EphemeralBodyRecord,
  FolderStateRecord,
  ProviderKind,
  SearchCriteria,
} from "../shared/types.ts";

export interface ImapFolderInfo {
  path: string;
  name: string;
  special_use: string | null;
  is_system: boolean;
  cached_total_messages: number | null;
  last_synced_at: string | null;
}

export interface ImapVerifyResult {
  ok: boolean;
  provider_kind: ProviderKind;
  trash_folder: string | null;
  sent_folder: string | null;
  archive_folder: string | null;
  capabilities: string[];
  folders: Array<{
    path: string;
    special_use: string | null;
    total_messages: number;
    unseen_messages: number;
    uidvalidity: number;
  }>;
}

export interface ImapCountResult {
  account_id: string;
  folder: string;
  count: number;
  estimated_header_bytes: number;
  uidvalidity: number;
  exceeds_preflight_gate: boolean;
  preflight_threshold: number;
  matching_uids_sample: number[];
}

export interface ImapHeaderSyncResult {
  account_id: string;
  folder: string;
  fetched_count: number;
  synced_uids: number[];
  next_cursor_uid: number | null;
  total_matching: number;
  uidvalidity: number;
  uidvalidity_changed: boolean;
  cursor_reset: boolean;
  pruned_count: number;
  bytes_downloaded: number;
  daily_bytes_used: number;
  daily_bytes_remaining: number;
  bandwidth_warning: boolean;
}

export interface ImapBatchExecutionResult {
  batch_id: string;
  executed_count: number;
  skipped_count: number;
  failed_count: number;
  uncertain_count: number;
  purged_body_rows: number;
  uidvalidity_mismatch: boolean;
  errors: string[];
}

export interface ImapBatchUndoResult {
  batch_id: string;
  restored_count: number;
  failed_count: number;
  remaining_executed_count: number;
  errors: string[];
}

export interface ImapReaderBodyResult {
  account_id: string;
  folder: string;
  uid: number;
  uidvalidity: number;
  plain_text: string;
  sanitized_html: string;
  external_image_count: number;
  trackers_blocked: number;
  inline_image_count: number;
  truncated: boolean;
  attachment_names: string[];
  bytes_downloaded: number;
  daily_bytes_remaining: number;
  paused_for_bandwidth: boolean;
  not_found_in_folder: boolean;
  uidvalidity_mismatch?: boolean;
}

export interface ImapEngineInterface {
  verifyAndDiscover(
    account: AccountRecord,
    secretOverride?: string
  ): Promise<ImapVerifyResult>;

  listFolders(accountId: string): Promise<{
    account_id: string;
    provider_kind: ProviderKind;
    folders: ImapFolderInfo[];
  }>;

  countMessages(
    accountId: string,
    folder: string,
    criteria?: SearchCriteria
  ): Promise<ImapCountResult>;

  syncHeadersBatch(
    accountId: string,
    folder: string,
    opts?: {
      batch_size?: number;
      cursor_uid?: number | null;
      criteria?: SearchCriteria;
    }
  ): Promise<ImapHeaderSyncResult>;

  fetchEphemeralSnippets(
    accountId: string,
    folder: string,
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
  }>;

  fetchReaderBody?(
    accountId: string,
    folder: string,
    uid: number,
    expectedUidValidity?: number
  ): Promise<ImapReaderBodyResult>;

  executeActionBatch(
    batchId: string | ActionBatchDetail,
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
  ): Promise<ImapBatchExecutionResult>;

  undoActionBatch(
    batchId: string | ActionBatchDetail
  ): Promise<ImapBatchUndoResult>;

  getActiveConnectionCount(accountId?: string): number;

  closeAccount(accountId: string): Promise<void>;

  closeAll(): Promise<void>;

  forceCloseAll?(): void;
}

export interface FolderStatsSummary {
  account_id: string;
  folders: FolderStateRecord[];
}
