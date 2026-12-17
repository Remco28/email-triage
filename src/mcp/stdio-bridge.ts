#!/usr/bin/env bun
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { SearchCriteriaSchema } from "./tools.ts";

function getDaemonUrl(): string {
  const args = process.argv.slice(2);
  const idx = args.indexOf("--connect");
  if (idx >= 0 && args[idx + 1]) {
    return args[idx + 1]!.replace(/\/+$/, "");
  }
  return (process.env["EMAIL_TRIAGE_URL"] ?? "http://127.0.0.1:4820").replace(
    /\/+$/,
    ""
  );
}

function getClientName(): string {
  const args = process.argv.slice(2);
  const idx = args.indexOf("--client");
  if (idx >= 0 && args[idx + 1]) return args[idx + 1]!;
  return process.env["EMAIL_TRIAGE_CLIENT"] ?? "mcp-agent";
}

export function createBridgedMcpServer(
  daemonUrl: string,
  clientName = "mcp-agent"
): McpServer {
  const server = new McpServer({
    name: "email-triage",
    version: "0.1.0",
  });

  async function callDaemon(tool: string, args: Record<string, unknown>) {
    let res: Response;
    try {
      res = await fetch(`${daemonUrl}/api/mcp/call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tool,
          arguments: args,
          client_name: clientName,
        }),
      });
    } catch (err) {
      throw new Error(
        `Could not reach Email-Triage daemon at ${daemonUrl}. Start the Email-Triage app first (e.g. 'email-triage serve'). Underlying error: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const payload = (await res.json()) as {
      ok?: boolean;
      result?: unknown;
      error?: string;
    };
    if (!res.ok || !payload.ok) {
      throw new Error(payload.error ?? `Daemon returned HTTP ${res.status}`);
    }
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(payload.result, null, 2),
        },
      ],
    };
  }

  server.registerTool(
    "list_accounts",
    {
      description:
        "List configured IMAP accounts, folder stats (Inbox/Sent/Trash), UIDVALIDITY state, and today's bandwidth & Decisions API usage.",
      inputSchema: {},
    },
    async () => callDaemon("list_accounts", {})
  );

  server.registerTool(
    "imap_count_messages",
    {
      description:
        "Pre-flight Stage 1 count & scope gate using server-side IMAP SEARCH. Always call this before syncing headers; if exceeds_preflight_gate is true, pause and confirm scope/pagination with the user.",
      inputSchema: {
        account_id: z.string().min(1),
        folder: z.string().default("INBOX"),
        search_criteria: SearchCriteriaSchema,
      },
    },
    async (args) => callDaemon("imap_count_messages", args)
  );

  server.registerTool(
    "sync_headers_batch",
    {
      description:
        "Header-only Stage 2 sync (200-1000 messages per batch) capturing RFC 5322 + Gmail X-GM-THRID threading headers and List-Unsubscribe without downloading bodies.",
      inputSchema: {
        account_id: z.string().min(1),
        folder: z.string().default("INBOX"),
        batch_size: z.number().int().min(1).max(1000).default(500),
        cursor_uid: z.number().int().nonnegative().nullable().optional(),
        search_criteria: SearchCriteriaSchema,
      },
    },
    async (args) => callDaemon("sync_headers_batch", args)
  );

  server.registerTool(
    "cluster_senders",
    {
      description:
        "Group and rank senders by message count, total bytes, List-Unsubscribe presence, replied thread counts, and whitelist status.",
      inputSchema: {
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
            "executed",
          ])
          .optional(),
        limit: z.number().int().min(1).max(500).default(100),
      },
    },
    async (args) => callDaemon("cluster_senders", args)
  );

  server.registerTool(
    "inspect_thread_history",
    {
      description:
        "Inspect the complete chronological conversation chain for a thread_key across Inbox and Sent so you never judge an email solely by its most recent message.",
      inputSchema: {
        account_id: z.string().min(1),
        thread_key: z.string().min(1),
      },
    },
    async (args) => callDaemon("inspect_thread_history", args)
  );

  server.registerTool(
    "evaluate_with_decisions",
    {
      description:
        "Tier-1 bulk verification via Google Decisions API (gemini-decision-2) executed locally by the daemon. Design your own rubric/questions; the daemon fetches bounded bodies into ephemeral_bodies (ready for UI preview) and returns calibrated scores + escalate_tier2_uids without flooding agent context.",
      inputSchema: {
        account_id: z.string().min(1),
        folder: z.string().default("INBOX"),
        uids: z.array(z.number().int().positive()).min(1).max(500),
        include_body: z.boolean().default(true),
        max_chars: z.number().int().min(100).max(2000).default(1500),
        ttl_minutes: z.number().int().min(1).max(2880).default(1440),
        rubric: z.object({
          name: z.string().min(1),
          goal: z.string().min(1),
          high_certainty_threshold: z.number().min(0.5).max(1).optional(),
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
              })
            )
            .min(1),
        }),
      },
    },
    async (args) => callDaemon("evaluate_with_decisions", args)
  );

  server.registerTool(
    "fetch_ephemeral_snippets",
    {
      description:
        "Tier-2 escalation tool: fetch sanitized plain-text snippets (strictly capped) ONLY for ambiguous/low-certainty emails that need agent reading.",
      inputSchema: {
        account_id: z.string().min(1),
        folder: z.string().default("INBOX"),
        uids: z.array(z.number().int().positive()).min(1).max(100),
        max_chars: z.number().int().min(100).max(2000).default(1500),
        ttl_minutes: z.number().int().min(1).max(2880).default(1440),
      },
    },
    async (args) => callDaemon("fetch_ephemeral_snippets", args)
  );

  server.registerTool(
    "manage_sender_rule",
    {
      description:
        "Add, list, or remove persistent sender rules (whitelist, auto_stage_marketing, or note) for exact addresses or *@domain wildcards.",
      inputSchema: {
        action: z.enum(["add", "remove", "list"]),
        account_id: z.string().nullable().optional(),
        rule_id: z.number().int().positive().optional(),
        pattern: z.string().optional(),
        rule_type: z
          .enum(["whitelist", "auto_stage_marketing", "note"])
          .default("whitelist"),
        note: z.string().optional(),
      },
    },
    async (args) => callDaemon("manage_sender_rule", args)
  );

  server.registerTool(
    "stage_action_batch",
    {
      description:
        "Stage a named Review Batch (trash, archive, label, or label_and_archive) with agent-written summary and per-email reasons for human approval in the local Review UI. Never deletes directly; automatically skips whitelisted senders and replied threads on trash actions.",
      inputSchema: {
        account_id: z.string().min(1),
        title: z.string().min(1),
        action_type: z
          .enum(["trash", "archive", "label", "label_and_archive"])
          .default("trash"),
        target_label: z.string().nullable().optional(),
        summary_reason: z.string().min(1),
        folder: z.string().default("INBOX"),
        items: z
          .array(
            z.object({
              uid: z.number().int().positive(),
              folder: z.string().optional(),
              confidence: z.number().min(0).max(1),
              tier: z
                .enum(["tier1_decisions", "tier2_agent", "rule"])
                .optional(),
              category: z.string().optional(),
              reason: z.string().min(1),
            })
          )
          .min(1),
      },
    },
    async (args) => callDaemon("stage_action_batch", args)
  );

  server.registerTool(
    "get_staged_batches",
    {
      description:
        "Inspect staged review batches awaiting approval, executed batches, or undone batches.",
      inputSchema: {
        account_id: z.string().optional(),
        status: z
          .enum(["pending", "executed", "undone", "dismissed"])
          .optional(),
      },
    },
    async (args) => callDaemon("get_staged_batches", args)
  );

  server.registerTool(
    "purge_ephemeral_cache",
    {
      description:
        "Immediately purge expired or all cached ephemeral email bodies from SQLite.",
      inputSchema: {
        account_id: z.string().nullable().optional(),
        mode: z.enum(["expired", "all_bodies"]).default("expired"),
      },
    },
    async (args) => callDaemon("purge_ephemeral_cache", args)
  );

  return server;
}

if (import.meta.main) {
  const daemonUrl = getDaemonUrl();
  const clientName = getClientName();
  const server = createBridgedMcpServer(daemonUrl, clientName);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
