#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { resolveAppPaths } from "../shared/paths.ts";
import { MAX_BATCH_STAGE_ITEMS } from "../shared/types.ts";
import { SearchCriteriaSchema } from "./tools.ts";

function parseArg(flag: string): string | undefined {
  const args = process.argv.slice(2);
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1]) return args[idx + 1]!;
  return undefined;
}

function assertLoopbackDaemonUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid daemon URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== "http:") {
    throw new Error(`Daemon URL must use http:// on loopback (got ${parsed.protocol})`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]" && host !== "::1") {
    throw new Error(
      `Refusing to send MCP bearer token to non-loopback host "${parsed.hostname}".`
    );
  }
  return rawUrl.replace(/\/+$/, "");
}

function getDaemonUrl(): string {
  const raw =
    parseArg("--connect") ??
    process.env["EMAIL_TRIAGE_URL"] ??
    "http://127.0.0.1:4820";
  return assertLoopbackDaemonUrl(raw);
}

function getClientName(): string {
  return (
    parseArg("--client") ??
    process.env["EMAIL_TRIAGE_CLIENT"] ??
    "mcp-agent"
  );
}

function getTokenFilePath(): string {
  const explicit = parseArg("--token-file") ?? process.env["EMAIL_TRIAGE_TOKEN_FILE"];
  if (explicit) return explicit;
  const dataDir = parseArg("--data-dir") ?? process.env["EMAIL_TRIAGE_DATA_DIR"];
  return resolveAppPaths(dataDir).tokenPath;
}

function readMcpToken(tokenFilePath?: string): string | null {
  if (process.env["EMAIL_TRIAGE_TOKEN"]?.trim()) {
    return process.env["EMAIL_TRIAGE_TOKEN"]!.trim();
  }
  const p = tokenFilePath ?? getTokenFilePath();
  if (!existsSync(p)) return null;
  try {
    const t = readFileSync(p, "utf8").trim();
    return t || null;
  } catch {
    return null;
  }
}

export function createBridgedMcpServer(
  daemonUrl: string,
  clientName = "mcp-agent",
  tokenFilePath?: string
): McpServer {
  const safeUrl = assertLoopbackDaemonUrl(daemonUrl);
  const server = new McpServer({
    name: "email-triage",
    version: "0.1.0",
  });

  async function callDaemon(tool: string, args: Record<string, unknown>) {
    // Re-read token on each call so daemon restarts rotate cleanly without restarting the agent!
    const token = readMcpToken(tokenFilePath);
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (token) {
      headers["authorization"] = `Bearer ${token}`;
    }

    let res: Response;
    try {
      res = await fetch(`${safeUrl}/api/mcp/call`, {
        method: "POST",
        headers,
        redirect: "error",
        body: JSON.stringify({
          tool,
          arguments: args,
          client_name: clientName,
        }),
      });
    } catch (err) {
      throw new Error(
        `Could not reach Email-Triage daemon at ${safeUrl}. Start the Email-Triage app first (e.g. 'email-triage serve'). Underlying error: ${err instanceof Error ? err.message : String(err)}`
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
        "List configured IMAP accounts, folder stats (Inbox/Sent/Trash), UIDVALIDITY & Sent sync state, and rolling 24h bandwidth & Decisions API usage.",
      inputSchema: {},
    },
    async () => callDaemon("list_accounts", {})
  );

  server.registerTool(
    "list_folders",
    {
      description:
        "List all selectable IMAP folders and custom Gmail labels for an account (sorted with INBOX first, custom labels next, system folders last) without per-folder STATUS round-trips.",
      inputSchema: {
        account_id: z.string().min(1),
      },
    },
    async (args) => callDaemon("list_folders", args)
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
        "Header-only Stage 2 sync (200-1000 messages per batch) capturing RFC 5322 + Gmail X-GM-THRID threading headers and List-Unsubscribe without downloading bodies. Sync Sent folder completely before staging Trash batches.",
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
            "kept",
            "executed",
          ])
          .optional(),
        limit: z.number().int().min(1).max(500).default(100),
      },
    },
    async (args) => callDaemon("cluster_senders", args)
  );

  server.registerTool(
    "list_cached_messages",
    {
      description:
        "Query synced header metadata from the local SQLite cache (zero IMAP traffic) to retrieve UIDs by sender, domain, subject substring, or triage status before calling evaluate_with_decisions or stage_action_batch.",
      inputSchema: {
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
      },
    },
    async (args) => callDaemon("list_cached_messages", args)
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
        'Tier-1 bulk verification via Google Decisions API (gemini-decision-2) executed locally by the daemon. Declare `act_on` on gating questions to specify which answers support the action (for `noul` questions, answers are `"yes"`/`"no"`).',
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
      },
    },
    async (args) => callDaemon("evaluate_with_decisions", args)
  );

  server.registerTool(
    "fetch_ephemeral_snippets",
    {
      description:
        "Fetch sanitized ephemeral previews into SQLite (strictly capped). Pass warm_ui_only: true when pre-loading previews for the Review UI without dumping snippet text into the agent's context window (saves ~99% tokens).",
      inputSchema: {
        account_id: z.string().min(1),
        folder: z.string().default("INBOX"),
        uids: z.array(z.number().int().positive()).min(1).max(100),
        max_chars: z.number().int().min(100).max(2000).default(1500),
        ttl_minutes: z.number().int().min(1).max(2880).default(1440),
        warm_ui_only: z.boolean().default(false),
      },
    },
    async (args) => callDaemon("fetch_ephemeral_snippets", args)
  );

  server.registerTool(
    "manage_sender_rule",
    {
      description:
        "Add, list, or remove agent-created persistent sender rules (cannot remove user-created rules).",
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
        "Stage a named Review Batch (trash, archive, label, remove_label, relabel, or label_and_archive; max 1000 items) for human approval in the local Review UI. Supports nested Gmail sub-labels (e.g. 'Kids/Nico', auto-creating missing parent labels). For `relabel`, pass `target_label` and optional `source_label` (defaults to `folder` when synced from a custom label). Supply either explicit `items`, compact `uids`, or a SQLite `query` filter. Never mutates directly; enforces Sent sync and skips whitelisted/kept/protected/replied threads.",
      inputSchema: {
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
      },
    },
    async (args) => callDaemon("stage_action_batch", args)
  );

  server.registerTool(
    "stage_label_rename",
    {
      description:
        "Stage a whole-label rename or re-parent (e.g. 'Nico' -> 'Kids/Nico') for human approval in the local Review UI. Executes via server-side IMAP RENAME (auto-creating missing parent labels like 'Kids'), moves the entire label and all its messages instantaneously with no leftover empty label, and supports one-click Undo. Never mutates directly.",
      inputSchema: {
        account_id: z.string().min(1),
        source_label: z.string().min(1),
        target_label: z.string().min(1),
        title: z.string().min(1).optional(),
        summary_reason: z.string().min(1).optional(),
      },
    },
    async (args) => callDaemon("stage_label_rename", args)
  );

  server.registerTool(
    "get_staged_batches",
    {
      description:
        "Inspect staged review batches awaiting approval, executed batches, or undone batches.",
      inputSchema: {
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
  const tokenFile = getTokenFilePath();
  const server = createBridgedMcpServer(daemonUrl, clientName, tokenFile);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
