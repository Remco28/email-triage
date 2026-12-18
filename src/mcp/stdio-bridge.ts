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

/**
 * Concise, goal-oriented orientation delivered to any MCP client on connect
 * so fresh agents outside this repo understand the safe staging workflow
 * without forcing rigid search rules.
 */
export const MCP_SERVER_INSTRUCTIONS = [
  "Email Triage helps the user inspect, classify, and organize IMAP/Gmail mailboxes safely.",
  "Division of responsibility: you analyze headers, threads, and sender patterns and stage reversible Review Batches; the human reviews and approves all mailbox mutations in the local Review UI (never claim an email was moved/trashed/labeled until the user approves it there).",
  "",
  "Recommended workflow (adapt freely to the scope and criteria the user specifies):",
  "1. Discover context: call `list_accounts` (and `list_folders` if working with custom labels) to see configured accounts, Sent sync status, and existing folders.",
  "2. Gate before syncing: run `imap_count_messages` with the user's folder/search criteria before downloading headers. If `exceeds_preflight_gate` is true, confirm scope with the user first.",
  "3. Sync headers: use `sync_headers_batch` (header-only, no bodies; returns `synced_uids` directly so targeted sweeps can feed straight into `evaluate_with_decisions`). Before staging any `trash` batch, ensure the account's Sent folder has completed a full unfiltered header sync so replied conversations stay protected.",
  "4. Explore locally (zero IMAP traffic): use `cluster_senders`, `list_cached_messages`, and `inspect_thread_history` to inspect senders and full conversation chains.",
  "5. Classify efficiently: for large or mixed sets, prefer `evaluate_with_decisions` (fast bulk verification locally via the daemon; always set `intended_action` and `act_on`, noting `noul` answers are \"yes\"/\"no\") instead of pulling hundreds of bodies into your context window. Use `fetch_ephemeral_snippets` sparingly for genuinely ambiguous messages, or with `warm_ui_only: true` to pre-load previews for the Review UI. Only when the user explicitly asks to clean up expired 2FA codes or old sign-in/password-reset alerts, pass `allow_expired_auth_cleanup: true` to both `evaluate_with_decisions` and `stage_action_batch` (codes <7d, alerts <30d, and permanent backup/recovery codes remain hard-blocked).",
  "6. Stage clearly: use `stage_action_batch` (`trash`, `archive`, `label`, `remove_label`, `relabel`, `label_and_archive`; max 1,000 items per batch) or `stage_label_rename` for whole-label renames/re-parenting (e.g. `Nico` -> `Kids/Nico`). On Gmail, `archive` and `label_and_archive` apply only to `INBOX` messages; use `label`, `remove_label`, `relabel`, or `stage_label_rename` for custom labels.",
  "7. Hand off cleanly: after staging, summarize what was staged (and any skipped protected/replied/whitelisted items) and prompt the user to review and approve the batch in the local Review UI.",
].join("\n");

export function createBridgedMcpServer(
  daemonUrl: string,
  clientName = "mcp-agent",
  tokenFilePath?: string
): McpServer {
  const safeUrl = assertLoopbackDaemonUrl(daemonUrl);
  const server = new McpServer(
    {
      name: "email-triage",
      version: "0.1.0",
    },
    {
      instructions: MCP_SERVER_INSTRUCTIONS,
    }
  );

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
      "Header-only Stage 2 sync (200-1000 messages per batch) capturing RFC 5322 + Gmail X-GM-THRID threading headers and List-Unsubscribe without downloading bodies. Returns `synced_uids` directly for targeted sweeps. Sync Sent folder completely before staging Trash batches.",
    cluster_senders:
      "Group and rank senders by message count, total bytes, List-Unsubscribe presence, replied thread counts, and whitelist status.",
    list_cached_messages:
      "Query synced header metadata from the local SQLite cache (zero IMAP traffic) to retrieve UIDs by sender, domain, subject substring, or triage status before calling evaluate_with_decisions or stage_action_batch.",
    inspect_thread_history:
      "Inspect the complete chronological conversation chain for a thread_key across Inbox and Sent so you never judge an email solely by its most recent message.",
    evaluate_with_decisions:
      'Tier-1 bulk verification via Google Decisions API (gemini-decision-2) executed locally by the daemon. Always set `rubric.intended_action` (`trash`, `archive`, `label`, `label_and_archive`, etc.) and declare `act_on` on gating questions (`noul` answers are `"yes"`/`"no"`). Trash-only guardrails (replied threads, receipts/`order #`/invoices, security keywords) apply when `intended_action` is `"trash"` or omitted, while non-destructive actions (`archive`, `label`, `label_and_archive`) evaluate directly (still respecting sender whitelists). Defaults `details` to `"non_high_certainty"` (pass `details: "all"` for every item). Pass `allow_expired_auth_cleanup: true` (with `include_body: true`) ONLY when the user explicitly wants to trash confirmed expired one-time codes (>=7d) or old sign-in/password-reset alerts (>=30d).',
    fetch_ephemeral_snippets:
      "Fetch sanitized ephemeral previews into SQLite (strictly capped). Pass warm_ui_only: true when pre-loading previews for the Review UI without dumping snippet text into the agent's context window (saves ~99% tokens).",
    manage_sender_rule:
      "Add, list, or remove agent-created persistent sender rules (cannot remove user-created rules).",
    stage_action_batch:
      "Stage a named Review Batch (trash, archive, label, remove_label, relabel, or label_and_archive; max 1000 items) for human approval in the local Review UI. Supports nested Gmail sub-labels (e.g. 'Kids/Nico', auto-creating missing parent labels). For `relabel`, pass `target_label` and optional `source_label` (defaults to `folder` when synced from a custom label). Supply either explicit `items`, compact `uids`, or a SQLite `query` filter. Pass `allow_expired_auth_cleanup: true` ONLY when staging an explicit expired 2FA/login-alert cleanup (>=7d codes / >=30d alerts; permanent recovery codes remain blocked). Never mutates directly; enforces Sent sync and skips whitelisted/kept/protected/replied threads.",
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
