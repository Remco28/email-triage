import { z } from "zod";
import type { TriageRepository } from "../db/repository.ts";
import type { DecisionsRunner } from "../decisions/client.ts";
import type { ImapEngineInterface } from "../imap/types.ts";
import {
  MAX_BATCH_STAGE_ITEMS,
  type ActionType,
  type DecisionRubric,
  type DecisionTier,
  type SearchCriteria,
  type SenderRuleType,
  type TriageStatus,
} from "../shared/types.ts";

export interface McpServiceDeps {
  repo: TriageRepository;
  imap: ImapEngineInterface;
  decisions: DecisionsRunner;
  onEvent?: (event: string, payload: unknown) => void;
}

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

/**
 * Executes a named MCP tool directly against the daemon services.
 * IMPORTANT: Direct deletion / IMAP mutation is intentionally NOT part of the MCP surface.
 * Only the human-unlocked local Review UI can execute or undo staged batches.
 */
export async function invokeMcpTool(
  deps: McpServiceDeps,
  toolName: string,
  rawArgs: Record<string, unknown>,
  clientName = "mcp-client"
): Promise<unknown> {
  const accountIdArg =
    typeof rawArgs["account_id"] === "string" ? rawArgs["account_id"] : null;

  switch (toolName) {
    case "list_accounts": {
      const accounts = deps.repo.listAccounts().map((a) => ({
        id: a.id,
        label: a.label,
        username: a.username,
        imap_host: a.imap_host,
        provider_kind: a.provider_kind,
        trash_folder: a.trash_folder,
        sent_folder: a.sent_folder,
        archive_folder: a.archive_folder,
        last_connected_at: a.last_connected_at,
        sent_sync_verified: deps.repo.getSentSyncStatus(a.id).verified,
        folders: deps.repo.listFolderStates(a.id),
        today_metrics: deps.repo.getTodayMetrics(a.id),
      }));
      deps.repo.logMcpActivity({
        client_name: clientName,
        tool_name: toolName,
        summary: `Listed ${accounts.length} account(s)`,
      });
      deps.onEvent?.("mcp_activity", { toolName, clientName });
      return { accounts };
    }

    case "list_folders": {
      const schema = z.object({
        account_id: z.string().min(1),
      });
      const args = schema.parse(rawArgs);
      const res = await deps.imap.listFolders(args.account_id);
      deps.repo.logMcpActivity({
        client_name: clientName,
        tool_name: toolName,
        account_id: args.account_id,
        summary: `Listed ${res.folders.length} IMAP folder(s)/label(s)`,
      });
      deps.onEvent?.("mcp_activity", { toolName, clientName });
      return res;
    }

    case "imap_count_messages": {
      const schema = z.object({
        account_id: z.string().min(1),
        folder: z.string().default("INBOX"),
        search_criteria: SearchCriteriaSchema,
      });
      const args = schema.parse(rawArgs);
      const res = await deps.imap.countMessages(
        args.account_id,
        args.folder,
        args.search_criteria as SearchCriteria | undefined
      );
      deps.repo.logMcpActivity({
        client_name: clientName,
        tool_name: toolName,
        account_id: args.account_id,
        summary: `Counted ${res.count} messages in ${args.folder}`,
      });
      deps.onEvent?.("mcp_activity", { toolName, clientName });
      return res;
    }

    case "sync_headers_batch": {
      const schema = z.object({
        account_id: z.string().min(1),
        folder: z.string().default("INBOX"),
        batch_size: z.number().int().min(1).max(1000).default(500),
        cursor_uid: z.number().int().nonnegative().nullable().optional(),
        search_criteria: SearchCriteriaSchema,
      });
      const args = schema.parse(rawArgs);
      const res = await deps.imap.syncHeadersBatch(args.account_id, args.folder, {
        batch_size: args.batch_size,
        cursor_uid: args.cursor_uid ?? null,
        criteria: args.search_criteria as SearchCriteria | undefined,
      });
      deps.repo.logMcpActivity({
        client_name: clientName,
        tool_name: toolName,
        account_id: args.account_id,
        summary: `Synced ${res.fetched_count} headers from ${args.folder} (${res.bytes_downloaded} B)`,
      });
      deps.onEvent?.("metrics_updated", { account_id: args.account_id });
      return res;
    }

    case "cluster_senders": {
      const schema = z.object({
        account_id: z.string().min(1),
        folder: z.string().default("INBOX"),
        min_count: z.number().int().min(1).default(1),
        status_filter: z
          .enum([
            "unprocessed",
            "clustered",
            "scored",
            "staged",
            "whitelisted",
            "kept",
            "executed",
          ])
          .optional(),
        limit: z.number().int().min(1).max(500).default(100),
      });
      const args = schema.parse(rawArgs);
      const clusters = deps.repo.clusterSenders(args.account_id, {
        folder: args.folder,
        min_count: args.min_count,
        status_filter: args.status_filter as TriageStatus | undefined,
        limit: args.limit,
      });
      deps.repo.logMcpActivity({
        client_name: clientName,
        tool_name: toolName,
        account_id: args.account_id,
        summary: `Clustered ${clusters.length} senders in ${args.folder}`,
      });
      deps.onEvent?.("mcp_activity", { toolName, clientName });
      return { clusters };
    }

    case "list_cached_messages": {
      const schema = z.object({
        account_id: z.string().min(1),
        folder: z.string().default("INBOX"),
        sender: z.string().optional(),
        sender_domain: z.string().optional(),
        subject_contains: z.string().optional(),
        status_filter: z
          .enum([
            "unprocessed",
            "clustered",
            "scored",
            "staged",
            "whitelisted",
            "kept",
            "executed",
          ])
          .optional(),
        limit: z.number().int().min(1).max(500).default(200),
        offset: z.number().int().min(0).default(0),
      });
      const args = schema.parse(rawArgs);
      const filterOpts = {
        folder: args.folder,
        sender: args.sender,
        sender_domain: args.sender_domain,
        subject_contains: args.subject_contains,
        status: args.status_filter as TriageStatus | undefined,
      };
      const totalCount = deps.repo.countCachedMessages(
        args.account_id,
        filterOpts
      );
      const msgs = deps.repo.listMessages(args.account_id, {
        ...filterOpts,
        limit: args.limit,
        offset: args.offset,
      });
      deps.repo.logMcpActivity({
        client_name: clientName,
        tool_name: toolName,
        account_id: args.account_id,
        summary: `Listed ${msgs.length}/${totalCount} cached headers in ${args.folder}`,
      });
      deps.onEvent?.("mcp_activity", { toolName, clientName });
      return {
        total_count: totalCount,
        returned_count: msgs.length,
        offset: args.offset,
        messages: msgs.map((m) => ({
          uid: m.uid,
          folder: m.folder,
          sender_address: m.sender_address,
          sender_domain: m.sender_domain,
          subject: m.subject,
          sent_at: m.sent_at,
          thread_key: m.thread_key,
          triage_status: m.triage_status,
          decision_bucket: m.decision_bucket,
          decision_score: m.decision_score,
          decision_action_type: m.decision_action_type ?? null,
          has_list_unsubscribe: m.has_list_unsubscribe,
        })),
      };
    }

    case "inspect_thread_history": {
      const schema = z.object({
        account_id: z.string().min(1),
        thread_key: z.string().min(1),
      });
      const args = schema.parse(rawArgs);
      const history = deps.repo.inspectThreadHistory(
        args.account_id,
        args.thread_key
      );
      deps.repo.logMcpActivity({
        client_name: clientName,
        tool_name: toolName,
        account_id: args.account_id,
        summary: `Inspected thread ${args.thread_key} (${history.message_count} msgs, user_reply=${history.has_user_reply})`,
      });
      deps.onEvent?.("mcp_activity", { toolName, clientName });
      return history;
    }

    case "evaluate_with_decisions": {
      const schema = z.object({
        account_id: z.string().min(1),
        folder: z.string().default("INBOX"),
        uids: z.array(z.number().int().positive()).min(1).max(500),
        include_body: z.boolean().default(true),
        max_chars: z.number().int().min(100).max(2000).default(1500),
        ttl_minutes: z.number().int().min(1).max(2880).default(1440),
        rubric: z.object({
          name: z.string().min(1),
          goal: z.string().min(1),
          intended_action: z
            .enum(["trash", "archive", "label", "remove_label", "relabel", "label_and_archive"])
            .optional(),
          high_certainty_threshold: z.number().min(0.7).max(1).optional(),
          low_certainty_threshold: z.number().min(0).max(0.95).optional(),
          questions: z
            .array(
              z.object({
                id: z.string().min(1),
                type: z.enum(["noul", "score", "choice"]),
                instructions: z.string().min(1),
                criteria: z
                  .union([
                    z.array(z.string()),
                    z.record(z.string(), z.string()),
                  ])
                  .optional(),
                act_on: z.array(z.string().min(1)).optional(),
              })
            )
            .min(1),
        }),
      });
      const args = schema.parse(rawArgs);

      let fetchStats = {
        bytes_downloaded: 0,
        paused_for_bandwidth: false,
      };
      if (args.include_body) {
        const fetched = await deps.imap.fetchEphemeralSnippets(
          args.account_id,
          args.folder,
          args.uids,
          {
            max_chars: args.max_chars,
            ttl_minutes: args.ttl_minutes,
          }
        );
        fetchStats = {
          bytes_downloaded: fetched.bytes_downloaded,
          paused_for_bandwidth: fetched.paused_for_bandwidth,
        };
      }

      const report = await deps.decisions.evaluateBatch({
        account_id: args.account_id,
        folder: args.folder,
        uids: args.uids,
        rubric: args.rubric as DecisionRubric,
        include_body: args.include_body,
      });

      deps.repo.logMcpActivity({
        client_name: clientName,
        tool_name: toolName,
        account_id: args.account_id,
        summary: `Evaluated ${report.evaluated_count} msgs (${report.high_certainty_uids.length} high, ${report.escalate_tier2_uids.length} tier2, ${report.protected_uids.length} protected)`,
      });
      deps.onEvent?.("metrics_updated", { account_id: args.account_id });
      return {
        ...report,
        body_fetch: fetchStats,
      };
    }

    case "fetch_ephemeral_snippets": {
      const schema = z.object({
        account_id: z.string().min(1),
        folder: z.string().default("INBOX"),
        uids: z.array(z.number().int().positive()).min(1).max(100),
        max_chars: z.number().int().min(100).max(2000).default(1500),
        ttl_minutes: z.number().int().min(1).max(2880).default(1440),
        warm_ui_only: z.boolean().default(false),
      });
      const args = schema.parse(rawArgs);
      const res = await deps.imap.fetchEphemeralSnippets(
        args.account_id,
        args.folder,
        args.uids,
        {
          max_chars: args.max_chars,
          ttl_minutes: args.ttl_minutes,
        }
      );
      deps.repo.logMcpActivity({
        client_name: clientName,
        tool_name: toolName,
        account_id: args.account_id,
        summary: args.warm_ui_only
          ? `Warmed ${res.snippets.length} UI preview(s) from ${args.folder}`
          : `Fetched ${res.snippets.length} Tier-2 snippet(s) from ${args.folder}`,
      });
      deps.onEvent?.("metrics_updated", { account_id: args.account_id });
      if (args.warm_ui_only) {
        return {
          cached_count: res.snippets.length,
          cached_uids: res.snippets.map((s) => s.uid),
          bytes_downloaded: res.bytes_downloaded,
          daily_bytes_remaining: res.daily_bytes_remaining,
          paused_for_bandwidth: res.paused_for_bandwidth,
        };
      }
      return {
        snippets: res.snippets.map((s) => ({
          uid: s.uid,
          folder: s.folder,
          plain_snippet: s.plain_snippet,
          blocked_image_count: s.blocked_image_count,
          expires_at: s.expires_at,
        })),
        bytes_downloaded: res.bytes_downloaded,
        daily_bytes_remaining: res.daily_bytes_remaining,
        paused_for_bandwidth: res.paused_for_bandwidth,
      };
    }

    case "manage_sender_rule": {
      const schema = z.object({
        action: z.enum(["add", "remove", "list"]),
        account_id: z.string().nullable().optional(),
        rule_id: z.number().int().positive().optional(),
        pattern: z.string().optional(),
        rule_type: z
          .enum(["whitelist", "auto_stage_marketing", "note"])
          .default("whitelist"),
        note: z.string().optional(),
      });
      const args = schema.parse(rawArgs);
      if (args.action === "list") {
        const rules = deps.repo.listSenderRules(args.account_id);
        deps.repo.logMcpActivity({
          client_name: clientName,
          tool_name: toolName,
          account_id: args.account_id ?? null,
          summary: `Listed ${rules.length} sender rule(s)`,
        });
        return { rules };
      }
      if (args.action === "remove") {
        if (!args.rule_id) {
          throw new Error("rule_id is required when action is 'remove'.");
        }
        try {
          const removed = deps.repo.removeSenderRule(args.rule_id, {
            actor: "agent",
          });
          deps.repo.logMcpActivity({
            client_name: clientName,
            tool_name: toolName,
            account_id: args.account_id ?? null,
            summary: removed
              ? `Removed agent-created rule #${args.rule_id}`
              : `Attempted remove of missing rule #${args.rule_id}`,
          });
          deps.onEvent?.("rules_updated", {});
          return {
            rule_id: args.rule_id,
            status: removed ? "removed" : "not_found",
          };
        } catch (err) {
          deps.repo.logMcpActivity({
            client_name: clientName,
            tool_name: toolName,
            account_id: args.account_id ?? null,
            summary: `Blocked attempt to remove user-created rule #${args.rule_id}`,
          });
          throw err;
        }
      }
      if (!args.pattern) {
        throw new Error("pattern is required when action is 'add'.");
      }
      const created = deps.repo.addSenderRule({
        account_id: args.account_id ?? null,
        pattern: args.pattern,
        rule_type: args.rule_type as SenderRuleType,
        note: args.note ?? "",
        created_by: "agent",
      });
      deps.repo.logMcpActivity({
        client_name: clientName,
        tool_name: toolName,
        account_id: args.account_id ?? null,
        summary: `Added ${args.rule_type} rule for ${args.pattern}`,
      });
      deps.onEvent?.("rules_updated", { rule: created });
      return { rule_id: created.id, status: "active", rule: created };
    }

    case "stage_action_batch": {
      const schema = z.object({
        account_id: z.string().min(1),
        title: z.string().min(1),
        action_type: z
          .enum(["trash", "archive", "label", "remove_label", "relabel", "label_and_archive"])
          .default("trash"),
        source_label: z.string().nullable().optional(),
        target_label: z.string().nullable().optional(),
        summary_reason: z.string().min(1),
        folder: z.string().default("INBOX"),
        default_reason: z.string().min(1).optional(),
        default_confidence: z.number().min(0).max(1).optional(),
        default_tier: z
          .enum(["tier1_decisions", "tier2_agent", "rule", "unscored"])
          .optional(),
        items: z
          .array(
            z.object({
              uid: z.number().int().positive(),
              folder: z.string().optional(),
              confidence: z.number().min(0).max(1).nullable().optional(),
              tier: z
                .enum(["tier1_decisions", "tier2_agent", "rule", "unscored"])
                .optional(),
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
            limit: z.number().int().min(1).max(MAX_BATCH_STAGE_ITEMS).default(MAX_BATCH_STAGE_ITEMS),
          })
          .optional(),
      });
      const args = schema.parse(rawArgs);
      const fallbackReason = args.default_reason ?? args.summary_reason;

      let resolvedItems: Array<{
        uid: number;
        folder?: string;
        confidence?: number | null;
        tier?: DecisionTier;
        category?: string;
        reason: string;
      }>;
      let remainingEligible: number | undefined;

      if (args.items && args.items.length > 0) {
        resolvedItems = args.items.map((it) => ({
          ...it,
          tier: it.tier as DecisionTier | undefined,
        }));
      } else if (args.uids && args.uids.length > 0) {
        resolvedItems = args.uids.map((uid) => ({
          uid,
          folder: args.folder,
          confidence: args.default_confidence ?? null,
          tier: (args.default_tier ??
            (args.default_confidence !== undefined
              ? "tier2_agent"
              : "unscored")) as DecisionTier,
          reason: fallbackReason,
        }));
      } else if (args.query) {
        if (
          !args.query.sender &&
          !args.query.sender_domain &&
          !args.query.subject_contains &&
          !args.query.decision_bucket
        ) {
          throw new Error(
            "stage_action_batch query requires at least one filter (sender, sender_domain, subject_contains, or decision_bucket)."
          );
        }
        const found = deps.repo.findStageableMessages(args.account_id, {
          folder: args.folder,
          sender: args.query.sender,
          sender_domain: args.query.sender_domain,
          subject_contains: args.query.subject_contains,
          decision_bucket: args.query.decision_bucket,
          intended_action: args.action_type as ActionType,
          exclude_uids: args.query.exclude_uids,
          limit: args.query.limit,
        });
        remainingEligible = Math.max(0, found.total_eligible - found.messages.length);
        resolvedItems = found.messages.map((m) => {
          const actionMatches = m.decision_action_type === args.action_type;
          const canReuseScore =
            actionMatches && m.decision_score !== null && m.decision_score >= 0;
          const confidence = canReuseScore
            ? m.decision_score
            : (args.default_confidence ?? null);
          const tier = (canReuseScore
            ? (m.decision_tier ?? "tier1_decisions")
            : (args.default_tier ??
              (args.default_confidence !== undefined
                ? "tier2_agent"
                : "unscored"))) as DecisionTier;
          return {
            uid: m.uid,
            folder: m.folder,
            confidence,
            tier,
            reason: fallbackReason,
          };
        });
      } else {
        throw new Error(
          "stage_action_batch requires one of: items, uids, or query."
        );
      }

      const res = deps.repo.stageActionBatch({
        account_id: args.account_id,
        title: args.title,
        action_type: args.action_type as ActionType,
        source_label: args.source_label ?? null,
        target_label: args.target_label ?? null,
        summary_reason: args.summary_reason,
        folder: args.folder,
        created_by: "agent",
        require_sent_sync: true,
        items: resolvedItems,
      });
      if (!res.batch) {
        deps.repo.logMcpActivity({
          client_name: clientName,
          tool_name: toolName,
          account_id: args.account_id,
          summary: `Skipped staging "${args.title}" (0 eligible msgs after safety/dedup filters)`,
        });
        return {
          batch_id: null,
          title: args.title,
          action_type: args.action_type,
          staged_count: 0,
          skipped_whitelisted_count: res.skipped_whitelisted_count,
          skipped_replied_trash_count: res.skipped_replied_trash_count,
          skipped_protected_count: res.skipped_protected_count,
          skipped_kept_count: res.skipped_kept_count,
          skipped_already_staged_count: res.skipped_already_staged_count,
          skipped_missing_count: res.skipped_missing_count,
          ...(remainingEligible !== undefined
            ? { remaining_matching_count: remainingEligible }
            : {}),
          awaiting_ui_approval: false,
        };
      }
      deps.repo.logMcpActivity({
        client_name: clientName,
        tool_name: toolName,
        account_id: args.account_id,
        summary: `Staged "${args.title}" (${res.staged_count} msgs -> ${args.action_type})`,
      });
      deps.onEvent?.("batch_staged", {
        batch_id: res.batch.id,
        account_id: args.account_id,
      });
      return {
        batch_id: res.batch.id,
        title: res.batch.title,
        action_type: res.batch.action_type,
        source_label: res.batch.source_label,
        target_label: res.batch.target_label,
        staged_count: res.staged_count,
        skipped_whitelisted_count: res.skipped_whitelisted_count,
        skipped_replied_trash_count: res.skipped_replied_trash_count,
        skipped_protected_count: res.skipped_protected_count,
        skipped_kept_count: res.skipped_kept_count,
        skipped_already_staged_count: res.skipped_already_staged_count,
        skipped_missing_count: res.skipped_missing_count,
        ...(remainingEligible !== undefined
          ? { remaining_matching_count: remainingEligible }
          : {}),
        awaiting_ui_approval: true,
      };
    }

    case "stage_label_rename": {
      const schema = z.object({
        account_id: z.string().min(1),
        source_label: z.string().min(1),
        target_label: z.string().min(1),
        title: z.string().min(1).optional(),
        summary_reason: z.string().min(1).optional(),
      });
      const args = schema.parse(rawArgs);
      const batch = deps.repo.stageLabelRename({
        account_id: args.account_id,
        source_label: args.source_label,
        target_label: args.target_label,
        title: args.title,
        summary_reason: args.summary_reason,
        created_by: "agent",
      });
      deps.repo.logMcpActivity({
        client_name: clientName,
        tool_name: toolName,
        account_id: args.account_id,
        summary: `Staged label rename "${batch.source_label}" -> "${batch.target_label}"`,
      });
      deps.onEvent?.("batch_staged", {
        batch_id: batch.id,
        account_id: args.account_id,
      });
      return {
        batch_id: batch.id,
        title: batch.title,
        action_type: batch.action_type,
        source_label: batch.source_label,
        target_label: batch.target_label,
        awaiting_ui_approval: true,
      };
    }

    case "get_staged_batches": {
      const schema = z.object({
        account_id: z.string().optional(),
        status: z
          .enum([
            "all",
            "pending",
            "executing",
            "executed",
            "undoing",
            "undone",
            "dismissed",
          ])
          .optional(),
      });
      const args = schema.parse(rawArgs);
      const batches = deps.repo.listActionBatches(
        args.account_id,
        args.status === "all" ? undefined : args.status
      );
      return {
        total_batches: batches.length,
        total_staged_items: batches
          .filter((b) => b.status === "pending")
          .reduce((acc, b) => acc + b.active_count, 0),
        awaiting_ui_approval: batches.some((b) => b.status === "pending"),
        batches: batches.map((b) => ({
          id: b.id,
          account_id: b.account_id,
          title: b.title,
          action_type: b.action_type,
          source_label: b.source_label,
          target_label: b.target_label,
          status: b.status,
          active_count: b.active_count,
          excluded_count: b.excluded_count,
          primary_sender: b.primary_sender,
          uidvalidity_verified: b.uidvalidity_verified,
          sent_sync_verified: b.sent_sync_verified,
          created_at: b.created_at,
        })),
      };
    }

    case "purge_ephemeral_cache": {
      const schema = z.object({
        account_id: z.string().nullable().optional(),
        mode: z.enum(["expired", "all_bodies"]).default("expired"),
      });
      const args = schema.parse(rawArgs);
      const purged = deps.repo.purgeEphemeralBodies(
        args.account_id ?? null,
        args.mode
      );
      deps.repo.logMcpActivity({
        client_name: clientName,
        tool_name: toolName,
        account_id: accountIdArg,
        summary: `Purged ${purged} ephemeral body row(s) (${args.mode})`,
      });
      deps.onEvent?.("cache_purged", { purged_rows: purged });
      return { purged_rows: purged };
    }

    default:
      throw new Error(
        `Unknown or forbidden MCP tool: "${toolName}". Direct IMAP deletion is strictly reserved for human approval in the local Review UI.`
      );
  }
}
