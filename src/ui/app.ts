interface FolderState {
  folder: string;
  uidvalidity: number;
  total_messages: number;
  unseen_messages: number;
}

interface SyncMetrics {
  bytes_downloaded: number;
  headers_fetched: number;
  bodies_fetched: number;
  decisions_calls: number;
  decisions_input_tokens: number;
  decisions_cost_usd: number;
}

interface AccountInfo {
  id: string;
  label: string;
  imap_host: string;
  imap_port: number;
  username: string;
  provider_kind: string;
  trash_folder: string | null;
  sent_folder: string | null;
  archive_folder: string | null;
  last_connected_at: string | null;
  sent_sync_verified?: boolean;
  active_connections?: number;
  folders: FolderState[];
  today_metrics: SyncMetrics;
}

interface BatchItem {
  batch_id: string;
  account_id: string;
  folder: string;
  uid: number;
  uidvalidity: number;
  confidence: number | null;
  tier: string;
  category: string;
  reason: string;
  excluded: boolean;
  execution_state: string;
  last_error?: string | null;
  subject: string;
  sender_address: string;
  sender_domain: string;
  sent_at: string;
  size_bytes: number;
  has_attachments?: boolean;
  attachment_names?: string[];
  thread_key: string;
  has_user_reply: boolean;
  thread_message_count: number;
  has_cached_body: boolean;
  plain_snippet?: string;
  sanitized_html?: string;
  blocked_image_count?: number;
  expires_at?: string;
}

interface BatchDetail {
  id: string;
  account_id: string;
  title: string;
  action_type:
    | "trash"
    | "archive"
    | "label"
    | "remove_label"
    | "relabel"
    | "rename_label"
    | "label_and_archive";
  source_label: string | null;
  target_label: string | null;
  allow_expired_auth_cleanup?: boolean;
  summary_reason: string;
  status:
    | "pending"
    | "executing"
    | "executed"
    | "undoing"
    | "undone"
    | "dismissed";
  created_at: string;
  executed_at: string | null;
  undone_at: string | null;
  total_count: number;
  active_count: number;
  excluded_count: number;
  executed_count: number;
  failed_count: number;
  skipped_count: number;
  uncertain_count: number;
  high_certainty_count: number;
  escalated_count: number;
  unscored_count: number;
  replied_thread_count: number;
  primary_sender: string;
  oldest_sent_at?: string | null;
  newest_sent_at?: string | null;
  approval_revision: string;
  uidvalidity_verified: boolean;
  sent_sync_verified: boolean;
  sent_synced_at: string | null;
  items: BatchItem[];
}

type BatchSummary = Omit<BatchDetail, "items">;

interface CachedPreview {
  plain_snippet: string;
  sanitized_html: string;
  blocked_image_count: number;
  expires_at: string;
}

interface ReaderBodyData {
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
  paused_for_bandwidth: boolean;
  not_found_in_folder: boolean;
}

interface ImapFolderOption {
  path: string;
  name: string;
  special_use: string | null;
  is_system: boolean;
  cached_total_messages: number | null;
  last_synced_at: string | null;
}

type ShuffleLens =
  | "worth_a_look"
  | "on_this_day"
  | "five_plus_years"
  | "surprise_me";

type ShuffleScope = "inbox" | "all";

interface ShuffleMessage {
  account_id: string;
  folder: string;
  uid: number;
  uidvalidity: number;
  sender_address: string;
  sender_domain: string;
  subject: string;
  sent_at: string;
  size_bytes: number;
  has_attachments?: boolean;
  attachment_names?: string[];
  has_list_unsubscribe: boolean;
  has_user_reply: boolean;
  thread_message_count: number;
  year: number | null;
  years_ago: number | null;
}

interface BatchProgressInfo {
  batch_id: string;
  processed: number;
  total: number;
  executed: number;
  skipped: number;
  failed: number;
  uncertain: number;
}

interface SenderRule {
  id: number;
  account_id: string | null;
  pattern: string;
  rule_type: string;
  note: string;
  created_by: string;
  created_at: string;
}

interface McpActivity {
  id: number;
  client_name: string;
  tool_name: string;
  summary: string;
  created_at: string;
}

interface HealthData {
  version: string;
  daemon_url: string;
  secret_backend?: string;
  active_imap_connections?: number;
  decisions_api_configured?: boolean;
  decisions_api_masked?: string | null;
  bandwidth_warn_bytes?: number;
  bandwidth_pause_bytes?: number;
  mcp_activity?: McpActivity[];
  mcp_bridge?: {
    command: string;
    args_prefix: string[];
  };
  platform: string;
  is_wsl: boolean;
  unlocked?: boolean;
}

type TabName = "queue" | "shuffle" | "mcp" | "accounts" | "history";
type McpClientKey = "t3" | "claude" | "codex" | "antigravity";

interface AppState {
  sessionToken: string | null;
  unlockError: string | null;
  unlocking: boolean;
  tab: TabName;
  theme: "light" | "dark";
  health: HealthData | null;
  accounts: AccountInfo[];
  selectedAccountId: string | null;
  batches: BatchSummary[];
  batchDetails: Record<string, BatchDetail>;
  previewCache: Record<string, CachedPreview>;
  previewErrors: Record<string, string>;
  loadingBatchId: string | null;
  selectedBatchId: string | null;
  selectedItemKey: string | null;
  searchQuery: string;
  sidebarCollapsed: boolean;
  headerDetailsOpen: boolean;
  expandedHistoryBatchId: string | null;
  batchProgress: Record<string, BatchProgressInfo>;
  rules: SenderRule[];
  loadExternalImages: Record<string, boolean>;
  loadingPreviewKey: string | null;
  // Reader mode state
  readerBatchId: string | null;
  readerDrawerOpen: boolean;
  readerCache: Record<string, ReaderBodyData>;
  readerErrors: Record<string, string>;
  loadingReaderKey: string | null;
  readerReadKeys: Record<string, boolean>;
  readerAutoLoadImages: boolean;
  readerImagesPerMsg: Record<string, boolean>;
  busySingleAction: boolean;
  // Shuffle mode state
  shuffleLens: ShuffleLens;
  shuffleScope: ShuffleScope;
  shuffleMessage: ShuffleMessage | null;
  shufflePoolCount: number;
  shuffleMatchNote: string;
  shuffleScopeNote: string;
  shuffleLoading: boolean;
  shuffleSeenKeys: string[];
  shuffleStats: {
    revisited: number;
    archived: number;
    trashed: number;
    labeled: number;
  };
  // Searchable Label popover state
  foldersByAccount: Record<string, ImapFolderOption[]>;
  loadingFoldersAccountId: string | null;
  labelPopoverOpen: boolean;
  labelQuery: string;
  labelHighlightIdx: number;
  labelAlsoArchive: boolean;
  mcpClient: McpClientKey;
  mcpCopied: boolean;
  busyBatchId: string | null;
  confirmDismissBatchId: string | null;
  confirmDeleteAccountId: string | null;
  toast: { text: string; undoBatchId?: string } | null;
  accountFormMsg: { type: "ok" | "error"; text: string } | null;
  apiKeyMsg: { type: "ok" | "error"; text: string } | null;
  addingAccount: boolean;
  savingApiKey: boolean;
}

const prefersDark =
  typeof window !== "undefined" &&
  window.matchMedia?.("(prefers-color-scheme: dark)").matches;

const state: AppState = {
  sessionToken: sessionStorage.getItem("email-triage:session"),
  unlockError: null,
  unlocking: false,
  tab: "queue",
  theme:
    (localStorage.getItem("email-triage:theme") as "light" | "dark" | null) ??
    (prefersDark ? "dark" : "light"),
  health: null,
  accounts: [],
  selectedAccountId: localStorage.getItem("email-triage:selected-account") || null,
  batches: [],
  batchDetails: {},
  previewCache: {},
  previewErrors: {},
  loadingBatchId: null,
  selectedBatchId: null,
  selectedItemKey: null,
  searchQuery: "",
  sidebarCollapsed: localStorage.getItem("email-triage:sidebar-collapsed") === "1",
  headerDetailsOpen: false,
  expandedHistoryBatchId: null,
  batchProgress: {},
  rules: [],
  loadExternalImages: {},
  loadingPreviewKey: null,
  readerBatchId: null,
  readerDrawerOpen:
    localStorage.getItem("email-triage:reader-drawer") !== null
      ? localStorage.getItem("email-triage:reader-drawer") === "1"
      : typeof window !== "undefined" && window.innerWidth >= 820,
  readerCache: {},
  readerErrors: {},
  loadingReaderKey: null,
  readerReadKeys: {},
  readerAutoLoadImages:
    localStorage.getItem("email-triage:reader-autoload-images") === "1",
  readerImagesPerMsg: {},
  busySingleAction: false,
  shuffleLens: "worth_a_look",
  shuffleScope: "inbox",
  shuffleMessage: null,
  shufflePoolCount: 0,
  shuffleMatchNote: "",
  shuffleScopeNote: "",
  shuffleLoading: false,
  shuffleSeenKeys: [],
  shuffleStats: { revisited: 0, archived: 0, trashed: 0, labeled: 0 },
  foldersByAccount: {},
  loadingFoldersAccountId: null,
  labelPopoverOpen: false,
  labelQuery: "",
  labelHighlightIdx: 0,
  labelAlsoArchive:
    localStorage.getItem("email-triage:label-also-archive") !== "0",
  mcpClient: "t3",
  mcpCopied: false,
  busyBatchId: null,
  confirmDismissBatchId: null,
  confirmDeleteAccountId: null,
  toast: null,
  accountFormMsg: null,
  apiKeyMsg: null,
  addingAccount: false,
  savingApiKey: false,
};

let eventSource: EventSource | null = null;
let sseReconnectTimer: number | null = null;
let lastRenderedSelectedKey: string | null = null;
let lastRenderedSanctuaryItemKey: string | null = null;
let confirmResetTimer: number | null = null;
let toastDismissTimer: number | null = null;
let toastRemainingMs = 0;
let toastTimerStartedAt = 0;

function armInlineConfirm(
  kind: "dismiss" | "delete_account",
  id: string
): void {
  if (confirmResetTimer !== null) {
    window.clearTimeout(confirmResetTimer);
    confirmResetTimer = null;
  }
  state.confirmDismissBatchId = kind === "dismiss" ? id : null;
  state.confirmDeleteAccountId = kind === "delete_account" ? id : null;
  confirmResetTimer = window.setTimeout(() => {
    confirmResetTimer = null;
    if (
      state.confirmDismissBatchId !== null ||
      state.confirmDeleteAccountId !== null
    ) {
      state.confirmDismissBatchId = null;
      state.confirmDeleteAccountId = null;
      render();
    }
  }, 5000);
  render();
}

function clearInlineConfirm(): void {
  if (confirmResetTimer !== null) {
    window.clearTimeout(confirmResetTimer);
    confirmResetTimer = null;
  }
  state.confirmDismissBatchId = null;
  state.confirmDeleteAccountId = null;
}

function setSelectedAccountId(id: string | null): void {
  state.selectedAccountId = id;
  if (id) {
    localStorage.setItem("email-triage:selected-account", id);
  } else {
    localStorage.removeItem("email-triage:selected-account");
  }
}

function loadStoredPaneWidth(key: string): number | null {
  const raw = localStorage.getItem(key);
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 160 ? Math.round(n) : null;
}

function applyPaneWidths(): void {
  const rootEl = document.documentElement;
  const leftW = loadStoredPaneWidth("email-triage:left-pane-w");
  const rightW = loadStoredPaneWidth("email-triage:right-pane-w");
  if (leftW !== null) {
    rootEl.style.setProperty("--left-pane-w", `${leftW}px`);
  } else {
    rootEl.style.removeProperty("--left-pane-w");
  }
  if (rightW !== null) {
    rootEl.style.setProperty("--right-pane-w", `${rightW}px`);
  } else {
    rootEl.style.removeProperty("--right-pane-w");
  }
}

applyPaneWidths();

function itemSelectionKey(item: Pick<BatchItem, "folder" | "uid">): string {
  return `${item.folder}:${item.uid}`;
}

function itemConsentKey(
  item: Pick<BatchItem, "account_id" | "folder" | "uidvalidity" | "uid">
): string {
  return `${item.account_id}:${item.folder}:${item.uidvalidity}:${item.uid}`;
}

function getCachedPreview(item: BatchItem): CachedPreview | null {
  const key = itemConsentKey(item);
  const cached = state.previewCache[key];
  if (cached) {
    const exp = Date.parse(cached.expires_at);
    if (!Number.isNaN(exp) && exp <= Date.now()) {
      delete state.previewCache[key];
      return null;
    }
    return cached;
  }
  if (item.has_cached_body && item.sanitized_html !== undefined) {
    if (item.expires_at) {
      const exp = Date.parse(item.expires_at);
      if (!Number.isNaN(exp) && exp <= Date.now()) return null;
    }
    return {
      plain_snippet: item.plain_snippet ?? "",
      sanitized_html: item.sanitized_html,
      blocked_image_count: item.blocked_image_count ?? 0,
      expires_at: item.expires_at ?? "",
    };
  }
  return null;
}

function isBodyFresh(item: BatchItem): boolean {
  return getCachedPreview(item) !== null;
}

function evictExpiredBodiesInState(): boolean {
  let changed = false;
  const now = Date.now();
  for (const [k, v] of Object.entries(state.previewCache)) {
    const exp = Date.parse(v.expires_at);
    if (!Number.isNaN(exp) && exp <= now) {
      delete state.previewCache[k];
      changed = true;
    }
  }
  for (const b of Object.values(state.batchDetails)) {
    for (const it of b.items) {
      if (it.has_cached_body && it.expires_at) {
        const exp = Date.parse(it.expires_at);
        if (!Number.isNaN(exp) && exp <= now) {
          it.has_cached_body = false;
          delete it.plain_snippet;
          delete it.sanitized_html;
          delete it.blocked_image_count;
          delete it.expires_at;
          changed = true;
        }
      }
    }
  }
  return changed;
}

function clearPrivateState(): void {
  state.sessionToken = null;
  sessionStorage.removeItem("email-triage:session");
  state.accounts = [];
  state.batches = [];
  state.batchDetails = {};
  state.previewCache = {};
  state.loadingBatchId = null;
  state.expandedHistoryBatchId = null;
  state.batchProgress = {};
  state.rules = [];
  state.selectedBatchId = null;
  state.selectedItemKey = null;
  state.loadExternalImages = {};
  state.readerBatchId = null;
  state.readerCache = {};
  state.readerErrors = {};
  state.loadingReaderKey = null;
  state.readerReadKeys = {};
  state.readerImagesPerMsg = {};
  state.busySingleAction = false;
  state.shuffleMessage = null;
  state.shuffleSeenKeys = [];
  state.foldersByAccount = {};
  state.labelPopoverOpen = false;
  state.labelQuery = "";
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  if (sseReconnectTimer !== null) {
    window.clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
}

function applyTheme(): void {
  document.documentElement.setAttribute("data-theme", state.theme);
}

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function parseSentDate(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatDateWithYear(iso: string): string {
  if (!iso) return "";
  const d = parseSentDate(iso);
  if (!d) return iso.slice(0, 10);
  return d.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function formatDateFull(iso: string): string {
  if (!iso) return "";
  const d = parseSentDate(iso);
  if (!d) return iso.slice(0, 10);
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatDateTableParts(iso: string): {
  year: string;
  monthDay: string;
  full: string;
} {
  if (!iso) return { year: "—", monthDay: "", full: "" };
  const d = parseSentDate(iso);
  if (!d) {
    const fallback = iso.slice(0, 10);
    return { year: fallback.slice(0, 4) || "—", monthDay: fallback.slice(5), full: fallback };
  }
  return {
    year: String(d.getFullYear()),
    monthDay: d.toLocaleDateString(undefined, { month: "short", day: "numeric" }),
    full: formatDateFull(iso),
  };
}

function formatYearRange(
  oldestIso: string | null | undefined,
  newestIso: string | null | undefined
): string {
  const oldest = parseSentDate(oldestIso);
  const newest = parseSentDate(newestIso);
  if (!oldest && !newest) return "";
  const minYear = (oldest ?? newest)!.getFullYear();
  const maxYear = (newest ?? oldest)!.getFullYear();
  return minYear === maxYear ? String(minYear) : `${minYear}–${maxYear}`;
}

function formatBatchActiveYearRange(batch: BatchDetail): string {
  const active = batch.items.filter((it) => !it.excluded);
  const pool = active.length > 0 ? active : batch.items;
  let oldestIso: string | null = null;
  let oldestMs = Number.POSITIVE_INFINITY;
  let newestIso: string | null = null;
  let newestMs = Number.NEGATIVE_INFINITY;
  for (const it of pool) {
    if (!it.sent_at) continue;
    const ms = Date.parse(it.sent_at);
    if (!Number.isFinite(ms)) continue;
    if (ms < oldestMs) {
      oldestMs = ms;
      oldestIso = it.sent_at;
    }
    if (ms > newestMs) {
      newestMs = ms;
      newestIso = it.sent_at;
    }
  }
  return formatYearRange(
    oldestIso ?? batch.oldest_sent_at,
    newestIso ?? batch.newest_sent_at
  );
}

function formatRelative(iso: string): string {
  const diffSec = Math.max(
    0,
    Math.round((Date.now() - new Date(iso).getTime()) / 1000)
  );
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  return `${Math.floor(diffSec / 3600)}h ago`;
}

function actionLabel(batch: Pick<BatchSummary, "action_type" | "source_label" | "target_label">): string {
  switch (batch.action_type) {
    case "trash":
      return "Trash";
    case "archive":
      return "Archive";
    case "label":
      return `Label: ${batch.target_label || "Triaged"}`;
    case "remove_label":
      return `Remove label: ${batch.target_label || ""}`;
    case "relabel":
      return `Relabel: ${batch.source_label || "?"} → ${batch.target_label || "?"}`;
    case "rename_label":
      return `Rename label: ${batch.source_label || "?"} → ${batch.target_label || "?"}`;
    case "label_and_archive":
      return `Label: ${batch.target_label || "Triaged"} + Archive`;
  }
}

function actionVerb(batch: Pick<BatchSummary, "action_type" | "source_label" | "target_label" | "active_count">, acct: AccountInfo | null): string {
  const n = batch.active_count.toLocaleString();
  const trashName = acct?.trash_folder || "Trash";
  switch (batch.action_type) {
    case "trash":
      return `Move ${n} message${batch.active_count === 1 ? "" : "s"} to ${trashName}`;
    case "archive":
      return `Archive ${n} message${batch.active_count === 1 ? "" : "s"}`;
    case "label":
      return `Apply label '${batch.target_label || "Triaged"}' to ${n}`;
    case "remove_label":
      return `Remove label '${batch.target_label || ""}' from ${n}`;
    case "relabel":
      return `Relabel ${n} (${batch.source_label || "?"} → ${batch.target_label || "?"})`;
    case "rename_label":
      return `Rename label '${batch.source_label || "?"}' → '${batch.target_label || "?"}'`;
    case "label_and_archive":
      return `Label '${batch.target_label || "Triaged"}' and Archive ${n}`;
  }
}

function actionClass(type: BatchDetail["action_type"]): string {
  if (type === "trash") return "op-trash";
  if (type === "archive" || type === "remove_label") return "op-archive";
  return "op-label";
}

function getMcpSnippets(
  daemonUrl: string,
  bridge?: { command: string; args_prefix: string[] }
): Record<McpClientKey, { label: string; hint: string; code: string }> {
  const cmd = bridge?.command || "bun";
  const prefix = bridge?.args_prefix?.length
    ? bridge.args_prefix
    : ["run", "email-triage-mcp"];
  const argsFor = (client: string) => [
    ...prefix,
    "--connect",
    daemonUrl,
    "--client",
    client,
  ];
  const shellQuote = (s: string) =>
    /[\s"'\\]/.test(s) ? JSON.stringify(s) : s;
  const claudeCmd = [cmd, ...argsFor("Claude Code")].map(shellQuote).join(" ");
  const tomlArgs = argsFor("Codex CLI")
    .map((a) => JSON.stringify(a))
    .join(", ");

  return {
    t3: {
      label: "T3 Code",
      hint: "Add via T3 Code Settings > MCP Servers (or ask an agent to register it):",
      code: JSON.stringify(
        {
          mcpServers: {
            "email-triage": {
              command: cmd,
              args: argsFor("T3 Code"),
            },
          },
        },
        null,
        2
      ),
    },
    claude: {
      label: "Claude Code",
      hint: "Run once in your terminal to register the local stdio bridge:",
      code: `claude mcp add email-triage -- ${claudeCmd}`,
    },
    codex: {
      label: "Codex CLI",
      hint: "Add to ~/.codex/config.toml:",
      code: `[mcp_servers.email_triage]\ncommand = ${JSON.stringify(cmd)}\nargs = [${tomlArgs}]`,
    },
    antigravity: {
      label: "Antigravity CLI",
      hint: "Add to your Antigravity MCP servers config:",
      code: JSON.stringify(
        {
          mcpServers: {
            "email-triage": {
              command: cmd,
              args: argsFor("Antigravity"),
            },
          },
        },
        null,
        2
      ),
    },
  };
}

async function api<T>(
  path: string,
  init?: RequestInit
): Promise<{ ok: boolean; status?: number; error?: string } & T> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (state.sessionToken) {
    headers["authorization"] = `Bearer ${state.sessionToken}`;
  }
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      headers,
    });
  } catch {
    return {
      ok: false,
      status: 0,
      error: "Cannot reach local Email Triage server. Check that it is running.",
    } as { ok: boolean; status?: number; error?: string } & T;
  }
  if (res.status === 401 && path !== "/api/auth/unlock") {
    clearPrivateState();
    render();
    return {
      ok: false,
      status: 401,
      error: "Session locked. Enter the startup unlock code.",
    } as { ok: boolean; status?: number; error?: string } & T;
  }
  const json = (await res.json().catch(() => ({
    ok: false,
    error: `HTTP ${res.status}`,
  }))) as { ok: boolean; error?: string } & T;
  return { ...json, status: res.status };
}

let cachePurgeEpoch = 0;

function purgeCachedBodiesInState(): void {
  cachePurgeEpoch++;
  state.previewCache = {};
  state.previewErrors = {};
  state.readerCache = {};
  state.readerErrors = {};
  for (const b of Object.values(state.batchDetails)) {
    for (const it of b.items) {
      it.has_cached_body = false;
      delete it.plain_snippet;
      delete it.sanitized_html;
      delete it.blocked_image_count;
      delete it.expires_at;
    }
  }
}

function isCachedDetailFresh(batchId: string): boolean {
  const detail = state.batchDetails[batchId];
  if (!detail) return false;
  const summary = state.batches.find((b) => b.id === batchId);
  if (!summary) return false;
  return (
    detail.approval_revision === summary.approval_revision &&
    detail.status === summary.status &&
    detail.active_count === summary.active_count &&
    detail.excluded_count === summary.excluded_count
  );
}

async function ensureBatchDetailLoaded(
  batchId: string,
  opts?: { force?: boolean }
): Promise<BatchDetail | null> {
  if (!state.sessionToken) return null;
  if (!opts?.force && isCachedDetailFresh(batchId)) {
    return state.batchDetails[batchId]!;
  }
  const startEpoch = cachePurgeEpoch;
  state.loadingBatchId = batchId;
  const res = await api<{ batch: BatchDetail }>(
    `/api/batches/${encodeURIComponent(batchId)}?include_bodies=0`
  );
  if (state.loadingBatchId === batchId) {
    state.loadingBatchId = null;
  }
  if (startEpoch !== cachePurgeEpoch) return null;
  if (res.ok && res.batch) {
    state.batchDetails[batchId] = res.batch;
    // Sync summary fields cleanly
    const idx = state.batches.findIndex((b) => b.id === batchId);
    if (idx >= 0) {
      const { items: _items, ...summary } = res.batch;
      state.batches[idx] = summary;
    }
    return res.batch;
  }
  return null;
}

const inFlightPreviewLoads = new Set<string>();

function getMatchingCurrentSelection(
  expectedBatchId: string,
  expectedAccountId: string,
  expectedFolder: string,
  expectedUid: number,
  expectedUidValidity: number
): { batch: BatchDetail; item: BatchItem } | null {
  if (state.selectedBatchId !== expectedBatchId) return null;
  const curBatch = state.batchDetails[expectedBatchId];
  if (!curBatch) return null;
  const expectedSelKey = `${expectedFolder}:${expectedUid}`;
  if (state.selectedItemKey !== expectedSelKey) return null;
  const curItem = curBatch.items.find(
    (i) =>
      i.account_id === expectedAccountId &&
      i.folder === expectedFolder &&
      i.uid === expectedUid &&
      i.uidvalidity === expectedUidValidity
  );
  return curItem ? { batch: curBatch, item: curItem } : null;
}

function loadSelectedCachedPreview(): void {
  const activeBatch = getSelectedBatch();
  if (!activeBatch || !state.selectedItemKey) return;
  const sel = activeBatch.items.find(
    (i) => itemSelectionKey(i) === state.selectedItemKey
  );
  if (sel) void loadCachedPreviewForItem(activeBatch, sel);
}

async function fetchLivePreviewForItem(
  batch: BatchDetail,
  item: BatchItem
): Promise<void> {
  if (!state.sessionToken) return;
  const startEpoch = cachePurgeEpoch;
  const expectedBatchId = batch.id;
  const expectedAccountId = item.account_id;
  const expectedFolder = item.folder;
  const expectedUid = item.uid;
  const expectedUidValidity = item.uidvalidity;
  const consentKey = itemConsentKey(item);

  state.loadingPreviewKey = consentKey;
  delete state.previewErrors[consentKey];
  const preMatch = getMatchingCurrentSelection(
    expectedBatchId,
    expectedAccountId,
    expectedFolder,
    expectedUid,
    expectedUidValidity
  );
  if (preMatch) updatePreviewPaneDom(preMatch.batch, preMatch.item);

  const prevRes = await api<{
    preview: CachedPreview | null;
    paused_for_bandwidth?: boolean;
    not_found_in_folder?: boolean;
  }>("/api/messages/preview", {
    method: "POST",
    body: JSON.stringify({
      account_id: expectedAccountId,
      folder: expectedFolder,
      uid: expectedUid,
    }),
  });

  if (state.loadingPreviewKey === consentKey) {
    state.loadingPreviewKey = null;
  }
  if (startEpoch !== cachePurgeEpoch) return;

  if (prevRes.ok && prevRes.preview) {
    state.previewCache[consentKey] = prevRes.preview;
    delete state.previewErrors[consentKey];
    const liveBatch = state.batchDetails[expectedBatchId];
    const liveItem = liveBatch?.items.find(
      (i) =>
        i.account_id === expectedAccountId &&
        i.folder === expectedFolder &&
        i.uid === expectedUid &&
        i.uidvalidity === expectedUidValidity
    );
    if (liveItem) liveItem.has_cached_body = true;
  } else if (!prevRes.ok) {
    const errMsg = prevRes.error || `Could not load email (HTTP ${prevRes.status ?? "?"}).`;
    state.previewErrors[consentKey] = errMsg;
    showToast(`Preview load failed: ${errMsg}`);
  } else if (prevRes.paused_for_bandwidth) {
    state.previewErrors[consentKey] =
      "Daily IMAP bandwidth limit (1,500 MB / 24h) reached — preview downloads are paused.";
  } else {
    state.previewErrors[consentKey] =
      `Message is no longer in "${expectedFolder}" on the server (it may already have been moved or deleted elsewhere).`;
  }

  const postMatch = getMatchingCurrentSelection(
    expectedBatchId,
    expectedAccountId,
    expectedFolder,
    expectedUid,
    expectedUidValidity
  );
  if (postMatch) {
    updatePreviewPaneDom(postMatch.batch, postMatch.item);
  }
}

async function loadCachedPreviewForItem(
  batch: BatchDetail,
  item: BatchItem
): Promise<void> {
  if (!item.has_cached_body || isBodyFresh(item) || !state.sessionToken) return;
  const consentKey = itemConsentKey(item);
  if (inFlightPreviewLoads.has(consentKey)) return;
  inFlightPreviewLoads.add(consentKey);
  const startEpoch = cachePurgeEpoch;
  const expectedBatchId = batch.id;
  const expectedAccountId = item.account_id;
  const expectedFolder = item.folder;
  const expectedUid = item.uid;
  const expectedUidValidity = item.uidvalidity;
  try {
    const q = new URLSearchParams({
      account_id: expectedAccountId,
      folder: expectedFolder,
      uid: String(expectedUid),
      uidvalidity: String(expectedUidValidity),
    });
    const res = await api<{ preview: CachedPreview | null }>(
      `/api/messages/preview?${q.toString()}`
    );
    if (startEpoch !== cachePurgeEpoch) return;
    if (res.ok && res.preview) {
      state.previewCache[consentKey] = res.preview;
      const match = getMatchingCurrentSelection(
        expectedBatchId,
        expectedAccountId,
        expectedFolder,
        expectedUid,
        expectedUidValidity
      );
      if (match) {
        updatePreviewPaneDom(match.batch, match.item);
      }
    } else if (res.ok && !res.preview) {
      item.has_cached_body = false;
      const match = getMatchingCurrentSelection(
        expectedBatchId,
        expectedAccountId,
        expectedFolder,
        expectedUid,
        expectedUidValidity
      );
      if (match) {
        match.item.has_cached_body = false;
        updatePreviewPaneDom(match.batch, match.item);
      }
    }
  } finally {
    inFlightPreviewLoads.delete(consentKey);
  }
}

function updatePreviewPaneDom(batch: BatchDetail, item: BatchItem | null): void {
  const curPane = document.querySelector<HTMLElement>(".preview-pane");
  if (!curPane) return;
  const temp = document.createElement("div");
  temp.innerHTML = renderPreviewPane(batch, item);
  const nextPane = temp.firstElementChild;
  if (nextPane) {
    curPane.replaceWith(nextPane);
  }
}

function selectItemInPlace(
  batch: BatchDetail,
  item: BatchItem,
  scrollSelected: boolean
): void {
  const nextKey = itemSelectionKey(item);
  const prevKey = state.selectedItemKey;
  state.selectedItemKey = nextKey;
  lastRenderedSelectedKey = nextKey;

  const tbody = document.querySelector<HTMLElement>(".triage-table tbody");
  if (!tbody) {
    render({ scrollSelected });
    return;
  }
  if (prevKey && prevKey !== nextKey) {
    const prevRow = tbody.querySelector<HTMLElement>(
      `tr[data-select-item-key="${CSS.escape(prevKey)}"]`
    );
    prevRow?.classList.remove("selected");
  }
  const nextRow = tbody.querySelector<HTMLElement>(
    `tr[data-select-item-key="${CSS.escape(nextKey)}"]`
  );
  if (nextRow) {
    nextRow.classList.add("selected");
    if (scrollSelected) {
      nextRow.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }
  updatePreviewPaneDom(batch, item);
  void loadCachedPreviewForItem(batch, item);
}

async function refreshAll(opts?: {
  forceActiveDetail?: boolean;
}): Promise<void> {
  if (!state.sessionToken) {
    render();
    return;
  }

  const forceActiveDetail = opts?.forceActiveDetail ?? true;
  const startEpoch = cachePurgeEpoch;
  const [healthRes, acctRes, batchRes, ruleRes] = await Promise.all([
    api<HealthData>("/api/health"),
    api<{ accounts: AccountInfo[] }>("/api/accounts"),
    api<{ batches: BatchSummary[] }>("/api/batches?summary=1"),
    api<{ rules: SenderRule[] }>("/api/rules"),
  ]);

  if (!state.sessionToken) {
    render();
    return;
  }

  // R2-14b: Discard stale pre-purge responses so overlapping refreshes cannot reinsert purged previews
  if (startEpoch !== cachePurgeEpoch) {
    return;
  }

  if (healthRes.ok) state.health = healthRes;
  if (acctRes.ok) {
    state.accounts = acctRes.accounts;
    if (
      !state.selectedAccountId ||
      !state.accounts.some((a) => a.id === state.selectedAccountId)
    ) {
      setSelectedAccountId(state.accounts[0]?.id ?? null);
    } else {
      localStorage.setItem("email-triage:selected-account", state.selectedAccountId);
    }
  }
  if (batchRes.ok) {
    state.batches = batchRes.batches;
    // Prune deleted OR stale cached details whose revision/status/counts drifted from the latest summary
    const summaryById = new Map(state.batches.map((b) => [b.id, b]));
    for (const id of Object.keys(state.batchDetails)) {
      const sum = summaryById.get(id);
      const cached = state.batchDetails[id];
      if (
        !sum ||
        !cached ||
        cached.approval_revision !== sum.approval_revision ||
        cached.status !== sum.status ||
        cached.active_count !== sum.active_count ||
        cached.excluded_count !== sum.excluded_count
      ) {
        delete state.batchDetails[id];
      }
    }
  }
  if (ruleRes.ok) {
    state.rules = ruleRes.rules;
  }

  // Determine active batch and load ONLY that batch's item metadata when forced or stale/missing
  const pending = getPendingBatches();
  if (pending.length > 0) {
    const activeSummary =
      pending.find((b) => b.id === state.selectedBatchId) ?? pending[0]!;
    state.selectedBatchId = activeSummary.id;
    await ensureBatchDetailLoaded(activeSummary.id, {
      force: forceActiveDetail,
    });
  } else {
    state.selectedBatchId = null;
  }
  if (
    state.expandedHistoryBatchId &&
    state.batches.some((b) => b.id === state.expandedHistoryBatchId)
  ) {
    await ensureBatchDetailLoaded(state.expandedHistoryBatchId, {
      force: forceActiveDetail,
    });
  }

  if (startEpoch !== cachePurgeEpoch) return;

  evictExpiredBodiesInState();
  ensureValidSelections();
  render();
  loadSelectedCachedPreview();
}

function getSelectedAccount(): AccountInfo | null {
  return (
    state.accounts.find((a) => a.id === state.selectedAccountId) ??
    state.accounts[0] ??
    null
  );
}

function getPendingBatches(): BatchSummary[] {
  const acct = getSelectedAccount();
  return state.batches.filter(
    (b) =>
      (b.status === "pending" || b.status === "executing") &&
      (!acct || b.account_id === acct.id)
  );
}

function getHistoryBatches(): BatchSummary[] {
  const acct = getSelectedAccount();
  return state.batches.filter(
    (b) =>
      (b.status === "executed" ||
        b.status === "undoing" ||
        b.status === "undone" ||
        b.status === "dismissed") &&
      (!acct || b.account_id === acct.id)
  );
}

function getSelectedBatch(): BatchDetail | null {
  const pending = getPendingBatches();
  if (pending.length === 0) return null;
  const summary =
    pending.find((b) => b.id === state.selectedBatchId) ?? pending[0] ?? null;
  if (!summary) return null;
  return state.batchDetails[summary.id] ?? { ...summary, items: [] };
}

function getFilteredItems(batch: BatchDetail | null): BatchItem[] {
  if (!batch) return [];
  const q = state.searchQuery.trim().toLowerCase();
  if (!q) return batch.items;
  if (q === ":unscored") {
    return batch.items.filter(
      (it) => it.confidence === null || it.tier === "unscored"
    );
  }
  if (q === ":flagged") {
    return batch.items.filter(
      (it) =>
        it.reason.includes("[Decisions flagged KEEP]") ||
        it.reason.includes("[Prior AI score was for ")
    );
  }
  if (q === ":replied") {
    return batch.items.filter((it) => it.has_user_reply);
  }
  if (q === ":large") {
    return batch.items.filter((it) => it.size_bytes >= 256 * 1024);
  }
  if (q === ":attachments") {
    return batch.items.filter(
      (it) => Boolean(it.has_attachments) || (it.attachment_names?.length ?? 0) > 0
    );
  }
  return batch.items.filter(
    (it) =>
      it.subject.toLowerCase().includes(q) ||
      it.sender_address.toLowerCase().includes(q) ||
      it.reason.toLowerCase().includes(q) ||
      it.tier.toLowerCase().includes(q) ||
      it.sent_at.toLowerCase().includes(q) ||
      formatDateWithYear(it.sent_at).toLowerCase().includes(q) ||
      (it.attachment_names ?? []).some((n) => n.toLowerCase().includes(q))
  );
}

function ensureValidSelections(): void {
  const batch = getSelectedBatch();
  state.selectedBatchId = batch?.id ?? null;
  if (!batch) {
    state.selectedItemKey = null;
    return;
  }
  const rows = getFilteredItems(batch);
  if (!rows.some((r) => itemSelectionKey(r) === state.selectedItemKey)) {
    state.selectedItemKey = rows[0] ? itemSelectionKey(rows[0]) : null;
  }
}

/**
 * F11a: Browser-enforced Content-Security-Policy placed FIRST inside the sandboxed iframe srcdoc.
 * Blocks all network fetches (srcset, video poster, table background, CSS url(), @import, etc.)
 * until the user explicitly clicks "Load images".
 */
function buildIframeSrcdoc(item: BatchItem, loadImages: boolean): string {
  const cached = getCachedPreview(item);
  let html = cached?.sanitized_html ?? item.sanitized_html ?? "";
  if (loadImages) {
    html = html.replace(/\bdata-blocked-src=/gi, "src=");
  }
  const csp = loadImages
    ? "default-src 'none'; style-src 'unsafe-inline'; img-src data: https: http:; font-src data:;"
    : "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;";

  return `<!DOCTYPE html>
<html>
<head>
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="referrer" content="no-referrer" />
<meta charset="utf-8" />
<style>
  body {
    margin: 0;
    padding: 14px 16px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 13px;
    line-height: 1.55;
    color: #141416;
    background: #ffffff;
    word-wrap: break-word;
  }
  img { max-width: 100%; height: auto; }
  a { color: #1d4ed8; }
</style>
</head>
<body>${html || `<pre style="white-space:pre-wrap;font-family:inherit;margin:0">${esc(item.plain_snippet || "No preview body loaded.")}</pre>`}</body>
</html>`;
}

// =========================================================
// Reader Mode, Shuffle & Searchable Label Popover Helpers
// =========================================================

function readerBodyKey(target: {
  account_id: string;
  folder: string;
  uidvalidity: number;
  uid: number;
}): string {
  return `${target.account_id}:${target.folder}:${target.uidvalidity}:${target.uid}`;
}

function isPlainTextReaderBody(body: ReaderBodyData): boolean {
  const trimmed = (body.sanitized_html || "").trim();
  return /^<pre\b/i.test(trimmed) && !/<(table|div|img|p|style)\b/i.test(trimmed);
}

function buildReaderSrcdoc(
  body: ReaderBodyData,
  imagesEnabled: boolean
): string {
  const plainAdaptive = isPlainTextReaderBody(body);
  const darkPlain = plainAdaptive && state.theme === "dark";
  let html = body.sanitized_html || "";
  if (imagesEnabled) {
    html = html.replace(/\bdata-blocked-src=/gi, "src=");
  }
  const csp = imagesEnabled
    ? "default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data: https: http:; font-src data:;"
    : "default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;";

  const paperBg = darkPlain ? "#16161a" : "#ffffff";
  const paperFg = darkPlain ? "#ededf0" : "#18181b";
  const linkFg = darkPlain ? "#60a5fa" : "#1d4ed8";

  return `<!DOCTYPE html>
<html>
<head>
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="referrer" content="no-referrer" />
<meta charset="utf-8" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    background: ${paperBg};
    color: ${paperFg};
    overflow-x: auto;
    overflow-y: hidden;
  }
  body {
    padding: ${plainAdaptive ? "28px 40px 36px" : "24px 36px 36px"};
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    font-size: ${plainAdaptive ? "16px" : "15px"};
    line-height: ${plainAdaptive ? "1.75" : "1.65"};
    word-wrap: break-word;
    overflow-wrap: break-word;
  }
  img { max-width: 100% !important; height: auto !important; }
  table { max-width: 100% !important; }
  a { color: ${linkFg}; }
  pre {
    white-space: pre-wrap;
    word-break: break-word;
    font-family: inherit;
    font-size: inherit;
    line-height: inherit;
    max-width: 65ch;
    margin: 0;
  }
</style>
</head>
<body>${html || `<pre>${esc(body.plain_text || "(Empty message body)")}</pre>`}<style>html, body { height: auto !important; min-height: 0 !important; max-height: none !important; overflow-y: visible !important; }</style></body>
</html>`;
}

function areReaderImagesEnabled(key: string): boolean {
  if (!key) return state.readerAutoLoadImages;
  if (key in state.readerImagesPerMsg) {
    return Boolean(state.readerImagesPerMsg[key]);
  }
  return state.readerAutoLoadImages;
}

function renderRemoteImagesNotice(
  key: string,
  body: ReaderBodyData | null,
  imagesEnabled: boolean
): string {
  if (!body || imagesEnabled || body.external_image_count <= 0) return "";
  const n = body.external_image_count;
  return `<div class="reading-img-notice">
    <span>Remote images blocked (${n} hidden; senders can log opens when loaded).</span>
    <span class="reading-img-notice-actions">
      <button type="button" class="row-btn" data-show-images-once="${esc(key)}">Load for this email</button>
      <button type="button" class="row-btn" data-enable-autoload-images="1">Always show in Reader &amp; Shuffle</button>
    </span>
  </div>`;
}

async function fetchReaderBodyForTarget(
  target: {
    account_id: string;
    folder: string;
    uidvalidity: number;
    uid: number;
  },
  opts?: { force?: boolean }
): Promise<void> {
  if (!state.sessionToken) return;
  const key = readerBodyKey(target);
  if (!opts?.force && state.readerCache[key]) return;
  if (state.loadingReaderKey === key) return;

  const startEpoch = cachePurgeEpoch;
  state.loadingReaderKey = key;
  delete state.readerErrors[key];
  render();

  const res = await api<{
    reader?: ReaderBodyData;
    uidvalidity_mismatch?: boolean;
  }>("/api/messages/reader", {
    method: "POST",
    body: JSON.stringify({
      account_id: target.account_id,
      folder: target.folder,
      uid: target.uid,
      uidvalidity: target.uidvalidity,
    }),
  });

  if (state.loadingReaderKey === key) {
    state.loadingReaderKey = null;
  }
  if (startEpoch !== cachePurgeEpoch) return;

  if (res.ok && res.reader) {
    if (res.reader.paused_for_bandwidth) {
      state.readerErrors[key] =
        "Daily IMAP bandwidth limit (1,500 MB / 24h) reached — downloads are paused.";
    } else if (res.reader.not_found_in_folder) {
      state.readerErrors[key] =
        `This email is no longer in "${target.folder}" on the server (it may already have been moved or deleted elsewhere).`;
    } else {
      state.readerCache[key] = res.reader;
      delete state.readerErrors[key];
    }
  } else if (res.status === 409 || res.uidvalidity_mismatch) {
    state.readerErrors[key] =
      res.error ||
      `Folder "${target.folder}" changed on the mail server (UIDVALIDITY mismatch). Reload and re-sync before viewing or acting on this email.`;
    showToast(state.readerErrors[key]!);
  } else {
    state.readerErrors[key] =
      res.error || `Could not load full email (HTTP ${res.status ?? "?"}).`;
  }
  render();
}

function getRecentLabels(accountId: string): string[] {
  try {
    const raw = localStorage.getItem(`email-triage:recent-labels:${accountId}`);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr)
      ? arr.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 5)
      : [];
  } catch {
    return [];
  }
}

function recordRecentLabel(accountId: string, label: string): void {
  const trimmed = label.trim();
  if (!trimmed) return;
  const cur = getRecentLabels(accountId).filter(
    (x) => x.toLowerCase() !== trimmed.toLowerCase()
  );
  cur.unshift(trimmed);
  localStorage.setItem(
    `email-triage:recent-labels:${accountId}`,
    JSON.stringify(cur.slice(0, 5))
  );
}

async function ensureFoldersLoaded(
  accountId: string,
  forceRefresh = false
): Promise<void> {
  if (!state.sessionToken || !accountId) return;
  if (!forceRefresh && state.foldersByAccount[accountId]) return;
  if (state.loadingFoldersAccountId === accountId) return;

  state.loadingFoldersAccountId = accountId;
  updateLabelPopoverListDom();
  const res = await api<{ folders?: ImapFolderOption[] }>(
    `/api/accounts/${encodeURIComponent(accountId)}/folders${forceRefresh ? "?refresh=1" : ""}`
  );
  if (state.loadingFoldersAccountId === accountId) {
    state.loadingFoldersAccountId = null;
  }
  if (res.ok && Array.isArray(res.folders)) {
    state.foldersByAccount[accountId] = res.folders;
  }
  updateLabelPopoverListDom();
}

interface LabelMenuEntry {
  value: string;
  section: "recent" | "all" | "create";
  tag?: string;
}

function getFilteredLabelEntries(accountId: string): LabelMenuEntry[] {
  const folders = (state.foldersByAccount[accountId] ?? []).filter(
    (f) => !f.is_system && f.path.toLowerCase() !== "inbox"
  );
  const allPaths = folders.map((f) => f.path);
  const recent = getRecentLabels(accountId);
  const q = state.labelQuery.trim();
  const qLower = q.toLowerCase();

  const entries: LabelMenuEntry[] = [];
  const seen = new Set<string>();

  if (!q) {
    for (const r of recent) {
      const k = r.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      entries.push({ value: r, section: "recent", tag: "Recent" });
    }
    for (const p of allPaths) {
      const k = p.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      entries.push({ value: p, section: "all" });
    }
    return entries;
  }

  // Query mode: recent matches first, then all matching labels
  for (const r of recent) {
    if (!r.toLowerCase().includes(qLower)) continue;
    const k = r.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    entries.push({ value: r, section: "recent", tag: "Recent" });
  }
  for (const p of allPaths) {
    if (!p.toLowerCase().includes(qLower)) continue;
    const k = p.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    entries.push({ value: p, section: "all" });
  }

  // Offer inline creation if query doesn't exactly match an existing label and isn't INBOX/system
  const reserved =
    qLower === "inbox" ||
    qLower.startsWith("[gmail]") ||
    qLower.startsWith("[google mail]");
  if (!reserved && !seen.has(qLower)) {
    entries.push({ value: q, section: "create", tag: "Create new" });
  }

  return entries;
}

function renderLabelPopoverListHtml(accountId: string): string {
  if (
    state.loadingFoldersAccountId === accountId &&
    !state.foldersByAccount[accountId]
  ) {
    return `<div style="padding:12px 10px;font-size:12px;" class="status-muted">Loading labels from IMAP...</div>`;
  }
  const entries = getFilteredLabelEntries(accountId);
  if (entries.length === 0) {
    return `<div style="padding:12px 10px;font-size:12px;" class="status-muted">Type a label name to create one (e.g. <code>Kids/Nico</code>).</div>`;
  }
  const clampedIdx = Math.max(
    0,
    Math.min(state.labelHighlightIdx, entries.length - 1)
  );
  state.labelHighlightIdx = clampedIdx;

  let html = "";
  let lastSection = "";
  entries.forEach((entry, idx) => {
    if (!state.labelQuery.trim() && entry.section !== lastSection) {
      lastSection = entry.section;
      const heading =
        entry.section === "recent" ? "Recent labels" : "All labels";
      html += `<div class="label-section-hdr">${heading}</div>`;
    }
    const labelDisplay =
      entry.section === "create"
        ? `+ Create & apply "${esc(entry.value)}"`
        : esc(entry.value);
    html += `<button type="button" class="label-option${idx === clampedIdx ? " highlighted" : ""}" data-apply-label="${esc(entry.value)}" data-label-idx="${idx}">
      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${labelDisplay}</span>
      ${entry.tag ? `<span class="label-option-tag">${esc(entry.tag)}</span>` : ""}
    </button>`;
  });
  return html;
}

function updateLabelPopoverListDom(): void {
  const listEl = document.getElementById("labelPopoverList");
  const acct = getSelectedAccount();
  if (!listEl || !acct) return;
  listEl.innerHTML = renderLabelPopoverListHtml(acct.id);
}

function renderLabelPopover(acct: AccountInfo, msg: ShuffleMessage): string {
  if (!state.labelPopoverOpen) return "";
  const canArchiveHere =
    acct.provider_kind !== "gmail" || msg.folder.toLowerCase() === "inbox";
  const alsoArchive = canArchiveHere && state.labelAlsoArchive;
  return `<div class="label-popover" id="labelPopover" role="dialog" aria-label="Choose or create label">
    <div class="label-popover-head">
      <input class="label-search-input" id="labelSearchInput" type="text" autocomplete="off" spellcheck="false" value="${esc(state.labelQuery)}" placeholder="Search or type new label..." />
    </div>
    <div class="label-popover-list" id="labelPopoverList">
      ${renderLabelPopoverListHtml(acct.id)}
    </div>
    <div class="label-popover-foot">
      ${
        canArchiveHere
          ? `<label class="label-mode-toggle">
              <input type="checkbox" id="labelAlsoArchiveToggle" ${alsoArchive ? "checked" : ""} />
              <span>Also archive (remove from Inbox)</span>
            </label>`
          : `<span class="status-muted">Applies label only (${esc(msg.folder)})</span>`
      }
      <button type="button" class="row-btn" data-refresh-labels="1" title="Refresh label list from IMAP">↻</button>
    </div>
  </div>`;
}

async function fetchNextShuffle(opts?: { resetSeen?: boolean }): Promise<void> {
  const acct = getSelectedAccount();
  if (!acct || !state.sessionToken) return;
  if (opts?.resetSeen) {
    state.shuffleSeenKeys = [];
  }
  state.labelPopoverOpen = false;
  state.shuffleLoading = true;
  render();

  const res = await api<{
    message: ShuffleMessage | null;
    pool_count: number;
    lens_used: ShuffleLens;
    match_note: string;
    scope_note: string;
  }>("/api/shuffle/next", {
    method: "POST",
    body: JSON.stringify({
      account_id: acct.id,
      lens: state.shuffleLens,
      scope: state.shuffleScope,
      exclude_keys: state.shuffleSeenKeys,
    }),
  });

  state.shuffleLoading = false;
  if (!res.ok) {
    showToast(`Shuffle failed: ${res.error}`);
    render();
    return;
  }

  state.shuffleMessage = res.message;
  state.shufflePoolCount = res.pool_count;
  state.shuffleMatchNote = res.match_note;
  state.shuffleScopeNote = res.scope_note;

  if (res.message) {
    const sk = `${res.message.folder}:${res.message.uid}`;
    if (!state.shuffleSeenKeys.includes(sk)) {
      state.shuffleSeenKeys.push(sk);
      if (state.shuffleSeenKeys.length > 120) {
        state.shuffleSeenKeys = state.shuffleSeenKeys.slice(-120);
      }
    }
    render();
    void fetchReaderBodyForTarget(res.message);
  } else {
    render();
  }
}

async function executeSingleMessageAction(input: {
  account_id: string;
  folder: string;
  uid: number;
  uidvalidity: number;
  subject: string;
  action_type: "trash" | "archive" | "label" | "label_and_archive";
  target_label?: string | null;
  origin: "reader" | "shuffle";
  source_batch_id?: string | null;
}): Promise<boolean> {
  if (state.busySingleAction) return false;
  state.busySingleAction = true;
  state.labelPopoverOpen = false;
  render();

  const res = await api<{
    result?: {
      batch_id: string;
      executed_count: number;
      failed_count: number;
      skipped_count: number;
      errors: string[];
    };
    source_batch?: BatchDetail | null;
    uidvalidity_mismatch?: boolean;
  }>("/api/messages/action", {
    method: "POST",
    body: JSON.stringify({
      account_id: input.account_id,
      folder: input.folder,
      uid: input.uid,
      uidvalidity: input.uidvalidity,
      action_type: input.action_type,
      target_label: input.target_label ?? null,
      origin: input.origin,
      source_batch_id: input.source_batch_id ?? null,
    }),
  });

  state.busySingleAction = false;

  if (!res.ok) {
    showToast(
      res.status === 409 || res.uidvalidity_mismatch
        ? res.error ||
            "Mailbox changed since this view loaded — reload and re-sync before acting."
        : `Action failed: ${res.error}`
    );
    if (res.status === 409 || res.uidvalidity_mismatch) {
      await refreshAll({ forceActiveDetail: true });
    } else {
      render();
    }
    return false;
  }

  const r = res.result;
  if (!r || r.executed_count === 0) {
    const errMsg = r?.errors?.[0] || "Message could not be updated on IMAP.";
    showToast(`No change: ${errMsg}`);
    await refreshAll({ forceActiveDetail: true });
    return false;
  }

  if (res.source_batch && input.source_batch_id) {
    state.batchDetails[input.source_batch_id] = res.source_batch;
  }

  const shortSubj = (input.subject || "(no subject)").slice(0, 38);
  const labelText = input.target_label ? `"${input.target_label}"` : "";
  const msgText =
    input.action_type === "trash"
      ? `Moved "${shortSubj}" to Trash.`
      : input.action_type === "archive"
        ? `Archived "${shortSubj}" (searchable in All Mail).`
        : input.action_type === "label_and_archive"
          ? `Labeled ${labelText} & archived "${shortSubj}".`
          : `Applied label ${labelText} to "${shortSubj}".`;

  if (input.target_label) {
    recordRecentLabel(input.account_id, input.target_label);
    delete state.foldersByAccount[input.account_id];
  }

  showToast(msgText, r.batch_id);
  await refreshAll({ forceActiveDetail: true });
  return true;
}

function formatAttachmentSummary(names: string[] | undefined): string {
  const list = (names ?? []).filter(Boolean);
  if (list.length === 0) return "";
  const shown = list.slice(0, 3).join(", ");
  const extra = list.length > 3 ? ` +${list.length - 3} more` : "";
  return `${list.length} attachment${list.length === 1 ? "" : "s"}: ${shown}${extra}`;
}

function isDivertedToManualTrash(item: BatchItem): boolean {
  return Boolean(item.excluded && item.last_error === "Moved to Manual Trash");
}

function canDivertToManualTrash(
  batch: Pick<BatchSummary, "action_type" | "status">
): boolean {
  return (
    batch.status === "pending" &&
    batch.action_type !== "trash" &&
    batch.action_type !== "rename_label"
  );
}

async function divertItemToManualTrash(
  batch: BatchDetail,
  item: BatchItem
): Promise<boolean> {
  if (state.busySingleAction) return false;
  state.busySingleAction = true;
  render();

  const res = await api<{
    source_batch?: BatchDetail;
    manual_trash_batch?: BatchDetail;
    already_in_manual_trash?: boolean;
  }>(`/api/batches/${encodeURIComponent(batch.id)}/items/manual-trash`, {
    method: "POST",
    body: JSON.stringify({
      folder: item.folder,
      uid: item.uid,
      uidvalidity: item.uidvalidity,
    }),
  });

  state.busySingleAction = false;
  if (!res.ok) {
    showToast(res.error ?? "Could not move message to Manual Trash.");
    await refreshAll({ forceActiveDetail: true });
    return false;
  }

  if (res.source_batch) {
    state.batchDetails[batch.id] = res.source_batch;
  }
  if (res.manual_trash_batch) {
    state.batchDetails[res.manual_trash_batch.id] = res.manual_trash_batch;
  }
  const mtCount = res.manual_trash_batch?.active_count ?? 1;
  const shortSubj = (item.subject || "(no subject)").slice(0, 36);
  showToast(
    `Moved "${shortSubj}" to Manual Trash (${mtCount.toLocaleString()} queued).`
  );
  await refreshAll({ forceActiveDetail: true });
  return true;
}

function getSelectedReaderItem(batch: BatchDetail): BatchItem | null {
  const items = batch.items;
  return (
    items.find((it) => itemSelectionKey(it) === state.selectedItemKey) ??
    items.find((it) => !it.excluded && it.execution_state === "pending") ??
    items[0] ??
    null
  );
}

function advanceReaderSelection(batchId: string, prevIdx: number): void {
  if (state.readerBatchId !== batchId) return;
  const updated = state.batchDetails[batchId];
  if (!updated || updated.items.length === 0) return;
  const startIdx = Math.max(0, prevIdx);
  const nextPending =
    updated.items
      .slice(startIdx + 1)
      .find((it) => !it.excluded && it.execution_state === "pending") ??
    updated.items.find(
      (it) => !it.excluded && it.execution_state === "pending"
    ) ??
    updated.items[(startIdx + 1) % updated.items.length];
  if (nextPending) {
    state.selectedItemKey = itemSelectionKey(nextPending);
    state.readerReadKeys[readerBodyKey(nextPending)] = true;
    render({ scrollSelected: true });
    void fetchReaderBodyForTarget(nextPending);
  }
}

async function toggleReaderItemKeep(
  batch: BatchDetail,
  item: BatchItem,
  targetExcluded?: boolean
): Promise<void> {
  if (
    state.busySingleAction ||
    item.execution_state !== "pending" ||
    isDivertedToManualTrash(item)
  ) {
    return;
  }
  const excluded = targetExcluded ?? !item.excluded;
  state.busySingleAction = true;
  render();
  const res = await api(
    `/api/batches/${encodeURIComponent(batch.id)}/items/exclude`,
    {
      method: "POST",
      body: JSON.stringify({
        folder: item.folder,
        uid: item.uid,
        excluded,
      }),
    }
  );
  state.busySingleAction = false;
  if (!res.ok) {
    showToast(res.error ?? "Could not update item exclusion.");
  } else {
    showToast(
      excluded
        ? "Excluded (kept in inbox) — will be skipped when you approve this batch."
        : "Restored back into the batch."
    );
  }
  await refreshAll({ forceActiveDetail: true });
}

async function trashOrDivertReaderItem(
  batch: BatchDetail,
  item: BatchItem
): Promise<void> {
  if (state.busySingleAction || item.execution_state !== "pending") return;
  const curIdx = batch.items.findIndex(
    (it) => it.folder === item.folder && it.uid === item.uid
  );
  if (canDivertToManualTrash(batch)) {
    if (isDivertedToManualTrash(item)) return;
    const ok = await divertItemToManualTrash(batch, item);
    if (ok) {
      advanceReaderSelection(batch.id, curIdx);
    }
    return;
  }
  const ok = await executeSingleMessageAction({
    account_id: item.account_id,
    folder: item.folder,
    uid: item.uid,
    uidvalidity: item.uidvalidity,
    subject: item.subject,
    action_type: "trash",
    origin: "reader",
    source_batch_id: batch.id,
  });
  if (ok) {
    advanceReaderSelection(batch.id, curIdx);
  }
}

async function executeShuffleAction(act: "archive" | "trash"): Promise<void> {
  const msg = state.shuffleMessage;
  const acct = getSelectedAccount();
  if (!msg || !acct || state.busySingleAction) return;
  if (act === "archive") {
    const canArchive =
      acct.provider_kind !== "gmail" || msg.folder.toLowerCase() === "inbox";
    if (!canArchive) return;
  }
  const ok = await executeSingleMessageAction({
    account_id: msg.account_id,
    folder: msg.folder,
    uid: msg.uid,
    uidvalidity: msg.uidvalidity,
    subject: msg.subject,
    action_type: act,
    origin: "shuffle",
  });
  if (ok) {
    state.shuffleStats.revisited++;
    if (act === "archive") state.shuffleStats.archived++;
    else state.shuffleStats.trashed++;
    void fetchNextShuffle();
  }
}

function toggleShuffleLabelPopover(): void {
  const acct = getSelectedAccount();
  if (!acct || !state.shuffleMessage || state.busySingleAction) return;
  const nextOpen = !state.labelPopoverOpen;
  if (nextOpen && !state.readerDrawerOpen) {
    state.readerDrawerOpen = true;
  }
  state.labelPopoverOpen = nextOpen;
  state.labelQuery = "";
  state.labelHighlightIdx = 0;
  render();
  if (state.labelPopoverOpen) {
    void ensureFoldersLoaded(acct.id);
    const inp = document.getElementById(
      "labelSearchInput"
    ) as HTMLInputElement | null;
    inp?.focus();
  }
}

function renderReaderView(batch: BatchDetail, acct: AccountInfo | null): string {
  const items = batch.items;
  const selectedItem = getSelectedReaderItem(batch);

  const curIdx = selectedItem
    ? items.findIndex((it) => itemSelectionKey(it) === itemSelectionKey(selectedItem))
    : -1;
  const remainingCount = items.filter(
    (it) => !it.excluded && it.execution_state === "pending"
  ).length;
  const keptCount = items.filter(
    (it) => it.excluded && it.execution_state === "pending"
  ).length;

  const curKey = selectedItem ? readerBodyKey(selectedItem) : "";
  const curBody = curKey ? state.readerCache[curKey] ?? null : null;
  const curErr = curKey ? state.readerErrors[curKey] ?? null : null;
  const isLoadingBody = curKey !== "" && state.loadingReaderKey === curKey;
  const imagesEnabled = areReaderImagesEnabled(curKey);
  const plainAdaptive = curBody ? isPlainTextReaderBody(curBody) : false;

  const isAlreadyTrashed = selectedItem?.execution_state === "skipped";
  const isDiverted = selectedItem ? isDivertedToManualTrash(selectedItem) : false;
  const isKept = Boolean(selectedItem?.excluded && !isDiverted);
  const canDivert = canDivertToManualTrash(batch);
  const trashName = acct?.trash_folder || "Trash";
  const isFullscreen = Boolean(document.fullscreenElement);
  const selectedAttachNames =
    curBody?.attachment_names?.length
      ? curBody.attachment_names
      : selectedItem?.attachment_names ?? [];

  const trackerTitle = curBody
    ? `${imagesEnabled ? "Images on" : "Images off"} (${curBody.trackers_blocked} tracker${curBody.trackers_blocked === 1 ? "" : "s"} blocked)`
    : "Toggle remote images";

  return `<div class="sanctuary-shell">
    ${
      state.readerDrawerOpen
        ? `<aside class="sanctuary-rail reader-rail-wide">
            <div class="sanctuary-rail-head">
              <button class="sanctuary-ghost-btn" data-close-reader="1" type="button" title="Back to Review Queue (Esc)">← Queue</button>
              <button class="sanctuary-ghost-btn" data-toggle-reader-drawer="1" type="button" title="Hide sidebar (B)">«</button>
            </div>

            <div class="sanctuary-rail-section">
              <div class="sanctuary-batch-title" title="${esc(batch.title)}">${esc(batch.title)}</div>
              <div class="sanctuary-quiet-stat">${remainingCount} left${keptCount > 0 ? ` · ${keptCount} kept` : ""} · ${items.length} total</div>
              ${
                selectedItem
                  ? `<div class="rail-nav-strip" style="margin-top:4px;">
                      <button type="button" class="rail-action-btn" data-reader-step="-1" title="Previous message (K)">← Prev</button>
                      <span class="sanctuary-quiet-stat">${curIdx + 1} / ${items.length}</span>
                      <button type="button" class="rail-action-btn" data-reader-step="1" title="Next message (J)">Next →</button>
                    </div>
                    <div class="rail-action-grid" style="margin-top:2px;">
                      <button type="button" class="rail-action-btn ok${isKept ? " is-kept" : ""}" data-reader-keep="${selectedItem.uid}" data-folder="${esc(selectedItem.folder)}" data-excluded="${selectedItem.excluded ? "0" : "1"}" ${isAlreadyTrashed || isDiverted || state.busySingleAction ? "disabled" : ""}>
                        <span>${isKept ? "✓ Kept" : "Keep"}</span><span class="kbd-hint">X</span>
                      </button>
                      ${
                        canDivert
                          ? `<button type="button" class="rail-action-btn trash" data-reader-divert-trash="${selectedItem.uid}" data-folder="${esc(selectedItem.folder)}" ${isAlreadyTrashed || isDiverted || state.busySingleAction ? "disabled" : ""} title="Move to Manual Trash batch (excluded from this batch)">
                              <span>${isDiverted ? "→ Trash" : state.busySingleAction ? "…" : "→ Trash"}</span><span class="kbd-hint">D</span>
                            </button>`
                          : `<button type="button" class="rail-action-btn trash" data-reader-trash-now="${selectedItem.uid}" data-folder="${esc(selectedItem.folder)}" ${isAlreadyTrashed || state.busySingleAction ? "disabled" : ""} title="Move to ${esc(trashName)} now (Undo available)">
                              <span>${isAlreadyTrashed ? "Trashed" : state.busySingleAction ? "…" : "Trash"}</span><span class="kbd-hint">D</span>
                            </button>`
                      }
                    </div>`
                  : ""
              }
            </div>

            <div class="sanctuary-rail-section grow" id="readerRail">
              ${items
                .map((it) => {
                  const k = itemSelectionKey(it);
                  const rKey = readerBodyKey(it);
                  const isSel = selectedItem && itemSelectionKey(selectedItem) === k;
                  const dt = formatDateTableParts(it.sent_at);
                  const trashed = it.execution_state === "skipped";
                  const diverted = isDivertedToManualTrash(it);
                  const hasAtt =
                    Boolean(it.has_attachments) || (it.attachment_names?.length ?? 0) > 0;
                  const statusHtml = trashed
                    ? `<span class="reader-status-text reader-status-trashed">Trashed</span>`
                    : diverted
                      ? `<span class="reader-status-text reader-status-trashed">→ Trash</span>`
                      : it.excluded
                        ? `<span class="reader-status-text reader-status-kept">Kept</span>`
                        : state.readerReadKeys[rKey]
                          ? `<span class="reader-status-text">Read</span>`
                          : "";
                  return `<button type="button" class="reader-issue-row${isSel ? " selected" : ""}${trashed || diverted ? " trashed" : ""}" data-reader-select="${esc(k)}">
                    <div class="reader-issue-top">
                      <span class="reader-issue-yr">${esc(dt.year)}${hasAtt ? " 📎" : ""}</span>
                      <span class="reader-issue-md">${esc(dt.monthDay)}</span>
                    </div>
                    <div class="reader-issue-subj">${esc(it.subject || "(no subject)")}</div>
                    <div class="reader-issue-meta">
                      <span class="reader-sender-trunc">${esc(it.sender_address)}</span>
                      ${statusHtml}
                    </div>
                  </button>`;
                })
                .join("")}
            </div>

            <div class="sanctuary-rail-foot">
              <div class="sanctuary-foot-row">
                ${
                  selectedItem
                    ? `<button type="button" class="sanctuary-ghost-btn" data-toggle-reader-images="${esc(curKey)}" title="${esc(trackerTitle)}">
                        <span class="sanctuary-img-dot${imagesEnabled ? "" : " off"}"></span>
                        ${imagesEnabled ? "Images" : "Off"}
                      </button>`
                    : ""
                }
                <button class="sanctuary-ghost-btn" id="themeToggle" type="button">${state.theme === "dark" ? "Light" : "Dark"}</button>
                <button class="sanctuary-ghost-btn" data-toggle-fullscreen="1" type="button" title="Toggle full screen (F or F11)">${isFullscreen ? "Exit" : "Full"}</button>
              </div>
            </div>
          </aside>`
        : `<button type="button" class="sanctuary-expand-btn" data-toggle-reader-drawer="1" title="Show Reader controls (B)">» Controls</button>`
    }

    <main class="sanctuary-stage" id="sanctuaryScroll">
      ${
        !selectedItem
          ? `<div class="empty-state" style="padding-top:96px;"><h3>No messages in this batch</h3></div>`
          : `<article class="reading-sheet">
              <header class="reading-sheet-head">
                <h1 class="reading-title">${esc(selectedItem.subject || "(no subject)")}</h1>
                <div class="reading-byline">
                  <span><strong>${esc(selectedItem.sender_address)}</strong></span>
                  <span>${esc(formatDateFull(selectedItem.sent_at))}${
                    selectedAttachNames.length > 0
                      ? ` · 📎 ${esc(formatAttachmentSummary(selectedAttachNames))}`
                      : selectedItem.has_attachments
                        ? " · 📎 Has attachments"
                        : ""
                  }</span>
                </div>
                ${renderRemoteImagesNotice(curKey, curBody, imagesEnabled)}
              </header>
              <div class="reading-sheet-body${plainAdaptive ? " plain-adaptive" : ""}">
                ${
                  curBody
                    ? `<iframe class="reader-iframe" scrolling="no" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcdoc="${esc(buildReaderSrcdoc(curBody, imagesEnabled))}" title="Full email reader"></iframe>`
                    : isLoadingBody
                      ? `<div class="empty-state" style="padding:72px 24px;"><h3>Loading email...</h3><p>Fetching full message &amp; inline images over IMAP.</p></div>`
                      : curErr
                        ? `<div class="empty-state" style="padding:72px 24px;">
                            <h3 class="warn-strong">Could not load email</h3>
                            <p style="max-width:440px;">${esc(curErr)}</p>
                            <button type="button" class="btn btn-sm btn-solid" data-retry-reader="${esc(curKey)}">Retry load</button>
                          </div>`
                        : `<div class="empty-state" style="padding:72px 24px;"><p>Preparing reader...</p></div>`
                }
              </div>
            </article>`
      }
    </main>
  </div>`;
}

function renderShuffleView(acct: AccountInfo | null): string {
  if (!acct || state.accounts.length === 0) {
    return `<div class="page-view">
      <div class="empty-state" style="border:1px solid var(--border);background:var(--pane);">
        <h3>Connect an account to use Shuffle</h3>
        <p style="max-width:460px;margin:0;">Once an account is connected and synced, Shuffle surfaces random emails in full-body reading view.</p>
        <button class="btn btn-solid" data-nav="accounts" type="button">Open Accounts &amp; Keys</button>
      </div>
    </div>`;
  }

  const todayShort = new Date().toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
  const msg = state.shuffleMessage;
  const msgKey = msg ? readerBodyKey(msg) : "";
  const body = msgKey ? state.readerCache[msgKey] ?? null : null;
  const err = msgKey ? state.readerErrors[msgKey] ?? null : null;
  const isLoadingBody = msgKey !== "" && state.loadingReaderKey === msgKey;
  const imagesEnabled = areReaderImagesEnabled(msgKey);
  const plainAdaptive = body ? isPlainTextReaderBody(body) : false;
  const isFullscreen = Boolean(document.fullscreenElement);

  const canArchive =
    Boolean(msg) &&
    (acct.provider_kind !== "gmail" || msg!.folder.toLowerCase() === "inbox");

  const trackerTitle = body
    ? `${imagesEnabled ? "Images on" : "Images off"} (${body.trackers_blocked} tracker${body.trackers_blocked === 1 ? "" : "s"} blocked)`
    : "Toggle remote images";

  const ageLabel =
    msg?.years_ago !== null && msg?.years_ago !== undefined
      ? msg.years_ago === 0
        ? "This year"
        : msg.years_ago === 1
          ? "1 year ago"
          : `${msg.years_ago} years ago`
      : "";

  return `<div class="sanctuary-shell">
    ${
      state.readerDrawerOpen
        ? `<aside class="sanctuary-rail">
            <div class="sanctuary-rail-head">
              <button class="sanctuary-ghost-btn" data-nav="queue" type="button" title="Back to Triage Queue">← Triage</button>
              <button class="sanctuary-ghost-btn" data-toggle-reader-drawer="1" type="button" title="Hide sidebar (B)">«</button>
            </div>

            ${
              state.accounts.length > 1
                ? `<div class="sanctuary-rail-section">
                    <select class="sanctuary-acct-select" id="accountSwitcher" aria-label="Active account">
                      ${state.accounts
                        .map(
                          (a) =>
                            `<option value="${esc(a.id)}"${a.id === acct.id ? " selected" : ""}>${esc(a.label)}</option>`
                        )
                        .join("")}
                    </select>
                  </div>`
                : ""
            }

            <div class="sanctuary-rail-section">
              <div class="sanctuary-rail-label">Shuffle lens</div>
              <button type="button" class="sanctuary-lens-item${state.shuffleLens === "worth_a_look" ? " active" : ""}" data-shuffle-lens="worth_a_look">Worth a Look</button>
              <button type="button" class="sanctuary-lens-item${state.shuffleLens === "on_this_day" ? " active" : ""}" data-shuffle-lens="on_this_day">On This Day (${esc(todayShort)})</button>
              <button type="button" class="sanctuary-lens-item${state.shuffleLens === "five_plus_years" ? " active" : ""}" data-shuffle-lens="five_plus_years">5+ Years Ago</button>
              <button type="button" class="sanctuary-lens-item${state.shuffleLens === "surprise_me" ? " active" : ""}" data-shuffle-lens="surprise_me">Surprise Me</button>
              <div class="sanctuary-scope-pill" role="group" aria-label="Mailbox scope" style="margin-top:6px;">
                <button type="button" class="${state.shuffleScope === "inbox" ? "active" : ""}" data-shuffle-scope="inbox">Inbox</button>
                <button type="button" class="${state.shuffleScope === "all" ? "active" : ""}" data-shuffle-scope="all">All Mail</button>
              </div>
            </div>

            ${
              msg
                ? `<div class="sanctuary-rail-section">
                    <div class="sanctuary-rail-label">This email</div>
                    <div class="rail-action-grid">
                      <button type="button" class="rail-action-btn primary" data-shuffle-next="1" ${state.shuffleLoading || state.busySingleAction ? "disabled" : ""}>
                        <span>Next</span><span class="kbd-hint">N</span>
                      </button>
                      <button type="button" class="rail-action-btn" data-shuffle-roll="1" ${state.shuffleLoading || state.busySingleAction ? "disabled" : ""} title="Roll another random email (R)">
                        <span>↻ Roll</span><span class="kbd-hint">R</span>
                      </button>
                    </div>
                    <button type="button" class="rail-action-btn archive" data-shuffle-action="archive" ${!canArchive || state.busySingleAction ? "disabled" : ""} title="${canArchive ? "Archive (remove from Inbox, keep in All Mail)" : `Archive only applies to INBOX messages on Gmail (this is in ${msg.folder})`}">
                      <span>Archive</span><span class="kbd-hint">E</span>
                    </button>
                    <div class="label-popover-anchor">
                      <button type="button" class="rail-action-btn" data-toggle-label-popover="1" ${state.busySingleAction ? "disabled" : ""}>
                        <span>Label…</span><span class="kbd-hint">L</span>
                      </button>
                      ${renderLabelPopover(acct, msg)}
                    </div>
                    <button type="button" class="rail-action-btn trash" data-shuffle-action="trash" ${state.busySingleAction ? "disabled" : ""}>
                      <span>Trash</span><span class="kbd-hint">D</span>
                    </button>
                  </div>`
                : ""
            }

            <div class="sanctuary-rail-foot">
              <div class="sanctuary-quiet-stat" style="padding:0 6px;">
                ${
                  state.shuffleStats.revisited > 0
                    ? `${state.shuffleStats.revisited} read · ${state.shuffleStats.archived} archived · ${state.shuffleStats.trashed} trashed`
                    : state.shufflePoolCount > 0
                      ? `${state.shufflePoolCount.toLocaleString()} emails in pool`
                      : "Ready to shuffle"
                }
              </div>
              <div class="sanctuary-foot-row">
                ${
                  msg
                    ? `<button type="button" class="sanctuary-ghost-btn" data-toggle-reader-images="${esc(msgKey)}" title="${esc(trackerTitle)}">
                        <span class="sanctuary-img-dot${imagesEnabled ? "" : " off"}"></span>
                        ${imagesEnabled ? "Images" : "Off"}
                      </button>`
                    : ""
                }
                <button class="sanctuary-ghost-btn" id="themeToggle" type="button">${state.theme === "dark" ? "Light" : "Dark"}</button>
                <button class="sanctuary-ghost-btn" data-toggle-fullscreen="1" type="button" title="Toggle full screen (F or F11)">${isFullscreen ? "Exit" : "Full"}</button>
              </div>
            </div>
          </aside>`
        : `<button type="button" class="sanctuary-expand-btn" data-toggle-reader-drawer="1" title="Show Shuffle controls (B)">» Controls</button>`
    }

    <main class="sanctuary-stage" id="sanctuaryScroll">
      ${
        state.shuffleLoading && !msg
          ? `<div class="empty-state" style="padding-top:96px;"><h3>Shuffling your mailbox...</h3></div>`
          : !msg
            ? `<div class="reading-sheet" style="max-width:540px;margin-top:48px;">
                <div class="empty-state" style="padding:52px 32px;">
                  <h3>No matching emails in local cache</h3>
                  <p style="margin:0;">${esc(state.shuffleMatchNote || "This lens")} found 0 cached emails in ${esc(state.shuffleScopeNote || state.shuffleScope)}. Try another lens, switch scope, or ask your agent to sync headers first.</p>
                  <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:6px;">
                    ${state.shuffleLens !== "surprise_me" ? `<button type="button" class="btn btn-sm btn-solid" data-shuffle-lens="surprise_me">Try Surprise Me</button>` : ""}
                    ${state.shuffleScope !== "all" ? `<button type="button" class="btn btn-sm" data-shuffle-scope="all">Switch to All Mail</button>` : ""}
                  </div>
                </div>
              </div>`
            : `<article class="reading-sheet">
                <header class="reading-sheet-head">
                  <h1 class="reading-title">${esc(msg.subject || "(no subject)")}</h1>
                  <div class="reading-byline">
                    <span><strong>${esc(msg.sender_address)}</strong>${msg.folder.toUpperCase() !== "INBOX" ? ` · ${esc(msg.folder)}` : ""}${msg.has_user_reply ? " · Replied" : ""}</span>
                    <span>${esc(formatDateFull(msg.sent_at))}${ageLabel ? ` · <span class="reading-age">${esc(ageLabel)}</span>` : ""}${(() => {
                      const shufAtts = body?.attachment_names?.length
                        ? body.attachment_names
                        : msg.attachment_names ?? [];
                      if (shufAtts.length > 0) {
                        return ` · 📎 ${esc(formatAttachmentSummary(shufAtts))}`;
                      }
                      return msg.has_attachments ? " · 📎 Has attachments" : "";
                    })()}</span>
                  </div>
                  ${renderRemoteImagesNotice(msgKey, body, imagesEnabled)}
                </header>

                <div class="reading-sheet-body${plainAdaptive ? " plain-adaptive" : ""}">
                  ${
                    body
                      ? `<iframe class="reader-iframe" scrolling="no" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcdoc="${esc(buildReaderSrcdoc(body, imagesEnabled))}" title="Shuffle full email reader"></iframe>`
                      : isLoadingBody
                        ? `<div class="empty-state" style="padding:72px 24px;"><h3>Loading email...</h3><p>Fetching full message &amp; inline images over IMAP.</p></div>`
                        : err
                          ? `<div class="empty-state" style="padding:72px 24px;">
                              <h3 class="warn-strong">Could not load email</h3>
                              <p style="max-width:440px;">${esc(err)}</p>
                              <div style="display:flex;gap:8px;">
                                <button type="button" class="btn btn-sm" data-retry-reader="${esc(msgKey)}">Retry load</button>
                                <button type="button" class="btn btn-sm btn-solid" data-shuffle-next="1">Next →</button>
                              </div>
                            </div>`
                          : `<div class="empty-state" style="padding:72px 24px;"><p>Loading email...</p></div>`
                  }
                </div>
              </article>`
      }
    </main>
  </div>`;
}

function renderLockScreen(): string {
  return `<div class="page-view" style="max-width:460px;margin:48px auto;">
    <section class="section-block" style="border:1px solid var(--border-strong);background:var(--pane);padding:24px;">
      <h1 class="page-h1" style="margin-bottom:6px;">Unlock Email Triage</h1>
      <p class="page-desc" style="margin-bottom:14px;">
        Enter the 8-character <strong>Human UI Unlock Code</strong> shown in the terminal or Windows system tray where you started Email Triage.
        AI agents cannot approve batches or access this screen without your unlock session.
      </p>
      <form id="unlockForm" style="display:flex;flex-direction:column;gap:12px;">
        <input class="input-field" id="unlockCodeInput" type="text" autocomplete="off" spellcheck="false" style="font-family:var(--font-mono);font-size:16px;letter-spacing:0.08em;text-transform:uppercase;" placeholder="XXXX-XXXX" required />
        ${
          state.unlockError
            ? `<div class="notice-line error">${esc(state.unlockError)}</div>`
            : ""
        }
        <button class="btn btn-solid" type="submit" ${state.unlocking ? "disabled" : ""}>
          ${state.unlocking ? "Verifying..." : "Unlock Review UI"}
        </button>
      </form>
    </section>
  </div>`;
}

function renderStatsStrip(acct: AccountInfo | null): string {
  const inboxFolder = acct?.folders.find(
    (f) => f.folder.toUpperCase() === "INBOX"
  );
  const inboxCount = inboxFolder
    ? inboxFolder.total_messages.toLocaleString()
    : "—";
  const bytesUsed = acct?.today_metrics.bytes_downloaded ?? 0;
  const warnBytes = state.health?.bandwidth_warn_bytes ?? 500 * 1024 * 1024;
  const pauseBytes = state.health?.bandwidth_pause_bytes ?? 1500 * 1024 * 1024;
  const bwCls =
    bytesUsed >= pauseBytes ? "danger" : bytesUsed >= warnBytes ? "warn" : "";
  const apiCost = acct?.today_metrics.decisions_cost_usd ?? 0;

  const latestMcp = state.health?.mcp_activity?.[0];
  const mcpText = latestMcp
    ? `MCP active (${latestMcp.client_name}, ${formatRelative(latestMcp.created_at)})`
    : "MCP ready (awaiting agent)";

  const activeConns = state.health?.active_imap_connections ?? 0;

  return `<div class="stats-strip">
    <div class="stats-group">
      <span class="stat-item"><span class="stat-label">Inbox</span><span class="stat-value">${esc(inboxCount)}</span></span>
      <span class="stat-item"><span class="stat-label">24h IMAP</span><span class="stat-value ${bwCls}">${formatBytes(bytesUsed)} / 1,500 MB</span></span>
      <span class="stat-item"><span class="stat-label">Decisions API</span><span class="stat-value">$${apiCost.toFixed(4)}</span></span>
    </div>
    <div class="stats-group">
      <span class="${latestMcp ? "status-ok" : "status-muted"}">${esc(mcpText)}</span>
      <span class="status-muted">${activeConns} IMAP conn | UIDVALIDITY guarded</span>
    </div>
  </div>`;
}

function renderPreviewPane(
  batch: BatchDetail,
  item: BatchItem | null
): string {
  if (!item) {
    if (batch.action_type === "rename_label") {
      return `<aside class="preview-pane">
        <div class="empty-state">
          <h3>Whole-Label Rename</h3>
          <p><code>${esc(batch.source_label || "?")}</code> → <code>${esc(batch.target_label || "?")}</code></p>
          <p class="status-muted">All messages and sub-labels under this label move atomically via IMAP RENAME.</p>
        </div>
      </aside>`;
    }
    return `<aside class="preview-pane">
      <div class="empty-state">
        <h3>No message selected</h3>
        <p>Select any row in the table (or press J / K) to inspect its preview.</p>
      </div>
    </aside>`;
  }

  const consentKey = itemConsentKey(item);
  const selKey = itemSelectionKey(item);
  const loadImgs = Boolean(state.loadExternalImages[consentKey]);
  const isUnscored = item.confidence === null || item.tier === "unscored";
  const pct = isUnscored ? null : Math.round((item.confidence ?? 0) * 100);
  const tierLabel =
    isUnscored
      ? "Unscored"
      : item.tier === "tier2_agent"
        ? "Tier 2 Agent"
        : item.tier === "rule"
          ? "Rule"
          : "Tier 1 Decisions";

  const cachedPreview = getCachedPreview(item);
  const hasFreshBody = cachedPreview !== null;
  const blockedCount = cachedPreview?.blocked_image_count ?? item.blocked_image_count ?? 0;
  const srcdoc = hasFreshBody ? buildIframeSrcdoc(item, loadImgs) : "";

  const replyMeta = item.has_user_reply
    ? " (User reply detected)"
    : batch.sent_sync_verified
      ? " (0 user replies verified)"
      : " (Sent sync UNVERIFIED)";
  const attNames = item.attachment_names ?? [];
  const hasAtt = Boolean(item.has_attachments) || attNames.length > 0;
  const diverted = isDivertedToManualTrash(item);
  const canDivert = canDivertToManualTrash(batch);

  return `<aside class="preview-pane">
    <div class="preview-header">
      <h3 class="preview-subject">${esc(item.subject)}</h3>
      <div class="preview-meta">
        <span>From: <strong>${esc(item.sender_address)}</strong></span>
        <span><strong>${esc(formatDateFull(item.sent_at))}</strong> · ${esc(item.folder)} UID ${item.uid} · ${item.thread_message_count} msg thread${replyMeta}</span>
      </div>
      ${
        hasAtt
          ? `<div class="preview-attachments">📎 ${esc(
              attNames.length > 0
                ? formatAttachmentSummary(attNames)
                : "Has attachments"
            )} <span class="status-muted">(not downloaded)</span></div>`
          : ""
      }
      <div class="preview-actions">
        ${
          diverted
            ? `<span class="diverted-badge">→ Queued in Manual Trash</span>`
            : `<button class="btn btn-sm" data-exclude-item="${item.uid}" data-folder="${esc(item.folder)}" data-excluded="${item.excluded ? "0" : "1"}" type="button">
                ${item.excluded ? "Restore to batch" : "Exclude (Keep)"}
              </button>`
        }
        ${
          canDivert && !diverted && item.execution_state === "pending"
            ? `<button class="btn btn-sm row-btn-trash" data-divert-trash="${item.uid}" data-folder="${esc(item.folder)}" ${state.busySingleAction ? "disabled" : ""} type="button" title="Exclude from this batch and add to Manual Trash (D)">
                → Manual Trash (D)
              </button>`
            : ""
        }
        <button class="btn btn-sm" data-whitelist-sender="${esc(item.sender_address)}" type="button" title="Whitelist exact sender ${esc(item.sender_address)}">
          Whitelist ${esc(item.sender_address)}
        </button>
      </div>
    </div>

    <div class="preview-reason">
      <strong>Classification (${isUnscored ? "Unscored" : `${pct}%, ${esc(tierLabel)}`}):</strong> ${esc(item.reason || "No explanation provided.")}
    </div>

    ${
      hasFreshBody
        ? `<div class="tracker-banner">
              <span>${
                loadImgs
                  ? "External images loaded for this preview."
                  : `External images &amp; trackers blocked${blockedCount > 0 ? ` (${blockedCount} blocked)` : ""}.`
              }</span>
              <button class="btn btn-sm" data-toggle-images="${esc(consentKey)}" type="button">
                ${loadImgs ? "Block images" : "Load images"}
              </button>
            </div>
          <div class="preview-frame-wrap">
            <iframe class="preview-iframe" sandbox="" srcdoc="${esc(srcdoc)}" title="Sanitized email preview"></iframe>
          </div>`
        : item.has_cached_body
          ? `<div class="empty-state" style="padding:28px 16px;border:1px dashed var(--border-strong);background:var(--bg);">
              <p style="margin:0;">Loading cached email preview...</p>
            </div>`
          : `<div class="empty-state" style="padding:28px 16px;border:1px dashed var(--border-strong);background:var(--bg);">
            ${
              state.previewErrors[consentKey]
                ? `<p class="warn-strong" style="margin:0;max-width:360px;">${esc(state.previewErrors[consentKey])}</p>`
                : `<p style="margin:0;">Email body not downloaded yet.</p>`
            }
            <button class="btn btn-sm btn-solid" data-fetch-preview="${item.uid}" data-folder="${esc(item.folder)}" ${state.loadingPreviewKey === consentKey ? "disabled" : ""} type="button">
              ${
                state.loadingPreviewKey === consentKey
                  ? "Loading email..."
                  : state.previewErrors[consentKey]
                    ? "Retry load"
                    : "Load email"
              }
            </button>
          </div>`
    }
  </aside>`;
}

function renderQueueView(acct: AccountInfo | null): string {
  if (state.accounts.length === 0) {
    return `<div class="page-view">
      <div class="empty-state" style="border:1px solid var(--border);background:var(--pane);">
        <h3>Connect your first Gmail or Google Workspace account</h3>
        <p style="max-width:480px;margin:0;">Add an IMAP account with a 16-character Google App Password in <strong>Accounts &amp; Keys</strong>, then connect T3 Code or your CLI agent via the <strong>Connect Agent (MCP)</strong> tab.</p>
        <button class="btn btn-solid" data-nav="accounts" type="button">Open Accounts &amp; Keys</button>
      </div>
    </div>`;
  }

  const pending = getPendingBatches();
  const batch = getSelectedBatch();

  if (pending.length === 0 || !batch) {
    return `<div class="page-view">
      <div class="empty-state" style="border:1px solid var(--border);background:var(--pane);">
        <h3>No batches awaiting approval${acct ? ` for ${esc(acct.label)}` : ""}</h3>
        <p style="max-width:520px;margin:0;">Ask your agent in T3 Code to inspect your inbox and stage batches for review. Staged batches appear here live as soon as the agent creates them.</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:6px;">
          <button class="btn btn-solid" data-nav="mcp" type="button">Connect Agent (MCP) instructions</button>
          <button class="btn" data-nav="history" type="button">View History &amp; Undo</button>
        </div>
      </div>
    </div>`;
  }

  const rows = getFilteredItems(batch);
  const selectedItem =
    rows.find((r) => itemSelectionKey(r) === state.selectedItemKey) ??
    rows[0] ??
    null;

  const highPct =
    batch.total_count > 0
      ? Math.round((batch.high_certainty_count / batch.total_count) * 1000) / 10
      : 100;
  const midPct = Math.max(0, Math.round((100 - highPct) * 10) / 10);
  const isBusy =
    state.busyBatchId === batch.id || batch.status === "executing";
  const prog = state.batchProgress[batch.id];
  const detailReady = isCachedDetailFresh(batch.id) && state.loadingBatchId !== batch.id;
  const canApprove =
    !isBusy &&
    detailReady &&
    (batch.action_type === "rename_label" ||
      (batch.active_count > 0 &&
        !(Boolean(state.searchQuery.trim()) && rows.length === 0)));
  const approveDisabledTitle = !detailReady
    ? "Loading batch details..."
    : Boolean(state.searchQuery.trim()) && rows.length === 0
      ? "Clear filter before approving"
      : "";
  const execBtnText = isBusy
    ? prog && prog.total > 0
      ? `Executing ${prog.processed.toLocaleString()} / ${prog.total.toLocaleString()} (${prog.executed.toLocaleString()} ok${prog.failed > 0 ? `, ${prog.failed} failed` : ""})...`
      : "Executing on IMAP..."
    : !detailReady
      ? "Loading batch details..."
      : actionVerb(batch, acct);

  const replyBadge = batch.sent_sync_verified
    ? `<strong class="${batch.replied_thread_count > 0 ? "warn-strong" : ""}">${batch.replied_thread_count} replied</strong>`
    : `<strong class="warn-strong">Sent sync unverified</strong>`;

  return `<div class="workspace-3pane${state.sidebarCollapsed ? " sidebar-collapsed" : ""}">
    ${
      state.sidebarCollapsed
        ? ""
        : `<aside class="chunk-rail">
      <div class="rail-header">
        <span>Staged batches (${pending.length})</span>
        <button class="sidebar-toggle-btn" data-toggle-sidebar="1" type="button" title="Collapse batch sidebar">«</button>
      </div>
      ${pending
        .map((b) => {
          const bHigh =
            b.total_count > 0
              ? Math.round((b.high_certainty_count / b.total_count) * 100)
              : 100;
          const isRename = b.action_type === "rename_label";
          const isManualTrash = b.title === "Manual Trash" && b.action_type === "trash";
          const bYearRange = isRename
            ? ""
            : formatYearRange(b.oldest_sent_at, b.newest_sent_at);
          return `<button class="chunk-item${b.id === batch.id ? " active" : ""}" data-select-batch="${esc(b.id)}" type="button">
            <div class="chunk-item-top">
              <span class="chunk-title">${esc(b.title)}</span>
              <span class="chunk-count">${isRename ? "Label" : b.active_count.toLocaleString()}</span>
            </div>
            <div class="chunk-meta">
              <span class="${actionClass(b.action_type)}">${esc(actionLabel(b))}</span>
              <span>${isRename ? "IMAP RENAME" : `${bYearRange ? `${esc(bYearRange)} · ` : ""}${isManualTrash ? "Manual" : `${bHigh}% AI`}`}</span>
            </div>
          </button>`;
        })
        .join("")}
    </aside>

    <div class="pane-resizer" data-resize="left" role="separator" aria-orientation="vertical" aria-label="Resize batches sidebar" title="Drag to resize · Double-click to reset"></div>`
    }

    <main class="center-pane">
      <section class="batch-header">
        <div class="batch-header-top">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1;">
            ${
              state.sidebarCollapsed
                ? `<button class="sidebar-toggle-btn" data-toggle-sidebar="1" type="button" title="Show staged batches (${pending.length})">» ${pending.length}</button>`
                : ""
            }
            <div style="min-width:0;flex:1;">
              <h2 class="batch-h2" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(batch.title)}</h2>
              <div class="batch-sub">${
                batch.action_type === "rename_label"
                  ? `Whole-label rename: ${esc(batch.source_label || "?")} → ${esc(batch.target_label || "?")}`
                  : (() => {
                      const yr = formatBatchActiveYearRange(batch);
                      return `${esc(batch.primary_sender)} · ${batch.active_count.toLocaleString()} active${batch.excluded_count > 0 ? ` (${batch.excluded_count} excluded)` : ""}${yr ? ` · ${esc(yr)}` : ""}`;
                    })()
              }</div>
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
            ${
              batch.action_type !== "rename_label" && batch.total_count > 0
                ? `<button class="btn btn-sm" data-open-reader="${esc(batch.id)}" type="button" title="Read messages in full-body + images view">Open in Reader</button>`
                : ""
            }
            <span class="${actionClass(batch.action_type)}" style="font-size:12.5px;">${esc(actionLabel(batch))}</span>
            <button class="sidebar-toggle-btn" data-toggle-header-details="1" type="button">${state.headerDetailsOpen ? "Hide details ▴" : "Details ▾"}</button>
          </div>
        </div>

        ${
          batch.action_type === "rename_label"
            ? `<div class="assessment-compact">
                <span class="assessment-preview"><strong>Assessment:</strong> ${esc(batch.summary_reason)}</span>
                <span><strong>Reversible via Undo</strong></span>
              </div>`
            : (() => {
                const unscoredItems = batch.items.filter(
                  (it) => !it.excluded && (it.confidence === null || it.tier === "unscored")
                ).length;
                const flaggedItems = batch.items.filter(
                  (it) =>
                    !it.excluded &&
                    (it.reason.includes("[Decisions flagged KEEP]") ||
                      it.reason.includes("[Prior AI score was for "))
                ).length;
                const largeItems = batch.items.filter(
                  (it) => !it.excluded && it.size_bytes >= 256 * 1024
                ).length;
                const attachItems = batch.items.filter(
                  (it) =>
                    !it.excluded &&
                    (Boolean(it.has_attachments) || (it.attachment_names?.length ?? 0) > 0)
                ).length;
                const chips: string[] = [];
                if (flaggedItems > 0) {
                  chips.push(`<button class="row-btn" data-quick-filter=":flagged" type="button" style="border-color:var(--danger);color:var(--danger);">${flaggedItems} conflicting/KEEP</button>`);
                }
                if (batch.replied_thread_count > 0) {
                  chips.push(`<button class="row-btn" data-quick-filter=":replied" type="button">${batch.replied_thread_count} replied</button>`);
                }
                if (attachItems > 0) {
                  chips.push(`<button class="row-btn" data-quick-filter=":attachments" type="button">📎 ${attachItems} with attachments</button>`);
                }
                if (unscoredItems > 0) {
                  chips.push(`<button class="row-btn" data-quick-filter=":unscored" type="button">${unscoredItems} unscored</button>`);
                }
                if (largeItems > 0) {
                  chips.push(`<button class="row-btn" data-quick-filter=":large" type="button">${largeItems} large (&gt;250 KB)</button>`);
                }
                const unscoredPct =
                  batch.total_count > 0
                    ? Math.round((batch.unscored_count / batch.total_count) * 1000) / 10
                    : 0;
                const tier2Pct = Math.max(
                  0,
                  Math.round((100 - highPct - unscoredPct) * 10) / 10
                );
                return `<div class="invariants-row">
                  <span><strong class="${batch.uidvalidity_verified ? "" : "warn-strong"}">${batch.uidvalidity_verified ? "Identity verified" : "Identity mismatch"}</strong></span>
                  <span>${replyBadge}</span>
                  <span><strong>Reversible</strong></span>
                  ${
                    batch.allow_expired_auth_cleanup
                      ? `<span title="Opt-in enabled for expired login codes (≥7d) and sign-in/password-reset alerts (≥30d); recent alerts and permanent backup/recovery codes remain blocked."><strong class="warn-strong">Expired auth cleanup</strong></span>`
                      : ""
                  }
                  ${chips.length > 0 ? `<span>|</span>${chips.join(" ")}` : ""}
                </div>
                ${
                  state.headerDetailsOpen
                    ? `<div class="assessment-block">
                        <strong>Agent assessment:</strong> ${esc(batch.summary_reason)}
                        <div class="status-muted" style="margin-top:6px;font-size:11.5px;">Diagnostics: UIDVALIDITY ${batch.uidvalidity_verified ? "verified" : "MISMATCH"} · Sent ${batch.sent_sync_verified ? `verified (${esc(batch.sent_synced_at ? formatRelative(batch.sent_synced_at) : "ok")})` : "UNVERIFIED"} · Revision <code>${esc(batch.approval_revision.slice(0, 12))}</code></div>
                      </div>
                      <div class="certainty-row">
                        <span>Certainty split</span>
                        <div class="certainty-track">
                          <div class="certainty-hi" style="width:${highPct}%;"></div>
                          <div class="certainty-mid" style="width:${tier2Pct}%;"></div>
                        </div>
                        <span><strong>${highPct}%</strong> AI Verified · <strong>${tier2Pct}%</strong> Agent${unscoredPct > 0 ? ` · <strong class="warn-strong">${unscoredPct}%</strong> Unscored` : ""}</span>
                      </div>`
                    : `<div class="assessment-compact">
                        <span class="assessment-preview"><strong>Assessment:</strong> ${esc(batch.summary_reason)}</span>
                        <span style="white-space:nowrap;"><strong>${highPct}%</strong> AI${unscoredPct > 0 ? ` · <strong class="warn-strong">${unscoredPct}%</strong> Unscored` : ""}</span>
                      </div>`
                }`;
              })()
        }
      </section>

      ${
        batch.action_type === "rename_label"
          ? `<div class="table-wrap" style="padding:24px;">
        <div class="assessment-block" style="margin:0;">
          <div style="font-weight:600;margin-bottom:8px;">Label Reorganization Details</div>
          <div style="margin-bottom:6px;"><strong>From:</strong> <code>${esc(batch.source_label || "")}</code></div>
          <div style="margin-bottom:6px;"><strong>To:</strong> <code>${esc(batch.target_label || "")}</code></div>
          <div class="status-muted" style="margin-top:10px;">Executes a single atomic server-side IMAP <code>RENAME</code> (auto-creating any missing parent label such as <code>${esc((batch.target_label || "").includes("/") ? (batch.target_label || "").split("/").slice(0, -1).join("/") : "parent")}</code>). All messages under the source label move immediately with zero message duplication and one-click Undo.</div>
        </div>
      </div>`
          : `<div class="table-toolbar">
        <input class="input-field search-input" id="tableSearch" type="search" value="${esc(state.searchQuery)}" placeholder="Filter subject, sender, year, attachment, or tier (J/K move, X keep, D trash)..." />
        ${
          state.searchQuery.trim()
            ? `<span class="warn-strong" style="font-size:12px;">Showing ${rows.length.toLocaleString()} of ${batch.total_count.toLocaleString()} — approval applies to all ${batch.active_count.toLocaleString()} active</span>
               <button class="row-btn" data-quick-filter="" type="button">Clear filter</button>`
            : `<span class="status-muted">${state.loadingBatchId === batch.id ? "Loading batch..." : `${rows.length.toLocaleString()} messages · unscored / lowest confidence first`}</span>`
        }
      </div>

      <div class="table-wrap">
        ${
          batch.total_count === 0 && state.loadingBatchId !== batch.id
            ? `<div class="empty-state" style="padding:36px 24px;">
                <h3 style="margin:0;">This staged batch has 0 messages</h3>
                <p style="margin:0;max-width:440px;">All candidate messages were skipped or removed before execution. Dismissing clears it from your queue without touching your mailbox.</p>
                <button class="btn btn-solid" data-dismiss-batch="${esc(batch.id)}" data-dismiss-immediate="1" ${isBusy ? "disabled" : ""} type="button">Dismiss empty batch</button>
              </div>`
            : `<table class="triage-table">
          <thead>
            <tr>
              <th>Subject</th>
              <th style="width:76px;">Date</th>
              <th style="width:120px;">Confidence</th>
              <th style="width:${canDivertToManualTrash(batch) ? "132px" : "82px"};">Action</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .map((r) => {
                const isUnscored = r.confidence === null || r.tier === "unscored";
                const pct = isUnscored ? 0 : Math.round((r.confidence ?? 0) * 100);
                const isWarn = isUnscored || pct < 95 || r.tier !== "tier1_decisions";
                const rKey = itemSelectionKey(r);
                const isSel =
                  selectedItem && itemSelectionKey(selectedItem) === rKey;
                const tierShort =
                  isUnscored
                    ? "Unscored"
                    : r.tier === "tier2_agent"
                      ? "Agent"
                      : r.tier === "rule"
                        ? "Rule"
                        : "AI";
                const dt = formatDateTableParts(r.sent_at);
                const attNames = r.attachment_names ?? [];
                const hasAtt = Boolean(r.has_attachments) || attNames.length > 0;
                const attTitle =
                  attNames.length > 0
                    ? `Attachments: ${attNames.join(", ")}`
                    : "Has attachments";
                const diverted = isDivertedToManualTrash(r);
                const allowDivert = canDivertToManualTrash(batch);
                return `<tr class="${isSel ? "selected " : ""}${r.excluded ? "excluded" : ""}" data-select-item-key="${esc(rKey)}">
                  <td class="subj-cell">
                    <div class="subj-line" title="${esc(r.subject)}">${esc(r.subject)}${
                      hasAtt
                        ? `<span class="attach-pill" title="${esc(attTitle)}">📎${attNames.length > 1 ? ` ${attNames.length}` : ""}</span>`
                        : ""
                    }</div>
                    <div class="subj-meta">${esc(r.sender_address)} · ${esc(r.folder)}</div>
                  </td>
                  <td class="date-cell" title="${esc(dt.full)}">
                    <div class="date-year">${esc(dt.year)}</div>
                    ${dt.monthDay ? `<div class="date-md">${esc(dt.monthDay)}</div>` : ""}
                  </td>
                  <td style="white-space:nowrap;">
                    <span class="score-cell">
                      <span class="score-num${isWarn ? " warn" : ""}">${isUnscored ? "Unscored" : `${pct}%`}</span>
                      <span class="status-muted" style="font-size:11px;">${isUnscored ? "" : esc(tierShort)}</span>
                    </span>
                  </td>
                  <td style="white-space:nowrap;">
                    ${
                      diverted
                        ? `<span class="diverted-badge" title="Queued in Manual Trash batch">→ Trash</span>`
                        : `<span class="row-action-cell">
                            <button class="row-btn" data-exclude-item="${r.uid}" data-folder="${esc(r.folder)}" data-excluded="${r.excluded ? "0" : "1"}" type="button">
                              ${r.excluded ? "Restore" : "Exclude"}
                            </button>
                            ${
                              allowDivert && !r.excluded && r.execution_state === "pending"
                                ? `<button class="row-btn row-btn-trash" data-divert-trash="${r.uid}" data-folder="${esc(r.folder)}" type="button" title="Send to Manual Trash batch (D)">Trash</button>`
                                : ""
                            }
                          </span>`
                    }
                  </td>
                </tr>`;
              })
              .join("")}
          </tbody>
        </table>`
        }
      </div>`
      }

      <div class="exec-bar">
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          ${
            batch.action_type === "rename_label" ||
            batch.total_count === 0 ||
            !batch.primary_sender.includes("@")
              ? ""
              : `<button class="btn btn-sm" data-whitelist-sender="${esc(batch.primary_sender.split(" (")[0])}" type="button" title="Whitelist exact sender ${esc(batch.primary_sender.split(" (")[0])}">Whitelist ${esc(batch.primary_sender.split(" (")[0])}</button>`
          }
          ${
            batch.excluded_count > 0
              ? `<button class="btn btn-sm" data-restore-all-batch="${esc(batch.id)}" ${isBusy ? "disabled" : ""} type="button">Restore all excluded (${batch.excluded_count})</button>`
              : ""
          }
          ${(() => {
            const isEmptyNonRename =
              batch.action_type !== "rename_label" && batch.total_count === 0;
            const armed = state.confirmDismissBatchId === batch.id;
            return `<button class="btn btn-sm${armed ? " btn-trash" : ""}" data-dismiss-batch="${esc(batch.id)}"${isEmptyNonRename ? ' data-dismiss-immediate="1"' : ""} ${isBusy ? "disabled" : ""} type="button">${
              armed
                ? "Click again to dismiss"
                : isEmptyNonRename
                  ? "Dismiss empty batch"
                  : "Dismiss batch"
            }</button>`;
          })()}
        </div>
        <button class="btn ${batch.action_type === "trash" ? "btn-trash" : "btn-solid"}" data-execute-batch="${esc(batch.id)}" data-execute-revision="${esc(batch.approval_revision)}" ${canApprove ? "" : "disabled"} type="button" title="${esc(approveDisabledTitle)}">
          ${esc(execBtnText)}
        </button>
      </div>
    </main>

    <div class="pane-resizer" data-resize="right" role="separator" aria-orientation="vertical" aria-label="Resize email preview pane" title="Drag to resize · Double-click to reset"></div>

    ${renderPreviewPane(batch, selectedItem)}
  </div>`;
}

function renderMcpView(): string {
  const daemonUrl = state.health?.daemon_url ?? window.location.origin;
  const snippets = getMcpSnippets(daemonUrl, state.health?.mcp_bridge);
  const active = snippets[state.mcpClient];
  const activity = state.health?.mcp_activity ?? [];

  return `<div class="page-view">
    <div class="page-header">
      <div>
        <h1 class="page-h1">Connect AI Agent (MCP)</h1>
        <p class="page-desc">Connect T3 Code, Claude Code, Codex, or Antigravity to this local daemon. Agents authenticate with a stage-only token and cannot execute or undo batches without your unlocked Review UI session.</p>
      </div>
    </div>

    <div class="two-col-grid">
      <section class="section-block">
        <h2 class="section-title">1. Local Daemon &amp; Guardrail Status</h2>
        <div class="kv-table">
          <span class="kv-k">Daemon endpoint</span><span class="kv-v">${esc(daemonUrl)}</span>
          <span class="kv-k">MCP bridge binary</span><span class="kv-v">email-triage-mcp (stdio to authenticated loopback HTTP)</span>
          <span class="kv-k">Credential store</span><span class="kv-v">${esc(state.health?.secret_backend ?? "encrypted")}</span>
          <span class="kv-k">Mutation policy</span><span class="kv-v status-ok">Stage only (human unlock + UI click required)</span>
          <span class="kv-k">Active IMAP conns</span><span class="kv-v">${state.health?.active_imap_connections ?? 0} (max 1 per account)</span>
        </div>
        <div style="font-size:13px;color:var(--muted);">
          Once registered, open T3 Code and ask: <em>"Inspect my connected Gmail account, sync Sent and Inbox headers, find high-volume marketing senders, separate receipts from promos, and stage review batches."</em>
        </div>
      </section>

      <section class="section-block">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
          <h2 class="section-title">2. Client Setup Instructions</h2>
          <div class="seg-control">
            ${(["t3", "claude", "codex", "antigravity"] as McpClientKey[])
              .map(
                (k) =>
                  `<button class="${state.mcpClient === k ? "active" : ""}" data-mcp-client="${k}" type="button">${esc(snippets[k].label)}</button>`
              )
              .join("")}
          </div>
        </div>
        <div style="font-size:13px;color:var(--muted);">${esc(active.hint)}</div>
        <pre class="code-block">${esc(active.code)}</pre>
        <div style="display:flex;align-items:center;gap:12px;">
          <button class="btn btn-solid btn-sm" data-copy-mcp="1" type="button">${state.mcpCopied ? "Copied snippet" : "Copy setup snippet"}</button>
          <span class="status-muted" style="font-size:12px;">Reload MCP tools in your client after saving.</span>
        </div>
      </section>
    </div>

    <section class="section-block">
      <h2 class="section-title">Recent Agent Activity</h2>
      ${
        activity.length === 0
          ? `<div class="status-muted">No agent MCP tool calls recorded yet. Once connected, calls appear here live.</div>`
          : `<table class="triage-table" style="background:var(--bg);border:1px solid var(--border);">
              <thead><tr><th>Time</th><th>Client</th><th>Tool</th><th>Summary</th></tr></thead>
              <tbody>
                ${activity
                  .map(
                    (ev) => `<tr>
                      <td style="white-space:nowrap;">${esc(formatRelative(ev.created_at))}</td>
                      <td style="white-space:nowrap;font-weight:600;">${esc(ev.client_name)}</td>
                      <td style="font-family:var(--font-mono);font-size:12px;">${esc(ev.tool_name)}</td>
                      <td>${esc(ev.summary)}</td>
                    </tr>`
                  )
                  .join("")}
              </tbody>
            </table>`
      }
    </section>
  </div>`;
}

function renderAccountsView(): string {
  return `<div class="page-view">
    <div class="page-header">
      <div>
        <h1 class="page-h1">Accounts, API Key &amp; Rules</h1>
        <p class="page-desc">Manage IMAP accounts, your Google Decisions API key, and sender whitelist rules directly in the UI. Secrets are encrypted via ${esc(state.health?.secret_backend ?? "local vault")}.</p>
      </div>
      <button class="btn btn-sm" data-purge-cache="1" type="button">Purge ephemeral body cache</button>
    </div>

    <div class="two-col-grid">
      <section class="section-block">
        <h2 class="section-title">Connected IMAP Accounts</h2>
        ${
          state.accounts.length === 0
            ? `<div class="status-muted">No accounts connected yet. Add one below using a Google App Password (myaccount.google.com/apppasswords).</div>`
            : state.accounts
                .map((a) => {
                  const inbox = a.folders.find(
                    (f) => f.folder.toUpperCase() === "INBOX"
                  );
                  const sent = a.folders.find(
                    (f) => f.folder === a.sent_folder
                  );
                  const trash = a.folders.find(
                    (f) => f.folder === a.trash_folder
                  );
                  return `<div class="account-row">
                    <div class="account-row-top">
                      <div>
                        <strong>${esc(a.label)}</strong>
                        <span class="status-muted" style="margin-left:8px;">${esc(a.username)}</span>
                      </div>
                      <div style="display:flex;gap:8px;">
                        <button class="btn btn-sm" data-test-account="${esc(a.id)}" type="button">Test</button>
                        <button class="btn btn-sm${state.confirmDeleteAccountId === a.id ? " btn-trash" : ""}" data-delete-account="${esc(a.id)}" type="button">${state.confirmDeleteAccountId === a.id ? "Confirm remove" : "Remove"}</button>
                      </div>
                    </div>
                    <div style="font-size:12px;color:var(--muted);">
                      ${esc(a.imap_host)}:${a.imap_port} | Provider: ${esc(a.provider_kind)} | Trash: ${esc(a.trash_folder || "unverified (Trash disabled)")}
                    </div>
                    <div style="font-size:12px;color:var(--muted);">
                      Inbox: <strong>${inbox ? inbox.total_messages.toLocaleString() : "—"}</strong> |
                      Sent: <strong>${sent ? sent.total_messages.toLocaleString() : "—"}</strong> |
                      Trash: <strong>${trash ? trash.total_messages.toLocaleString() : "—"}</strong>
                    </div>
                  </div>`;
                })
                .join("")
        }

        <form id="addAccountForm" style="display:flex;flex-direction:column;gap:12px;padding-top:8px;border-top:1px solid var(--border);">
          <strong style="font-size:13.5px;">Add Gmail / Google Workspace / IMAP Account</strong>
          <div class="form-grid">
            <div class="form-field">
              <label for="accLabel">Account Label</label>
              <input class="input-field" id="accLabel" name="label" placeholder="e.g. Frank (Gmail) or Dad (Gmail)" required />
            </div>
            <div class="form-field">
              <label for="accEmail">Email Address</label>
              <input class="input-field" id="accEmail" name="username" type="email" placeholder="you@gmail.com" required />
            </div>
            <div class="form-field full">
              <label for="accPassword">16-Character Google App Password (encrypted locally)</label>
              <input class="input-field" id="accPassword" name="password" type="password" placeholder="xxxx xxxx xxxx xxxx" required />
            </div>
            <div class="form-field">
              <label for="accHost">IMAP Host</label>
              <input class="input-field" id="accHost" name="imap_host" value="imap.gmail.com" required />
            </div>
            <div class="form-field">
              <label for="accPort">TLS Port</label>
              <input class="input-field" id="accPort" name="imap_port" type="number" value="993" required />
            </div>
          </div>
          ${
            state.accountFormMsg
              ? `<div class="notice-line ${state.accountFormMsg.type}">${esc(state.accountFormMsg.text)}</div>`
              : ""
          }
          <div>
            <button class="btn btn-solid" type="submit" ${state.addingAccount ? "disabled" : ""}>
              ${state.addingAccount ? "Verifying IMAP TLS connection..." : "Verify & Add Account"}
            </button>
          </div>
        </form>
      </section>

      <div style="display:flex;flex-direction:column;gap:24px;">
        <section class="section-block">
          <h2 class="section-title">Google Decisions API Key (Optional, Recommended)</h2>
          <div style="font-size:13px;color:var(--muted);">
            Powers fast Tier-1 bulk verification via <code>gemini-decision-2</code> ($0.10 / 1M input tokens, $0 output) without spending your CLI agent's context window. Leave empty to let your CLI agent classify directly.
          </div>
          <div style="font-size:12.5px;">
            Status: <strong class="${state.health?.decisions_api_configured ? "status-ok" : "status-muted"}">${
              state.health?.decisions_api_configured
                ? `Configured (${esc(state.health.decisions_api_masked)})`
                : "Not configured (CLI agent fallback mode)"
            }</strong>
          </div>
          <form id="apiKeyForm" style="display:flex;flex-direction:column;gap:10px;">
            <input class="input-field" id="decisionsKeyInput" type="password" style="font-family:var(--font-mono);" placeholder="Enter Gemini API key (AIza...) or leave blank to clear" />
            ${
              state.apiKeyMsg
                ? `<div class="notice-line ${state.apiKeyMsg.type}">${esc(state.apiKeyMsg.text)}</div>`
                : ""
            }
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="btn btn-solid btn-sm" type="submit" ${state.savingApiKey ? "disabled" : ""}>${state.savingApiKey ? "Saving..." : "Save Key"}</button>
              <button class="btn btn-sm" id="verifySaveKeyBtn" type="button" ${state.savingApiKey ? "disabled" : ""}>Save &amp; Verify Live</button>
            </div>
          </form>
        </section>

        <section class="section-block">
          <h2 class="section-title">Persistent Sender Rules (${state.rules.length})</h2>
          <form id="addRuleForm" style="display:flex;gap:8px;flex-wrap:wrap;">
            <input class="input-field" id="rulePattern" style="flex:1;min-width:180px;" placeholder="orders@saks.com or *@chase.com" required />
            <button class="btn btn-sm btn-solid" type="submit">Add Whitelist Rule</button>
          </form>
          ${
            state.rules.length === 0
              ? `<div class="status-muted">No sender rules yet. Whitelisted senders are always excluded from deletion batches.</div>`
              : `<table class="triage-table" style="background:var(--bg);border:1px solid var(--border);">
                  <thead><tr><th>Pattern</th><th>Type</th><th>By</th><th></th></tr></thead>
                  <tbody>
                    ${state.rules
                      .map(
                        (r) => `<tr>
                          <td style="font-family:var(--font-mono);font-size:12px;">${esc(r.pattern)}</td>
                          <td>${esc(r.rule_type)}</td>
                          <td>${esc(r.created_by)}</td>
                          <td style="text-align:right;"><button class="row-btn" data-remove-rule="${r.id}" type="button">Remove</button></td>
                        </tr>`
                      )
                      .join("")}
                  </tbody>
                </table>`
          }
        </section>
      </div>
    </div>
  </div>`;
}

function renderHistoryView(): string {
  const history = getHistoryBatches();
  return `<div class="page-view">
    <div class="page-header">
      <div>
        <h1 class="page-h1">Executed Action History &amp; Undo</h1>
        <p class="page-desc">Every executed batch records destination folder, mailbox generation, and message identity so Undo stays exact and retryable.</p>
      </div>
    </div>
    ${
      history.length === 0
        ? `<div class="empty-state" style="border:1px solid var(--border);background:var(--pane);">
            <h3>No executed batches yet</h3>
            <p>Approved batches appear here with one-click Undo.</p>
          </div>`
        : `<table class="triage-table" style="border:1px solid var(--border);">
            <thead>
              <tr>
                <th>Executed</th>
                <th>Batch</th>
                <th>Action</th>
                <th>Results</th>
                <th>Status</th>
                <th>Revert</th>
              </tr>
            </thead>
            <tbody>
              ${history
                .map((b) => {
                  const summary =
                    b.status === "dismissed"
                      ? `${b.total_count} staged (dismissed — no mail changed)`
                      : [
                          `${b.executed_count} executed`,
                          b.skipped_count > 0 ? `${b.skipped_count} skipped` : "",
                          b.failed_count > 0 ? `${b.failed_count} failed` : "",
                          b.uncertain_count > 0
                            ? `${b.uncertain_count} uncertain`
                            : "",
                        ]
                          .filter(Boolean)
                          .join(", ");
                  const canUndo =
                    b.status === "executed" &&
                    (b.action_type === "rename_label" ||
                      b.executed_count + b.uncertain_count > 0);
                  const renameSummary =
                    b.action_type === "rename_label"
                      ? `${b.source_label || "?"} → ${b.target_label || "?"}`
                      : "";
                  const hasIssues = b.failed_count > 0 || b.uncertain_count > 0;
                  const isExpanded = state.expandedHistoryBatchId === b.id;
                  const expandedDetail = isExpanded ? state.batchDetails[b.id] : null;
                  const issueItems = expandedDetail
                    ? expandedDetail.items.filter(
                        (it) =>
                          it.execution_state === "failed" ||
                          it.execution_state === "uncertain" ||
                          (it.execution_state === "skipped" && !it.excluded)
                      )
                    : [];
                  return `<tr>
                    <td style="white-space:nowrap;">${esc(b.executed_at ? formatRelative(b.executed_at) : formatRelative(b.created_at))}</td>
                    <td style="font-weight:600;">${esc(b.title)}</td>
                    <td class="${actionClass(b.action_type)}">${esc(actionLabel(b))}</td>
                    <td>${esc(renameSummary || summary || `${b.total_count} total`)}</td>
                    <td>${esc(b.status)}</td>
                    <td style="white-space:nowrap;">
                      ${
                        b.action_type !== "rename_label" && b.total_count > 0
                          ? `<button class="row-btn" data-inspect-history="${esc(b.id)}" type="button" style="${hasIssues ? "border-color:var(--warn);color:var(--warn);" : ""}margin-right:6px;">${isExpanded ? "Hide" : hasIssues ? `Inspect (${b.failed_count + b.uncertain_count})` : "Details"}</button>`
                          : ""
                      }
                      ${
                        canUndo
                          ? `<button class="row-btn" data-undo-batch="${esc(b.id)}" ${state.busyBatchId === b.id ? "disabled" : ""} type="button">${state.busyBatchId === b.id ? "Undoing..." : "Undo batch"}</button>`
                          : `<span class="status-muted">${b.status === "undone" ? "Undone" : b.status === "dismissed" ? "Dismissed" : "No reversible items"}</span>`
                      }
                    </td>
                  </tr>${
                    isExpanded
                      ? `<tr class="history-detail-row"><td colspan="6">${
                          !expandedDetail
                            ? `<span class="status-muted">Loading batch items...</span>`
                            : issueItems.length === 0
                              ? `<span class="status-muted">All ${expandedDetail.executed_count} executed items succeeded with 0 failed/uncertain items (${expandedDetail.excluded_count} excluded by user).</span>`
                              : `<div class="history-issue-list">${issueItems
                                  .slice(0, 100)
                                  .map(
                                    (it) => `<div class="history-issue-item">
                                      <div><strong>UID ${it.uid}</strong> (${esc(it.execution_state)}) — ${esc(it.subject)} <span class="status-muted">(${esc(it.sender_address)}${it.sent_at ? ` · ${esc(formatDateWithYear(it.sent_at))}` : ""})</span></div>
                                      <div class="status-muted">${esc(it.last_error || "No error detail")}</div>
                                    </div>`
                                  )
                                  .join("")}${issueItems.length > 100 ? `<div class="status-muted">… and ${issueItems.length - 100} more</div>` : ""}</div>`
                        }</td></tr>`
                      : ""
                  }`;
                })
                .join("")}
            </tbody>
          </table>`
    }
  </div>`;
}

function renderBrandIcon(): string {
  return `<svg class="brand-icon" viewBox="0 0 32 32" aria-hidden="true">
    <rect class="brand-tile" x="1.25" y="1.25" width="29.5" height="29.5" rx="4" stroke-width="1.5"/>
    <path d="M6.5 9.5 H25.5 V15.5 M6.5 9.5 V21.5 H15" fill="none" stroke="#ffffff" stroke-width="2.2" stroke-linecap="square" stroke-linejoin="miter"/>
    <path d="M6.8 10 L16 16.5 L25.2 10" fill="none" stroke="#ffffff" stroke-width="2.1" stroke-linejoin="miter"/>
    <rect x="16.5" y="16" width="10.5" height="10.5" rx="2" fill="#4ade80"/>
    <path d="M19.1 21.3 L21.1 23.3 L24.6 19.1" fill="none" stroke="#09090b" stroke-width="2.1" stroke-linecap="square" stroke-linejoin="miter"/>
  </svg>`;
}

function render(opts?: { scrollSelected?: boolean }): void {
  applyTheme();
  const root = document.getElementById("app");
  if (!root) return;

  // Preserve scroll positions and active search input focus/selection across full re-renders
  const activeBeforeRender = document.activeElement as HTMLInputElement | null;
  const preservedInput =
    activeBeforeRender &&
    (activeBeforeRender.id === "labelSearchInput" ||
      activeBeforeRender.id === "tableSearch")
      ? {
          id: activeBeforeRender.id,
          start: activeBeforeRender.selectionStart,
          end: activeBeforeRender.selectionEnd,
        }
      : null;
  const prevWinScrollY = window.scrollY;
  const prevTableScroll =
    root.querySelector<HTMLElement>(".table-wrap")?.scrollTop ?? 0;
  const prevRailScroll =
    root.querySelector<HTMLElement>(".chunk-rail")?.scrollTop ?? 0;
  const prevPreviewScroll =
    root.querySelector<HTMLElement>(".preview-pane")?.scrollTop ?? 0;
  const selectionChanged = state.selectedItemKey !== lastRenderedSelectedKey;
  lastRenderedSelectedKey = state.selectedItemKey;

  if (!state.sessionToken) {
    root.classList.remove("queue-active");
    root.innerHTML = `
      <header class="topbar">
        <div class="brand-group">
          <span class="wordmark">
            ${renderBrandIcon()}
            Email Triage
          </span>
        </div>
        <div class="topbar-right">
          <button class="btn btn-sm" id="themeToggle" type="button">${state.theme === "dark" ? "Light" : "Dark"}</button>
        </div>
      </header>
      ${renderLockScreen()}
    `;
    return;
  }

  const acct = getSelectedAccount();
  const pendingCount = getPendingBatches().length;
  const readerBatch =
    state.tab === "queue" && state.readerBatchId
      ? getPendingBatches().find((b) => b.id === state.readerBatchId)
        ? (state.batchDetails[state.readerBatchId] ?? null)
        : null
      : null;
  if (state.readerBatchId && !readerBatch && state.tab === "queue" && state.loadingBatchId !== state.readerBatchId) {
    state.readerBatchId = null;
  }

  const isSanctuary =
    (state.tab === "queue" && Boolean(readerBatch)) ||
    (state.tab === "shuffle" && state.accounts.length > 0);
  const lockViewport =
    !isSanctuary &&
    state.tab === "queue" &&
    state.accounts.length > 0 &&
    pendingCount > 0;
  root.classList.toggle("sanctuary-active", isSanctuary);
  root.classList.toggle("queue-active", lockViewport);

  const prevReaderRailScroll =
    root.querySelector<HTMLElement>("#readerRail")?.scrollTop ?? 0;
  const prevSanctuaryScroll =
    root.querySelector<HTMLElement>("#sanctuaryScroll")?.scrollTop ?? 0;
  const curSanctuaryItemKey = readerBatch
    ? `reader:${readerBatch.id}:${state.selectedItemKey ?? ""}`
    : state.tab === "shuffle" && state.shuffleMessage
      ? `shuffle:${state.shuffleMessage.folder}:${state.shuffleMessage.uid}`
      : null;
  const sanctuaryItemChanged =
    curSanctuaryItemKey !== lastRenderedSanctuaryItemKey;
  lastRenderedSanctuaryItemKey = curSanctuaryItemKey;

  let bodyHtml = "";
  if (state.tab === "queue") {
    bodyHtml = readerBatch ? renderReaderView(readerBatch, acct) : renderQueueView(acct);
  } else if (state.tab === "shuffle") {
    bodyHtml = renderShuffleView(acct);
  } else if (state.tab === "mcp") {
    bodyHtml = renderMcpView();
  } else if (state.tab === "accounts") {
    bodyHtml = renderAccountsView();
  } else {
    bodyHtml = renderHistoryView();
  }

  const toastHtml = state.toast ? renderToastHtml(state.toast) : "";

  if (isSanctuary) {
    root.innerHTML = `${bodyHtml}${toastHtml}`;
  } else {
    root.innerHTML = `
      <header class="topbar">
        <div class="brand-group">
          <span class="wordmark">
            ${renderBrandIcon()}
            Email Triage
          </span>
          ${
            state.accounts.length > 0
              ? `<select class="account-select" id="accountSwitcher" aria-label="Active account">
                  ${state.accounts
                    .map(
                      (a) =>
                        `<option value="${esc(a.id)}"${a.id === acct?.id ? " selected" : ""}>${esc(a.label)} (${esc(a.username)})</option>`
                    )
                    .join("")}
                </select>`
              : ""
          }
        </div>

        <nav class="nav-tabs" aria-label="Primary sections">
          <button class="nav-btn${state.tab === "queue" ? " active" : ""}" data-nav="queue" type="button">Review Queue (${pendingCount})</button>
          <button class="nav-btn${state.tab === "shuffle" ? " active" : ""}" data-nav="shuffle" type="button">Shuffle</button>
          <button class="nav-btn${state.tab === "mcp" ? " active" : ""}" data-nav="mcp" type="button">Connect Agent (MCP)</button>
          <button class="nav-btn${state.tab === "accounts" ? " active" : ""}" data-nav="accounts" type="button">Accounts &amp; Keys</button>
          <button class="nav-btn${state.tab === "history" ? " active" : ""}" data-nav="history" type="button">History &amp; Undo</button>
        </nav>

        <div class="topbar-right">
          <button class="btn btn-sm" id="lockBtn" type="button">Lock</button>
          <button class="btn btn-sm" id="themeToggle" type="button">${state.theme === "dark" ? "Light" : "Dark"}</button>
        </div>
      </header>

      ${renderStatsStrip(acct)}
      ${bodyHtml}
      ${toastHtml}
    `;
  }

  if (!lockViewport && !isSanctuary && prevWinScrollY > 0) {
    window.scrollTo(0, prevWinScrollY);
  }
  const nextTable = root.querySelector<HTMLElement>(".table-wrap");
  if (nextTable) nextTable.scrollTop = prevTableScroll;
  const nextRail = root.querySelector<HTMLElement>(".chunk-rail");
  if (nextRail) nextRail.scrollTop = prevRailScroll;
  const nextReaderRail = root.querySelector<HTMLElement>("#readerRail");
  if (nextReaderRail) nextReaderRail.scrollTop = prevReaderRailScroll;
  const nextSanctuaryScroll = root.querySelector<HTMLElement>("#sanctuaryScroll");
  if (nextSanctuaryScroll) {
    nextSanctuaryScroll.scrollTop = sanctuaryItemChanged
      ? 0
      : prevSanctuaryScroll;
  }
  const nextPreview = root.querySelector<HTMLElement>(".preview-pane");
  if (nextPreview) {
    nextPreview.scrollTop = selectionChanged ? 0 : prevPreviewScroll;
  }

  if (opts?.scrollSelected) {
    const selRow =
      root.querySelector<HTMLElement>(".triage-table tr.selected") ??
      root.querySelector<HTMLElement>(".reader-issue-row.selected");
    selRow?.scrollIntoView({ block: "nearest", behavior: "auto" });
  }

  bindReaderIframeKeyBridge(root);
  bindToastHoverPause();

  // Restore search input focus & selection so async loads never drop typing into global shortcuts
  const restoreId =
    preservedInput?.id ?? (state.labelPopoverOpen ? "labelSearchInput" : null);
  if (restoreId) {
    const inp = document.getElementById(restoreId) as HTMLInputElement | null;
    if (inp) {
      inp.focus();
      const len = inp.value.length;
      const start =
        preservedInput && preservedInput.id === restoreId && preservedInput.start !== null
          ? Math.min(preservedInput.start, len)
          : len;
      const end =
        preservedInput && preservedInput.id === restoreId && preservedInput.end !== null
          ? Math.min(preservedInput.end, len)
          : len;
      try {
        inp.setSelectionRange(start, end);
      } catch {
        // ignore input types without selection range
      }
    }
  }
}

function renderToastHtml(toast: { text: string; undoBatchId?: string }): string {
  return `<div class="undo-toast" id="activeToast" role="status">
    <span>${esc(toast.text)}</span>
    ${
      toast.undoBatchId
        ? `<button class="btn btn-sm" data-undo-batch="${esc(toast.undoBatchId)}" type="button">Undo</button>`
        : ""
    }
    <button class="btn btn-sm" data-close-toast="1" type="button">Dismiss</button>
  </div>`;
}

function clearToastTimer(): void {
  if (toastDismissTimer !== null) {
    window.clearTimeout(toastDismissTimer);
    toastDismissTimer = null;
  }
}

function dismissToastInPlace(): void {
  clearToastTimer();
  state.toast = null;
  document.getElementById("activeToast")?.remove();
}

function scheduleToastDismiss(ms: number): void {
  clearToastTimer();
  toastRemainingMs = ms;
  toastTimerStartedAt = Date.now();
  toastDismissTimer = window.setTimeout(() => {
    toastDismissTimer = null;
    dismissToastInPlace();
  }, ms);
}

function bindToastHoverPause(): void {
  const el = document.getElementById("activeToast");
  if (!el || el.dataset["hoverBound"] === "1") return;
  el.dataset["hoverBound"] = "1";
  el.addEventListener("mouseenter", () => {
    if (toastDismissTimer !== null) {
      const elapsed = Date.now() - toastTimerStartedAt;
      toastRemainingMs = Math.max(2500, toastRemainingMs - elapsed);
      clearToastTimer();
    }
  });
  el.addEventListener("mouseleave", () => {
    if (state.toast && toastDismissTimer === null) {
      scheduleToastDismiss(Math.max(2500, toastRemainingMs));
    }
  });
}

/**
 * Bridges keyboard shortcuts AND auto-sizes the script-free Reader/Shuffle iframe so the
 * entire email scrolls seamlessly as one page with zero inner scrollbar.
 */
function bindReaderIframeKeyBridge(root: HTMLElement): void {
  const iframe = root.querySelector<HTMLIFrameElement>("iframe.reader-iframe");
  if (!iframe) return;

  const resizeToContent = () => {
    try {
      const doc = iframe.contentDocument;
      if (!doc || !doc.body) return;
      const bodyRectH = Math.ceil(doc.body.getBoundingClientRect().height);
      const h = Math.max(
        420,
        bodyRectH,
        doc.body.scrollHeight,
        doc.documentElement?.scrollHeight ?? 0
      );
      iframe.style.height = `${h + 24}px`;
    } catch {
      // ignore
    }
  };

  const attach = () => {
    try {
      const doc = iframe.contentDocument;
      if (!doc) return;
      resizeToContent();
      window.requestAnimationFrame(resizeToContent);
      window.setTimeout(resizeToContent, 150);
      window.setTimeout(resizeToContent, 600);
      const marked = doc as Document & { __triageKeysBound?: boolean };
      if (!marked.__triageKeysBound) {
        marked.__triageKeysBound = true;
        doc.addEventListener("keydown", (ev) => {
          void handleGlobalKeydown(ev, true);
        });
        doc.querySelectorAll("img").forEach((img) => {
          if (!img.complete) {
            img.addEventListener("load", resizeToContent, { once: true });
            img.addEventListener("error", resizeToContent, { once: true });
          }
        });
        if (typeof ResizeObserver !== "undefined" && doc.body) {
          const ro = new ResizeObserver(() => resizeToContent());
          ro.observe(doc.body);
        }
      }
    } catch {
      // ignore if browser restricts access
    }
  };

  iframe.addEventListener("load", attach);
  attach();
}

function showToast(text: string, undoBatchId?: string): void {
  state.toast = { text, undoBatchId };
  const timeoutMs = undoBatchId ? 10_000 : 4_500;
  const root = document.getElementById("app");
  if (root) {
    document.getElementById("activeToast")?.remove();
    root.insertAdjacentHTML("beforeend", renderToastHtml(state.toast));
    bindToastHoverPause();
  } else {
    render();
  }
  scheduleToastDismiss(timeoutMs);
}

async function handleSaveApiKey(verify: boolean): Promise<void> {
  const inp = document.getElementById(
    "decisionsKeyInput"
  ) as HTMLInputElement | null;
  const apiKey = inp?.value.trim() ?? "";
  state.savingApiKey = true;
  state.apiKeyMsg = null;
  render();

  const res = await api<{ configured?: boolean }>("/api/settings/decisions-key", {
    method: "POST",
    body: JSON.stringify({ api_key: apiKey, verify }),
  });
  state.savingApiKey = false;
  if (!res.ok) {
    state.apiKeyMsg = {
      type: "error",
      text: res.error ?? "Failed to save API key.",
    };
    render();
    return;
  }
  state.apiKeyMsg = {
    type: "ok",
    text: res.configured
      ? verify
        ? "Verified live against gemini-decision-2 and saved encrypted."
        : "Saved encrypted in local credential store."
      : "Cleared Decisions API key (CLI agent fallback mode).",
  };
  await refreshAll();
}

// ---------- Event Listeners ----------

document.addEventListener("click", async (ev) => {
  const target = ev.target as HTMLElement;

  if (target.id === "themeToggle") {
    state.theme = state.theme === "dark" ? "light" : "dark";
    localStorage.setItem("email-triage:theme", state.theme);
    render();
    return;
  }

  if (target.id === "lockBtn") {
    await api("/api/auth/lock", { method: "POST", body: "{}" }).catch(
      () => undefined
    );
    clearPrivateState();
    render();
    return;
  }

  // Close searchable label popover when clicking outside it
  if (
    state.labelPopoverOpen &&
    !target.closest(".label-popover-anchor")
  ) {
    state.labelPopoverOpen = false;
    render();
  }

  const navBtn = target.closest<HTMLElement>("[data-nav]");
  if (navBtn) {
    const nextTab = navBtn.dataset["nav"] as TabName;
    state.tab = nextTab;
    state.labelPopoverOpen = false;
    if (nextTab !== "queue") {
      state.readerBatchId = null;
    }
    render();
    if (nextTab === "shuffle" && !state.shuffleMessage && !state.shuffleLoading) {
      void fetchNextShuffle();
    }
    return;
  }

  // ---------- Reader Mode Events ----------
  const openReaderBtn = target.closest<HTMLElement>("[data-open-reader]");
  if (openReaderBtn) {
    const bid = openReaderBtn.dataset["openReader"]!;
    state.readerBatchId = bid;
    const detail = await ensureBatchDetailLoaded(bid);
    if (detail && detail.items.length > 0) {
      const chosen =
        detail.items.find((it) => itemSelectionKey(it) === state.selectedItemKey) ??
        detail.items.find((it) => !it.excluded && it.execution_state === "pending") ??
        detail.items[0]!;
      state.selectedItemKey = itemSelectionKey(chosen);
      state.readerReadKeys[readerBodyKey(chosen)] = true;
      render({ scrollSelected: true });
      void fetchReaderBodyForTarget(chosen);
    } else {
      render();
    }
    return;
  }

  if (target.closest("[data-close-reader]")) {
    state.readerBatchId = null;
    render();
    return;
  }

  if (target.closest("[data-toggle-reader-drawer]")) {
    state.readerDrawerOpen = !state.readerDrawerOpen;
    localStorage.setItem(
      "email-triage:reader-drawer",
      state.readerDrawerOpen ? "1" : "0"
    );
    render();
    return;
  }

  if (target.closest("[data-toggle-fullscreen]")) {
    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => undefined);
    } else {
      await document.documentElement.requestFullscreen?.().catch(() => undefined);
    }
    return;
  }

  const readerSelectBtn = target.closest<HTMLElement>("[data-reader-select]");
  if (readerSelectBtn) {
    const key = readerSelectBtn.dataset["readerSelect"]!;
    const batch = state.readerBatchId ? state.batchDetails[state.readerBatchId] : null;
    const item = batch?.items.find((it) => itemSelectionKey(it) === key) ?? null;
    if (item) {
      state.selectedItemKey = key;
      state.readerReadKeys[readerBodyKey(item)] = true;
      render({ scrollSelected: true });
      void fetchReaderBodyForTarget(item);
    }
    return;
  }

  const readerStepBtn = target.closest<HTMLElement>("[data-reader-step]");
  if (readerStepBtn) {
    const dir = Number(readerStepBtn.dataset["readerStep"] || "1");
    const batch = state.readerBatchId ? state.batchDetails[state.readerBatchId] : null;
    if (batch && batch.items.length > 0) {
      const selected = getSelectedReaderItem(batch);
      const curIdx = selected
        ? Math.max(
            0,
            batch.items.findIndex(
              (it) => itemSelectionKey(it) === itemSelectionKey(selected)
            )
          )
        : 0;
      const nextIdx = (curIdx + dir + batch.items.length) % batch.items.length;
      const nextItem = batch.items[nextIdx]!;
      state.selectedItemKey = itemSelectionKey(nextItem);
      state.readerReadKeys[readerBodyKey(nextItem)] = true;
      render({ scrollSelected: true });
      void fetchReaderBodyForTarget(nextItem);
    }
    return;
  }

  const readerKeepBtn = target.closest<HTMLElement>("[data-reader-keep]");
  if (readerKeepBtn) {
    const batch = state.readerBatchId ? state.batchDetails[state.readerBatchId] : null;
    if (!batch) return;
    const uid = Number(readerKeepBtn.dataset["readerKeep"]);
    const folder = readerKeepBtn.dataset["folder"] || "INBOX";
    const excluded = readerKeepBtn.dataset["excluded"] === "1";
    const item = batch.items.find((it) => it.folder === folder && it.uid === uid);
    if (!item) return;
    await toggleReaderItemKeep(batch, item, excluded);
    return;
  }

  const readerDivertTrashBtn = target.closest<HTMLElement>(
    "[data-reader-divert-trash]"
  );
  if (readerDivertTrashBtn) {
    const batch = state.readerBatchId
      ? state.batchDetails[state.readerBatchId]
      : null;
    if (!batch) return;
    const uid = Number(readerDivertTrashBtn.dataset["readerDivertTrash"]);
    const folder = readerDivertTrashBtn.dataset["folder"] || "INBOX";
    const item = batch.items.find(
      (it) => it.folder === folder && it.uid === uid
    );
    if (!item) return;
    await trashOrDivertReaderItem(batch, item);
    return;
  }

  const readerTrashBtn = target.closest<HTMLElement>("[data-reader-trash-now]");
  if (readerTrashBtn) {
    const batch = state.readerBatchId ? state.batchDetails[state.readerBatchId] : null;
    if (!batch) return;
    const uid = Number(readerTrashBtn.dataset["readerTrashNow"]);
    const folder = readerTrashBtn.dataset["folder"] || "INBOX";
    const item = batch.items.find((it) => it.folder === folder && it.uid === uid);
    if (!item) return;
    await trashOrDivertReaderItem(batch, item);
    return;
  }

  const showOnceBtn = target.closest<HTMLElement>("[data-show-images-once]");
  if (showOnceBtn) {
    const key = showOnceBtn.dataset["showImagesOnce"]!;
    state.readerImagesPerMsg[key] = true;
    render();
    return;
  }

  if (target.closest("[data-enable-autoload-images]")) {
    state.readerAutoLoadImages = true;
    localStorage.setItem("email-triage:reader-autoload-images", "1");
    state.readerImagesPerMsg = {};
    showToast("Remote images enabled for Reader & Shuffle (toggle off anytime in the left rail).");
    render();
    return;
  }

  const toggleReaderImgBtn = target.closest<HTMLElement>(
    "[data-toggle-reader-images]"
  );
  if (toggleReaderImgBtn) {
    const key = toggleReaderImgBtn.dataset["toggleReaderImages"]!;
    const currentlyOn = areReaderImagesEnabled(key);
    if (currentlyOn && state.readerAutoLoadImages) {
      // Turning off when global auto-load is on disables global auto-load as well
      state.readerAutoLoadImages = false;
      localStorage.setItem("email-triage:reader-autoload-images", "0");
    }
    state.readerImagesPerMsg[key] = !currentlyOn;
    render();
    return;
  }

  const retryReaderBtn = target.closest<HTMLElement>("[data-retry-reader]");
  if (retryReaderBtn) {
    if (state.tab === "shuffle" && state.shuffleMessage) {
      void fetchReaderBodyForTarget(state.shuffleMessage, { force: true });
    } else if (state.readerBatchId) {
      const batch = state.batchDetails[state.readerBatchId];
      const item = batch?.items.find(
        (it) => itemSelectionKey(it) === state.selectedItemKey
      );
      if (item) void fetchReaderBodyForTarget(item, { force: true });
    }
    return;
  }

  // ---------- Shuffle Events ----------
  const shuffleLensBtn = target.closest<HTMLElement>("[data-shuffle-lens]");
  if (shuffleLensBtn) {
    state.shuffleLens = shuffleLensBtn.dataset["shuffleLens"] as ShuffleLens;
    void fetchNextShuffle({ resetSeen: true });
    return;
  }

  const shuffleScopeBtn = target.closest<HTMLElement>("[data-shuffle-scope]");
  if (shuffleScopeBtn) {
    state.shuffleScope = shuffleScopeBtn.dataset["shuffleScope"] as ShuffleScope;
    void fetchNextShuffle({ resetSeen: true });
    return;
  }

  if (target.closest("[data-shuffle-roll]")) {
    void fetchNextShuffle();
    return;
  }

  const shuffleNextBtn = target.closest<HTMLElement>("[data-shuffle-next]");
  if (shuffleNextBtn) {
    if (state.shuffleMessage) {
      state.shuffleStats.revisited++;
    }
    if (shuffleNextBtn.dataset["shuffleNext"] === "keep") {
      showToast("Kept in Inbox — dealing next email.");
    }
    void fetchNextShuffle();
    return;
  }

  const shuffleActionBtn = target.closest<HTMLElement>("[data-shuffle-action]");
  if (shuffleActionBtn && state.shuffleMessage) {
    const act = shuffleActionBtn.dataset["shuffleAction"] as "archive" | "trash";
    await executeShuffleAction(act);
    return;
  }

  // ---------- Searchable Label Popover Events ----------
  if (target.closest("[data-toggle-label-popover]")) {
    ev.stopPropagation();
    toggleShuffleLabelPopover();
    return;
  }

  if (target.closest("[data-refresh-labels]")) {
    ev.stopPropagation();
    const acct = getSelectedAccount();
    if (acct) void ensureFoldersLoaded(acct.id, true);
    return;
  }

  const applyLabelBtn = target.closest<HTMLElement>("[data-apply-label]");
  if (applyLabelBtn && state.shuffleMessage) {
    ev.stopPropagation();
    const labelName = (applyLabelBtn.dataset["applyLabel"] ?? "").trim();
    const acct = getSelectedAccount();
    const msg = state.shuffleMessage;
    if (!labelName || !acct) return;
    const canArchiveHere =
      acct.provider_kind !== "gmail" || msg.folder.toLowerCase() === "inbox";
    const alsoArchive = canArchiveHere && state.labelAlsoArchive;
    const ok = await executeSingleMessageAction({
      account_id: msg.account_id,
      folder: msg.folder,
      uid: msg.uid,
      uidvalidity: msg.uidvalidity,
      subject: msg.subject,
      action_type: alsoArchive ? "label_and_archive" : "label",
      target_label: labelName,
      origin: "shuffle",
    });
    if (ok) {
      state.shuffleStats.revisited++;
      state.shuffleStats.labeled++;
      if (alsoArchive) {
        state.shuffleStats.archived++;
        void fetchNextShuffle();
      }
    }
    return;
  }

  const toggleSidebarBtn = target.closest<HTMLElement>("[data-toggle-sidebar]");
  if (toggleSidebarBtn) {
    state.sidebarCollapsed = !state.sidebarCollapsed;
    localStorage.setItem(
      "email-triage:sidebar-collapsed",
      state.sidebarCollapsed ? "1" : "0"
    );
    render();
    return;
  }

  const toggleDetailsBtn = target.closest<HTMLElement>(
    "[data-toggle-header-details]"
  );
  if (toggleDetailsBtn) {
    state.headerDetailsOpen = !state.headerDetailsOpen;
    render();
    return;
  }

  const inspectHistBtn = target.closest<HTMLElement>("[data-inspect-history]");
  if (inspectHistBtn) {
    const id = inspectHistBtn.dataset["inspectHistory"]!;
    if (state.expandedHistoryBatchId === id) {
      state.expandedHistoryBatchId = null;
      render();
      return;
    }
    state.expandedHistoryBatchId = id;
    render();
    await ensureBatchDetailLoaded(id, { force: true });
    render();
    return;
  }

  const batchBtn = target.closest<HTMLElement>("[data-select-batch]");
  if (batchBtn) {
    clearInlineConfirm();
    const nextId = batchBtn.dataset["selectBatch"] ?? null;
    state.selectedBatchId = nextId;
    state.selectedItemKey = null;
    ensureValidSelections();
    render();
    if (nextId) {
      const detail = await ensureBatchDetailLoaded(nextId);
      if (detail && state.selectedBatchId === nextId) {
        ensureValidSelections();
        render();
        const sel = detail.items.find(
          (i) => itemSelectionKey(i) === state.selectedItemKey
        );
        if (sel) void loadCachedPreviewForItem(detail, sel);
      }
    }
    return;
  }

  const divertBtn = target.closest<HTMLElement>("[data-divert-trash]");
  if (divertBtn) {
    ev.stopPropagation();
    const batch = getSelectedBatch();
    if (!batch || !canDivertToManualTrash(batch)) return;
    const uid = Number(divertBtn.dataset["divertTrash"]);
    const folder = divertBtn.dataset["folder"] || "INBOX";
    const item = batch.items.find(
      (it) => it.folder === folder && it.uid === uid
    );
    if (!item) return;
    const curRows = getFilteredItems(batch);
    const curIdx = curRows.findIndex(
      (it) => it.folder === folder && it.uid === uid
    );
    const ok = await divertItemToManualTrash(batch, item);
    if (ok) {
      const updated = state.batchDetails[batch.id];
      if (updated) {
        const nextRows = getFilteredItems(updated);
        const nextActive =
          nextRows
            .slice(Math.max(0, curIdx + 1))
            .find((it) => !it.excluded && it.execution_state === "pending") ??
          nextRows.find(
            (it) => !it.excluded && it.execution_state === "pending"
          );
        if (nextActive) {
          state.selectedItemKey = itemSelectionKey(nextActive);
          render({ scrollSelected: true });
          void loadCachedPreviewForItem(updated, nextActive);
        }
      }
    }
    return;
  }

  const excludeBtn = target.closest<HTMLElement>("[data-exclude-item]");
  if (excludeBtn) {
    ev.stopPropagation();
    const batch = getSelectedBatch();
    if (!batch) return;
    const uid = Number(excludeBtn.dataset["excludeItem"]);
    const folder = excludeBtn.dataset["folder"] || "INBOX";
    const excluded = excludeBtn.dataset["excluded"] === "1";
    const res = await api(
      `/api/batches/${encodeURIComponent(batch.id)}/items/exclude`,
      {
        method: "POST",
        body: JSON.stringify({ folder, uid, excluded }),
      }
    );
    if (!res.ok) {
      showToast(res.error ?? "Could not update item exclusion.");
    }
    await refreshAll();
    return;
  }

  const wlBtn = target.closest<HTMLElement>("[data-whitelist-sender]");
  if (wlBtn) {
    ev.stopPropagation();
    const pattern = wlBtn.dataset["whitelistSender"] || "";
    if (!pattern) return;
    await api("/api/rules", {
      method: "POST",
      body: JSON.stringify({
        account_id: state.selectedAccountId,
        pattern,
        rule_type: "whitelist",
      }),
    });
    showToast(`Whitelisted ${pattern} (excluded from pending batches).`);
    await refreshAll();
    return;
  }

  const toggleImg = target.closest<HTMLElement>("[data-toggle-images]");
  if (toggleImg) {
    const key = toggleImg.dataset["toggleImages"]!;
    state.loadExternalImages[key] = !state.loadExternalImages[key];
    const batch = getSelectedBatch();
    const sel = batch?.items.find(
      (i) => itemSelectionKey(i) === state.selectedItemKey
    );
    if (batch && sel) {
      updatePreviewPaneDom(batch, sel);
    } else {
      render();
    }
    return;
  }

  const fetchPrev = target.closest<HTMLElement>("[data-fetch-preview]");
  if (fetchPrev) {
    const uid = Number(fetchPrev.dataset["fetchPreview"]);
    const folder = fetchPrev.dataset["folder"] || "INBOX";
    const batch = getSelectedBatch();
    const item = batch?.items.find((i) => i.folder === folder && i.uid === uid) ?? null;
    if (batch && item) {
      await fetchLivePreviewForItem(batch, item);
    }
    return;
  }

  const row = target.closest<HTMLElement>("[data-select-item-key]");
  if (row && !target.closest("button")) {
    const key = row.dataset["selectItemKey"] ?? null;
    const batch = getSelectedBatch();
    const item = key && batch ? batch.items.find((i) => itemSelectionKey(i) === key) : null;
    if (batch && item) {
      selectItemInPlace(batch, item, false);
    } else {
      state.selectedItemKey = key;
      render();
    }
    return;
  }

  const quickFilterBtn = target.closest<HTMLElement>("[data-quick-filter]");
  if (quickFilterBtn) {
    state.searchQuery = quickFilterBtn.dataset["quickFilter"] ?? "";
    ensureValidSelections();
    render();
    loadSelectedCachedPreview();
    return;
  }

  const execBtn = target.closest<HTMLElement>("[data-execute-batch]");
  if (execBtn) {
    const batchId = execBtn.dataset["executeBatch"]!;
    const renderedRevision = (execBtn.dataset["executeRevision"] ?? "").trim();
    const renderedDetail = state.batchDetails[batchId] ?? null;
    if (
      !renderedDetail ||
      !renderedRevision ||
      renderedDetail.approval_revision !== renderedRevision
    ) {
      showToast(
        "Batch contents updated since this view rendered — refreshing for review."
      );
      await refreshAll({ forceActiveDetail: true });
      return;
    }
    state.busyBatchId = batchId;
    render();
    const res = await api<{
      result?: {
        executed_count: number;
        skipped_count: number;
        failed_count: number;
        uncertain_count: number;
        purged_body_rows: number;
        errors: string[];
      };
    }>(`/api/batches/${encodeURIComponent(batchId)}/execute`, {
      method: "POST",
      body: JSON.stringify({
        expected_revision: renderedRevision,
      }),
    });
    state.busyBatchId = null;
    delete state.batchProgress[batchId];
    if (!res.ok) {
      showToast(`Execution error: ${res.error}`);
    } else if (renderedDetail.action_type === "rename_label") {
      showToast(
        `Renamed label "${renderedDetail.source_label}" → "${renderedDetail.target_label}".`,
        batchId
      );
    } else {
      const r = res.result;
      const parts = [
        `Executed ${r?.executed_count ?? 0}`,
        r?.skipped_count ? `${r.skipped_count} skipped` : "",
        r?.failed_count ? `${r.failed_count} failed` : "",
        r?.uncertain_count ? `${r.uncertain_count} uncertain` : "",
        `purged ${r?.purged_body_rows ?? 0} cached bodies`,
      ].filter(Boolean);
      const errNote = r?.errors?.length ? ` — ${r.errors[0]}` : "";
      showToast(
        `${parts.join(", ")}.${errNote}`,
        (r?.executed_count ?? 0) > 0 ? batchId : undefined
      );
    }
    await refreshAll();
    return;
  }

  const undoBtn = target.closest<HTMLElement>("[data-undo-batch]");
  if (undoBtn) {
    const batchId = undoBtn.dataset["undoBatch"]!;
    state.busyBatchId = batchId;
    render();
    const res = await api<{
      result?: {
        restored_count: number;
        failed_count: number;
        remaining_executed_count: number;
        errors: string[];
      };
    }>(`/api/batches/${encodeURIComponent(batchId)}/undo`, {
      method: "POST",
      body: "{}",
    });
    state.busyBatchId = null;
    delete state.batchProgress[batchId];
    if (!res.ok) {
      showToast(`Undo error: ${res.error}`);
    } else {
      const r = res.result;
      const parts = [
        `Restored ${r?.restored_count ?? 0} message(s)`,
        r?.failed_count ? `${r.failed_count} failed` : "",
        r?.remaining_executed_count
          ? `${r.remaining_executed_count} remaining (click Undo to retry)`
          : "",
      ].filter(Boolean);
      const errNote = r?.errors?.length ? ` — ${r.errors[0]}` : "";
      showToast(
        `${parts.join(", ")}.${errNote}`,
        (r?.remaining_executed_count ?? 0) > 0 ? batchId : undefined
      );
    }
    await refreshAll();
    return;
  }

  const restoreAllBtn = target.closest<HTMLElement>("[data-restore-all-batch]");
  if (restoreAllBtn) {
    const batchId = restoreAllBtn.dataset["restoreAllBatch"]!;
    const res = await api<{ restored_count: number; blocked_count: number }>(
      `/api/batches/${encodeURIComponent(batchId)}/items/restore-all`,
      { method: "POST", body: "{}" }
    );
    if (!res.ok) {
      showToast(`Restore all failed: ${res.error}`);
    } else {
      const blockedMsg =
        res.blocked_count > 0
          ? ` (${res.blocked_count} kept protected by whitelist/reply/security rules)`
          : "";
      showToast(`Restored ${res.restored_count} message(s) to batch${blockedMsg}.`);
    }
    await refreshAll();
    return;
  }

  const dismissBtn = target.closest<HTMLElement>("[data-dismiss-batch]");
  if (dismissBtn) {
    const batchId = dismissBtn.dataset["dismissBatch"]!;
    const immediate = dismissBtn.dataset["dismissImmediate"] === "1";
    if (!immediate && state.confirmDismissBatchId !== batchId) {
      armInlineConfirm("dismiss", batchId);
      return;
    }
    clearInlineConfirm();
    state.busyBatchId = batchId;
    render();
    const res = await api(`/api/batches/${encodeURIComponent(batchId)}/dismiss`, {
      method: "POST",
      body: "{}",
    });
    state.busyBatchId = null;
    showToast(
      res.ok
        ? "Batch dismissed without touching your mailbox."
        : `Dismiss failed: ${res.error}`
    );
    await refreshAll();
    return;
  }

  const mcpCliBtn = target.closest<HTMLElement>("[data-mcp-client]");
  if (mcpCliBtn) {
    state.mcpClient = mcpCliBtn.dataset["mcpClient"] as McpClientKey;
    state.mcpCopied = false;
    render();
    return;
  }

  if (target.closest("[data-copy-mcp]")) {
    const daemonUrl = state.health?.daemon_url ?? window.location.origin;
    const code = getMcpSnippets(daemonUrl)[state.mcpClient].code;
    await navigator.clipboard?.writeText(code).catch(() => undefined);
    state.mcpCopied = true;
    render();
    return;
  }

  if (target.id === "verifySaveKeyBtn") {
    await handleSaveApiKey(true);
    return;
  }

  const testAccBtn = target.closest<HTMLElement>("[data-test-account]");
  if (testAccBtn) {
    const id = testAccBtn.dataset["testAccount"]!;
    const res = await api(`/api/accounts/${encodeURIComponent(id)}/test`, {
      method: "POST",
      body: "{}",
    });
    showToast(
      res.ok
        ? "IMAP TLS connection and folder stats verified."
        : `Test failed: ${res.error}`
    );
    await refreshAll();
    return;
  }

  const delAccBtn = target.closest<HTMLElement>("[data-delete-account]");
  if (delAccBtn) {
    const id = delAccBtn.dataset["deleteAccount"]!;
    if (state.confirmDeleteAccountId !== id) {
      armInlineConfirm("delete_account", id);
      return;
    }
    clearInlineConfirm();
    const res = await api(`/api/accounts/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      showToast(`Remove account failed: ${res.error}`);
    }
    await refreshAll();
    return;
  }

  const remRule = target.closest<HTMLElement>("[data-remove-rule]");
  if (remRule) {
    await api(`/api/rules/${remRule.dataset["removeRule"]}`, {
      method: "DELETE",
    });
    await refreshAll();
    return;
  }

  if (target.closest("[data-purge-cache]")) {
    const res = await api<{ purged_rows: number }>("/api/cache/purge", {
      method: "POST",
      body: JSON.stringify({ mode: "all_bodies" }),
    });
    showToast(
      `Purged ${res.purged_rows ?? 0} ephemeral body rows from SQLite.`
    );
    await refreshAll();
    return;
  }

  if (target.closest("[data-close-toast]")) {
    dismissToastInPlace();
  }
});

document.addEventListener("fullscreenchange", () => {
  const btn = document.querySelector<HTMLButtonElement>(
    "[data-toggle-fullscreen]"
  );
  if (btn) {
    btn.textContent = document.fullscreenElement ? "Exit" : "Full";
  }
});

document.addEventListener("change", (ev) => {
  const target = ev.target as HTMLInputElement;
  if (target.id === "labelAlsoArchiveToggle") {
    state.labelAlsoArchive = target.checked;
    localStorage.setItem(
      "email-triage:label-also-archive",
      target.checked ? "1" : "0"
    );
    return;
  }
  if (target.id === "accountSwitcher") {
    setSelectedAccountId(target.value);
    state.selectedBatchId = null;
    state.selectedItemKey = null;
    state.readerBatchId = null;
    state.expandedHistoryBatchId = null;
    state.loadExternalImages = {};
    state.labelPopoverOpen = false;
    state.shuffleMessage = null;
    state.shuffleSeenKeys = [];
    ensureValidSelections();
    render();
    void refreshAll().then(() => {
      if (state.tab === "shuffle") void fetchNextShuffle({ resetSeen: true });
    });
  }
});

document.addEventListener("input", (ev) => {
  const target = ev.target as HTMLInputElement;
  if (target.id === "labelSearchInput") {
    state.labelQuery = target.value;
    state.labelHighlightIdx = 0;
    updateLabelPopoverListDom();
    return;
  }
  if (target.id === "tableSearch") {
    state.searchQuery = target.value;
    ensureValidSelections();
    render();
    loadSelectedCachedPreview();
    const el = document.getElementById("tableSearch") as HTMLInputElement | null;
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }
});

document.addEventListener("submit", async (ev) => {
  const form = ev.target as HTMLFormElement;
  if (form.id === "unlockForm") {
    ev.preventDefault();
    const inp = document.getElementById(
      "unlockCodeInput"
    ) as HTMLInputElement | null;
    const code = inp?.value.trim() ?? "";
    if (!code) return;
    state.unlocking = true;
    state.unlockError = null;
    render();
    const res = await api<{ session_token?: string }>("/api/auth/unlock", {
      method: "POST",
      body: JSON.stringify({ code }),
    });
    state.unlocking = false;
    if (!res.ok || !res.session_token) {
      state.unlockError = res.error ?? "Invalid unlock code.";
      render();
      return;
    }
    state.sessionToken = res.session_token;
    sessionStorage.setItem("email-triage:session", res.session_token);
    connectEvents();
    await refreshAll();
    return;
  }

  if (form.id === "addAccountForm") {
    ev.preventDefault();
    const fd = new FormData(form);
    state.addingAccount = true;
    state.accountFormMsg = null;
    render();
    const res = await api("/api/accounts", {
      method: "POST",
      body: JSON.stringify({
        label: String(fd.get("label") ?? ""),
        username: String(fd.get("username") ?? ""),
        password: String(fd.get("password") ?? ""),
        imap_host: String(fd.get("imap_host") ?? "imap.gmail.com"),
        imap_port: Number(fd.get("imap_port") ?? 993),
        use_tls: true,
        verify: true,
      }),
    });
    state.addingAccount = false;
    if (!res.ok) {
      state.accountFormMsg = {
        type: "error",
        text: res.error ?? "Failed to connect account.",
      };
      render();
      return;
    }
    state.accountFormMsg = {
      type: "ok",
      text: "Connected over TLS, verified folders, and encrypted App Password.",
    };
    await refreshAll();
    return;
  }

  if (form.id === "apiKeyForm") {
    ev.preventDefault();
    await handleSaveApiKey(false);
    return;
  }

  if (form.id === "addRuleForm") {
    ev.preventDefault();
    const inp = document.getElementById("rulePattern") as HTMLInputElement | null;
    const pat = inp?.value.trim() ?? "";
    if (!pat) return;
    await api("/api/rules", {
      method: "POST",
      body: JSON.stringify({
        account_id: state.selectedAccountId,
        pattern: pat,
        rule_type: "whitelist",
      }),
    });
    await refreshAll();
  }
});

// Keyboard Triage Shortcuts (Queue, Reader, Shuffle, and Searchable Label Popover)
async function handleGlobalKeydown(
  ev: KeyboardEvent,
  fromEmailIframe = false
): Promise<void> {
  if (!state.sessionToken) return;
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

  const activeEl = fromEmailIframe
    ? null
    : (document.activeElement as HTMLElement | null);
  const activeTag = activeEl?.tagName.toLowerCase();

  // ALWAYS suppress mailbox shortcuts whenever the searchable Label popover is open
  if (state.labelPopoverOpen) {
    if (ev.key === "Escape") {
      ev.preventDefault();
      if (fromEmailIframe) window.focus();
      state.labelPopoverOpen = false;
      render();
      return;
    }
    if (activeEl?.id === "labelSearchInput") {
      const acct = getSelectedAccount();
      if (!acct) return;
      const entries = getFilteredLabelEntries(acct.id);
      if (ev.key === "ArrowDown" && entries.length > 0) {
        ev.preventDefault();
        state.labelHighlightIdx = (state.labelHighlightIdx + 1) % entries.length;
        updateLabelPopoverListDom();
        document
          .querySelector<HTMLElement>("#labelPopoverList .label-option.highlighted")
          ?.scrollIntoView({ block: "nearest" });
        return;
      }
      if (ev.key === "ArrowUp" && entries.length > 0) {
        ev.preventDefault();
        state.labelHighlightIdx =
          (state.labelHighlightIdx - 1 + entries.length) % entries.length;
        updateLabelPopoverListDom();
        document
          .querySelector<HTMLElement>("#labelPopoverList .label-option.highlighted")
          ?.scrollIntoView({ block: "nearest" });
        return;
      }
      if (ev.key === "Enter" && !ev.repeat && entries.length > 0 && state.shuffleMessage) {
        ev.preventDefault();
        const chosen = entries[state.labelHighlightIdx] ?? entries[0];
        if (!chosen) return;
        const msg = state.shuffleMessage;
        const canArchiveHere =
          acct.provider_kind !== "gmail" || msg.folder.toLowerCase() === "inbox";
        const alsoArchive = canArchiveHere && state.labelAlsoArchive;
        const ok = await executeSingleMessageAction({
          account_id: msg.account_id,
          folder: msg.folder,
          uid: msg.uid,
          uidvalidity: msg.uidvalidity,
          subject: msg.subject,
          action_type: alsoArchive ? "label_and_archive" : "label",
          target_label: chosen.value,
          origin: "shuffle",
        });
        if (ok) {
          state.shuffleStats.revisited++;
          state.shuffleStats.labeled++;
          if (alsoArchive) {
            state.shuffleStats.archived++;
            void fetchNextShuffle();
          }
        }
        return;
      }
    }
    return;
  }

  if (
    activeTag === "input" ||
    activeTag === "textarea" ||
    activeTag === "select"
  ) {
    if (ev.key === "Escape") {
      activeEl?.blur();
    }
    return;
  }

  // Sanctuary scrolling & fullscreen helpers (work identically whether focus is on parent or inside iframe)
  const inSanctuary =
    (state.tab === "queue" && Boolean(state.readerBatchId)) ||
    (state.tab === "shuffle" && state.accounts.length > 0);
  if (inSanctuary) {
    if ((ev.key === "b" || ev.key === "B" || ev.key === "[") && !ev.repeat) {
      ev.preventDefault();
      state.readerDrawerOpen = !state.readerDrawerOpen;
      localStorage.setItem(
        "email-triage:reader-drawer",
        state.readerDrawerOpen ? "1" : "0"
      );
      render();
      return;
    }
    if ((ev.key === "f" || ev.key === "F") && !ev.repeat) {
      ev.preventDefault();
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => undefined);
      } else {
        void document.documentElement.requestFullscreen?.().catch(() => undefined);
      }
      return;
    }
    const scrollEl = document.getElementById("sanctuaryScroll");
    if (scrollEl) {
      if (ev.key === " " || ev.key === "PageDown") {
        ev.preventDefault();
        scrollEl.scrollBy({
          top: Math.round(scrollEl.clientHeight * 0.82),
          behavior: "smooth",
        });
        return;
      }
      if (ev.key === "PageUp") {
        ev.preventDefault();
        scrollEl.scrollBy({
          top: -Math.round(scrollEl.clientHeight * 0.82),
          behavior: "smooth",
        });
        return;
      }
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        scrollEl.scrollBy({ top: 72, behavior: "auto" });
        return;
      }
      if (ev.key === "ArrowUp") {
        ev.preventDefault();
        scrollEl.scrollBy({ top: -72, behavior: "auto" });
        return;
      }
      if (ev.key === "Home") {
        ev.preventDefault();
        scrollEl.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }
      if (ev.key === "End") {
        ev.preventDefault();
        scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: "smooth" });
        return;
      }
    }
  }

  // Ignore held-key repeats for all mailbox/navigation actions below
  if (ev.repeat) return;

  // Reader mode keyboard shortcuts
  if (state.tab === "queue" && state.readerBatchId) {
    const batch = state.batchDetails[state.readerBatchId];
    if (ev.key === "Escape") {
      ev.preventDefault();
      if (fromEmailIframe) window.focus();
      state.readerBatchId = null;
      render();
      return;
    }
    if (!batch || batch.items.length === 0) return;
    const cur = getSelectedReaderItem(batch);
    const curIdx = cur
      ? Math.max(
          0,
          batch.items.findIndex(
            (it) => itemSelectionKey(it) === itemSelectionKey(cur)
          )
        )
      : 0;
    const isNextKey =
      ev.key === "j" ||
      ev.key === "J" ||
      ev.key === "ArrowRight";
    const isPrevKey =
      ev.key === "k" ||
      ev.key === "K" ||
      ev.key === "ArrowLeft";
    if (isNextKey) {
      ev.preventDefault();
      const next = batch.items[Math.min(batch.items.length - 1, curIdx + 1)];
      if (next) {
        state.selectedItemKey = itemSelectionKey(next);
        state.readerReadKeys[readerBodyKey(next)] = true;
        render({ scrollSelected: true });
        void fetchReaderBodyForTarget(next);
      }
    } else if (isPrevKey) {
      ev.preventDefault();
      const prev = batch.items[Math.max(0, curIdx - 1)];
      if (prev) {
        state.selectedItemKey = itemSelectionKey(prev);
        state.readerReadKeys[readerBodyKey(prev)] = true;
        render({ scrollSelected: true });
        void fetchReaderBodyForTarget(prev);
      }
    } else if (
      (ev.key === "x" || ev.key === "X") &&
      !state.busySingleAction &&
      cur &&
      cur.execution_state === "pending" &&
      !isDivertedToManualTrash(cur)
    ) {
      ev.preventDefault();
      if (fromEmailIframe) window.focus();
      void toggleReaderItemKeep(batch, cur);
    } else if (
      (ev.key === "d" || ev.key === "D") &&
      !state.busySingleAction &&
      cur &&
      cur.execution_state === "pending"
    ) {
      ev.preventDefault();
      if (fromEmailIframe) window.focus();
      void trashOrDivertReaderItem(batch, cur);
    }
    return;
  }

  // Shuffle mode keyboard shortcuts
  if (state.tab === "shuffle") {
    if (ev.key === "Escape" && state.labelPopoverOpen) {
      ev.preventDefault();
      if (fromEmailIframe) window.focus();
      state.labelPopoverOpen = false;
      render();
      return;
    }
    if (ev.key === "r" || ev.key === "R") {
      ev.preventDefault();
      if (fromEmailIframe) window.focus();
      void fetchNextShuffle();
      return;
    }
    if (!state.shuffleMessage || state.busySingleAction) return;
    if (ev.key === "n" || ev.key === "N" || ev.key === "ArrowRight") {
      ev.preventDefault();
      if (fromEmailIframe) window.focus();
      state.shuffleStats.revisited++;
      void fetchNextShuffle();
    } else if (ev.key === "e" || ev.key === "E") {
      ev.preventDefault();
      if (fromEmailIframe) window.focus();
      void executeShuffleAction("archive");
    } else if (ev.key === "d" || ev.key === "D") {
      ev.preventDefault();
      if (fromEmailIframe) window.focus();
      void executeShuffleAction("trash");
    } else if (ev.key === "l" || ev.key === "L") {
      ev.preventDefault();
      if (fromEmailIframe) window.focus();
      toggleShuffleLabelPopover();
    }
    return;
  }

  if (state.tab !== "queue") return;
  const batch = getSelectedBatch();
  if (!batch) return;
  const rows = getFilteredItems(batch);
  if (rows.length === 0) return;

  const idx = rows.findIndex(
    (r) => itemSelectionKey(r) === state.selectedItemKey
  );
  if (ev.key === "j" || ev.key === "ArrowDown") {
    ev.preventDefault();
    const next = rows[Math.min(rows.length - 1, Math.max(0, idx + 1))];
    if (next) {
      selectItemInPlace(batch, next, true);
    }
  } else if (ev.key === "k" || ev.key === "ArrowUp") {
    ev.preventDefault();
    const prev = rows[Math.max(0, idx - 1)];
    if (prev) {
      selectItemInPlace(batch, prev, true);
    }
  } else if (ev.key === "x" || ev.key === "X") {
    const cur = rows[idx];
    if (!cur || isDivertedToManualTrash(cur)) return;
    ev.preventDefault();
    const res = await api(
      `/api/batches/${encodeURIComponent(batch.id)}/items/exclude`,
      {
        method: "POST",
        body: JSON.stringify({
          folder: cur.folder,
          uid: cur.uid,
          excluded: !cur.excluded,
        }),
      }
    );
    if (!res.ok) {
      showToast(res.error ?? "Could not update item exclusion.");
    }
    await refreshAll();
  } else if (
    (ev.key === "d" || ev.key === "D") &&
    canDivertToManualTrash(batch) &&
    !state.busySingleAction
  ) {
    const cur = rows[idx];
    if (!cur || cur.execution_state !== "pending" || isDivertedToManualTrash(cur)) {
      return;
    }
    ev.preventDefault();
    const ok = await divertItemToManualTrash(batch, cur);
    if (ok) {
      const updated = state.batchDetails[batch.id];
      if (updated) {
        const nextRows = getFilteredItems(updated);
        const nextActive =
          nextRows
            .slice(Math.max(0, idx + 1))
            .find((it) => !it.excluded && it.execution_state === "pending") ??
          nextRows.find(
            (it) => !it.excluded && it.execution_state === "pending"
          );
        if (nextActive) {
          state.selectedItemKey = itemSelectionKey(nextActive);
          render({ scrollSelected: true });
          void loadCachedPreviewForItem(updated, nextActive);
        }
      }
    }
  } else if (ev.key === "/") {
    ev.preventDefault();
    document.getElementById("tableSearch")?.focus();
  } else if (ev.key === " ") {
    const cur = rows[idx];
    if (cur && !isBodyFresh(cur)) {
      ev.preventDefault();
      await fetchLivePreviewForItem(batch, cur);
    }
  }
}

document.addEventListener("keydown", (ev) => {
  void handleGlobalKeydown(ev, false);
});

// Evict expired previews on tab focus & periodic tick (F24a)
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.sessionToken) {
    if (evictExpiredBodiesInState()) render();
    void refreshAll();
  }
});

window.setInterval(() => {
  if (state.sessionToken && evictExpiredBodiesInState()) {
    render();
  }
}, 30_000);

// Live SSE Subscription (Authenticated via ?s= token)
function connectEvents(): void {
  if (!state.sessionToken) return;
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  try {
    const es = new EventSource(
      `/api/events?s=${encodeURIComponent(state.sessionToken)}`
    );
    eventSource = es;
    const batchReloadEvents = [
      "batch_staged",
      "batch_updated",
      "batch_executed",
      "batch_undone",
      "accounts_updated",
      "rules_updated",
    ];
    for (const evt of batchReloadEvents) {
      es.addEventListener(evt, () => {
        void refreshAll({ forceActiveDetail: true });
      });
    }
    const lightweightEvents = [
      "metrics_updated",
      "settings_updated",
      "mcp_activity",
    ];
    for (const evt of lightweightEvents) {
      es.addEventListener(evt, () => {
        void refreshAll({ forceActiveDetail: false });
      });
    }
    es.addEventListener("batch_progress", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as BatchProgressInfo;
        if (!data?.batch_id) return;
        state.batchProgress[data.batch_id] = data;
        const btn = document.querySelector<HTMLButtonElement>(
          `[data-execute-batch="${CSS.escape(data.batch_id)}"]`
        );
        if (btn && data.total > 0) {
          btn.textContent = `Executing ${data.processed.toLocaleString()} / ${data.total.toLocaleString()} (${data.executed.toLocaleString()} ok${data.failed > 0 ? `, ${data.failed} failed` : ""})...`;
        }
      } catch {
        // ignore malformed SSE progress frame
      }
    });
    es.addEventListener("cache_purged", () => {
      // R2-14b: Immediately evict cached previews from browser memory & invalidate overlapping fetches
      purgeCachedBodiesInState();
      render();
      void refreshAll();
    });
    es.onerror = () => {
      es.close();
      eventSource = null;
      if (state.sessionToken) {
        sseReconnectTimer = window.setTimeout(connectEvents, 3000);
      }
    };
  } catch {
    // ignore if EventSource unavailable
  }
}

// Resizable 3-pane column dividers (persisted to localStorage; double-click to reset)
document.addEventListener("pointerdown", (ev) => {
  const handle = (ev.target as HTMLElement | null)?.closest<HTMLElement>(
    "[data-resize]"
  );
  if (!handle) return;
  const side = handle.getAttribute("data-resize");
  if (side !== "left" && side !== "right") return;
  const workspace = handle.closest<HTMLElement>(".workspace-3pane");
  if (!workspace) return;

  ev.preventDefault();
  handle.classList.add("dragging");
  document.body.classList.add("is-resizing");

  const rect = workspace.getBoundingClientRect();
  const minCenter = 280;
  const dividerTotal = 12;

  const onMove = (moveEv: PointerEvent) => {
    const leftPane = workspace.querySelector<HTMLElement>(".chunk-rail");
    const rightPane = workspace.querySelector<HTMLElement>(".preview-pane");
    const curLeft = leftPane?.getBoundingClientRect().width ?? 240;
    const curRight = rightPane?.getBoundingClientRect().width ?? 420;

    if (side === "left") {
      const maxLeft = Math.max(
        180,
        Math.min(440, rect.width - curRight - minCenter - dividerTotal)
      );
      const nextLeft = Math.round(
        Math.min(maxLeft, Math.max(160, moveEv.clientX - rect.left))
      );
      document.documentElement.style.setProperty(
        "--left-pane-w",
        `${nextLeft}px`
      );
      localStorage.setItem("email-triage:left-pane-w", String(nextLeft));
    } else {
      const maxRight = Math.max(
        300,
        Math.min(
          Math.floor(rect.width * 0.72),
          rect.width - curLeft - minCenter - dividerTotal
        )
      );
      const nextRight = Math.round(
        Math.min(maxRight, Math.max(280, rect.right - moveEv.clientX))
      );
      document.documentElement.style.setProperty(
        "--right-pane-w",
        `${nextRight}px`
      );
      localStorage.setItem("email-triage:right-pane-w", String(nextRight));
    }
  };

  const onUp = () => {
    handle.classList.remove("dragging");
    document.body.classList.remove("is-resizing");
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onUp);
});

document.addEventListener("dblclick", (ev) => {
  const handle = (ev.target as HTMLElement | null)?.closest<HTMLElement>(
    "[data-resize]"
  );
  if (!handle) return;
  const side = handle.getAttribute("data-resize");
  if (side === "left") {
    localStorage.removeItem("email-triage:left-pane-w");
    document.documentElement.style.removeProperty("--left-pane-w");
  } else if (side === "right") {
    localStorage.removeItem("email-triage:right-pane-w");
    document.documentElement.style.removeProperty("--right-pane-w");
  }
});

async function boot(): Promise<void> {
  if (state.sessionToken) {
    const st = await api<{ unlocked?: boolean }>("/api/auth/status");
    if (!st.ok || !st.unlocked) {
      clearPrivateState();
    } else {
      connectEvents();
      await refreshAll();
      return;
    }
  }
  render();
}

void boot();
