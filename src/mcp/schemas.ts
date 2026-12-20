import { z } from "zod";
import { MAX_BATCH_STAGE_ITEMS } from "../shared/types.ts";

export const MCP_TOOL_NAMES = [
  "list_accounts",
  "list_folders",
  "imap_count_messages",
  "sync_headers_batch",
  "cluster_senders",
  "list_cached_messages",
  "inspect_thread_history",
  "evaluate_with_decisions",
  "fetch_ephemeral_snippets",
  "manage_sender_rule",
  "stage_action_batch",
  "stage_label_rename",
  "get_staged_batches",
  "purge_ephemeral_cache",
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

export const TriageStatusEnum = z.enum([
  "unprocessed",
  "clustered",
  "scored",
  "staged",
  "whitelisted",
  "kept",
  "executed",
]);

export const StageActionTypeEnum = z.enum([
  "trash",
  "archive",
  "label",
  "remove_label",
  "relabel",
  "label_and_archive",
]);

export const DecisionTierEnum = z.enum([
  "tier1_decisions",
  "tier2_agent",
  "rule",
  "unscored",
]);

export const BatchStatusFilterEnum = z.enum([
  "all",
  "pending",
  "executing",
  "executed",
  "undoing",
  "undone",
  "dismissed",
]);

export const SearchCriteriaSchema = z
  .object({
    from: z.string().optional(),
    to: z.string().optional(),
    subject: z.string().optional(),
    text: z.string().optional(),
    since: z.string().optional(),
    before: z.string().optional(),
    unseen: z.boolean().optional(),
    larger_bytes: z.number().int().positive().optional(),
    gmail_raw: z.string().optional(),
  })
  .optional();

/**
 * Single source of truth for all MCP tool input schemas.
 * Exported as plain Zod raw shapes so `@modelcontextprotocol/sdk`'s `McpServer.registerTool`
 * and `invokeMcpTool` in `src/mcp/tools.ts` share identical validation rules without drift.
 */
export const MCP_TOOL_INPUT_SHAPES = {
  list_accounts: {},

  list_folders: {
    account_id: z.string().min(1),
  },

  imap_count_messages: {
    account_id: z.string().min(1),
    folder: z.string().default("INBOX"),
    search_criteria: SearchCriteriaSchema,
  },

  sync_headers_batch: {
    account_id: z.string().min(1),
    folder: z.string().default("INBOX"),
    batch_size: z.number().int().min(1).max(1000).default(500),
    cursor_uid: z.number().int().nonnegative().nullable().optional(),
    search_criteria: SearchCriteriaSchema,
  },

  cluster_senders: {
    account_id: z.string().min(1),
    folder: z.string().default("INBOX"),
    min_count: z.number().int().min(1).default(1),
    status_filter: TriageStatusEnum.optional(),
    limit: z.number().int().min(1).max(500).default(100),
  },

  list_cached_messages: {
    account_id: z.string().min(1),
    folder: z.string().default("INBOX"),
    sender: z.string().optional(),
    sender_domain: z.string().optional(),
    subject_contains: z.string().optional(),
    status_filter: TriageStatusEnum.optional(),
    has_attachments: z.boolean().optional(),
    limit: z.number().int().min(1).max(500).default(200),
    offset: z.number().int().min(0).default(0),
  },

  inspect_thread_history: {
    account_id: z.string().min(1),
    thread_key: z.string().min(1),
  },

  evaluate_with_decisions: {
    account_id: z.string().min(1),
    folder: z.string().default("INBOX"),
    uids: z.array(z.number().int().positive()).min(1).max(500),
    include_body: z.boolean().default(true),
    max_chars: z.number().int().min(100).max(2000).default(1500),
    ttl_minutes: z.number().int().min(1).max(2880).default(1440),
    details: z
      .enum(["non_high_certainty", "all"])
      .default("non_high_certainty"),
    allow_expired_auth_cleanup: z.boolean().default(false),
    rubric: z.object({
      name: z.string().min(1),
      goal: z.string().min(1),
      intended_action: StageActionTypeEnum.optional(),
      high_certainty_threshold: z.number().min(0.7).max(1).optional(),
      low_certainty_threshold: z.number().min(0).max(0.95).optional(),
      questions: z
        .array(
          z.object({
            id: z.string().min(1),
            type: z.enum(["noul", "score", "choice"]),
            instructions: z.string().min(1),
            criteria: z
              .union([z.array(z.string()), z.record(z.string(), z.string())])
              .optional(),
            act_on: z.array(z.string().min(1)).optional(),
          })
        )
        .min(1),
    }),
  },

  fetch_ephemeral_snippets: {
    account_id: z.string().min(1),
    folder: z.string().default("INBOX"),
    uids: z.array(z.number().int().positive()).min(1).max(100),
    max_chars: z.number().int().min(100).max(2000).default(1500),
    ttl_minutes: z.number().int().min(1).max(2880).default(1440),
    warm_ui_only: z.boolean().default(false),
  },

  manage_sender_rule: {
    action: z.enum(["add", "remove", "list"]),
    account_id: z.string().nullable().optional(),
    rule_id: z.number().int().positive().optional(),
    pattern: z.string().optional(),
    rule_type: z
      .enum(["whitelist", "auto_stage_marketing", "note"])
      .default("whitelist"),
    note: z.string().optional(),
  },

  stage_action_batch: {
    account_id: z.string().min(1),
    title: z.string().min(1),
    action_type: StageActionTypeEnum.default("trash"),
    source_label: z.string().nullable().optional(),
    target_label: z.string().nullable().optional(),
    summary_reason: z.string().min(1),
    folder: z.string().default("INBOX"),
    default_reason: z.string().min(1).optional(),
    default_confidence: z.number().min(0).max(1).optional(),
    default_tier: DecisionTierEnum.optional(),
    allow_expired_auth_cleanup: z.boolean().default(false),
    items: z
      .array(
        z.object({
          uid: z.number().int().positive(),
          folder: z.string().optional(),
          confidence: z.number().min(0).max(1).nullable().optional(),
          tier: DecisionTierEnum.optional(),
          category: z.string().optional(),
          reason: z.string().min(1),
        })
      )
      .min(1)
      .max(MAX_BATCH_STAGE_ITEMS)
      .optional(),
    uids: z
      .array(z.number().int().positive())
      .min(1)
      .max(MAX_BATCH_STAGE_ITEMS)
      .optional(),
    query: z
      .object({
        sender: z.string().min(1).optional(),
        sender_domain: z.string().min(1).optional(),
        subject_contains: z.string().min(1).optional(),
        decision_bucket: z.enum(["high_certainty"]).optional(),
        exclude_uids: z.array(z.number().int().positive()).max(500).optional(),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_BATCH_STAGE_ITEMS)
          .default(MAX_BATCH_STAGE_ITEMS),
      })
      .optional(),
  },

  stage_label_rename: {
    account_id: z.string().min(1),
    source_label: z.string().min(1),
    target_label: z.string().min(1),
    title: z.string().min(1).optional(),
    summary_reason: z.string().min(1).optional(),
  },

  get_staged_batches: {
    account_id: z.string().optional(),
    status: BatchStatusFilterEnum.optional(),
  },

  purge_ephemeral_cache: {
    account_id: z.string().nullable().optional(),
    mode: z.enum(["expired", "all_bodies"]).default("expired"),
  },
} as const satisfies Record<McpToolName, z.ZodRawShape>;

export const MCP_TOOL_SCHEMAS = {
  list_accounts: z.object(MCP_TOOL_INPUT_SHAPES.list_accounts),
  list_folders: z.object(MCP_TOOL_INPUT_SHAPES.list_folders),
  imap_count_messages: z.object(MCP_TOOL_INPUT_SHAPES.imap_count_messages),
  sync_headers_batch: z.object(MCP_TOOL_INPUT_SHAPES.sync_headers_batch),
  cluster_senders: z.object(MCP_TOOL_INPUT_SHAPES.cluster_senders),
  list_cached_messages: z.object(MCP_TOOL_INPUT_SHAPES.list_cached_messages),
  inspect_thread_history: z.object(MCP_TOOL_INPUT_SHAPES.inspect_thread_history),
  evaluate_with_decisions: z.object(MCP_TOOL_INPUT_SHAPES.evaluate_with_decisions),
  fetch_ephemeral_snippets: z.object(MCP_TOOL_INPUT_SHAPES.fetch_ephemeral_snippets),
  manage_sender_rule: z.object(MCP_TOOL_INPUT_SHAPES.manage_sender_rule),
  stage_action_batch: z.object(MCP_TOOL_INPUT_SHAPES.stage_action_batch),
  stage_label_rename: z.object(MCP_TOOL_INPUT_SHAPES.stage_label_rename),
  get_staged_batches: z.object(MCP_TOOL_INPUT_SHAPES.get_staged_batches),
  purge_ephemeral_cache: z.object(MCP_TOOL_INPUT_SHAPES.purge_ephemeral_cache),
} as const;
