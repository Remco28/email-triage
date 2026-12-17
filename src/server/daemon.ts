import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EphemeralJanitor } from "../db/janitor.ts";
import { TriageRepository } from "../db/repository.ts";
import { openDatabase } from "../db/schema.ts";
import { DecisionsRunner, type FetchLike } from "../decisions/client.ts";
import { ImapEngine } from "../imap/engine.ts";
import type { ImapEngineInterface } from "../imap/types.ts";
import {
  accountSecretKey,
  createSecretStore,
  GEMINI_API_KEY_SECRET,
  type SecretStore,
} from "../platform/secrets.ts";
import { ensureAppDirs, resolveAppPaths, type AppPaths } from "../shared/paths.ts";
import {
  BANDWIDTH_HARD_PAUSE_BYTES,
  BANDWIDTH_WARN_BYTES,
  type ActionType,
  type AuthType,
  type DeleteMode,
  type SenderRuleType,
} from "../shared/types.ts";
import { invokeMcpTool } from "../mcp/tools.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..", "..");

export interface DaemonOptions {
  port?: number;
  host?: string;
  dataDir?: string;
  secrets?: SecretStore;
  imapEngine?: ImapEngineInterface;
  decisionsFetch?: FetchLike;
  rejectUnauthorizedTls?: boolean;
}

export interface RunningDaemon {
  server: ReturnType<typeof Bun.serve>;
  url: string;
  port: number;
  repo: TriageRepository;
  secrets: SecretStore;
  imap: ImapEngineInterface;
  decisions: DecisionsRunner;
  janitor: EphemeralJanitor;
  paths: AppPaths;
  stop: () => Promise<void>;
}

function isLoopbackHost(hostHeader: string | null): boolean {
  if (!hostHeader) return true;
  const h = hostHeader.split(":")[0]?.toLowerCase() ?? "";
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]";
}

function isAllowedOrigin(origin: string | null, port: number): boolean {
  if (!origin) return true; // Non-browser clients (MCP bridge, curl, tests)
  return (
    origin === `http://127.0.0.1:${port}` ||
    origin === `http://localhost:${port}`
  );
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function errorResponse(message: string, status = 400): Response {
  return jsonResponse({ ok: false, error: message }, status);
}

function maskSecret(secret: string | null): string | null {
  if (!secret) return null;
  if (secret.length <= 8) return "••••••••";
  return `${secret.slice(0, 6)}••••••••••••${secret.slice(-4)}`;
}

export async function startDaemon(opts?: DaemonOptions): Promise<RunningDaemon> {
  const paths = resolveAppPaths(opts?.dataDir);
  ensureAppDirs(paths);

  const db = openDatabase(paths.dbPath);
  const repo = new TriageRepository(db);
  const secrets = opts?.secrets ?? createSecretStore(paths);
  const imap =
    opts?.imapEngine ??
    new ImapEngine(repo, secrets, {
      rejectUnauthorized: opts?.rejectUnauthorizedTls ?? true,
    });
  const decisions = new DecisionsRunner(
    repo,
    secrets,
    opts?.decisionsFetch ?? fetch
  );
  const janitor = new EphemeralJanitor(repo);
  janitor.start();

  // Live SSE subscribers for the Web UI
  const sseClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();

  const broadcast = (event: string, payload: unknown) => {
    const chunk = encoder.encode(
      `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
    );
    for (const ctrl of sseClients) {
      try {
        ctrl.enqueue(chunk);
      } catch {
        sseClients.delete(ctrl);
      }
    }
  };

  const host = opts?.host ?? "127.0.0.1";
  const requestedPort = opts?.port ?? 4820;

  let actualPort = requestedPort;

  const server = Bun.serve({
    hostname: host,
    port: requestedPort,
    idleTimeout: 120,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;

      // Guard against DNS rebinding and cross-origin CSRF
      if (!isLoopbackHost(req.headers.get("host"))) {
        return errorResponse("Forbidden host header.", 403);
      }
      if (
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        !isAllowedOrigin(req.headers.get("origin"), actualPort)
      ) {
        return errorResponse("Cross-origin mutation blocked.", 403);
      }

      try {
        // ---------- Static Web UI ----------
        if (req.method === "GET" && (path === "/" || path === "/index.html")) {
          const htmlPath = join(PROJECT_ROOT, "src", "ui", "index.html");
          return new Response(readFileSync(htmlPath, "utf8"), {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
            },
          });
        }
        if (req.method === "GET" && path === "/styles.css") {
          const cssPath = join(PROJECT_ROOT, "src", "ui", "styles.css");
          return new Response(readFileSync(cssPath, "utf8"), {
            headers: {
              "content-type": "text/css; charset=utf-8",
              "cache-control": "no-store",
            },
          });
        }
        if (req.method === "GET" && path === "/app.js") {
          const distJs = join(PROJECT_ROOT, "dist", "ui", "app.js");
          if (existsSync(distJs)) {
            return new Response(readFileSync(distJs, "utf8"), {
              headers: {
                "content-type": "application/javascript; charset=utf-8",
                "cache-control": "no-store",
              },
            });
          }
          // On-the-fly transpile fallback for dev mode
          const built = await Bun.build({
            entrypoints: [join(PROJECT_ROOT, "src", "ui", "app.ts")],
            target: "browser",
          });
          const jsText = built.outputs[0]
            ? await built.outputs[0].text()
            : "console.error('UI build failed');";
          return new Response(jsText, {
            headers: {
              "content-type": "application/javascript; charset=utf-8",
              "cache-control": "no-store",
            },
          });
        }

        // ---------- Live SSE Stream ----------
        if (req.method === "GET" && path === "/api/events") {
          let controllerRef: ReadableStreamDefaultController<Uint8Array> | null =
            null;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controllerRef = controller;
              sseClients.add(controller);
              controller.enqueue(
                encoder.encode(
                  `event: connected\ndata: ${JSON.stringify({ ok: true, port: actualPort })}\n\n`
                )
              );
            },
            cancel() {
              if (controllerRef) sseClients.delete(controllerRef);
            },
          });
          return new Response(stream, {
            headers: {
              "content-type": "text/event-stream",
              "cache-control": "no-cache",
              connection: "keep-alive",
            },
          });
        }

        // ---------- Health & Overview Status ----------
        if (req.method === "GET" && path === "/api/health") {
          const apiKey = await decisions.getApiKey();
          const activity = repo.listMcpActivity(10);
          return jsonResponse({
            ok: true,
            version: "0.1.0",
            daemon_url: `http://${host}:${actualPort}`,
            secret_backend: secrets.backendName,
            active_imap_connections: imap.getActiveConnectionCount(),
            decisions_api_configured: Boolean(apiKey),
            decisions_api_masked: maskSecret(apiKey),
            bandwidth_warn_bytes: BANDWIDTH_WARN_BYTES,
            bandwidth_pause_bytes: BANDWIDTH_HARD_PAUSE_BYTES,
            mcp_activity: activity,
            platform: process.platform,
            is_wsl: Boolean(process.env["WSL_DISTRO_NAME"]),
          });
        }

        // ---------- MCP Bridge Endpoint ----------
        if (req.method === "POST" && path === "/api/mcp/call") {
          const body = (await req.json()) as {
            tool?: string;
            arguments?: Record<string, unknown>;
            client_name?: string;
          };
          if (!body.tool) return errorResponse("Missing tool name.", 400);
          const result = await invokeMcpTool(
            {
              repo,
              imap,
              decisions,
              onEvent: broadcast,
            },
            body.tool,
            body.arguments ?? {},
            body.client_name ?? "mcp-stdio-bridge"
          );
          return jsonResponse({ ok: true, result });
        }

        // ---------- Accounts CRUD & Connection Test ----------
        if (req.method === "GET" && path === "/api/accounts") {
          const accounts = repo.listAccounts().map((a) => ({
            ...a,
            folders: repo.listFolderStates(a.id),
            today_metrics: repo.getTodayMetrics(a.id),
            active_connections: imap.getActiveConnectionCount(a.id),
          }));
          return jsonResponse({ ok: true, accounts });
        }

        if (req.method === "POST" && path === "/api/accounts") {
          const body = (await req.json()) as {
            label?: string;
            imap_host?: string;
            imap_port?: number;
            use_tls?: boolean;
            username?: string;
            auth_type?: AuthType;
            password?: string;
            delete_mode?: DeleteMode;
            verify?: boolean;
          };
          if (!body.username || !body.password) {
            return errorResponse("Email address and App Password are required.", 400);
          }
          const imapHost = body.imap_host?.trim() || "imap.gmail.com";
          const imapPort = Number(body.imap_port ?? 993);
          const label = body.label?.trim() || body.username.trim();
          const tempId = crypto.randomUUID();
          const secretRef = accountSecretKey(tempId);

          await secrets.set(secretRef, body.password);

          const account = repo.createAccount({
            id: tempId,
            label,
            imap_host: imapHost,
            imap_port: imapPort,
            use_tls: body.use_tls !== false,
            username: body.username.trim(),
            auth_type: body.auth_type ?? "app_password",
            secret_ref: secretRef,
            delete_mode: body.delete_mode ?? "trash",
          });

          let verification = null;
          if (body.verify !== false) {
            try {
              verification = await imap.verifyAndDiscover(account, body.password);
            } catch (err) {
              // Clean up failed account if initial verification fails
              repo.deleteAccount(account.id);
              await secrets.delete(secretRef);
              return errorResponse(
                `IMAP verification failed: ${err instanceof Error ? err.message : String(err)}`,
                400
              );
            }
          }

          const updated = repo.getAccount(account.id)!;
          broadcast("accounts_updated", { account_id: updated.id });
          return jsonResponse(
            {
              ok: true,
              account: {
                ...updated,
                folders: repo.listFolderStates(updated.id),
                today_metrics: repo.getTodayMetrics(updated.id),
              },
              verification,
            },
            201
          );
        }

        const acctTestMatch = path.match(/^\/api\/accounts\/([^/]+)\/test$/);
        if (req.method === "POST" && acctTestMatch) {
          const accountId = decodeURIComponent(acctTestMatch[1]!);
          const account = repo.getAccount(accountId);
          if (!account) return errorResponse("Account not found.", 404);
          const verification = await imap.verifyAndDiscover(account);
          broadcast("accounts_updated", { account_id: accountId });
          return jsonResponse({ ok: true, verification });
        }

        const acctDelMatch = path.match(/^\/api\/accounts\/([^/]+)$/);
        if (req.method === "DELETE" && acctDelMatch) {
          const accountId = decodeURIComponent(acctDelMatch[1]!);
          const account = repo.getAccount(accountId);
          if (!account) return errorResponse("Account not found.", 404);
          await imap.closeAccount(accountId);
          await secrets.delete(account.secret_ref);
          repo.deleteAccount(accountId);
          broadcast("accounts_updated", { account_id: accountId });
          return jsonResponse({ ok: true });
        }

        // ---------- UI-Managed Google Decisions API Key ----------
        if (req.method === "POST" && path === "/api/settings/decisions-key") {
          const body = (await req.json()) as {
            api_key?: string;
            verify?: boolean;
          };
          const rawKey = (body.api_key ?? "").trim();
          if (!rawKey) {
            await secrets.delete(GEMINI_API_KEY_SECRET);
            broadcast("settings_updated", { decisions_api_configured: false });
            return jsonResponse({ ok: true, configured: false });
          }

          if (body.verify) {
            const check = await decisions.verifyApiKey(rawKey);
            if (!check.ok) {
              return errorResponse(
                check.error ?? "Decisions API key verification failed.",
                400
              );
            }
          }

          await secrets.set(GEMINI_API_KEY_SECRET, rawKey);
          broadcast("settings_updated", { decisions_api_configured: true });
          return jsonResponse({
            ok: true,
            configured: true,
            masked: maskSecret(rawKey),
          });
        }

        // ---------- Batches: List, Detail, Exclude, Approve/Execute, Undo, Dismiss ----------
        if (req.method === "GET" && path === "/api/batches") {
          const accountId = url.searchParams.get("account_id") || undefined;
          const status = url.searchParams.get("status") as
            | "pending"
            | "executed"
            | "undone"
            | "dismissed"
            | null;
          const batches = repo.listActionBatches(
            accountId,
            status ?? undefined
          );
          return jsonResponse({ ok: true, batches });
        }

        const batchDetailMatch = path.match(/^\/api\/batches\/([^/]+)$/);
        if (req.method === "GET" && batchDetailMatch) {
          const batchId = decodeURIComponent(batchDetailMatch[1]!);
          const batch = repo.getActionBatchDetail(batchId);
          if (!batch) return errorResponse("Batch not found.", 404);
          return jsonResponse({ ok: true, batch });
        }

        const batchExcludeMatch = path.match(
          /^\/api\/batches\/([^/]+)\/items\/exclude$/
        );
        if (req.method === "POST" && batchExcludeMatch) {
          const batchId = decodeURIComponent(batchExcludeMatch[1]!);
          const body = (await req.json()) as {
            folder?: string;
            uid?: number;
            excluded?: boolean;
          };
          if (!body.uid) return errorResponse("Missing uid.", 400);
          const ok = repo.toggleBatchItemExcluded(
            batchId,
            body.folder ?? "INBOX",
            Number(body.uid),
            Boolean(body.excluded)
          );
          if (!ok) return errorResponse("Batch item not found or already executed.", 404);
          const batch = repo.getActionBatchDetail(batchId);
          broadcast("batch_updated", { batch_id: batchId });
          return jsonResponse({ ok: true, batch });
        }

        const batchExecuteMatch = path.match(
          /^\/api\/batches\/([^/]+)\/execute$/
        );
        if (req.method === "POST" && batchExecuteMatch) {
          const batchId = decodeURIComponent(batchExecuteMatch[1]!);
          const batch = repo.getActionBatchDetail(batchId);
          if (!batch) return errorResponse("Batch not found.", 404);
          if (batch.status !== "pending") {
            return errorResponse(`Batch is already ${batch.status}.`, 409);
          }
          const result = await imap.executeActionBatch(batch);
          const updated = repo.getActionBatchDetail(batchId);
          broadcast("batch_executed", { batch_id: batchId, result });
          return jsonResponse({ ok: true, result, batch: updated });
        }

        const batchUndoMatch = path.match(/^\/api\/batches\/([^/]+)\/undo$/);
        if (req.method === "POST" && batchUndoMatch) {
          const batchId = decodeURIComponent(batchUndoMatch[1]!);
          const batch = repo.getActionBatchDetail(batchId);
          if (!batch) return errorResponse("Batch not found.", 404);
          if (batch.status !== "executed") {
            return errorResponse("Only executed batches can be undone.", 409);
          }
          const result = await imap.undoActionBatch(batch);
          const updated = repo.getActionBatchDetail(batchId);
          broadcast("batch_undone", { batch_id: batchId, result });
          return jsonResponse({ ok: true, result, batch: updated });
        }

        const batchDismissMatch = path.match(
          /^\/api\/batches\/([^/]+)\/dismiss$/
        );
        if (req.method === "POST" && batchDismissMatch) {
          const batchId = decodeURIComponent(batchDismissMatch[1]!);
          const ok = repo.markBatchDismissed(batchId);
          if (!ok) return errorResponse("Pending batch not found.", 404);
          broadcast("batch_updated", { batch_id: batchId });
          return jsonResponse({ ok: true });
        }

        // ---------- On-Demand Email Preview Fetch ----------
        if (req.method === "POST" && path === "/api/messages/preview") {
          const body = (await req.json()) as {
            account_id?: string;
            folder?: string;
            uid?: number;
          };
          if (!body.account_id || !body.uid) {
            return errorResponse("account_id and uid are required.", 400);
          }
          const folder = body.folder ?? "INBOX";
          const res = await imap.fetchEphemeralSnippets(
            body.account_id,
            folder,
            [Number(body.uid)],
            { max_chars: 2000 }
          );
          const snippet = res.snippets[0] ?? null;
          return jsonResponse({
            ok: true,
            preview: snippet,
            paused_for_bandwidth: res.paused_for_bandwidth,
          });
        }

        // ---------- Sender Rules (Whitelist) ----------
        if (req.method === "GET" && path === "/api/rules") {
          const accountId = url.searchParams.get("account_id");
          return jsonResponse({
            ok: true,
            rules: repo.listSenderRules(accountId),
          });
        }

        if (req.method === "POST" && path === "/api/rules") {
          const body = (await req.json()) as {
            account_id?: string | null;
            pattern?: string;
            rule_type?: SenderRuleType;
            note?: string;
          };
          if (!body.pattern) return errorResponse("pattern is required.", 400);
          const rule = repo.addSenderRule({
            account_id: body.account_id ?? null,
            pattern: body.pattern,
            rule_type: body.rule_type ?? "whitelist",
            note: body.note ?? "",
            created_by: "user",
          });
          broadcast("rules_updated", { rule });
          return jsonResponse({ ok: true, rule }, 201);
        }

        const ruleDelMatch = path.match(/^\/api\/rules\/(\d+)$/);
        if (req.method === "DELETE" && ruleDelMatch) {
          const id = Number(ruleDelMatch[1]);
          const ok = repo.removeSenderRule(id);
          broadcast("rules_updated", { removed_id: id });
          return jsonResponse({ ok });
        }

        // ---------- Ephemeral Cache Purge ----------
        if (req.method === "POST" && path === "/api/cache/purge") {
          const body = (await req.json().catch(() => ({}))) as {
            account_id?: string | null;
            mode?: "expired" | "all_bodies";
          };
          const purged = repo.purgeEphemeralBodies(
            body.account_id ?? null,
            body.mode ?? "all_bodies"
          );
          return jsonResponse({ ok: true, purged_rows: purged });
        }

        return errorResponse(`Not found: ${req.method} ${path}`, 404);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return errorResponse(message, 500);
      }
    },
  });

  actualPort = server.port ?? requestedPort;
  const daemonUrl = `http://${host}:${actualPort}`;

  return {
    server,
    url: daemonUrl,
    port: actualPort,
    repo,
    secrets,
    imap,
    decisions,
    janitor,
    paths,
    async stop() {
      janitor.stop();
      for (const ctrl of sseClients) {
        try {
          ctrl.close();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      server.stop(true);
      await imap.closeAll();
      db.close();
    },
  };
}
