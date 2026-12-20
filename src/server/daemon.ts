import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EphemeralJanitor } from "../db/janitor.ts";
import { TriageRepository } from "../db/repository.ts";
import { openDatabase } from "../db/schema.ts";
import { DecisionsRunner, type FetchLike } from "../decisions/client.ts";
import { ConflictError, ImapEngine } from "../imap/engine.ts";
import type { ImapEngineInterface, ImapFolderInfo } from "../imap/types.ts";
import { invokeMcpTool } from "../mcp/tools.ts";
import {
  accountSecretKey,
  createSecretStore,
  GEMINI_API_KEY_SECRET,
  type SecretStore,
} from "../platform/secrets.ts";
import { atomicWriteFile } from "../platform/vault-local.ts";
import {
  ensureAppDirs,
  resolveAppPaths,
  type AppPaths,
} from "../shared/paths.ts";
import {
  BANDWIDTH_HARD_PAUSE_BYTES,
  BANDWIDTH_WARN_BYTES,
  type AuthType,
  type BatchStatus,
  type SenderRuleType,
  type ShuffleLens,
  type ShuffleScope,
} from "../shared/types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..", "..");

const SESSION_IDLE_MS = 30 * 60_000;
const SESSION_MAX_MS = 12 * 60 * 60_000;

export interface DaemonOptions {
  port?: number;
  host?: string;
  dataDir?: string;
  secrets?: SecretStore;
  imapEngine?: ImapEngineInterface;
  decisionsFetch?: FetchLike;
  rejectUnauthorizedTls?: boolean;
  /** Test-only flag allowing plaintext local TCP to MockImapServer on 127.0.0.1. */
  allowInsecureLocalImapTest?: boolean;
  /** Deterministic human unlock code (for tray stdin-control or tests). Never expose via CLI flag/env. */
  uiUnlockCode?: string;
  /** Serialized delay on wrong unlock code (ms). Default 800ms. */
  unlockThrottleMs?: number;
  /** Optional callback invoked when authenticated graceful shutdown is requested. */
  onShutdownRequested?: () => void;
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
  mcpToken: string;
  uiUnlockCode: string;
  stop: () => Promise<void>;
}

interface HumanSession {
  createdAt: number;
  lastUsed: number;
  sseControllers: Set<ReadableStreamDefaultController<Uint8Array>>;
}

function assertLoopbackBindHost(host: string): string {
  const h = host.trim().toLowerCase();
  if (h === "127.0.0.1" || h === "localhost" || h === "::1") {
    return h;
  }
  throw new Error(
    `Refusing to bind non-loopback host "${host}". Email Triage only listens on loopback (127.0.0.1, localhost, or ::1).`
  );
}

/**
 * Exact loopback Host header validation (supports IPv4, localhost, and bracketed IPv6 [::1]:port).
 */
export function isLoopbackHost(
  hostHeader: string | null,
  expectedPort?: number
): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();

  let hostname: string;
  let portStr: string | null = null;

  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx < 0) return false;
    hostname = trimmed.slice(0, closeIdx + 1); // e.g. "[::1]"
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.startsWith(":")) portStr = rest.slice(1);
    else if (rest.length > 0) return false;
  } else {
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx >= 0) {
      hostname = trimmed.slice(0, colonIdx);
      portStr = trimmed.slice(colonIdx + 1);
      if (portStr.includes(":")) return false;
    } else {
      hostname = trimmed;
    }
  }

  const validHost =
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "[::1]";
  if (!validHost) return false;

  if (expectedPort !== undefined && portStr !== null) {
    return Number(portStr) === expectedPort;
  }
  return true;
}

export function isAllowedBrowserOrigin(
  origin: string | null,
  port: number
): boolean {
  if (!origin) return false;
  return (
    origin === `http://127.0.0.1:${port}` ||
    origin === `http://localhost:${port}` ||
    origin === `http://[::1]:${port}`
  );
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function normalizeUnlockCode(raw: string): string {
  return raw.replace(/[\s-]+/g, "").trim().toUpperCase();
}

export function formatUnlockCode(hex8: string): string {
  const clean = normalizeUnlockCode(hex8);
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

function errorResponse(message: string, status = 400): Response {
  return jsonResponse({ ok: false, error: message }, status);
}

function maskSecretLast4(secret: string | null): string | null {
  if (!secret) return null;
  if (secret.length <= 4) return "••••••••";
  return `••••••••••••${secret.slice(-4)}`;
}

function extractBearerToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (!auth) return null;
  const m = auth.match(/^Bearer\s+(\S+)$/i);
  return m?.[1] ?? null;
}

const PARENT_PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https: http:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export async function startDaemon(opts?: DaemonOptions): Promise<RunningDaemon> {
  const host = assertLoopbackBindHost(opts?.host ?? "127.0.0.1");
  const paths = resolveAppPaths(opts?.dataDir);
  ensureAppDirs(paths);

  const requestedPort = opts?.port ?? 4820;
  let actualPort = requestedPort;
  let ready = false;
  let draining = false;
  let stopping = false;

  // Separate credentials:
  // 1. mcpToken: stage-only agent credential written 0600 to daemon.token AFTER port bind (R2-02)
  // 2. uiUnlockCode: human-only startup code kept ONLY in RAM (never written to disk)
  const mcpToken = randomBytes(32).toString("hex");
  const rawUnlockCode = opts?.uiUnlockCode
    ? normalizeUnlockCode(opts.uiUnlockCode)
    : randomBytes(4).toString("hex").toUpperCase();
  const formattedUnlockCode = formatUnlockCode(rawUnlockCode);
  const unlockThrottleMs = opts?.unlockThrottleMs ?? 800;

  // In-memory human browser sessions (origin+port-scoped via Bearer header, never cookies!)
  const humanSessions = new Map<string, HumanSession>();
  const deletingAccounts = new Set<string>();
  let unlockAttemptChain: Promise<void> = Promise.resolve();
  let pendingUnlockAttempts = 0;

  const sseClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();

  const pruneExpiredSessions = () => {
    const now = Date.now();
    for (const [token, sess] of humanSessions) {
      if (
        now - sess.lastUsed > SESSION_IDLE_MS ||
        now - sess.createdAt > SESSION_MAX_MS
      ) {
        for (const ctrl of sess.sseControllers) {
          try {
            ctrl.close();
          } catch {
            // ignore
          }
          sseClients.delete(ctrl);
        }
        humanSessions.delete(token);
      }
    }
  };

  const broadcast = (event: string, payload: unknown) => {
    // R2-14a: Prune expired sessions and close their SSE streams before broadcasting
    pruneExpiredSessions();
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

  const validateHumanSession = (token: string | null): HumanSession | null => {
    if (!token) return null;
    const sess = humanSessions.get(token);
    if (!sess) return null;
    const now = Date.now();
    if (
      now - sess.lastUsed > SESSION_IDLE_MS ||
      now - sess.createdAt > SESSION_MAX_MS
    ) {
      for (const ctrl of sess.sseControllers) {
        try {
          ctrl.close();
        } catch {
          // ignore
        }
        sseClients.delete(ctrl);
      }
      humanSessions.delete(token);
      return null;
    }
    sess.lastUsed = now;
    return sess;
  };

  const isMcpAuthorized = (req: Request): boolean => {
    const bearer = extractBearerToken(req);
    return bearer !== null && safeEqualString(bearer, mcpToken);
  };

  // Late-initialized resources (populated strictly AFTER Bun.serve binds the port & acquires daemon.lock, R2-02, R3-06)
  const lockPath = join(paths.configDir, "daemon.lock");
  let lockOwned = false;
  let inFlightRequests = 0;
  let db!: ReturnType<typeof openDatabase>;
  let repo!: TriageRepository;
  let secrets!: SecretStore;
  let imap!: ImapEngineInterface;
  let decisions!: DecisionsRunner;
  let janitor!: EphemeralJanitor;
  const folderListCache = new Map<
    string,
    { fetchedAt: number; provider_kind: string; folders: ImapFolderInfo[] }
  >();
  const FOLDER_CACHE_TTL_MS = 60_000;

  const acquireDataDirLock = (port: number) => {
    const payload = JSON.stringify({ pid: process.pid, port, started_at: new Date().toISOString() });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        try {
          writeSync(fd, payload, 0, "utf8");
        } finally {
          closeSync(fd);
        }
        lockOwned = true;
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") throw err;
        // Check whether the lock holder PID is still alive
        let existingPid: number | null = null;
        let existingPort: number | null = null;
        try {
          const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as {
            pid?: unknown;
            port?: unknown;
          };
          if (typeof parsed.pid === "number" && parsed.pid > 0) {
            existingPid = parsed.pid;
          }
          if (typeof parsed.port === "number") {
            existingPort = parsed.port;
          }
        } catch {
          // Malformed lock file — treat as live unless removed manually
        }
        let pidAlive = true;
        if (existingPid !== null) {
          try {
            process.kill(existingPid, 0);
            pidAlive = true;
          } catch (killErr) {
            if ((killErr as NodeJS.ErrnoException)?.code === "ESRCH") {
              pidAlive = false;
            }
          }
        }
        if (!pidAlive && attempt === 0) {
          try {
            unlinkSync(lockPath);
          } catch {
            // ignore race
          }
          continue;
        }
        throw new Error(
          `Another Email Triage daemon (pid=${existingPid ?? "unknown"}, port=${existingPort ?? "unknown"}) already owns data directory "${paths.dataDir}".`
        );
      }
    }
  };

  const releaseDataDirLock = () => {
    if (!lockOwned) return;
    lockOwned = false;
    try {
      if (existsSync(lockPath)) unlinkSync(lockPath);
    } catch {
      // ignore
    }
  };

  const stopFn = async () => {
    if (stopping) return;
    stopping = true;
    draining = true;
    janitor?.stop();
    for (const ctrl of sseClients) {
      try {
        ctrl.close();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    humanSessions.clear();
    // R2-09a / R3-12b: Drain all active IMAP operations AND admitted in-flight HTTP handlers
    // BEFORE closing HTTP & DB so no handler resumes after db.close()!
    try {
      const waitInFlight = async () => {
        const deadline = Date.now() + 15_000;
        while (inFlightRequests > 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
      };
      const closeImapBounded = async () => {
        if (!imap) return;
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
          await Promise.race([
            imap.closeAll(),
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                imap.forceCloseAll?.();
                resolve();
              }, 8_000);
              (timer as { unref?: () => void }).unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      await Promise.all([closeImapBounded(), waitInFlight()]);
    } finally {
      server.stop(true);
      try {
        db?.close();
      } catch {
        // ignore
      }
      try {
        if (existsSync(paths.tokenPath)) unlinkSync(paths.tokenPath);
      } catch {
        // ignore
      }
      releaseDataDirLock();
    }
  };

  const server = Bun.serve({
    hostname: host,
    port: requestedPort,
    idleTimeout: 120,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;

      if (draining) {
        return jsonResponse(
          { ok: false, draining: true, error: "Daemon is draining active operations." },
          503
        );
      }
      if (!ready) {
        return jsonResponse(
          { ok: false, starting: true, error: "Daemon is starting up." },
          503
        );
      }

      const trackInFlight = path !== "/api/shutdown" && path !== "/api/events";
      if (trackInFlight) inFlightRequests++;
      try {
        return await handleRequest(req, url, path);
      } finally {
        if (trackInFlight) inFlightRequests--;
      }
    },
  });

  async function handleRequest(req: Request, url: URL, path: string): Promise<Response> {
      // 1. Strict loopback Host validation on every request (F26a-1, F26a-2)
      if (!isLoopbackHost(req.headers.get("host"), actualPort)) {
        return errorResponse("Forbidden host header.", 403);
      }

      // 2. Block foreign browser origins on every non-GET/HEAD request
      const origin = req.headers.get("origin");
      if (
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        origin !== null &&
        !isAllowedBrowserOrigin(origin, actualPort)
      ) {
        return errorResponse("Cross-origin mutation blocked.", 403);
      }

      try {
        // ---------- Public Static Web UI Shell (contains ZERO private data) ----------
        if (req.method === "GET" && (path === "/" || path === "/index.html")) {
          const htmlPath = join(PROJECT_ROOT, "src", "ui", "index.html");
          return new Response(readFileSync(htmlPath, "utf8"), {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "content-security-policy": PARENT_PAGE_CSP,
              "x-content-type-options": "nosniff",
              "referrer-policy": "no-referrer",
            },
          });
        }
        if (req.method === "GET" && path === "/styles.css") {
          const cssPath = join(PROJECT_ROOT, "src", "ui", "styles.css");
          return new Response(readFileSync(cssPath, "utf8"), {
            headers: {
              "content-type": "text/css; charset=utf-8",
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            },
          });
        }
        if ((req.method === "GET" || req.method === "HEAD") && path === "/favicon.svg") {
          const svgPath = join(PROJECT_ROOT, "src", "ui", "favicon.svg");
          return new Response(req.method === "HEAD" ? null : readFileSync(svgPath, "utf8"), {
            headers: {
              "content-type": "image/svg+xml; charset=utf-8",
              "cache-control": "no-cache",
              "x-content-type-options": "nosniff",
            },
          });
        }
        if ((req.method === "GET" || req.method === "HEAD") && path === "/favicon.ico") {
          const icoPath = join(PROJECT_ROOT, "src", "ui", "favicon.ico");
          return new Response(req.method === "HEAD" ? null : readFileSync(icoPath), {
            headers: {
              "content-type": "image/x-icon",
              "cache-control": "no-cache",
              "x-content-type-options": "nosniff",
            },
          });
        }
        if ((req.method === "GET" || req.method === "HEAD") && path === "/apple-touch-icon.png") {
          const pngPath = join(PROJECT_ROOT, "src", "ui", "apple-touch-icon.png");
          return new Response(req.method === "HEAD" ? null : readFileSync(pngPath), {
            headers: {
              "content-type": "image/png",
              "cache-control": "no-cache",
              "x-content-type-options": "nosniff",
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
                "x-content-type-options": "nosniff",
              },
            });
          }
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
              "x-content-type-options": "nosniff",
            },
          });
        }

        // ---------- Public Minimal Liveness / Auth Routes ----------
        if (req.method === "GET" && path === "/api/health") {
          const bearer = extractBearerToken(req);
          const session = validateHumanSession(bearer);
          if (!session) {
            // Unauthenticated callers only receive minimal liveness (F01b, F26b)
            return jsonResponse({
              ok: true,
              version: "0.1.0",
              daemon_url: `http://${host === "::1" ? "[::1]" : host}:${actualPort}`,
              platform: process.platform,
              is_wsl: Boolean(process.env["WSL_DISTRO_NAME"]),
              unlocked: false,
            });
          }
          const apiKey = await decisions.getApiKey();
          const activity = repo.listMcpActivity(10);
          return jsonResponse({
            ok: true,
            version: "0.1.0",
            daemon_url: `http://${host === "::1" ? "[::1]" : host}:${actualPort}`,
            secret_backend: secrets.backendName,
            active_imap_connections: imap.getActiveConnectionCount(),
            decisions_api_configured: Boolean(apiKey),
            decisions_api_masked: maskSecretLast4(apiKey),
            bandwidth_warn_bytes: BANDWIDTH_WARN_BYTES,
            bandwidth_pause_bytes: BANDWIDTH_HARD_PAUSE_BYTES,
            mcp_activity: activity,
            mcp_bridge: {
              command: process.execPath,
              args_prefix: [
                "run",
                join(PROJECT_ROOT, "src", "mcp", "stdio-bridge.ts"),
                "--token-file",
                paths.tokenPath,
              ],
            },
            platform: process.platform,
            is_wsl: Boolean(process.env["WSL_DISTRO_NAME"]),
            unlocked: true,
          });
        }

        if (req.method === "GET" && path === "/api/auth/status") {
          const session = validateHumanSession(extractBearerToken(req));
          return jsonResponse({ ok: true, unlocked: Boolean(session) });
        }

        if (req.method === "POST" && path === "/api/auth/unlock") {
          if (!isAllowedBrowserOrigin(origin, actualPort)) {
            return errorResponse(
              "Unlock requires a same-origin local browser request.",
              403
            );
          }
          const body = (await req.json().catch(() => ({}))) as {
            code?: string;
          };
          const supplied = normalizeUnlockCode(String(body.code ?? ""));

          // R2-23b: Bound pending unlock throttle queue depth to avoid unbounded stalling
          if (pendingUnlockAttempts >= 10) {
            return errorResponse(
              "Too many concurrent unlock attempts. Wait a moment and try again.",
              429
            );
          }

          // Serialize unlock attempts with a fixed failure throttle (no global lockout DoS!)
          pendingUnlockAttempts++;
          let matched = false;
          try {
            const attempt = unlockAttemptChain.then(async () => {
              if (
                supplied.length === rawUnlockCode.length &&
                safeEqualString(supplied, rawUnlockCode)
              ) {
                matched = true;
                return;
              }
              if (unlockThrottleMs > 0) {
                await new Promise((r) => setTimeout(r, unlockThrottleMs));
              }
            });
            unlockAttemptChain = attempt.catch(() => undefined);
            await attempt;
          } finally {
            pendingUnlockAttempts--;
          }

          if (!matched) {
            return errorResponse("Invalid unlock code.", 401);
          }

          const sessionToken = randomBytes(32).toString("hex");
          const now = Date.now();
          humanSessions.set(sessionToken, {
            createdAt: now,
            lastUsed: now,
            sseControllers: new Set(),
          });
          return jsonResponse({ ok: true, session_token: sessionToken });
        }

        if (req.method === "POST" && path === "/api/auth/lock") {
          const bearer = extractBearerToken(req);
          if (bearer) {
            const sess = humanSessions.get(bearer);
            if (sess) {
              for (const ctrl of sess.sseControllers) {
                try {
                  ctrl.close();
                } catch {
                  // ignore
                }
                sseClients.delete(ctrl);
              }
              humanSessions.delete(bearer);
            }
          }
          return jsonResponse({ ok: true });
        }

        // ---------- Agent-Authorized Routes (MCP Token ONLY — NEVER UI Mutations!) ----------
        if (req.method === "POST" && path === "/api/mcp/call") {
          if (!isMcpAuthorized(req)) {
            return errorResponse(
              "Unauthorized: valid MCP bearer token required.",
              401
            );
          }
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

        if (req.method === "POST" && path === "/api/shutdown") {
          const bearer = extractBearerToken(req);
          const isHuman = Boolean(validateHumanSession(bearer));
          const isMcp = isMcpAuthorized(req);
          if (!isHuman && !isMcp) {
            return errorResponse("Unauthorized shutdown request.", 401);
          }
          // Schedule clean drain & exit right after sending 200 OK
          setTimeout(() => {
            if (opts?.onShutdownRequested) {
              opts.onShutdownRequested();
            } else {
              void stopFn();
            }
          }, 25);
          return jsonResponse({ ok: true, shutting_down: true });
        }

        // ---------- Human-Authorized UI Routes (Session Token Required!) ----------
        const reqToken =
          path === "/api/events"
            ? url.searchParams.get("s") ?? extractBearerToken(req)
            : extractBearerToken(req);

        // Explicitly distinguish MCP token trying to access human routes (403) vs unauthenticated (401)
        if (reqToken && safeEqualString(reqToken, mcpToken)) {
          return errorResponse(
            "Forbidden: MCP agent credentials cannot access human Review UI endpoints.",
            403
          );
        }

        const humanSession = validateHumanSession(reqToken);
        if (!humanSession) {
          return errorResponse(
            "Unauthorized: unlock the Review UI with the startup unlock code first.",
            401
          );
        }

        // Require exact local browser Origin on all human mutation endpoints
        if (
          req.method !== "GET" &&
          req.method !== "HEAD" &&
          !isAllowedBrowserOrigin(origin, actualPort)
        ) {
          return errorResponse(
            "Browser Origin header required for human mutations.",
            403
          );
        }

        // ---------- Live SSE Stream (Authenticated) ----------
        if (req.method === "GET" && path === "/api/events") {
          let controllerRef: ReadableStreamDefaultController<Uint8Array> | null =
            null;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controllerRef = controller;
              sseClients.add(controller);
              humanSession.sseControllers.add(controller);
              controller.enqueue(
                encoder.encode(
                  `event: connected\ndata: ${JSON.stringify({ ok: true, port: actualPort })}\n\n`
                )
              );
            },
            cancel() {
              if (controllerRef) {
                sseClients.delete(controllerRef);
                humanSession.sseControllers.delete(controllerRef);
              }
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

        // ---------- Accounts CRUD & Connection Test ----------
        if (req.method === "GET" && path === "/api/accounts") {
          const accounts = repo.listAccounts().map((a) => ({
            ...a,
            sent_sync_verified: repo.getSentSyncStatus(a.id).verified,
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
            delete_mode?: string;
            verify?: boolean;
          };
          if (!body.username || !body.password) {
            return errorResponse(
              "Email address and App Password are required.",
              400
            );
          }
          // F12: Remove permanent expunge completely!
          if (body.delete_mode && body.delete_mode !== "trash") {
            return errorResponse(
              'Permanent deletion ("expunge") is disabled for safety. Only recoverable "trash" mode is supported.',
              400
            );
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
          });

          let verification = null;
          if (body.verify !== false) {
            try {
              verification = await imap.verifyAndDiscover(
                account,
                body.password
              );
            } catch (err) {
              repo.deleteAccount(account.id);
              await secrets.delete(secretRef).catch(() => undefined);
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
          folderListCache.delete(accountId);
          broadcast("accounts_updated", { account_id: accountId });
          return jsonResponse({ ok: true, verification });
        }

        const acctFoldersMatch = path.match(
          /^\/api\/accounts\/([^/]+)\/folders$/
        );
        if (req.method === "GET" && acctFoldersMatch) {
          const accountId = decodeURIComponent(acctFoldersMatch[1]!);
          const account = repo.getAccount(accountId);
          if (!account) return errorResponse("Account not found.", 404);
          const forceRefresh =
            url.searchParams.get("refresh") === "1" ||
            url.searchParams.get("refresh") === "true";
          const cached = folderListCache.get(accountId);
          if (
            !forceRefresh &&
            cached &&
            Date.now() - cached.fetchedAt < FOLDER_CACHE_TTL_MS
          ) {
            return jsonResponse({
              ok: true,
              account_id: accountId,
              provider_kind: cached.provider_kind,
              folders: cached.folders,
              cached: true,
            });
          }
          const res = await imap.listFolders(accountId);
          folderListCache.set(accountId, {
            fetchedAt: Date.now(),
            provider_kind: res.provider_kind,
            folders: res.folders,
          });
          return jsonResponse({
            ok: true,
            account_id: res.account_id,
            provider_kind: res.provider_kind,
            folders: res.folders,
            cached: false,
          });
        }

        const acctDelMatch = path.match(/^\/api\/accounts\/([^/]+)$/);
        if (req.method === "DELETE" && acctDelMatch) {
          const accountId = decodeURIComponent(acctDelMatch[1]!);
          const account = repo.getAccount(accountId);
          if (!account) return errorResponse("Account not found.", 404);
          if (
            deletingAccounts.has(accountId) ||
            repo.hasActiveBatchForAccount(accountId)
          ) {
            return errorResponse(
              "Cannot remove account while a batch is executing or undoing.",
              409
            );
          }
          deletingAccounts.add(accountId);
          try {
            await imap.closeAccount(accountId);
            if (repo.hasActiveBatchForAccount(accountId)) {
              return errorResponse(
                "Cannot remove account while a batch is executing or undoing.",
                409
              );
            }
            await secrets.delete(account.secret_ref);
            repo.deleteAccount(accountId);
            folderListCache.delete(accountId);
            broadcast("accounts_updated", { account_id: accountId });
            return jsonResponse({ ok: true });
          } finally {
            deletingAccounts.delete(accountId);
          }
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
            masked: maskSecretLast4(rawKey),
          });
        }

        // ---------- Batches: List, Detail, Exclude, Approve/Execute, Undo, Dismiss ----------
        if (req.method === "GET" && path === "/api/batches") {
          const accountId = url.searchParams.get("account_id") || undefined;
          const status = url.searchParams.get("status") as BatchStatus | null;
          const summaryOnly =
            url.searchParams.get("summary") === "1" ||
            url.searchParams.get("summary") === "true";
          const batches = summaryOnly
            ? repo.listActionBatchSummaries(accountId, status ?? undefined)
            : repo.listActionBatches(accountId, status ?? undefined);
          return jsonResponse({ ok: true, batches });
        }

        const batchDetailMatch = path.match(/^\/api\/batches\/([^/]+)$/);
        if (req.method === "GET" && batchDetailMatch) {
          const batchId = decodeURIComponent(batchDetailMatch[1]!);
          const includeBodies =
            url.searchParams.get("include_bodies") !== "0" &&
            url.searchParams.get("include_bodies") !== "false";
          const batch = repo.getActionBatchDetail(batchId, { includeBodies });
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
          const res = repo.toggleBatchItemExcluded(
            batchId,
            body.folder ?? "INBOX",
            Number(body.uid),
            Boolean(body.excluded)
          );
          if (!res.ok) {
            return errorResponse(
              res.error ?? "Batch item not found or cannot be modified.",
              res.conflict ? 409 : 404
            );
          }
          const batch = repo.getActionBatchDetail(batchId, {
            includeBodies: false,
          });
          broadcast("batch_updated", { batch_id: batchId });
          return jsonResponse({ ok: true, batch });
        }

        const batchManualTrashMatch = path.match(
          /^\/api\/batches\/([^/]+)\/items\/manual-trash$/
        );
        if (req.method === "POST" && batchManualTrashMatch) {
          const sourceBatchId = decodeURIComponent(batchManualTrashMatch[1]!);
          const body = (await req.json()) as {
            folder?: string;
            uid?: number;
            uidvalidity?: number;
          };
          const uid = Number(body.uid);
          const expectedUv = Number(body.uidvalidity);
          if (!Number.isInteger(uid) || uid <= 0) {
            return errorResponse("Positive integer uid is required.", 400);
          }
          if (!Number.isInteger(expectedUv) || expectedUv <= 0) {
            return errorResponse(
              "Positive integer uidvalidity matching the displayed message is required.",
              400
            );
          }
          const srcDetail = repo.getActionBatchDetail(sourceBatchId, {
            includeBodies: false,
          });
          if (!srcDetail) return errorResponse("Batch not found.", 404);
          if (deletingAccounts.has(srcDetail.account_id)) {
            return errorResponse("Account is currently being removed.", 409);
          }
          const res = repo.divertItemToManualTrash({
            account_id: srcDetail.account_id,
            source_batch_id: sourceBatchId,
            folder: body.folder ?? "INBOX",
            uid,
            expected_uidvalidity: expectedUv,
          });
          broadcast("batch_updated", { batch_id: sourceBatchId });
          broadcast("batch_updated", { batch_id: res.manual_trash_batch.id });
          return jsonResponse({ ok: true, ...res });
        }

        const batchRestoreAllMatch = path.match(
          /^\/api\/batches\/([^/]+)\/items\/restore-all$/
        );
        if (req.method === "POST" && batchRestoreAllMatch) {
          const batchId = decodeURIComponent(batchRestoreAllMatch[1]!);
          const res = repo.restoreAllExcludedInBatch(batchId);
          if (!res.ok) {
            return errorResponse(
              res.error ?? "Cannot restore items in this batch.",
              res.conflict ? 409 : 404
            );
          }
          const batch = repo.getActionBatchDetail(batchId, {
            includeBodies: false,
          });
          broadcast("batch_updated", { batch_id: batchId });
          return jsonResponse({
            ok: true,
            restored_count: res.restored_count,
            blocked_count: res.blocked_count,
            batch,
          });
        }

        const batchExecuteMatch = path.match(
          /^\/api\/batches\/([^/]+)\/execute$/
        );
        if (req.method === "POST" && batchExecuteMatch) {
          const batchId = decodeURIComponent(batchExecuteMatch[1]!);
          const body = (await req.json().catch(() => ({}))) as {
            expected_revision?: string;
          };
          const expectedRevision =
            typeof body?.expected_revision === "string"
              ? body.expected_revision.trim()
              : "";
          if (!expectedRevision) {
            return errorResponse(
              "Missing expected_revision: refresh the Review UI so your approval is bound to the exact batch contents you reviewed.",
              409
            );
          }
          const detail = repo.getActionBatchDetail(batchId);
          if (detail && deletingAccounts.has(detail.account_id)) {
            return errorResponse("Account is currently being removed.", 409);
          }
          // Disable request idle timeout for large chunked IMAP executions (B5)
          server.timeout(req, 0);
          const isUserManualTrash = Boolean(
            detail &&
              detail.created_by === "user" &&
              detail.action_type === "trash"
          );
          const result = await imap.executeActionBatch(batchId, {
            expectedRevision,
            bypassAiProtection: isUserManualTrash,
            onProgress: (progress) => {
              broadcast("batch_progress", progress);
            },
          });
          const updated = repo.getActionBatchDetail(batchId);
          if (
            updated &&
            (updated.action_type === "rename_label" ||
              updated.action_type === "label" ||
              updated.action_type === "relabel" ||
              updated.action_type === "label_and_archive")
          ) {
            folderListCache.delete(updated.account_id);
          }
          broadcast("batch_executed", { batch_id: batchId, result });
          return jsonResponse({ ok: true, result, batch: updated });
        }

        const batchUndoMatch = path.match(/^\/api\/batches\/([^/]+)\/undo$/);
        if (req.method === "POST" && batchUndoMatch) {
          const batchId = decodeURIComponent(batchUndoMatch[1]!);
          const detail = repo.getActionBatchDetail(batchId);
          if (detail && deletingAccounts.has(detail.account_id)) {
            return errorResponse("Account is currently being removed.", 409);
          }
          server.timeout(req, 0);
          const result = await imap.undoActionBatch(batchId);
          const updated = repo.getActionBatchDetail(batchId);
          if (updated && updated.action_type === "rename_label") {
            folderListCache.delete(updated.account_id);
          }
          broadcast("batch_undone", { batch_id: batchId, result });
          return jsonResponse({ ok: true, result, batch: updated });
        }

        const batchDismissMatch = path.match(
          /^\/api\/batches\/([^/]+)\/dismiss$/
        );
        if (req.method === "POST" && batchDismissMatch) {
          const batchId = decodeURIComponent(batchDismissMatch[1]!);
          const ok = repo.markBatchDismissed(batchId);
          if (!ok) {
            return errorResponse(
              "Batch cannot be dismissed (not found or no longer pending).",
              409
            );
          }
          broadcast("batch_updated", { batch_id: batchId });
          return jsonResponse({ ok: true });
        }

        // ---------- On-Demand Email Preview Fetch (Cache Read + Live IMAP Fetch) ----------
        if (req.method === "GET" && path === "/api/messages/preview") {
          const accountId = url.searchParams.get("account_id") || "";
          const folder = url.searchParams.get("folder") || "INBOX";
          const uid = Number(url.searchParams.get("uid") || "0");
          const uvParam = url.searchParams.get("uidvalidity");
          const uidvalidity = uvParam ? Number(uvParam) : undefined;
          if (!accountId || !Number.isInteger(uid) || uid <= 0) {
            return errorResponse("account_id and positive integer uid are required.", 400);
          }
          const preview = repo.getEphemeralBody(
            accountId,
            folder,
            uid,
            uidvalidity && Number.isFinite(uidvalidity) ? uidvalidity : undefined
          );
          return jsonResponse({ ok: true, preview });
        }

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
            not_found_in_folder: !snippet && !res.paused_for_bandwidth,
          });
        }

        // ---------- Full-Body Reader Fetch (Reader Mode & Shuffle) ----------
        if (req.method === "POST" && path === "/api/messages/reader") {
          const body = (await req.json()) as {
            account_id?: string;
            folder?: string;
            uid?: number;
            uidvalidity?: number;
          };
          if (!body.account_id || !body.uid) {
            return errorResponse("account_id and uid are required.", 400);
          }
          const folder = body.folder ?? "INBOX";
          const uid = Number(body.uid);
          const expectedUidValidity = Number(body.uidvalidity);
          if (!Number.isInteger(uid) || uid <= 0) {
            return errorResponse("uid must be a positive integer.", 400);
          }
          if (!Number.isInteger(expectedUidValidity) || expectedUidValidity <= 0) {
            return errorResponse(
              "uidvalidity must be a positive integer matching the displayed message.",
              400
            );
          }

          if (typeof imap.fetchReaderBody === "function") {
            const reader = await imap.fetchReaderBody(
              body.account_id,
              folder,
              uid,
              expectedUidValidity
            );
            if (reader.uidvalidity_mismatch) {
              return jsonResponse(
                {
                  ok: false,
                  uidvalidity_mismatch: true,
                  error:
                    `Folder "${folder}" changed on the mail server (UIDVALIDITY mismatch). Reload and re-sync before viewing this email.`,
                },
                409
              );
            }
            return jsonResponse({ ok: true, reader });
          }

          // Graceful fallback for minimal mock IMAP engines in tests
          const fs = repo.getFolderState(body.account_id, folder);
          if (fs && fs.uidvalidity !== expectedUidValidity) {
            return jsonResponse(
              {
                ok: false,
                uidvalidity_mismatch: true,
                error:
                  `Folder "${folder}" changed on the mail server (UIDVALIDITY mismatch). Reload before viewing this email.`,
              },
              409
            );
          }
          const res = await imap.fetchEphemeralSnippets(
            body.account_id,
            folder,
            [uid],
            { max_chars: 2000 }
          );
          const sn = res.snippets[0] ?? null;
          if (sn && sn.uidvalidity !== expectedUidValidity) {
            return jsonResponse(
              {
                ok: false,
                uidvalidity_mismatch: true,
                error:
                  `Folder "${folder}" changed on the mail server (UIDVALIDITY mismatch). Reload before viewing this email.`,
              },
              409
            );
          }
          return jsonResponse({
            ok: true,
            reader: {
              account_id: body.account_id,
              folder,
              uid,
              uidvalidity: sn?.uidvalidity ?? expectedUidValidity,
              plain_text: sn?.plain_snippet ?? "",
              sanitized_html: sn?.sanitized_html ?? "",
              external_image_count: sn?.blocked_image_count ?? 0,
              trackers_blocked: 0,
              inline_image_count: 0,
              truncated: false,
              attachment_names: [],
              bytes_downloaded: res.bytes_downloaded,
              daily_bytes_remaining: res.daily_bytes_remaining,
              paused_for_bandwidth: res.paused_for_bandwidth,
              not_found_in_folder: !sn && !res.paused_for_bandwidth,
            },
          });
        }

        // ---------- Shuffle Random Slow-Triage Sampler ----------
        if (req.method === "POST" && path === "/api/shuffle/next") {
          const body = (await req.json()) as {
            account_id?: string;
            lens?: ShuffleLens;
            scope?: ShuffleScope;
            exclude_keys?: string[];
          };
          if (!body.account_id) {
            return errorResponse("account_id is required.", 400);
          }
          const acct = repo.getAccount(body.account_id);
          if (!acct) return errorResponse("Account not found.", 404);
          const allowedLenses = new Set<ShuffleLens>([
            "worth_a_look",
            "on_this_day",
            "five_plus_years",
            "surprise_me",
          ]);
          const lens: ShuffleLens =
            body.lens && allowedLenses.has(body.lens)
              ? body.lens
              : "worth_a_look";
          const scope: ShuffleScope = body.scope === "all" ? "all" : "inbox";
          const excludeKeys = Array.isArray(body.exclude_keys)
            ? body.exclude_keys.slice(-200).map(String)
            : [];
          const sample = repo.pickShuffleMessage(body.account_id, {
            lens,
            scope,
            exclude_keys: excludeKeys,
          });
          return jsonResponse({ ok: true, ...sample });
        }

        // ---------- Direct Single-Message Action (Reader & Shuffle, with full Undo) ----------
        if (req.method === "POST" && path === "/api/messages/action") {
          const body = (await req.json()) as {
            account_id?: string;
            folder?: string;
            uid?: number;
            uidvalidity?: number;
            action_type?: "trash" | "archive" | "label" | "label_and_archive";
            target_label?: string | null;
            source_batch_id?: string | null;
            origin?: "reader" | "shuffle";
          };
          if (!body.account_id || !body.uid || !body.action_type) {
            return errorResponse(
              "account_id, uid, and action_type are required.",
              400
            );
          }
          const allowedActions = new Set([
            "trash",
            "archive",
            "label",
            "label_and_archive",
          ]);
          if (!allowedActions.has(body.action_type)) {
            return errorResponse(
              `Unsupported single-message action_type "${String(body.action_type)}".`,
              400
            );
          }
          if (deletingAccounts.has(body.account_id)) {
            return errorResponse("Account is currently being removed.", 409);
          }
          const folder = (body.folder ?? "INBOX").trim() || "INBOX";
          const uid = Number(body.uid);
          const expectedUidValidity = Number(body.uidvalidity);
          if (!Number.isInteger(uid) || uid <= 0) {
            return errorResponse("uid must be a positive integer.", 400);
          }
          if (!Number.isInteger(expectedUidValidity) || expectedUidValidity <= 0) {
            return errorResponse(
              "uidvalidity must be a positive integer matching the displayed message.",
              400
            );
          }
          const origin = body.origin === "reader" ? "reader" : "shuffle";

          const singleBatch = repo.createDirectSingleActionBatch({
            account_id: body.account_id,
            folder,
            uid,
            expected_uidvalidity: expectedUidValidity,
            action_type: body.action_type,
            target_label: body.target_label ?? null,
            origin,
          });

          server.timeout(req, 0);
          let result;
          try {
            result = await imap.executeActionBatch(singleBatch.id, {
              expectedRevision: singleBatch.approval_revision,
              bypassAiProtection: true,
            });
          } catch (err) {
            // Never leave a failed 1-item direct action stranded as a pending batch in Review Queue
            repo.markBatchDismissed(singleBatch.id);
            throw err;
          }

          if (result.uidvalidity_mismatch && result.executed_count === 0) {
            return jsonResponse(
              {
                ok: false,
                uidvalidity_mismatch: true,
                result,
                error:
                  `Folder "${folder}" changed on the mail server (UIDVALIDITY mismatch). Reload and re-sync before acting on this message.`,
              },
              409
            );
          }

          const updatedBatch = repo.getActionBatchDetail(singleBatch.id);
          let affectedBatchIds: string[] = [];
          if (
            result.executed_count > 0 &&
            (body.action_type === "trash" ||
              body.action_type === "archive" ||
              body.action_type === "label_and_archive")
          ) {
            const actedUv = singleBatch.items[0]?.uidvalidity ?? 0;
            affectedBatchIds = repo.markPendingBatchItemsActed({
              account_id: body.account_id,
              folder,
              uid,
              uidvalidity: actedUv,
              exclude_batch_id: singleBatch.id,
              reason:
                origin === "reader"
                  ? "Acted on directly from Reader"
                  : "Acted on directly from Shuffle",
            });
          }

          if (
            result.executed_count > 0 &&
            (body.action_type === "label" ||
              body.action_type === "label_and_archive")
          ) {
            folderListCache.delete(body.account_id);
          }

          broadcast("batch_executed", {
            batch_id: singleBatch.id,
            result,
            origin,
          });
          for (const bid of affectedBatchIds) {
            broadcast("batch_updated", { batch_id: bid });
          }

          const sourceBatch =
            body.source_batch_id
              ? repo.getActionBatchDetail(body.source_batch_id, {
                  includeBodies: false,
                })
              : null;

          return jsonResponse({
            ok: true,
            result,
            batch: updatedBatch,
            source_batch: sourceBatch,
            affected_batch_ids: affectedBatchIds,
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
          broadcast("batch_updated", { reason: "rule_added" });
          return jsonResponse({ ok: true, rule }, 201);
        }

        const ruleDelMatch = path.match(/^\/api\/rules\/(\d+)$/);
        if (req.method === "DELETE" && ruleDelMatch) {
          const id = Number(ruleDelMatch[1]);
          const ok = repo.removeSenderRule(id, { actor: "user" });
          broadcast("rules_updated", { removed_id: id });
          broadcast("batch_updated", { reason: "rule_removed" });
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
          try {
            db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
          } catch {
            // ignore checkpoint contention
          }
          broadcast("cache_purged", { purged_rows: purged });
          return jsonResponse({ ok: true, purged_rows: purged });
        }

        return errorResponse(`Not found: ${req.method} ${path}`, 404);
      } catch (err) {
        if (err instanceof ConflictError) {
          return errorResponse(err.message, 409);
        }
        const message = err instanceof Error ? err.message : String(err);
        return errorResponse(message, 500);
      }
  }

  actualPort = server.port ?? requestedPort;

  // R2-02 / R3-06: Acquire exclusive dataDir lock & initialize DB/token STRICTLY AFTER port bind,
  // preventing both same-port and different-port second instances from clobbering a live daemon!
  try {
    acquireDataDirLock(actualPort);
    db = openDatabase(paths.dbPath);
    repo = new TriageRepository(db);
    repo.reconcileInterruptedBatchesOnStartup();

    secrets = opts?.secrets ?? createSecretStore(paths);
    imap =
      opts?.imapEngine ??
      new ImapEngine(repo, secrets, {
        rejectUnauthorized: opts?.rejectUnauthorizedTls ?? true,
        allowInsecureLocalTest: opts?.allowInsecureLocalImapTest ?? false,
      });
    decisions = new DecisionsRunner(
      repo,
      secrets,
      opts?.decisionsFetch ?? fetch
    );
    atomicWriteFile(paths.tokenPath, `${mcpToken}\n`, 0o600);
    janitor = new EphemeralJanitor(repo, 15 * 60_000, (purged) => {
      broadcast("cache_purged", { purged_rows: purged });
    });
    janitor.start();
    ready = true;
  } catch (err) {
    server.stop(true);
    try {
      db?.close();
    } catch {
      // ignore
    }
    releaseDataDirLock();
    throw err;
  }

  const hostDisplay = host === "::1" ? "[::1]" : host;
  const daemonUrl = `http://${hostDisplay}:${actualPort}`;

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
    mcpToken,
    uiUnlockCode: formattedUnlockCode,
    stop: stopFn,
  };
}
