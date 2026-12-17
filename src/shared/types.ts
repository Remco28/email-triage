export type AuthType = "app_password" | "xoauth2";
export type ProviderKind = "gmail" | "outlook" | "generic";
export type DeleteMode = "trash" | "expunge";
export type TriageStatus =
  | "unprocessed"
  | "clustered"
  | "scored"
  | "staged"
  | "whitelisted"
  | "executed";
export type DecisionTier = "tier1_decisions" | "tier2_agent" | "rule";
export type SenderRuleType = "whitelist" | "auto_stage_marketing" | "note";
export type ActionType = "trash" | "archive" | "label" | "label_and_archive";
export type BatchStatus = "pending" | "executed" | "undone" | "dismissed";

export interface AccountRecord {
  id: string;
  label: string;
  imap_host: string;
  imap_port: number;
  use_tls: boolean;
  username: string;
  auth_type: AuthType;
  secret_ref: string;
  provider_kind: ProviderKind;
  trash_folder: string | null;
  sent_folder: string | null;
  archive_folder: string | null;
  delete_mode: DeleteMode;
  last_connected_at: string | null;
  created_at: string;
}

export interface FolderStateRecord {
  account_id: string;
  folder: string;
  uidvalidity: number;
  uidnext: number | null;
  total_messages: number;
  unseen_messages: number;
  last_uid_synced: number;
  updated_at: string;
}

export interface MessageRecord {
  account_id: string;
  folder: string;
  uid: number;
  uidvalidity: number;
  gm_thrid: string | null;
  gm_msgid: string | null;
  gm_labels: string[];
  thread_key: string;
  message_id: string | null;
  in_reply_to: string | null;
  references: string[];
  is_from_self: boolean;
  sender_address: string;
  sender_domain: string;
  to_addresses: string[];
  cc_addresses: string[];
  subject: string;
  sent_at: string;
  size_bytes: number;
  flags: string[];
  has_list_unsubscribe: boolean;
  triage_status: TriageStatus;
  decision_score: number | null;
  decision_tier: DecisionTier | null;
  decision_reason: string | null;
  staged_at: string | null;
  updated_at: string;
}

export interface EphemeralBodyRecord {
  account_id: string;
  folder: string;
  uid: number;
  plain_snippet: string;
  sanitized_html: string;
  blocked_image_count: number;
  fetched_at: string;
  expires_at: string;
}

export interface SenderRuleRecord {
  id: number;
  account_id: string | null;
  pattern: string;
  rule_type: SenderRuleType;
  note: string;
  created_by: "user" | "agent";
  created_at: string;
}

export interface ActionBatchRecord {
  id: string;
  account_id: string;
  title: string;
  action_type: ActionType;
  target_label: string | null;
  summary_reason: string;
  status: BatchStatus;
  created_by: "user" | "agent";
  created_at: string;
  executed_at: string | null;
  undone_at: string | null;
}

export interface ActionBatchItemRecord {
  batch_id: string;
  account_id: string;
  folder: string;
  uid: number;
  uidvalidity: number;
  confidence: number;
  tier: DecisionTier;
  category: string;
  reason: string;
  excluded: boolean;
  execution_state: "pending" | "executed" | "undone" | "skipped" | "failed";
  result_uid: number | null;
  original_folder: string;
  message_id: string | null;
}

export interface ActionBatchItemView extends ActionBatchItemRecord {
  subject: string;
  sender_address: string;
  sender_domain: string;
  sent_at: string;
  size_bytes: number;
  thread_key: string;
  has_user_reply: boolean;
  thread_message_count: number;
  has_cached_body: boolean;
  plain_snippet?: string;
  sanitized_html?: string;
  blocked_image_count?: number;
}

export interface ActionBatchDetail extends ActionBatchRecord {
  total_count: number;
  active_count: number;
  excluded_count: number;
  high_certainty_count: number;
  escalated_count: number;
  replied_thread_count: number;
  primary_sender: string;
  uidvalidity_verified: boolean;
  items: ActionBatchItemView[];
}

export interface SyncMetricsRecord {
  account_id: string;
  window_date: string;
  bytes_downloaded: number;
  headers_fetched: number;
  bodies_fetched: number;
  decisions_calls: number;
  decisions_input_tokens: number;
  decisions_cost_usd: number;
}

export interface McpActivityRecord {
  id: number;
  client_name: string;
  tool_name: string;
  account_id: string | null;
  summary: string;
  created_at: string;
}

export interface SearchCriteria {
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  since?: string;
  before?: string;
  unseen?: boolean;
  larger_bytes?: number;
  gmail_raw?: string;
}

export interface SenderCluster {
  sender_address: string;
  sender_domain: string;
  count: number;
  total_bytes: number;
  sample_subjects: string[];
  has_unsubscribe: boolean;
  replied_thread_count: number;
  whitelisted: boolean;
}

export interface ThreadHistory {
  thread_key: string;
  message_count: number;
  has_user_reply: boolean;
  has_multi_human_exchange: boolean;
  participants: string[];
  chain: Array<{
    uid: number;
    folder: string;
    sent_at: string;
    from: string;
    to: string[];
    subject: string;
    is_from_self: boolean;
    triage_status: TriageStatus;
  }>;
}

export interface DecisionQuestion {
  id: string;
  type: "noul" | "score" | "choice";
  instructions: string;
  criteria?: string[] | Record<string, string>;
}

export interface DecisionRubric {
  name: string;
  goal: string;
  questions: DecisionQuestion[];
  high_certainty_threshold?: number;
  low_certainty_threshold?: number;
}

export interface DecisionItemResult {
  uid: number;
  folder: string;
  thread_key: string;
  has_user_reply: boolean;
  answers: Record<
    string,
    {
      label: string;
      confidence: number;
      probabilities?: Record<string, number>;
    }
  >;
  overall_confidence: number;
  bucket: "high_certainty" | "escalate_tier2" | "protect";
  protection_reasons: string[];
}

export const BANDWIDTH_WARN_BYTES = 500 * 1024 * 1024; // 500 MB
export const BANDWIDTH_HARD_PAUSE_BYTES = 1500 * 1024 * 1024; // 1,500 MB
export const BANDWIDTH_GMAIL_LIMIT_BYTES = 2500 * 1024 * 1024; // 2,500 MB
export const DEFAULT_PREFLIGHT_COUNT_GATE = 2000;
export const DEFAULT_SNIPPET_TTL_MINUTES = 24 * 60;
export const MAX_SNIPPET_CHARS = 2000;
