#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolveAppPaths } from "../shared/paths.ts";
import { MCP_TOOL_INPUT_SHAPES, MCP_TOOL_NAMES, type McpToolName } from "./schemas.ts";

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

  const toolDescriptions: Record<McpToolName, string> = {
    list_accounts:
      "List configured IMAP accounts, folder stats (Inbox/Sent/Trash), UIDVALIDITY & Sent sync state, and rolling 24h bandwidth & Decisions API usage.",
    list_folders:
      "List all selectable IMAP folders and custom Gmail labels for an account (sorted with INBOX first, custom labels next, system folders last) without per-folder STATUS round-trips.",
    imap_count_messages:
      "Pre-flight Stage 1 count & scope gate using server-side IMAP SEARCH. Always call this before syncing headers; if exceeds_preflight_gate is true, pause and confirm scope/pagination with the user.",
    sync_headers_batch:
      "Header-only Stage 2 sync (200-1000 messages per batch) capturing RFC 5322 + Gmail X-GM-THRID threading headers and List-Unsubscribe without downloading bodies. Sync Sent folder completely before staging Trash batches.",
    cluster_senders:
      "Group and rank senders by message count, total bytes, List-Unsubscribe presence, replied thread counts, and whitelist status.",
    list_cached_messages:
      "Query synced header metadata from the local SQLite cache (zero IMAP traffic) to retrieve UIDs by sender, domain, subject substring, or triage status before calling evaluate_with_decisions or stage_action_batch.",
    inspect_thread_history:
      "Inspect the complete chronological conversation chain for a thread_key across Inbox and Sent so you never judge an email solely by its most recent message.",
    evaluate_with_decisions:
      'Tier-1 bulk verification via Google Decisions API (gemini-decision-2) executed locally by the daemon. Declare `act_on` on gating questions to specify which answers support the action (for `noul` questions, answers are `"yes"`/`"no"`).',
    fetch_ephemeral_snippets:
      "Fetch sanitized ephemeral previews into SQLite (strictly capped). Pass warm_ui_only: true when pre-loading previews for the Review UI without dumping snippet text into the agent's context window (saves ~99% tokens).",
    manage_sender_rule:
      "Add, list, or remove agent-created persistent sender rules (cannot remove user-created rules).",
    stage_action_batch:
      "Stage a named Review Batch (trash, archive, label, remove_label, relabel, or label_and_archive; max 1000 items) for human approval in the local Review UI. Supports nested Gmail sub-labels (e.g. 'Kids/Nico', auto-creating missing parent labels). For `relabel`, pass `target_label` and optional `source_label` (defaults to `folder` when synced from a custom label). Supply either explicit `items`, compact `uids`, or a SQLite `query` filter. Never mutates directly; enforces Sent sync and skips whitelisted/kept/protected/replied threads.",
    stage_label_rename:
      "Stage a whole-label rename or re-parent (e.g. 'Nico' -> 'Kids/Nico') for human approval in the local Review UI. Executes via server-side IMAP RENAME (auto-creating missing parent labels like 'Kids'), moves the entire label and all its messages instantaneously with no leftover empty label, and supports one-click Undo. Never mutates directly.",
    get_staged_batches:
      "Inspect staged review batches awaiting approval, executed batches, or undone batches.",
    purge_ephemeral_cache:
      "Immediately purge expired or all cached ephemeral email bodies from SQLite.",
  };

  for (const name of MCP_TOOL_NAMES) {
    server.registerTool(
      name,
      {
        description: toolDescriptions[name],
        inputSchema: MCP_TOOL_INPUT_SHAPES[name],
      },
      async (args: Record<string, unknown>) =>
        callDaemon(name, name === "list_accounts" ? {} : args)
    );
  }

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
