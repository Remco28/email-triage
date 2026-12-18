import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TriageRepository } from "../src/db/repository.ts";
import { openDatabase } from "../src/db/schema.ts";
import { DecisionsRunner } from "../src/decisions/client.ts";
import { ImapEngine } from "../src/imap/engine.ts";
import { sanitizeHtmlForPreview } from "../src/imap/sanitizer.ts";
import { MCP_TOOL_INPUT_SHAPES, MCP_TOOL_NAMES } from "../src/mcp/schemas.ts";
import { invokeMcpTool } from "../src/mcp/tools.ts";
import {
  EncryptedVaultStore,
  MemorySecretStore,
  ResilientSecretStore,
  accountSecretKey,
  GEMINI_API_KEY_SECRET,
  type SecretStore,
} from "../src/platform/secrets.ts";
import { startDaemon } from "../src/server/daemon.ts";
import { resolveAppPaths } from "../src/shared/paths.ts";
import { MAX_BODY_FETCH_BYTES } from "../src/shared/types.ts";
import { MockImapServer } from "./mock-imap-server.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function unlockUi(
  baseUrl: string,
  unlockCode: string
): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/unlock`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: baseUrl,
    },
    body: JSON.stringify({ code: unlockCode }),
  });
  expect(res.status).toBe(200);
  const data = (await res.json()) as { session_token: string };
  expect(data.session_token).toBeTruthy();
  return data.session_token;
}

describe("Safety Regressions: Auth, Origin, Host & Secrets Exposure", () => {
  test("enforces auth separation, Host/Origin checks, lock invalidation, trimmed /api/health, and last-4 key masking", async () => {
    const tmpDir = makeTempDir("email-triage-auth-");
    const daemon = await startDaemon({
      port: 0,
      dataDir: join(tmpDir, "data"),
      secrets: new MemorySecretStore(),
      unlockThrottleMs: 10,
    });

    try {
      // Unauthenticated /api/health returns minimal status only
      const healthRes = await fetch(`${daemon.url}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as Record<string, unknown>;
      expect(health["ok"]).toBe(true);
      expect(health["unlocked"]).toBe(false);
      expect(health["secret_backend"]).toBeUndefined();
      expect(health["mcp_activity"]).toBeUndefined();
      expect(health["decisions_api_masked"]).toBeUndefined();

      // Anonymous access to UI & MCP routes is blocked
      expect((await fetch(`${daemon.url}/api/accounts`)).status).toBe(401);
      expect((await fetch(`${daemon.url}/api/batches`)).status).toBe(401);
      expect(
        (
          await fetch(`${daemon.url}/api/mcp/call`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tool: "list_accounts", args: {} }),
          })
        ).status
      ).toBe(401);

      // MCP token works on /api/mcp/call but is rejected (403) on human UI routes
      const mcpOk = await fetch(`${daemon.url}/api/mcp/call`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${daemon.mcpToken}`,
        },
        body: JSON.stringify({ tool: "list_accounts", args: {} }),
      });
      expect(mcpOk.status).toBe(200);

      const mcpOnHuman = await fetch(`${daemon.url}/api/accounts`, {
        headers: { Authorization: `Bearer ${daemon.mcpToken}` },
      });
      expect(mcpOnHuman.status).toBe(403);

      // Wrong unlock code fails with 401
      const wrongUnlock = await fetch(`${daemon.url}/api/auth/unlock`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: daemon.url,
        },
        body: JSON.stringify({ code: "00000000" }),
      });
      expect(wrongUnlock.status).toBe(401);

      // Human unlock issues Bearer session token (never Set-Cookie)
      const unlockRes = await fetch(`${daemon.url}/api/auth/unlock`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: daemon.url,
        },
        body: JSON.stringify({ code: daemon.uiUnlockCode }),
      });
      expect(unlockRes.status).toBe(200);
      expect(unlockRes.headers.get("set-cookie")).toBeNull();
      const { session_token: uiToken } = (await unlockRes.json()) as {
        session_token: string;
      };

      // Parent HTML sets a strict CSP header
      const indexRes = await fetch(`${daemon.url}/`);
      expect(indexRes.headers.get("content-security-policy")).toContain(
        "default-src 'self'"
      );

      // Missing or cross-site Origin on human mutations returns 403
      const noOriginRes = await fetch(
        `${daemon.url}/api/settings/decisions-key`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${uiToken}`,
          },
          body: JSON.stringify({
            api_key: "AIzaSy-secret-key-9876543210",
            verify: false,
          }),
        }
      );
      expect(noOriginRes.status).toBe(403);

      const evilOriginRes = await fetch(
        `${daemon.url}/api/settings/decisions-key`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${uiToken}`,
            Origin: "https://evil.example",
          },
          body: JSON.stringify({
            api_key: "AIzaSy-secret-key-9876543210",
            verify: false,
          }),
        }
      );
      expect(evilOriginRes.status).toBe(403);

      // Same-origin mutation succeeds and masks API key to last-4 only
      const saveKeyRes = await fetch(
        `${daemon.url}/api/settings/decisions-key`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${uiToken}`,
            Origin: daemon.url,
          },
          body: JSON.stringify({
            api_key: "AIzaSy-secret-key-9876543210",
            verify: false,
          }),
        }
      );
      expect(saveKeyRes.status).toBe(200);

      const authHealthRes = await fetch(`${daemon.url}/api/health`, {
        headers: { Authorization: `Bearer ${uiToken}` },
      });
      const authHealth = (await authHealthRes.json()) as {
        decisions_api_configured: boolean;
        decisions_api_masked: string | null;
      };
      expect(authHealth.decisions_api_configured).toBe(true);
      expect(authHealth.decisions_api_masked).toBe("••••••••••••3210");
      expect(authHealth.decisions_api_masked).not.toContain("AIza");

      // Locking invalidates the session token immediately
      const lockRes = await fetch(`${daemon.url}/api/auth/lock`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${uiToken}`,
          Origin: daemon.url,
        },
      });
      expect(lockRes.status).toBe(200);
      expect(
        (
          await fetch(`${daemon.url}/api/accounts`, {
            headers: { Authorization: `Bearer ${uiToken}` },
          })
        ).status
      ).toBe(401);
    } finally {
      await daemon.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("rejects non-loopback bind hosts and accepts [::1]", async () => {
    const tmpDir = makeTempDir("email-triage-host-");
    try {
      await expect(
        startDaemon({
          port: 0,
          host: "0.0.0.0",
          dataDir: join(tmpDir, "bad"),
          secrets: new MemorySecretStore(),
        })
      ).rejects.toThrow(/loopback/i);

      let ipv6Daemon: Awaited<ReturnType<typeof startDaemon>> | null = null;
      try {
        ipv6Daemon = await startDaemon({
          port: 0,
          host: "::1",
          dataDir: join(tmpDir, "ipv6"),
          secrets: new MemorySecretStore(),
          unlockThrottleMs: 10,
        });
        expect(ipv6Daemon.url).toContain("[::1]:");
        const token = await unlockUi(ipv6Daemon.url, ipv6Daemon.uiUnlockCode);
        const res = await fetch(`${ipv6Daemon.url}/api/accounts`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(res.status).toBe(200);
      } finally {
        if (ipv6Daemon) await ipv6Daemon.stop();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Safety Regressions: MCP Guardrails, Decisions & Protection", () => {
  test("blocks MCP removal of user-created whitelist rules, rejects reserved system labels, and rejects delete_mode=expunge", async () => {
    const tmpDir = makeTempDir("email-triage-mcp-rules-");
    const mockImap = new MockImapServer("owner@gmail.com", "pass");
    mockImap.addEmail("INBOX", {
      flags: [],
      from: "bank@chase.com",
      to: ["owner@gmail.com"],
      subject: "Promo offer",
      date: "Thu, 11 Dec 2026 08:00:00 +0000",
      messageId: "<m1@chase.com>",
      textBody: "Offer",
    });
    await mockImap.start();

    const daemon = await startDaemon({
      port: 0,
      dataDir: join(tmpDir, "data"),
      secrets: new MemorySecretStore(),
      rejectUnauthorizedTls: false,
      allowInsecureLocalImapTest: true,
      unlockThrottleMs: 10,
    });

    try {
      const uiToken = await unlockUi(daemon.url, daemon.uiUnlockCode);
      const humanHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${uiToken}`,
        Origin: daemon.url,
      };

      // Expunge delete_mode is rejected (400) on account creation
      const expungeRes = await fetch(`${daemon.url}/api/accounts`, {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({
          label: "Bad Expunge",
          username: "owner@gmail.com",
          password: "pass",
          imap_host: "127.0.0.1",
          imap_port: mockImap.port,
          use_tls: false,
          delete_mode: "expunge",
          verify: false,
        }),
      });
      expect(expungeRes.status).toBe(400);

      // Valid account creation
      const acctRes = await fetch(`${daemon.url}/api/accounts`, {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({
          label: "Owner",
          username: "owner@gmail.com",
          password: "pass",
          imap_host: "127.0.0.1",
          imap_port: mockImap.port,
          use_tls: false,
          verify: true,
        }),
      });
      expect(acctRes.status).toBe(201);
      const { account: acct } = (await acctRes.json()) as {
        account: { id: string };
      };

      // User adds whitelist rule via UI (created_by = 'user')
      const ruleRes = await fetch(`${daemon.url}/api/rules`, {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({
          pattern: "*@chase.com",
          rule_type: "whitelist",
          note: "My bank",
        }),
      });
      expect(ruleRes.status).toBe(201);
      const { rule: userRule } = (await ruleRes.json()) as {
        rule: { id: number; created_by: string };
      };
      expect(userRule.created_by).toBe("user");

      const deps = {
        repo: daemon.repo,
        imap: daemon.imap,
        decisions: daemon.decisions,
      };

      // MCP attempts to remove user-created rule -> blocked and logged
      await expect(
        invokeMcpTool(deps, "manage_sender_rule", {
          action: "remove",
          rule_id: userRule.id,
        })
      ).rejects.toThrow(/user-created/i);
      expect(daemon.repo.listSenderRules().some((r) => r.id === userRule.id)).toBe(
        true
      );
      const logs = daemon.repo.listMcpActivity(20);
      expect(
        logs.some(
          (l) =>
            l.tool_name === "manage_sender_rule" &&
            /blocked/i.test(l.summary)
        )
      ).toBe(true);

      // Sync INBOX (note: Sent is NOT synced yet)
      await daemon.imap.syncHeadersBatch(acct.id, "INBOX", { batch_size: 50 });

      // Trash staging is blocked until full Sent sync completes
      await expect(
        invokeMcpTool(deps, "stage_action_batch", {
          account_id: acct.id,
          title: "Try trash without Sent sync",
          action_type: "trash",
          summary_reason: "No sent sync yet",
          items: [{ uid: 1, confidence: 0.99, reason: "Promo" }],
        })
      ).rejects.toThrow(/Sent/i);

      // Reserved system target_label is rejected
      await expect(
        invokeMcpTool(deps, "stage_action_batch", {
          account_id: acct.id,
          title: "Sneaky trash via label",
          action_type: "label_and_archive",
          target_label: "[Gmail]/Trash",
          summary_reason: "Try system label",
          items: [{ uid: 1, confidence: 0.99, reason: "Label" }],
        })
      ).rejects.toThrow(/system|reserved|Forbidden/i);

      // Staging must NOT spoof messages.decision_score/decision_bucket
      await daemon.imap.syncHeadersBatch(acct.id, "[Gmail]/Sent Mail", {
        batch_size: 50,
      });
      mockImap.addEmail("INBOX", {
        flags: [],
        from: "promo@ads.example",
        to: ["owner@gmail.com"],
        subject: "Ad",
        date: "Thu, 11 Dec 2026 09:00:00 +0000",
        messageId: "<ad1@ads.example>",
        textBody: "Buy stuff",
      });
      await daemon.imap.syncHeadersBatch(acct.id, "INBOX", { batch_size: 50 });

      const stageOk = (await invokeMcpTool(deps, "stage_action_batch", {
        account_id: acct.id,
        title: "Stage unscored promo",
        action_type: "trash",
        summary_reason: "Promo",
        items: [{ uid: 2, confidence: 0.99, tier: "tier1_decisions", reason: "Promo" }],
      })) as { staged_count: number };
      expect(stageOk.staged_count).toBe(1);
      const msg2 = daemon.repo.getMessage(acct.id, "INBOX", 2);
      expect(msg2?.decision_score).toBeNull();
      expect(msg2?.decision_bucket).toBeNull();
    } finally {
      await daemon.stop();
      await mockImap.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Decisions polarity (act_on), missing answer escalation, union-find 4-msg chain, \\Answered protection, and Exclude -> kept", async () => {
    const tmpDir = makeTempDir("email-triage-dec-");
    const db = openDatabase(join(tmpDir, "test.db"));
    const repo = new TriageRepository(db);
    const secrets = new MemorySecretStore();
    await secrets.set(GEMINI_API_KEY_SECRET, "fake-key");

    const acct = repo.createAccount({
      label: "Test",
      provider_kind: "generic",
      username: "me@example.com",
      imap_host: "127.0.0.1",
      imap_port: 143,
      use_tls: false,
      auth_type: "app_password",
      secret_ref: accountSecretKey("acct-dec"),
      sent_folder: "Sent",
      trash_folder: "Trash",
      archive_folder: "Archive",
    });

    repo.upsertFolderState({
      account_id: acct.id,
      folder: "INBOX",
      uidvalidity: 10,
      total_messages: 7,
      unseen_messages: 7,
      mark_full_sync_complete: true,
    });
    repo.upsertFolderState({
      account_id: acct.id,
      folder: "Sent",
      uidvalidity: 20,
      total_messages: 1,
      unseen_messages: 0,
      mark_full_sync_complete: true,
    });

    const makeMsg = (partial: {
      folder: string;
      uid: number;
      uidvalidity: number;
      sender_address: string;
      to_addresses: string[];
      subject: string;
      sent_at: string;
      message_id: string;
      in_reply_to?: string | null;
      references?: string[];
      flags?: string[];
      is_from_self?: boolean;
    }) => ({
      account_id: acct.id,
      folder: partial.folder,
      uid: partial.uid,
      uidvalidity: partial.uidvalidity,
      gm_thrid: null,
      gm_msgid: null,
      gm_labels: [],
      thread_key: `rfc:${partial.message_id}`,
      message_id: partial.message_id,
      in_reply_to: partial.in_reply_to ?? null,
      references: partial.references ?? [],
      is_from_self: partial.is_from_self ?? false,
      sender_address: partial.sender_address,
      sender_domain: partial.sender_address.split("@")[1] ?? "example.com",
      to_addresses: partial.to_addresses,
      cc_addresses: [],
      subject: partial.subject,
      sent_at: partial.sent_at,
      size_bytes: 512,
      flags: partial.flags ?? [],
      has_list_unsubscribe: false,
      triage_status: "unprocessed" as const,
      decision_score: null,
      decision_tier: null,
      decision_reason: null,
      staged_at: null,
    });

    // 4-message newest-first RFC chain where Sent message is the middle link
    repo.upsertMessages([
      makeMsg({
        folder: "INBOX",
        uid: 4,
        uidvalidity: 10,
        sender_address: "alice@example.com",
        to_addresses: ["me@example.com"],
        subject: "Re: Re: Re: Project",
        sent_at: "2026-12-11T04:00:00Z",
        message_id: "<m4@example.com>",
        in_reply_to: "<m3@example.com>",
        references: ["<m3@example.com>"],
      }),
      makeMsg({
        folder: "INBOX",
        uid: 3,
        uidvalidity: 10,
        sender_address: "bob@example.com",
        to_addresses: ["me@example.com"],
        subject: "Re: Re: Project",
        sent_at: "2026-12-11T03:00:00Z",
        message_id: "<m3@example.com>",
        in_reply_to: "<m2@example.com>",
        references: ["<m2@example.com>"],
      }),
      makeMsg({
        folder: "INBOX",
        uid: 1,
        uidvalidity: 10,
        sender_address: "alice@example.com",
        to_addresses: ["me@example.com"],
        subject: "Project",
        sent_at: "2026-12-11T01:00:00Z",
        message_id: "<m1@example.com>",
      }),
      makeMsg({
        folder: "INBOX",
        uid: 5,
        uidvalidity: 10,
        sender_address: "someone@example.com",
        to_addresses: ["me@example.com"],
        subject: "Already answered",
        sent_at: "2026-12-11T05:00:00Z",
        message_id: "<m5@example.com>",
        flags: ["\\Answered"],
      }),
      makeMsg({
        folder: "INBOX",
        uid: 6,
        uidvalidity: 10,
        sender_address: "promo@shop.example",
        to_addresses: ["me@example.com"],
        subject: "Definitely keep me",
        sent_at: "2026-12-11T06:00:00Z",
        message_id: "<m6@shop.example>",
      }),
      makeMsg({
        folder: "INBOX",
        uid: 7,
        uidvalidity: 10,
        sender_address: "mystery@shop.example",
        to_addresses: ["me@example.com"],
        subject: "Missing model answer",
        sent_at: "2026-12-11T07:00:00Z",
        message_id: "<m7@shop.example>",
      }),
      makeMsg({
        folder: "INBOX",
        uid: 8,
        uidvalidity: 10,
        sender_address: "junk@shop.example",
        to_addresses: ["me@example.com"],
        subject: "Clear junk",
        sent_at: "2026-12-11T08:00:00Z",
        message_id: "<m8@shop.example>",
      }),
      makeMsg({
        folder: "Sent",
        uid: 2,
        uidvalidity: 20,
        sender_address: "me@example.com",
        to_addresses: ["alice@example.com"],
        subject: "Re: Project",
        sent_at: "2026-12-11T02:00:00Z",
        message_id: "<m2@example.com>",
        in_reply_to: "<m1@example.com>",
        references: ["<m1@example.com>"],
        flags: ["\\Seen"],
        is_from_self: true,
      }),
    ]);

    // Union-find links m4 -> m3 -> m2(Sent) -> m1 into ONE thread with has_user_reply = true
    const m4 = repo.getMessage(acct.id, "INBOX", 4)!;
    const m1 = repo.getMessage(acct.id, "INBOX", 1)!;
    expect(m4.thread_key).toBe(m1.thread_key);
    expect(repo.inspectThreadHistory(acct.id, m4.thread_key!).has_user_reply).toBe(
      true
    );

    // Mock Decisions API (official live /v1beta/decisions object schema) returning:
    // - uid 6: confident "no" (noul=0.06, confidence=0.94) -> must go to protected_uids (act_on is ["yes"])
    // - uid 7: OMITTED question answer -> must escalate to escalate_tier2_uids (no 0.5 fallback)
    // - uid 8: confident "yes" (noul=0.96, confidence=0.96) -> high_certainty_uids
    const runner = new DecisionsRunner(repo, secrets, async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        model?: string;
        input?: Array<{ type?: string; text?: string }>;
        questions?: Record<string, { type?: string; instructions?: string }>;
      };
      expect(body.model).toBe("gemini-decision-2");
      expect(Array.isArray(body.input)).toBe(true);
      expect(body.questions && !Array.isArray(body.questions)).toBe(true);
      const text = body.input?.[0]?.text ?? "";
      if (text.includes("Definitely keep me")) {
        return new Response(
          JSON.stringify({
            answers: { q1: { noul: 0.06, confidence: 0.94 } },
            usage: { total_input_tokens: 120 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (text.includes("Missing model answer")) {
        return new Response(
          JSON.stringify({ answers: {}, usage: { total_input_tokens: 120 } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          answers: { q1: { noul: 0.96, confidence: 0.96 } },
          usage: { total_input_tokens: 120 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    // Also verify verifyApiKey() sends the exact live /v1beta/decisions object schema!
    const verifyRes = await runner.verifyApiKey("fake-key");
    expect(verifyRes.ok).toBe(true);

    const evalRes = await runner.evaluateBatch({
      account_id: acct.id,
      folder: "INBOX",
      uids: [4, 5, 6, 7, 8],
      rubric: {
        name: "Marketing check",
        goal: "Identify pure disposable marketing",
        questions: [
          {
            id: "q1",
            type: "noul",
            instructions: "Is this disposable marketing?",
            act_on: ["yes"],
          },
        ],
        high_certainty_threshold: 0.85,
      },
    });

    // uid 4 (union-find reply), uid 5 (\Answered), uid 6 (confident "no") -> protected
    expect(evalRes.protected_uids).toEqual(expect.arrayContaining([4, 5, 6]));
    // uid 7 (missing answer) -> escalated, NOT acted upon
    expect(evalRes.escalate_tier2_uids).toContain(7);
    // uid 8 -> high_certainty_uids
    expect(evalRes.high_certainty_uids).toEqual([8]);

    // Stage uid 8, then Exclude it -> message marked `kept` and cannot be re-staged
    const staged = repo.stageActionBatch({
      account_id: acct.id,
      title: "Trash junk",
      action_type: "trash",
      summary_reason: "Clear junk",
      items: [{ uid: 8, confidence: 0.96, reason: "Junk" }],
      require_sent_sync: true,
    });
    expect(staged.staged_count).toBe(1);
    const toggleRes = repo.toggleBatchItemExcluded(
      staged.batch!.id,
      "INBOX",
      8,
      true
    );
    expect(toggleRes.ok).toBe(true);
    expect(repo.getMessage(acct.id, "INBOX", 8)?.triage_status).toBe("kept");

    const restage = repo.stageActionBatch({
      account_id: acct.id,
      title: "Try re-staging kept msg",
      action_type: "trash",
      summary_reason: "Retry",
      items: [{ uid: 8, confidence: 0.96, reason: "Junk" }],
      require_sent_sync: true,
    });
    expect(restage.staged_count).toBe(0);
    expect(restage.skipped_kept_count).toBe(1);

    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });
});

describe("Safety Regressions: IMAP Capabilities, Faults, Concurrency, Gmail Undo & Recovery", () => {
  test("MOVE returning NO marks failed & keeps body; missing MOVE+UIDPLUS refuses; !MOVE+UIDPLUS with failed COPY deletes zero originals", async () => {
    const tmpDir = makeTempDir("email-triage-imap-safe-");
    const db = openDatabase(join(tmpDir, "test.db"));
    const repo = new TriageRepository(db);
    const secrets = new MemorySecretStore();
    const engine = new ImapEngine(repo, secrets, {
      rejectUnauthorized: false,
      allowInsecureLocalTest: true,
    });

    // Case 1: Server advertises MOVE but rejects UID MOVE with NO
    const srv1 = new MockImapServer("u@example.com", "pw", {
      capabilities: ["IMAP4rev1", "UIDPLUS", "MOVE", "SPECIAL-USE"],
      createDefaultGmailFolders: false,
    });
    srv1.ensureMailbox("Trash", "\\Trash");
    srv1.ensureMailbox("Sent", "\\Sent");
    srv1.addEmail("INBOX", {
      flags: [],
      from: "ads@x.com",
      to: ["u@example.com"],
      subject: "Ad 1",
      date: "Thu, 11 Dec 2026 08:00:00 +0000",
      messageId: "<ad1@x.com>",
      textBody: "Body 1",
    });
    srv1.rejectCommands.add("MOVE");
    await srv1.start();

    const acct1 = repo.createAccount({
      id: "acct-1",
      label: "NoMoveFail",
      provider_kind: "generic",
      username: "u@example.com",
      imap_host: "127.0.0.1",
      imap_port: srv1.port,
      use_tls: false,
      auth_type: "app_password",
      secret_ref: accountSecretKey("acct-1"),
      trash_folder: "Trash",
      sent_folder: "Sent",
    });
    await secrets.set(acct1.secret_ref, "pw");
    await engine.syncHeadersBatch(acct1.id, "INBOX");
    await engine.syncHeadersBatch(acct1.id, "Sent");
    await engine.fetchEphemeralSnippets(acct1.id, "INBOX", [1]);

    const b1 = repo.stageActionBatch({
      account_id: acct1.id,
      title: "Move fails",
      action_type: "trash",
      summary_reason: "Move fails",
      items: [{ uid: 1, confidence: 0.99, reason: "Ad" }],
      require_sent_sync: true,
    });
    const exec1 = await engine.executeActionBatch(b1.batch!.id);
    expect(exec1.executed_count).toBe(0);
    expect(exec1.failed_count).toBe(1);
    expect(srv1.mailboxes.get("INBOX")!.messages.length).toBe(1);
    // Cached body was preserved on failed execution
    expect(repo.getEphemeralBody(acct1.id, "INBOX", 1)).not.toBeNull();

    // Case 2: Server has NEITHER MOVE NOR UIDPLUS -> refuses move safely
    const srv2 = new MockImapServer("u@example.com", "pw", {
      capabilities: ["IMAP4rev1", "SPECIAL-USE"],
      createDefaultGmailFolders: false,
    });
    srv2.ensureMailbox("Trash", "\\Trash");
    srv2.ensureMailbox("Sent", "\\Sent");
    srv2.addEmail("INBOX", {
      flags: [],
      from: "ads@x.com",
      to: ["u@example.com"],
      subject: "Ad 2",
      date: "Thu, 11 Dec 2026 08:00:00 +0000",
      messageId: "<ad2@x.com>",
      textBody: "Body 2",
    });
    await srv2.start();

    const acct2 = repo.createAccount({
      id: "acct-2",
      label: "NoMoveNoUidplus",
      provider_kind: "generic",
      username: "u@example.com",
      imap_host: "127.0.0.1",
      imap_port: srv2.port,
      use_tls: false,
      auth_type: "app_password",
      secret_ref: accountSecretKey("acct-2"),
      trash_folder: "Trash",
      sent_folder: "Sent",
    });
    await secrets.set(acct2.secret_ref, "pw");
    await engine.syncHeadersBatch(acct2.id, "INBOX");
    await engine.syncHeadersBatch(acct2.id, "Sent");
    const b2 = repo.stageActionBatch({
      account_id: acct2.id,
      title: "No MOVE or UIDPLUS",
      action_type: "trash",
      summary_reason: "No MOVE or UIDPLUS",
      items: [{ uid: 1, confidence: 0.99, reason: "Ad" }],
      require_sent_sync: true,
    });
    const exec2 = await engine.executeActionBatch(b2.batch!.id);
    expect(exec2.executed_count).toBe(0);
    expect(exec2.failed_count).toBe(1);
    expect(srv2.mailboxes.get("INBOX")!.messages.length).toBe(1);

    // Case 3: Server has UIDPLUS (no MOVE), COPY returns NO -> zero originals deleted
    const srv3 = new MockImapServer("u@example.com", "pw", {
      capabilities: ["IMAP4rev1", "UIDPLUS", "SPECIAL-USE"],
      createDefaultGmailFolders: false,
    });
    srv3.ensureMailbox("Trash", "\\Trash");
    srv3.ensureMailbox("Sent", "\\Sent");
    srv3.addEmail("INBOX", {
      flags: [],
      from: "ads@x.com",
      to: ["u@example.com"],
      subject: "Ad 3",
      date: "Thu, 11 Dec 2026 08:00:00 +0000",
      messageId: "<ad3@x.com>",
      textBody: "Body 3",
    });
    srv3.rejectCommands.add("COPY");
    await srv3.start();

    const acct3 = repo.createAccount({
      id: "acct-3",
      label: "CopyFails",
      provider_kind: "generic",
      username: "u@example.com",
      imap_host: "127.0.0.1",
      imap_port: srv3.port,
      use_tls: false,
      auth_type: "app_password",
      secret_ref: accountSecretKey("acct-3"),
      trash_folder: "Trash",
      sent_folder: "Sent",
    });
    await secrets.set(acct3.secret_ref, "pw");
    await engine.syncHeadersBatch(acct3.id, "INBOX");
    await engine.syncHeadersBatch(acct3.id, "Sent");
    const b3 = repo.stageActionBatch({
      account_id: acct3.id,
      title: "Copy fails",
      action_type: "trash",
      summary_reason: "Copy fails",
      items: [{ uid: 1, confidence: 0.99, reason: "Ad" }],
      require_sent_sync: true,
    });
    const exec3 = await engine.executeActionBatch(b3.batch!.id);
    expect(exec3.executed_count).toBe(0);
    expect(exec3.failed_count).toBe(1);
    expect(srv3.mailboxes.get("INBOX")!.messages.length).toBe(1);
    expect(srv3.mailboxes.get("INBOX")!.messages[0]!.flags).not.toContain(
      "\\Deleted"
    );

    await engine.closeAll();
    await srv1.stop();
    await srv2.stop();
    await srv3.stop();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("STARTTLS enforcement when allowInsecureLocalTest is false; missing \\Trash disables trash; failed SEARCH preserves cache while unfiltered sync prunes", async () => {
    const tmpDir = makeTempDir("email-triage-tls-");
    const db = openDatabase(join(tmpDir, "test.db"));
    const repo = new TriageRepository(db);
    const secrets = new MemorySecretStore();

    const srv = new MockImapServer("u@example.com", "pw", {
      capabilities: ["IMAP4rev1", "UIDPLUS", "MOVE", "SPECIAL-USE"],
      createDefaultGmailFolders: false,
    });
    // No \Trash folder created!
    srv.ensureMailbox("Sent", "\\Sent");
    srv.addEmail("INBOX", {
      flags: [],
      from: "a@x.com",
      to: ["u@example.com"],
      subject: "One",
      date: "Thu, 11 Dec 2026 08:00:00 +0000",
      messageId: "<one@x.com>",
      textBody: "Body",
    });
    await srv.start();

    const acct = repo.createAccount({
      id: "acct-notrash",
      label: "NoTrash",
      provider_kind: "generic",
      username: "u@example.com",
      imap_host: "127.0.0.1",
      imap_port: srv.port,
      use_tls: false,
      auth_type: "app_password",
      secret_ref: accountSecretKey("acct-notrash"),
      trash_folder: null,
      sent_folder: "Sent",
    });
    await secrets.set(acct.secret_ref, "pw");

    // Strict engine (default allowInsecureLocalTest=false) refuses plaintext without STARTTLS
    const strictEngine = new ImapEngine(repo, secrets, {
      rejectUnauthorized: false,
    });
    await expect(strictEngine.verifyAndDiscover(acct, "pw")).rejects.toThrow();

    // Local-test engine detects missing \Trash -> trash_folder is null
    const testEngine = new ImapEngine(repo, secrets, {
      rejectUnauthorized: false,
      allowInsecureLocalTest: true,
    });
    const verifyOk = await testEngine.verifyAndDiscover(acct, "pw");
    expect(verifyOk.ok).toBe(true);
    expect(verifyOk.trash_folder).toBeNull();

    await testEngine.syncHeadersBatch(acct.id, "INBOX");
    await testEngine.syncHeadersBatch(acct.id, "Sent");

    // Trash staging rejected when account has no trash_folder
    expect(() =>
      repo.stageActionBatch({
        account_id: acct.id,
        title: "No trash configured",
        action_type: "trash",
        summary_reason: "No trash",
        items: [{ uid: 1, confidence: 0.99, reason: "Ad" }],
        require_sent_sync: true,
      })
    ).toThrow(/Trash/i);

    // Failed SEARCH throws & preserves existing cached messages
    srv.rejectCommands.add("SEARCH");
    await expect(testEngine.syncHeadersBatch(acct.id, "INBOX")).rejects.toThrow();
    expect(repo.getMessage(acct.id, "INBOX", 1)).not.toBeNull();

    // Verified unfiltered sync prunes deleted UIDs
    srv.rejectCommands.delete("SEARCH");
    srv.mailboxes.get("INBOX")!.messages = [];
    await testEngine.syncHeadersBatch(acct.id, "INBOX");
    expect(repo.getMessage(acct.id, "INBOX", 1)).toBeNull();

    await strictEngine.closeAll();
    await testEngine.closeAll();
    await srv.stop();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("Gmail label & label_and_archive undo preserves pre-existing labels; execute-time recheck skips newly whitelisted items; unsafe UIDVALIDITY+dup-Message-ID undo refuses; partial undo stays retryable; startup recovery marks in_flight uncertain", async () => {
    const tmpDir = makeTempDir("email-triage-gmail-undo-");
    const db = openDatabase(join(tmpDir, "test.db"));
    const repo = new TriageRepository(db);
    const secrets = new MemorySecretStore();
    const engine = new ImapEngine(repo, secrets, {
      rejectUnauthorized: false,
      allowInsecureLocalTest: true,
    });

    const srv = new MockImapServer("dad@gmail.com", "app-pw");
    srv.ensureMailbox("Receipts");
    // Msg 1: already has label "Receipts"
    srv.addEmail("INBOX", {
      gmThrid: "t1",
      gmMsgid: "900001",
      gmLabels: ["\\Inbox", "Receipts"],
      flags: [],
      from: "store@example.com",
      to: ["dad@gmail.com"],
      subject: "Receipt already labeled",
      date: "Thu, 11 Dec 2026 08:00:00 +0000",
      messageId: "<r1@example.com>",
      textBody: "Receipt 1",
    });
    // Msg 2: does NOT have label "Receipts" yet
    srv.addEmail("INBOX", {
      gmThrid: "t2",
      gmMsgid: "900002",
      gmLabels: ["\\Inbox"],
      flags: [],
      from: "store@example.com",
      to: ["dad@gmail.com"],
      subject: "Receipt unlabeled",
      date: "Thu, 11 Dec 2026 08:05:00 +0000",
      messageId: "<r2@example.com>",
      textBody: "Receipt 2",
    });
    // Msg 3 & 4: for Trash execute-time recheck + unsafe undo test
    srv.addEmail("INBOX", {
      gmThrid: "t3",
      gmMsgid: "900003",
      gmLabels: ["\\Inbox"],
      flags: [],
      from: "friend@example.com",
      to: ["dad@gmail.com"],
      subject: "Will get whitelisted before execute",
      date: "Thu, 11 Dec 2026 08:10:00 +0000",
      messageId: "<f3@example.com>",
      textBody: "Hi",
    });
    srv.addEmail("INBOX", {
      gmThrid: "t4",
      gmMsgid: "900004",
      gmLabels: ["\\Inbox"],
      flags: [],
      from: "promo@dup.example",
      to: ["dad@gmail.com"],
      subject: "Dup msg id test",
      date: "Thu, 11 Dec 2026 08:15:00 +0000",
      messageId: "<dup-id@dup.example>",
      textBody: "Promo",
    });
    await srv.start();

    const acct = repo.createAccount({
      id: "acct-dad-gmail",
      label: "Dad Gmail",
      provider_kind: "gmail",
      username: "dad@gmail.com",
      imap_host: "127.0.0.1",
      imap_port: srv.port,
      use_tls: false,
      auth_type: "app_password",
      secret_ref: accountSecretKey("acct-dad-gmail"),
      trash_folder: "[Gmail]/Trash",
      sent_folder: "[Gmail]/Sent Mail",
      archive_folder: "[Gmail]/All Mail",
    });
    await secrets.set(acct.secret_ref, "app-pw");
    await engine.syncHeadersBatch(acct.id, "INBOX");
    await engine.syncHeadersBatch(acct.id, "[Gmail]/Sent Mail");

    // Gmail label_and_archive + Undo preserving pre-existing "Receipts" on msg 1
    // while removing newly added "Receipts" on msg 2
    const labelBatch = repo.stageActionBatch({
      account_id: acct.id,
      title: "Label and archive receipts",
      action_type: "label_and_archive",
      target_label: "Receipts",
      summary_reason: "Label receipts",
      items: [
        { uid: 1, confidence: 0.99, reason: "Receipt 1" },
        { uid: 2, confidence: 0.99, reason: "Receipt 2" },
      ],
    });
    const execLabel = await engine.executeActionBatch(labelBatch.batch!.id);
    expect(execLabel.executed_count).toBe(2);
    expect(srv.mailboxes.get("INBOX")!.messages.map((m) => m.uid)).toEqual([
      3, 4,
    ]);

    const undoLabel = await engine.undoActionBatch(labelBatch.batch!.id);
    expect(undoLabel.restored_count).toBe(2);
    expect(repo.getActionBatchDetail(labelBatch.batch!.id)?.status).toBe(
      "undone"
    );

    const allMail1 = srv.mailboxes
      .get("[Gmail]/All Mail")!
      .messages.find((m) => m.gmMsgid === "900001");
    const allMail2 = srv.mailboxes
      .get("[Gmail]/All Mail")!
      .messages.find((m) => m.gmMsgid === "900002");
    expect(allMail1?.gmLabels).toContain("Receipts");
    expect(allMail1?.gmLabels).toContain("\\Inbox");
    expect(allMail2?.gmLabels).not.toContain("Receipts");
    expect(allMail2?.gmLabels).toContain("\\Inbox");

    // Plain Gmail archive (UID MOVE -> [Gmail]/All Mail, NOT no-op -X-GM-LABELS \Inbox) + Undo via UID COPY -> INBOX
    await engine.syncHeadersBatch(acct.id, "INBOX");
    const refreshed1 = repo
      .listMessages(acct.id, { folder: "INBOX" })
      .find((m) => m.gm_msgid === "900001")!;
    const plainArchive = repo.stageActionBatch({
      account_id: acct.id,
      title: "Plain Gmail archive test",
      action_type: "archive",
      summary_reason: "Archive while preserving Receipts label",
      items: [{ uid: refreshed1.uid, confidence: 0.99, reason: "Archive 1" }],
    });
    const execArch = await engine.executeActionBatch(plainArchive.batch!.id);
    expect(execArch.executed_count).toBe(1);
    expect(
      srv.mailboxes.get("INBOX")!.messages.some((m) => m.gmMsgid === "900001")
    ).toBe(false);
    const archivedAllMail = srv.mailboxes
      .get("[Gmail]/All Mail")!
      .messages.find((m) => m.gmMsgid === "900001");
    expect(archivedAllMail?.gmLabels).not.toContain("\\Inbox");
    expect(archivedAllMail?.gmLabels).toContain("Receipts");
    const archItemDetail = repo.getActionBatchDetail(plainArchive.batch!.id)!.items[0]!;
    expect(archItemDetail.result_uid).toBe(archivedAllMail!.uid);

    const undoArch = await engine.undoActionBatch(plainArchive.batch!.id);
    expect(undoArch.restored_count).toBe(1);
    expect(
      srv.mailboxes.get("INBOX")!.messages.some((m) => m.gmMsgid === "900001")
    ).toBe(true);
    expect(
      srv.mailboxes
        .get("[Gmail]/All Mail")!
        .messages.find((m) => m.gmMsgid === "900001")?.gmLabels
    ).toContain("\\Inbox");

    // Execute-time protection recheck (msg 3 whitelisted AFTER staging) + unsafe Undo (msg 4)
    const trashBatch = repo.stageActionBatch({
      account_id: acct.id,
      title: "Trash 3 and 4",
      action_type: "trash",
      summary_reason: "Trash test",
      items: [
        { uid: 3, confidence: 0.99, reason: "Test 3" },
        { uid: 4, confidence: 0.99, reason: "Test 4" },
      ],
      require_sent_sync: true,
    });
    repo.addSenderRule({
      pattern: "friend@example.com",
      rule_type: "whitelist",
      created_by: "user",
    });

    const execTrash = await engine.executeActionBatch(trashBatch.batch!.id);
    expect(execTrash.skipped_count).toBe(1);
    expect(execTrash.executed_count).toBe(1);
    expect(
      srv.mailboxes
        .get("INBOX")!
        .messages.some((m) => m.messageId === "<f3@example.com>")
    ).toBe(true);

    // Simulate destination Trash UIDVALIDITY change AND duplicate Message-ID in Trash
    // (on standard IMAP without X-GM-MSGID, fallback Message-ID search must refuse ambiguous >1 matches)
    db.query(
      "UPDATE action_batch_items SET gm_msgid = NULL WHERE batch_id = ?"
    ).run(trashBatch.batch!.id);
    const trashBox = srv.mailboxes.get("[Gmail]/Trash")!;
    trashBox.uidValidity += 99;
    srv.addEmail("[Gmail]/Trash", {
      flags: [],
      from: "other@dup.example",
      to: ["dad@gmail.com"],
      subject: "Collision message",
      date: "Thu, 11 Dec 2026 09:00:00 +0000",
      messageId: "<dup-id@dup.example>",
      textBody: "Different message with same Message-ID",
    });

    const unsafeUndo = await engine.undoActionBatch(trashBatch.batch!.id);
    expect(unsafeUndo.restored_count).toBe(0);
    expect(unsafeUndo.failed_count).toBe(1);
    // Partial/failed undo keeps batch status "executed" so user can retry!
    expect(repo.getActionBatchDetail(trashBatch.batch!.id)?.status).toBe(
      "executed"
    );

    // Startup recovery: in_flight items become `uncertain` (never reset to `pending`)
    srv.addEmail("INBOX", {
      gmThrid: "t5",
      gmMsgid: "900005",
      gmLabels: ["\\Inbox"],
      flags: [],
      from: "news@crash.example",
      to: ["dad@gmail.com"],
      subject: "Crash test msg",
      date: "Thu, 11 Dec 2026 08:20:00 +0000",
      messageId: "<crash-5@crash.example>",
      textBody: "Crash test",
    });
    await engine.syncHeadersBatch(acct.id, "INBOX");
    const crashBatch = repo.stageActionBatch({
      account_id: acct.id,
      title: "Simulated crash mid-flight",
      action_type: "archive",
      summary_reason: "Crash test",
      items: [{ uid: 5, confidence: 0.99, reason: "Archive" }],
    });
    expect(crashBatch.staged_count).toBe(1);
    expect(repo.claimBatchForExecution(crashBatch.batch!.id)).toBe(true);
    repo.markItemsInFlight(crashBatch.batch!.id, [{ folder: "INBOX", uid: 5 }]);

    const recovered = repo.reconcileInterruptedBatchesOnStartup();
    expect(recovered).toBeGreaterThanOrEqual(1);
    const updatedCrash = repo.getActionBatchDetail(crashBatch.batch!.id)!;
    expect(updatedCrash.status).toBe("executed");
    expect(updatedCrash.items[0]!.execution_state).toBe("uncertain");

    await engine.closeAll();
    await srv.stop();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("409 conflict on double-execute, exclude/dismiss while executing, and account deletion while executing", async () => {
    const tmpDir = makeTempDir("email-triage-409-");
    const mockImap = new MockImapServer("u@gmail.com", "pw");
    mockImap.addEmail("INBOX", {
      flags: [],
      from: "ads@shop.com",
      to: ["u@gmail.com"],
      subject: "Sale",
      date: "Thu, 11 Dec 2026 08:00:00 +0000",
      messageId: "<sale@shop.com>",
      textBody: "Sale",
    });
    await mockImap.start();

    const daemon = await startDaemon({
      port: 0,
      dataDir: join(tmpDir, "data"),
      secrets: new MemorySecretStore(),
      rejectUnauthorizedTls: false,
      allowInsecureLocalImapTest: true,
      unlockThrottleMs: 10,
    });

    try {
      const uiToken = await unlockUi(daemon.url, daemon.uiUnlockCode);
      const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${uiToken}`,
        Origin: daemon.url,
      };
      const acctRes = await fetch(`${daemon.url}/api/accounts`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          label: "U",
          username: "u@gmail.com",
          password: "pw",
          imap_host: "127.0.0.1",
          imap_port: mockImap.port,
          use_tls: false,
          verify: true,
        }),
      });
      const { account: acct } = (await acctRes.json()) as {
        account: { id: string };
      };
      await daemon.imap.syncHeadersBatch(acct.id, "INBOX");
      await daemon.imap.syncHeadersBatch(acct.id, "[Gmail]/Sent Mail");

      const staged = daemon.repo.stageActionBatch({
        account_id: acct.id,
        title: "In flight batch",
        action_type: "trash",
        summary_reason: "In flight",
        items: [{ uid: 1, confidence: 0.99, reason: "Sale" }],
        require_sent_sync: true,
      });

      // Claim batch so it is actively `executing`
      expect(daemon.repo.claimBatchForExecution(staged.batch!.id)).toBe(true);

      // Second execute -> 409
      expect(
        (
          await fetch(`${daemon.url}/api/batches/${staged.batch!.id}/execute`, {
            method: "POST",
            headers,
            body: JSON.stringify({ expected_revision: staged.batch!.approval_revision }),
          })
        ).status
      ).toBe(409);

      // Exclude while executing -> 409
      expect(
        (
          await fetch(
            `${daemon.url}/api/batches/${staged.batch!.id}/items/exclude`,
            {
              method: "POST",
              headers,
              body: JSON.stringify({ folder: "INBOX", uid: 1, excluded: true }),
            }
          )
        ).status
      ).toBe(409);

      // Dismiss while executing -> 409
      expect(
        (
          await fetch(`${daemon.url}/api/batches/${staged.batch!.id}/dismiss`, {
            method: "POST",
            headers,
          })
        ).status
      ).toBe(409);

      // Delete account while batch executing -> 409
      expect(
        (
          await fetch(`${daemon.url}/api/accounts/${acct.id}`, {
            method: "DELETE",
            headers,
          })
        ).status
      ).toBe(409);
    } finally {
      await daemon.stop();
      await mockImap.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Safety Regressions: Preview CSP, Sanitizer, Bounded Fetch, Vault & Installers", () => {
  test("sanitizer strips all 9 external-request bypass vectors and iframe srcdoc puts strict CSP first", () => {
    const hostileHtml = `
      <style>body{background:url(https://evil.example/s.png)}</style >
      <video poster="https://evil.example/poster.jpg"><source src="https://evil.example/v.mp4"></video>
      <audio src="https://evil.example/a.mp3"></audio>
      <picture><source srcset="https://evil.example/pic.webp"><img src="//evil.example/proto.png"></picture>
      <input type="image" src="https://evil.example/inp.png">
      <table background="https://evil.example/bg.png"><tr><td>Hi</td></tr></table>
      <div style="background:url(//evil.example/css.png);background-image:image-set(url(https://evil.example/set.png) 1x)"></div>
      <image src="https://evil.example/alias.png">
      <img data-blocked-src="https://evil.example/spoof.png" alt="spoof">
    `;

    const res = sanitizeHtmlForPreview(hostileHtml);
    expect(res.html).not.toMatch(
      /(?<![\w-])(?:src|srcset|poster|background)\s*=\s*["']?(?:https?:)?\/\/evil\.example/i
    );
    expect(res.html).not.toMatch(/url\s*\([^)]*evil\.example/i);
    expect(res.html).not.toMatch(/image-set\s*\(/i);
    expect(res.html).not.toContain("spoof.png");
    expect(res.html).not.toMatch(
      /<(video|audio|source|picture|input|style|image)\b/i
    );

    const appSource = readFileSync(
      join(import.meta.dir, "..", "src", "ui", "app.ts"),
      "utf8"
    );
    const cspIdx = appSource.indexOf(
      "default-src 'none'; style-src 'unsafe-inline'"
    );
    expect(cspIdx).toBeGreaterThan(-1);
    expect(appSource).toContain('referrer" content="no-referrer"');
  });

  test("bounded body fetch caps bytes downloaded on a 200 KB email", async () => {
    const tmpDir = makeTempDir("email-triage-bound-");
    const db = openDatabase(join(tmpDir, "test.db"));
    const repo = new TriageRepository(db);
    const secrets = new MemorySecretStore();
    const engine = new ImapEngine(repo, secrets, {
      rejectUnauthorized: false,
      allowInsecureLocalTest: true,
    });

    const srv = new MockImapServer("u@gmail.com", "pw");
    const bigText = "A".repeat(200_000);
    srv.addEmail("INBOX", {
      flags: [],
      from: "news@huge.example",
      to: ["u@gmail.com"],
      subject: "Huge newsletter",
      date: "Thu, 11 Dec 2026 08:00:00 +0000",
      messageId: "<huge@huge.example>",
      textBody: bigText,
    });
    await srv.start();

    const acct = repo.createAccount({
      id: "acct-big",
      label: "Big",
      provider_kind: "gmail",
      username: "u@gmail.com",
      imap_host: "127.0.0.1",
      imap_port: srv.port,
      use_tls: false,
      auth_type: "app_password",
      secret_ref: accountSecretKey("acct-big"),
    });
    await secrets.set(acct.secret_ref, "pw");
    await engine.syncHeadersBatch(acct.id, "INBOX");
    const fetchRes = await engine.fetchEphemeralSnippets(acct.id, "INBOX", [1]);
    expect(fetchRes.snippets).toHaveLength(1);
    expect(fetchRes.bytes_downloaded).toBeLessThanOrEqual(
      MAX_BODY_FETCH_BYTES + 2048
    );

    await engine.closeAll();
    await srv.stop();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("EncryptedVaultStore refuses corrupt key, corrupt JSON, and missing key when vault exists; ResilientSecretStore.delete hits both backends", async () => {
    const tmpDir = makeTempDir("email-triage-vault-");
    try {
      const paths = resolveAppPaths(join(tmpDir, "v1"));
      const vault = new EncryptedVaultStore(paths);
      await vault.set("k1", "secret1");
      expect(await vault.get("k1")).toBe("secret1");

      // Corrupt vault.key -> throws instead of overwriting
      const origKey = readFileSync(paths.vaultKeyPath, "utf8");
      writeFileSync(paths.vaultKeyPath, "not-valid-hex", "utf8");
      await expect(vault.set("k2", "secret2")).rejects.toThrow(/corrupted/i);
      expect(readFileSync(paths.vaultKeyPath, "utf8")).toBe("not-valid-hex");

      // Missing vault.key when vault.enc.json exists -> throws instead of generating new key
      rmSync(paths.vaultKeyPath);
      await expect(vault.set("k2", "secret2")).rejects.toThrow(/missing/i);
      expect(existsSync(paths.vaultKeyPath)).toBe(false);

      // Restore key, corrupt vault.enc.json -> throws instead of silently wiping
      writeFileSync(paths.vaultKeyPath, origKey, "utf8");
      writeFileSync(paths.vaultPath, "{broken json", "utf8");
      await expect(vault.set("k2", "secret2")).rejects.toThrow(/invalid JSON/i);
      expect(readFileSync(paths.vaultPath, "utf8")).toBe("{broken json");

      // ResilientSecretStore.delete:
      // (a) When primary was active (useFallback=false) and fails -> throws Incomplete credential deletion
      // (b) When fallback mode is active (broken keyring) and fallback delete succeeds -> succeeds without deadlocking account removal (R2-04)
      let primaryDeleteCalls = 0;
      let fallbackDeleteCalls = 0;
      const primary: SecretStore = {
        backendName: "primary-mock",
        async set() {
          throw new Error("primary unavailable");
        },
        async get() {
          throw new Error("primary unavailable");
        },
        async delete() {
          primaryDeleteCalls++;
          throw new Error("primary clear failed");
        },
        async has() {
          return false;
        },
      };
      const fallback: SecretStore = {
        backendName: "fallback-mock",
        async set() {},
        async get() {
          return null;
        },
        async delete() {
          fallbackDeleteCalls++;
        },
        async has() {
          return false;
        },
      };
      const resilientActivePrimary = new ResilientSecretStore(primary, fallback);
      await expect(resilientActivePrimary.delete("a")).rejects.toThrow(
        /Incomplete credential deletion/i
      );
      expect(primaryDeleteCalls).toBe(1);
      expect(fallbackDeleteCalls).toBe(1);

      const resilientFallback = new ResilientSecretStore(primary, fallback);
      await resilientFallback.set("a", "b"); // triggers fallback mode
      await resilientFallback.delete("a"); // succeeds with warning so account removal isn't deadlocked
      expect(primaryDeleteCalls).toBe(2);
      expect(fallbackDeleteCalls).toBe(2);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("install-linux.sh refuses to overwrite an unmanaged wrapper and preserves prior ledger paths on reinstall", async () => {
    const tmpDir = makeTempDir("email-triage-inst-");
    const binDir = join(tmpDir, "bin");
    const configDir = join(tmpDir, "config");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    try {
      const wrapperPath = join(binDir, "email-triage");
      writeFileSync(wrapperPath, "#!/usr/bin/env bash\necho custom\n", "utf8");

      const env = {
        ...process.env,
        HOME: tmpDir,
        EMAIL_TRIAGE_BIN_DIR: binDir,
        XDG_CONFIG_HOME: configDir,
      };

      const badInstall = Bun.spawnSync(
        ["bash", join(import.meta.dir, "..", "scripts", "install-linux.sh")],
        { env }
      );
      expect(badInstall.exitCode).not.toBe(0);
      expect(readFileSync(wrapperPath, "utf8")).toContain("echo custom");

      rmSync(wrapperPath);
      const okInstall = Bun.spawnSync(
        ["bash", join(import.meta.dir, "..", "scripts", "install-linux.sh")],
        { env }
      );
      expect(okInstall.exitCode).toBe(0);

      const ledgerPath = join(configDir, "email-triage", "install-ledger.json");
      const ledger1 = JSON.parse(readFileSync(ledgerPath, "utf8")) as {
        files: string[];
      };
      const extraArtifact = join(binDir, "email-triage-old-helper");
      writeFileSync(extraArtifact, "# old", "utf8");
      ledger1.files.push(extraArtifact);
      writeFileSync(ledgerPath, JSON.stringify(ledger1, null, 2), "utf8");

      const reinstall = Bun.spawnSync(
        ["bash", join(import.meta.dir, "..", "scripts", "install-linux.sh")],
        { env }
      );
      expect(reinstall.exitCode).toBe(0);
      const ledger2 = JSON.parse(readFileSync(ledgerPath, "utf8")) as {
        files: string[];
      };
      expect(ledger2.files).toContain(extraArtifact);
      expect(ledger2.files).toContain(wrapperPath);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Round 2 regressions: Sent cursor-skip blocked, second daemon cannot clobber live token/batches, nested sanitizer tags, boolean confidence, intended_action binding, live \\Answered, uncertain Undo & dedup, generic label Undo safety, tray no-clipboard", async () => {
    // R2-05: Windows tray must NOT copy unlock code to clipboard
    const trayPs1 = readFileSync(
      join(import.meta.dir, "..", "scripts", "tray-windows.ps1"),
      "utf8"
    );
    expect(trayPs1).not.toContain("Clipboard");

    // R2-13: Nested tag reconstruction blocked in sanitizer
    const nested = sanitizeHtmlForPreview(
      `<met<meta>a http-equiv="refresh" content="0;url=https://evil.example/x"><lin<link>k rel="dns-prefetch" href="//evil.example">`
    );
    expect(nested.html).not.toMatch(/<(meta|link)\b/i);

    // R2-02: Second daemon failing to bind same port must NOT overwrite live daemon.token or mutate active batches
    const tmpDir = makeTempDir("email-triage-r2-");
    const srv = new MockImapServer("r2@example.com", "pw", {
      capabilities: ["IMAP4rev1", "UIDPLUS", "MOVE", "SPECIAL-USE"],
      createDefaultGmailFolders: false,
    });
    srv.ensureMailbox("Trash", "\\Trash");
    srv.ensureMailbox("Sent", "\\Sent");
    srv.ensureMailbox("Receipts");
    for (let i = 1; i <= 3; i++) {
      srv.addEmail("Sent", {
        flags: ["\\Seen"],
        from: "r2@example.com",
        to: ["bob@example.com"],
        subject: `Sent #${i}`,
        date: "Thu, 11 Dec 2026 08:00:00 +0000",
        messageId: `<sent-${i}@example.com>`,
        textBody: "Reply",
      });
    }
    srv.addEmail("INBOX", {
      flags: [],
      from: "ads@shop.example",
      to: ["r2@example.com"],
      subject: "Live answered test",
      date: "Thu, 11 Dec 2026 09:00:00 +0000",
      messageId: "<ans-1@shop.example>",
      textBody: "Hi",
    });
    srv.addEmail("INBOX", {
      flags: [],
      from: "billing@shop.example",
      to: ["r2@example.com"],
      subject: "Generic label undo safety",
      date: "Thu, 11 Dec 2026 09:05:00 +0000",
      messageId: "<lbl-2@shop.example>",
      textBody: "Copy test",
    });
    await srv.start();

    const daemon = await startDaemon({
      port: 0,
      dataDir: join(tmpDir, "data"),
      secrets: new MemorySecretStore(),
      rejectUnauthorizedTls: false,
      allowInsecureLocalImapTest: true,
      unlockThrottleMs: 10,
    });

    try {
      const origTokenOnDisk = readFileSync(daemon.paths.tokenPath, "utf8").trim();
      await expect(
        startDaemon({
          port: daemon.port,
          dataDir: join(tmpDir, "data"),
          secrets: new MemorySecretStore(),
        })
      ).rejects.toThrow();
      // Live daemon token on disk MUST remain untouched!
      expect(readFileSync(daemon.paths.tokenPath, "utf8").trim()).toBe(
        origTokenOnDisk
      );

      // R2-01: Sent cursor skip (batch_size=1 then cursor_uid=999999) must NOT mark Sent complete!
      const acct = daemon.repo.createAccount({
        id: "acct-r2",
        label: "R2",
        provider_kind: "generic",
        username: "r2@example.com",
        imap_host: "127.0.0.1",
        imap_port: srv.port,
        use_tls: false,
        auth_type: "app_password",
        secret_ref: accountSecretKey("acct-r2"),
        trash_folder: "Trash",
        sent_folder: "Sent",
      });
      await daemon.secrets.set(acct.secret_ref, "pw");
      await daemon.imap.syncHeadersBatch(acct.id, "Sent", {
        cursor_uid: null,
        batch_size: 1,
      });
      await daemon.imap.syncHeadersBatch(acct.id, "Sent", {
        cursor_uid: 999999,
        batch_size: 500,
      });
      expect(daemon.repo.getSentSyncStatus(acct.id).verified).toBe(false);

      // Properly sync all Sent messages -> now verified
      await daemon.imap.syncHeadersBatch(acct.id, "Sent", {
        cursor_uid: null,
        batch_size: 500,
      });
      expect(daemon.repo.getSentSyncStatus(acct.id).verified).toBe(true);
      await daemon.imap.syncHeadersBatch(acct.id, "INBOX");

      // R2-15 & R2-19: Boolean confidence `true` must escalate; intended_action mismatch demotes Tier 1 -> Tier 2
      await daemon.secrets.set(GEMINI_API_KEY_SECRET, "fake-key");
      const decRunner = new DecisionsRunner(
        daemon.repo,
        daemon.secrets,
        async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            input?: Array<{ type?: string; text?: string }>;
            questions?: Record<string, unknown>;
          };
          expect(body.questions && !Array.isArray(body.questions)).toBe(true);
          const text = body.input?.[0]?.text ?? "";
          if (text.includes("Live answered test")) {
            return new Response(
              JSON.stringify({
                answers: { q1: { noul: 0.95, confidence: true } },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
          return new Response(
            JSON.stringify({
              answers: { q1: { noul: 0.96, confidence: 0.96 } },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
      );
      const evalR2 = await decRunner.evaluateBatch({
        account_id: acct.id,
        folder: "INBOX",
        uids: [1, 2],
        rubric: {
          name: "Archive-only rubric",
          goal: "Find archive candidates",
          intended_action: "archive",
          questions: [
            { id: "q1", type: "noul", instructions: "Archive?", act_on: ["yes"] },
          ],
          high_certainty_threshold: 0.85,
        },
      });
      expect(evalR2.escalate_tier2_uids).toContain(1); // boolean confidence rejected!
      expect(evalR2.high_certainty_uids).toContain(2);

      // Staging UID 2 for TRASH when rubric intended ARCHIVE must demote to tier2_agent
      const mismatchBatch = daemon.repo.stageActionBatch({
        account_id: acct.id,
        title: "Action mismatch",
        action_type: "trash",
        summary_reason: "Test",
        items: [{ uid: 2, confidence: 0.99, tier: "tier1_decisions", reason: "Try spoof" }],
        require_sent_sync: true,
      });
      expect(mismatchBatch.batch!.items[0]!.tier).toBe("tier2_agent");
      daemon.repo.markBatchDismissed(mismatchBatch.batch!.id);

      // R2-07: Live IMAP \Answered flag added AFTER staging skips UID 1 at Trash execute time
      const ansBatch = daemon.repo.stageActionBatch({
        account_id: acct.id,
        title: "Trash live answered",
        action_type: "trash",
        summary_reason: "Test live answered",
        items: [{ uid: 1, confidence: 0.95, reason: "Promo" }],
        require_sent_sync: true,
      });
      srv.mailboxes.get("INBOX")!.messages.find((m) => m.uid === 1)!.flags.push("\\Answered");
      const ansExec = await daemon.imap.executeActionBatch(ansBatch.batch!.id);
      expect(ansExec.skipped_count).toBe(1);
      expect(ansExec.executed_count).toBe(0);
      expect(srv.mailboxes.get("INBOX")!.messages.some((m) => m.uid === 1)).toBe(true);

      // R2-10: Generic IMAP label Undo moves copy back instead of expunging when original was deleted externally
      const lblBatch = daemon.repo.stageActionBatch({
        account_id: acct.id,
        title: "Label copy",
        action_type: "label",
        target_label: "Receipts",
        summary_reason: "Label",
        items: [{ uid: 2, confidence: 0.95, reason: "Receipt" }],
      });
      const lblExec = await daemon.imap.executeActionBatch(lblBatch.batch!.id);
      expect(lblExec.executed_count).toBe(1);
      // Externally delete original from INBOX
      srv.mailboxes.get("INBOX")!.messages = srv.mailboxes
        .get("INBOX")!
        .messages.filter((m) => m.uid !== 2);
      const lblUndo = await daemon.imap.undoActionBatch(lblBatch.batch!.id);
      expect(lblUndo.restored_count).toBe(1);
      // Original message was rescued back to INBOX instead of permanently expunged!
      expect(
        srv.mailboxes
          .get("INBOX")!
          .messages.some((m) => m.messageId === "<lbl-2@shop.example>")
      ).toBe(true);

      // R2-06: `uncertain` items cannot be re-staged AND can be reconciled/undone cleanly
      const uncBatch = daemon.repo.stageActionBatch({
        account_id: acct.id,
        title: "Uncertain test",
        action_type: "trash",
        summary_reason: "Crash",
        items: [{ uid: 1, confidence: 0.95, reason: "Test" }],
        require_sent_sync: true,
      });
      expect(daemon.repo.claimBatchForExecution(uncBatch.batch!.id)).toBe(true);
      daemon.repo.markItemsInFlight(uncBatch.batch!.id, [{ folder: "INBOX", uid: 1 }]);
      daemon.repo.reconcileInterruptedBatchesOnStartup();
      // Cannot re-stage uncertain UID 1!
      const dupUnc = daemon.repo.stageActionBatch({
        account_id: acct.id,
        title: "Dup uncertain",
        action_type: "trash",
        summary_reason: "Dup",
        items: [{ uid: 1, confidence: 0.95, reason: "Dup" }],
        require_sent_sync: true,
      });
      expect(dupUnc.staged_count).toBe(0);
      expect(dupUnc.skipped_already_staged_count).toBe(1);
      // Undo reconciles uncertain UID 1 (still in INBOX) cleanly to `undone`!
      const uncUndo = await daemon.imap.undoActionBatch(uncBatch.batch!.id);
      expect(uncUndo.restored_count).toBe(1);
      expect(daemon.repo.getActionBatchDetail(uncBatch.batch!.id)?.status).toBe(
        "undone"
      );

      // R3-01: stdio-bridge shares MCP_TOOL_INPUT_SHAPES (advertising `intended_action`), and rubric without `intended_action` cannot earn Tier 1
      const bridgeSource = readFileSync(
        join(import.meta.dir, "..", "src", "mcp", "stdio-bridge.ts"),
        "utf8"
      );
      expect(bridgeSource).toContain("MCP_TOOL_INPUT_SHAPES");
      expect(Object.keys(MCP_TOOL_INPUT_SHAPES).sort()).toEqual(
        [...MCP_TOOL_NAMES].sort()
      );
      expect(
        "intended_action" in MCP_TOOL_INPUT_SHAPES.evaluate_with_decisions.rubric.shape
      ).toBe(true);
      await decRunner.evaluateBatch({
        account_id: acct.id,
        folder: "INBOX",
        uids: [2],
        rubric: {
          name: "Unspecified action rubric",
          goal: "Classify newsletter",
          questions: [
            { id: "q1", type: "noul", instructions: "Newsletter?", act_on: ["yes"] },
          ],
          high_certainty_threshold: 0.85,
        },
      });
      const noActionBatch = daemon.repo.stageActionBatch({
        account_id: acct.id,
        title: "No intended_action",
        action_type: "trash",
        summary_reason: "Test",
        items: [{ uid: 2, confidence: 0.99, tier: "tier1_decisions", reason: "Try Tier 1" }],
        require_sent_sync: true,
      });
      expect(noActionBatch.batch!.items[0]!.tier).toBe("tier2_agent");
      daemon.repo.markBatchDismissed(noActionBatch.batch!.id);

      // R3-02: Post-verification Sent cursor skip clears `verified` and does not advance `last_uid_synced` past the gap
      for (let i = 4; i <= 6; i++) {
        srv.addEmail("Sent", {
          flags: ["\\Seen"],
          from: "r2@example.com",
          to: ["bob@example.com"],
          subject: `Sent #${i}`,
          date: "Thu, 11 Dec 2026 10:00:00 +0000",
          messageId: `<sent-${i}@example.com>`,
          textBody: "Later reply",
        });
      }
      await daemon.imap.syncHeadersBatch(acct.id, "Sent", {
        cursor_uid: 5,
        batch_size: 500,
      });
      expect(daemon.repo.getSentSyncStatus(acct.id).verified).toBe(false);
      expect(daemon.repo.getFolderState(acct.id, "Sent")?.last_uid_synced).toBe(3);

      // R3-05b: Failed Undo of an `uncertain` item keeps `execution_state === "uncertain"`
      const failUncBatch = daemon.repo.stageActionBatch({
        account_id: acct.id,
        title: "Fail undo uncertain",
        action_type: "archive",
        summary_reason: "Crash",
        items: [{ uid: 2, confidence: 0.95, reason: "Archive" }],
      });
      expect(daemon.repo.claimBatchForExecution(failUncBatch.batch!.id)).toBe(true);
      daemon.repo.markItemsInFlight(failUncBatch.batch!.id, [{ folder: "INBOX", uid: 2 }]);
      daemon.repo.reconcileInterruptedBatchesOnStartup();
      daemon.repo.recordUndoItemResults(failUncBatch.batch!.id, [
        { folder: "INBOX", uid: 2, restored: false, last_error: "Network error" },
      ]);
      expect(
        daemon.repo.getActionBatchDetail(failUncBatch.batch!.id)?.items[0]?.execution_state
      ).toBe("uncertain");

      // R3-06: Second daemon on a DIFFERENT port against the same dataDir is rejected without clobbering token
      await expect(
        startDaemon({
          port: 0,
          dataDir: join(tmpDir, "data"),
          secrets: new MemorySecretStore(),
        })
      ).rejects.toThrow(/already owns data directory/i);
      expect(readFileSync(daemon.paths.tokenPath, "utf8").trim()).toBe(
        origTokenOnDisk
      );

      // R3-03a / R3-03b: Post-restart broken-keyring delete succeeds AND recovered keyring never resurrects deleted key
      const tombPaths = resolveAppPaths(join(tmpDir, "tomb"));
      const tombFile = join(tombPaths.configDir, "pending-keyring-deletes.json");
      let primaryAvailable = false;
      let primaryValue: string | null = "stale-keyring-key";
      const flakyPrimary: SecretStore = {
        backendName: "flaky-keyring",
        async set(_k, v) {
          if (!primaryAvailable) throw new Error("keyring down");
          primaryValue = v;
        },
        async get() {
          return primaryAvailable ? primaryValue : null;
        },
        async delete() {
          if (!primaryAvailable) throw new Error("keyring clear failed");
          primaryValue = null;
        },
        async has() {
          return primaryAvailable && primaryValue !== null;
        },
      };
      const localVault = new EncryptedVaultStore(tombPaths);
      await localVault.set(GEMINI_API_KEY_SECRET, "vault-key");

      // Fresh instance (simulating daemon restart where useFallback=false)
      const afterRestart = new ResilientSecretStore(
        flakyPrimary,
        localVault,
        tombFile,
        tombPaths
      );
      await afterRestart.delete(GEMINI_API_KEY_SECRET); // Must NOT throw/deadlock!
      expect(await localVault.get(GEMINI_API_KEY_SECRET)).toBeNull();

      // Primary keyring later recovers with the old credential — get() must clear it and return null!
      primaryAvailable = true;
      const afterRecovery = new ResilientSecretStore(
        flakyPrimary,
        localVault,
        tombFile,
        tombPaths
      );
      expect(await afterRecovery.get(GEMINI_API_KEY_SECRET)).toBeNull();
      expect(primaryValue).toBeNull();
    } finally {
      await daemon.stop();
      await srv.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("UX & MCP polish: list_cached_messages, unwhitelist auto-restores pending items (preserving manual Keep), bulk restore-all, and dismiss resets staged status", async () => {
    const tmpDir = makeTempDir("email-triage-ux-");
    const db = openDatabase(join(tmpDir, "test.db"));
    const repo = new TriageRepository(db);

    const acct = repo.createAccount({
      id: "acct-ux",
      label: "UX",
      provider_kind: "gmail",
      username: "me@gmail.com",
      imap_host: "127.0.0.1",
      imap_port: 993,
      use_tls: true,
      auth_type: "app_password",
      secret_ref: accountSecretKey("acct-ux"),
      trash_folder: "[Gmail]/Trash",
      sent_folder: "[Gmail]/Sent Mail",
    });

    repo.upsertFolderState({
      account_id: acct.id,
      folder: "INBOX",
      uidvalidity: 1,
      mark_full_sync_complete: true,
    });
    repo.upsertFolderState({
      account_id: acct.id,
      folder: "[Gmail]/Sent Mail",
      uidvalidity: 2,
      mark_full_sync_complete: true,
    });

    const mk = (uid: number, sender: string, subj: string) => ({
      account_id: acct.id,
      folder: "INBOX",
      uid,
      uidvalidity: 1,
      gm_thrid: `t-${uid}`,
      gm_msgid: `m-${uid}`,
      gm_labels: ["\\Inbox"],
      thread_key: `gm:t-${uid}`,
      message_id: `<${uid}@agentmail.to>`,
      in_reply_to: null,
      references: [],
      is_from_self: false,
      sender_address: sender,
      sender_domain: sender.split("@")[1]!,
      to_addresses: ["me@gmail.com"],
      cc_addresses: [],
      subject: subj,
      sent_at: `2026-12-1${uid}T08:00:00Z`,
      size_bytes: 500,
      flags: [],
      has_list_unsubscribe: true,
      triage_status: "unprocessed" as const,
      decision_score: null,
      decision_tier: null,
      decision_reason: null,
      staged_at: null,
    });

    repo.upsertMessages([
      mk(1, "adi@newsletter.agentmail.to", "AgentNews #1"),
      mk(2, "adi@newsletter.agentmail.to", "AgentNews #2"),
      mk(3, "adi@agentmail.to", "AgentNews #3"),
    ]);

    // list_cached_messages filters cleanly by sender_domain
    const listed = repo.listMessages(acct.id, {
      folder: "INBOX",
      sender_domain: "agentmail",
    });
    expect(listed.map((m) => m.uid).sort()).toEqual([1, 2, 3]);
    expect(
      repo.countCachedMessages(acct.id, {
        folder: "INBOX",
        sender: "newsletter.agentmail.to",
      })
    ).toBe(2);

    const staged = repo.stageActionBatch({
      account_id: acct.id,
      title: "AgentMail Newsletters",
      action_type: "trash",
      summary_reason: "Promos",
      items: [
        { uid: 1, confidence: 0.99, reason: "Promo" },
        { uid: 2, confidence: 0.99, reason: "Promo" },
        { uid: 3, confidence: 0.99, reason: "Promo" },
      ],
      require_sent_sync: true,
    });

    // Manually Keep UID 1 before whitelisting
    expect(
      repo.toggleBatchItemExcluded(staged.batch!.id, "INBOX", 1, true).ok
    ).toBe(true);
    expect(repo.getMessage(acct.id, "INBOX", 1)?.triage_status).toBe("kept");

    // Whitelist adi@newsletter.agentmail.to -> auto-excludes UID 2, preserves UID 1 as 'kept', leaves UID 3 active
    const rule = repo.addSenderRule({
      account_id: acct.id,
      pattern: "adi@newsletter.agentmail.to",
      rule_type: "whitelist",
      created_by: "user",
    });
    let detail = repo.getActionBatchDetail(staged.batch!.id)!;
    expect(detail.excluded_count).toBe(2);
    expect(detail.active_count).toBe(1);
    expect(repo.getMessage(acct.id, "INBOX", 1)?.triage_status).toBe("kept");
    expect(repo.getMessage(acct.id, "INBOX", 2)?.triage_status).toBe("whitelisted");

    // Unwhitelist -> automatically un-excludes UID 2, while preserving manual Keep on UID 1!
    expect(repo.removeSenderRule(rule.id, { actor: "user" })).toBe(true);
    detail = repo.getActionBatchDetail(staged.batch!.id)!;
    expect(detail.excluded_count).toBe(1);
    expect(detail.active_count).toBe(2);
    expect(detail.items.find((i) => i.uid === 2)?.excluded).toBe(false);
    expect(detail.items.find((i) => i.uid === 1)?.excluded).toBe(true);

    // Bulk restore-all restores UID 1 back to active
    const bulk = repo.restoreAllExcludedInBatch(staged.batch!.id);
    expect(bulk.ok).toBe(true);
    expect(bulk.restored_count).toBe(1);
    expect(bulk.blocked_count).toBe(0);
    expect(repo.getActionBatchDetail(staged.batch!.id)!.active_count).toBe(3);

    // Dismissing resets staged triage_status so messages aren't stuck as 'staged'
    expect(repo.markBatchDismissed(staged.batch!.id)).toBe(true);
    expect(repo.getMessage(acct.id, "INBOX", 2)?.triage_status).toBe("unprocessed");

    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("Agent ergonomics & label workflows: list_folders, warm_ui_only snippets, zero-item batch skip, remove_label + Undo, and status=all", async () => {
    const tmpDir = makeTempDir("email-triage-ergonomics-");
    const db = openDatabase(join(tmpDir, "ergo.db"));
    const repo = new TriageRepository(db);
    const secrets = new MemorySecretStore();
    const srv = new MockImapServer("u@gmail.com", "pw");
    srv.ensureMailbox("Receipts");
    srv.ensureMailbox("test");
    srv.addEmail("INBOX", {
      gmThrid: "t1",
      gmMsgid: "500001",
      gmLabels: ["\\Inbox", "test"],
      flags: [],
      from: "news@example.com",
      to: ["u@gmail.com"],
      subject: "Tagged message 1",
      date: "Thu, 11 Dec 2026 08:00:00 +0000",
      messageId: "<m1@example.com>",
      textBody: "A long body snippet ".repeat(40),
    });
    srv.addEmail("INBOX", {
      gmThrid: "t2",
      gmMsgid: "500002",
      gmLabels: ["\\Inbox"],
      flags: [],
      from: "news@example.com",
      to: ["u@gmail.com"],
      subject: "Untagged message 2",
      date: "Thu, 11 Dec 2026 08:05:00 +0000",
      messageId: "<m2@example.com>",
      textBody: "Another message body",
    });
    srv.addEmail("test", {
      gmThrid: "t1",
      gmMsgid: "500001",
      gmLabels: ["\\Inbox", "test"],
      flags: [],
      from: "news@example.com",
      to: ["u@gmail.com"],
      subject: "Tagged message 1",
      date: "Thu, 11 Dec 2026 08:00:00 +0000",
      messageId: "<m1@example.com>",
      textBody: "A long body snippet ".repeat(40),
    });
    srv.addEmail("[Gmail]/All Mail", {
      gmThrid: "t1",
      gmMsgid: "500001",
      gmLabels: ["\\Inbox", "test"],
      flags: [],
      from: "news@example.com",
      to: ["u@gmail.com"],
      subject: "Tagged message 1",
      date: "Thu, 11 Dec 2026 08:00:00 +0000",
      messageId: "<m1@example.com>",
      textBody: "A long body snippet ".repeat(40),
    });
    await srv.start();

    const engine = new ImapEngine(repo, secrets, {
      rejectUnauthorized: false,
      allowInsecureLocalTest: true,
    });
    const decisions = new DecisionsRunner(repo, secrets);
    const deps = { repo, imap: engine, decisions };

    try {
      const acct = repo.createAccount({
        id: "acct-ergo",
        label: "Gmail Ergo",
        provider_kind: "gmail",
        username: "u@gmail.com",
        imap_host: "127.0.0.1",
        imap_port: srv.port,
        use_tls: false,
        auth_type: "app_password",
        secret_ref: accountSecretKey("acct-ergo"),
        trash_folder: "[Gmail]/Trash",
        sent_folder: "[Gmail]/Sent Mail",
        archive_folder: "[Gmail]/All Mail",
      });
      await secrets.set(acct.secret_ref, "pw");
      await engine.syncHeadersBatch(acct.id, "INBOX");
      await engine.syncHeadersBatch(acct.id, "test");

      // 1. list_folders lists INBOX first, custom labels ("Receipts", "test"), then system folders
      const listed = (await invokeMcpTool(deps, "list_folders", {
        account_id: acct.id,
      })) as {
        folders: Array<{ path: string; is_system: boolean }>;
      };
      expect(listed.folders[0]?.path).toBe("INBOX");
      const customPaths = listed.folders
        .filter((f) => !f.is_system)
        .map((f) => f.path);
      expect(customPaths).toEqual(["Receipts", "test"]);

      // 2. fetch_ephemeral_snippets(warm_ui_only: true) caches in SQLite without dumping snippet text
      const warmed = (await invokeMcpTool(deps, "fetch_ephemeral_snippets", {
        account_id: acct.id,
        folder: "INBOX",
        uids: [1, 2],
        warm_ui_only: true,
      })) as { cached_count: number; cached_uids: number[]; snippets?: unknown };
      expect(warmed.cached_count).toBe(2);
      expect(warmed.cached_uids).toEqual([1, 2]);
      expect(warmed.snippets).toBeUndefined();
      expect(repo.getEphemeralBody(acct.id, "INBOX", 1)?.plain_snippet).toContain(
        "A long body snippet"
      );

      // 3. remove_label from INBOX removes "test" from msg 1, leaves msg 2 untouched, and Undo restores "test" ONLY on msg 1
      const rmInbox = (await invokeMcpTool(deps, "stage_action_batch", {
        account_id: acct.id,
        title: "Remove test from INBOX",
        action_type: "remove_label",
        target_label: "test",
        summary_reason: "Clean test label",
        folder: "INBOX",
        items: [
          { uid: 1, confidence: 0.99, reason: "Has test" },
          { uid: 2, confidence: 0.99, reason: "No test" },
        ],
      })) as { batch_id: string; staged_count: number };
      expect(rmInbox.staged_count).toBe(2);

      // 4. Staging duplicate active items returns batch_id: null and persists ZERO empty batches!
      const dupAttempt = (await invokeMcpTool(deps, "stage_action_batch", {
        account_id: acct.id,
        title: "Duplicate batch should not persist",
        action_type: "archive",
        summary_reason: "Dup",
        folder: "INBOX",
        items: [{ uid: 1, confidence: 0.99, reason: "Dup" }],
      })) as {
        batch_id: string | null;
        staged_count: number;
        skipped_already_staged_count: number;
        awaiting_ui_approval: boolean;
      };
      expect(dupAttempt.batch_id).toBeNull();
      expect(dupAttempt.staged_count).toBe(0);
      expect(dupAttempt.skipped_already_staged_count).toBe(1);
      expect(dupAttempt.awaiting_ui_approval).toBe(false);
      expect(repo.listActionBatches(acct.id).length).toBe(1);

      const execRm = await engine.executeActionBatch(rmInbox.batch_id);
      expect(execRm.executed_count).toBe(2);
      expect(srv.mailboxes.get("test")!.messages.length).toBe(0);

      const undoRm = await engine.undoActionBatch(rmInbox.batch_id);
      expect(undoRm.restored_count).toBe(2);
      expect(srv.mailboxes.get("test")!.messages.map((m) => m.gmMsgid)).toEqual([
        "500001",
      ]);

      // 5. remove_label from the target label's own folder ("test") strips "test" cleanly & Undo re-applies it
      await engine.syncHeadersBatch(acct.id, "test");
      const testMsgs = repo.listMessages(acct.id, { folder: "test" });
      expect(testMsgs.length).toBe(1);
      const rmSelf = (await invokeMcpTool(deps, "stage_action_batch", {
        account_id: acct.id,
        title: "Remove test from folder test",
        action_type: "remove_label",
        target_label: "test",
        summary_reason: "Remove self label",
        folder: "test",
        items: [{ uid: testMsgs[0]!.uid, confidence: 0.99, reason: "Remove test" }],
      })) as { batch_id: string; staged_count: number };
      expect(rmSelf.staged_count).toBe(1);
      const execSelf = await engine.executeActionBatch(rmSelf.batch_id);
      expect(execSelf.executed_count).toBe(1);
      expect(srv.mailboxes.get("test")!.messages.length).toBe(0);
      const undoSelf = await engine.undoActionBatch(rmSelf.batch_id);
      expect(undoSelf.restored_count).toBe(1);
      expect(srv.mailboxes.get("test")!.messages.length).toBe(1);

      // 6. get_staged_batches accepts status: "all"
      const allBatches = (await invokeMcpTool(deps, "get_staged_batches", {
        account_id: acct.id,
        status: "all",
      })) as { total_batches: number };
      expect(allBatches.total_batches).toBe(2);

      // 7. Compact stage_action_batch with `query` + `exclude_uids` stages without listing per-item objects
      const qStage = (await invokeMcpTool(deps, "stage_action_batch", {
        account_id: acct.id,
        title: "Compact query archive",
        action_type: "archive",
        summary_reason: "Archive via compact query",
        folder: "INBOX",
        query: {
          sender: "news@example.com",
          exclude_uids: [1],
          limit: 10,
        },
      })) as {
        batch_id: string;
        staged_count: number;
        remaining_matching_count: number;
      };
      expect(qStage.batch_id).toBeTruthy();
      expect(qStage.staged_count).toBe(1);
      expect(qStage.remaining_matching_count).toBe(0);
      expect(
        repo.getActionBatchDetail(qStage.batch_id)?.items.map((i) => i.uid)
      ).toEqual([2]);
    } finally {
      await engine.closeAll();
      await srv.stop();
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Bulk MOVE pacing & retry: transient NO auto-recovers via UID SEARCH, permanent failure resets triage_status from staged without touching uncertain", async () => {
    const tmpDir = makeTempDir("email-triage-move-retry-");
    const db = openDatabase(join(tmpDir, "test.db"));
    const repo = new TriageRepository(db);
    const secrets = new MemorySecretStore();
    const srv = new MockImapServer("u@gmail.com", "pw", {
      capabilities: ["IMAP4rev1", "UIDPLUS", "MOVE", "SPECIAL-USE", "X-GM-EXT-1"],
      createDefaultGmailFolders: true,
    });
    for (let i = 1; i <= 4; i++) {
      srv.addEmail("INBOX", {
        flags: [],
        gmLabels: ["\\Inbox"],
        gmMsgid: `gm-retry-${i}`,
        from: "news@seekingalpha.com",
        to: ["u@gmail.com"],
        subject: `Newsletter ${i}`,
        date: "Thu, 18 Dec 2026 08:00:00 +0000",
        messageId: `<retry-${i}@seekingalpha.com>`,
        textBody: `Body ${i}`,
      });
    }
    await srv.start();

    const engine = new ImapEngine(repo, secrets, {
      rejectUnauthorized: false,
      allowInsecureLocalTest: true,
      chunkDelayMs: 5,
      moveRetryDelaysMs: [5, 10],
    });

    try {
      const acct = repo.createAccount({
        id: "acct-retry",
        label: "RetryGmail",
        provider_kind: "gmail",
        username: "u@gmail.com",
        imap_host: "127.0.0.1",
        imap_port: srv.port,
        use_tls: false,
        auth_type: "app_password",
        secret_ref: accountSecretKey("acct-retry"),
        trash_folder: "[Gmail]/Trash",
        sent_folder: "[Gmail]/Sent Mail",
        archive_folder: "[Gmail]/All Mail",
      });
      await secrets.set(acct.secret_ref, "pw");
      await engine.syncHeadersBatch(acct.id, "INBOX");
      await engine.syncHeadersBatch(acct.id, "[Gmail]/Sent Mail");

      // 1. Transient 1-time NO [TRYAGAIN] on UID MOVE -> UID SEARCH verifies still present -> auto-retries & succeeds
      srv.rejectNextMoveCount = 1;
      const b1 = repo.stageActionBatch({
        account_id: acct.id,
        title: "Transient retry batch",
        action_type: "trash",
        summary_reason: "Test retry",
        items: [
          { uid: 1, confidence: 0.99, reason: "Promo" },
          { uid: 2, confidence: 0.99, reason: "Promo" },
        ],
        require_sent_sync: true,
      });
      const exec1 = await engine.executeActionBatch(b1.batch!.id);
      expect(exec1.executed_count).toBe(2);
      expect(exec1.failed_count).toBe(0);
      expect(srv.totalMoveAttempts).toBe(2);
      expect(srv.mailboxes.get("[Gmail]/Trash")!.messages.length).toBe(2);
      expect(repo.getMessage(acct.id, "INBOX", 1)?.triage_status).toBe("executed");

      // 2. Permanent MOVE rejection -> fails cleanly AND resets triage_status from 'staged' back to 'unprocessed' (so it is re-stageable)
      srv.rejectCommands.add("MOVE");
      const b2 = repo.stageActionBatch({
        account_id: acct.id,
        title: "Permanent fail batch",
        action_type: "trash",
        summary_reason: "Test fail reset",
        items: [{ uid: 3, confidence: 0.99, reason: "Promo" }],
        require_sent_sync: true,
      });
      expect(repo.getMessage(acct.id, "INBOX", 3)?.triage_status).toBe("staged");
      const exec2 = await engine.executeActionBatch(b2.batch!.id);
      expect(exec2.executed_count).toBe(0);
      expect(exec2.failed_count).toBe(1);
      expect(repo.getMessage(acct.id, "INBOX", 3)?.triage_status).toBe("unprocessed");

      // Re-staging UID 3 via query now succeeds once MOVE works again
      srv.rejectCommands.delete("MOVE");
      const stageable = repo.findStageableMessages(acct.id, {
        folder: "INBOX",
        sender: "news@seekingalpha.com",
        limit: 10,
      });
      expect(stageable.messages.map((m) => m.uid)).toContain(3);

      // 3. Startup reconciliation heals legacy stranded failed-while-staged rows, while leaving 'uncertain' items untouched
      const b3 = repo.stageActionBatch({
        account_id: acct.id,
        title: "Uncertain vs failed heal",
        action_type: "trash",
        summary_reason: "Test startup heal",
        items: [
          { uid: 3, confidence: 0.99, reason: "Promo" },
          { uid: 4, confidence: 0.99, reason: "Promo" },
        ],
        require_sent_sync: true,
      });
      // Simulate legacy DB state: UID 3 failed while still 'staged'; UID 4 uncertain while still 'staged'
      db.query(
        "UPDATE action_batches SET status = 'executed', executed_at = '2026-12-18T00:00:00Z' WHERE id = ?"
      ).run(b3.batch!.id);
      db.query(
        "UPDATE action_batch_items SET execution_state = 'failed' WHERE batch_id = ? AND uid = 3"
      ).run(b3.batch!.id);
      db.query(
        "UPDATE action_batch_items SET execution_state = 'uncertain' WHERE batch_id = ? AND uid = 4"
      ).run(b3.batch!.id);

      repo.reconcileInterruptedBatchesOnStartup();
      expect(repo.getMessage(acct.id, "INBOX", 3)?.triage_status).toBe("unprocessed");
      expect(repo.getMessage(acct.id, "INBOX", 4)?.triage_status).toBe("staged");
    } finally {
      await engine.closeAll();
      await srv.stop();
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Nested sub-labels, whole-label rename (Nico -> Kids/Nico) + Undo, and per-message relabel (own-folder, cross-folder, generic IMAP) + Undo", async () => {
    const tmpDir = makeTempDir("email-triage-sublabels-");
    const db = openDatabase(join(tmpDir, "test.db"));
    const repo = new TriageRepository(db);
    const secrets = new MemorySecretStore();
    const srv = new MockImapServer("u@gmail.com", "pw", {
      capabilities: ["IMAP4rev1", "UIDPLUS", "MOVE", "SPECIAL-USE", "X-GM-EXT-1"],
      createDefaultGmailFolders: true,
    });
    srv.ensureMailbox("Nico");
    // Message 1: in INBOX + Nico + All Mail
    srv.addEmail("INBOX", {
      flags: [],
      gmLabels: ["\\Inbox", "Nico"],
      gmMsgid: "gm-nico-1",
      from: "school@example.com",
      to: ["u@gmail.com"],
      subject: "Nico soccer schedule",
      date: "Thu, 18 Dec 2026 08:00:00 +0000",
      messageId: "<nico-1@example.com>",
      textBody: "Soccer at 9am",
    });
    srv.addEmail("Nico", {
      flags: [],
      gmLabels: ["\\Inbox", "Nico"],
      gmMsgid: "gm-nico-1",
      from: "school@example.com",
      to: ["u@gmail.com"],
      subject: "Nico soccer schedule",
      date: "Thu, 18 Dec 2026 08:00:00 +0000",
      messageId: "<nico-1@example.com>",
      textBody: "Soccer at 9am",
    });
    // Message 2: in INBOX + Nico (excluded during selective relabel)
    srv.addEmail("Nico", {
      flags: [],
      gmLabels: ["\\Inbox", "Nico"],
      gmMsgid: "gm-nico-2",
      from: "school@example.com",
      to: ["u@gmail.com"],
      subject: "Nico art show",
      date: "Thu, 18 Dec 2026 09:00:00 +0000",
      messageId: "<nico-2@example.com>",
      textBody: "Art show Friday",
    });
    // Message 3: in INBOX only (no Nico label)
    srv.addEmail("INBOX", {
      flags: [],
      gmLabels: ["\\Inbox"],
      gmMsgid: "gm-other-3",
      from: "other@example.com",
      to: ["u@gmail.com"],
      subject: "Unrelated email",
      date: "Thu, 18 Dec 2026 10:00:00 +0000",
      messageId: "<other-3@example.com>",
      textBody: "Hello",
    });
    await srv.start();

    const engine = new ImapEngine(repo, secrets, {
      rejectUnauthorized: false,
      allowInsecureLocalTest: true,
    });
    const deps = { repo, imap: engine, decisions: new DecisionsRunner(repo, secrets) };

    try {
      const acct = repo.createAccount({
        id: "acct-sublabels",
        label: "SublabelGmail",
        provider_kind: "gmail",
        username: "u@gmail.com",
        imap_host: "127.0.0.1",
        imap_port: srv.port,
        use_tls: false,
        auth_type: "app_password",
        secret_ref: accountSecretKey("acct-sublabels"),
        trash_folder: "[Gmail]/Trash",
        sent_folder: "[Gmail]/Sent Mail",
        archive_folder: "[Gmail]/All Mail",
      });
      await secrets.set(acct.secret_ref, "pw");
      await engine.syncHeadersBatch(acct.id, "INBOX");
      await engine.syncHeadersBatch(acct.id, "Nico");

      // 1. Sub-label validation rejects reserved prefixes & malformed slashes
      for (const bad of ["INBOX/Nico", "Trash/Old", "[Gmail]/Custom", "/Kids/Nico", "Kids/Nico/", "Kids//Nico", "Kids/ /Nico"]) {
        await expect(
          invokeMcpTool(deps, "stage_label_rename", {
            account_id: acct.id,
            source_label: "Nico",
            target_label: bad,
          })
        ).rejects.toThrow(/Forbidden target_label/i);
      }
      // Reject renaming into descendant
      await expect(
        invokeMcpTool(deps, "stage_label_rename", {
          account_id: acct.id,
          source_label: "Nico",
          target_label: "Nico/Sub",
        })
      ).rejects.toThrow(/own sub-label/i);
      // Reject relabel from INBOX without source_label
      await expect(
        invokeMcpTool(deps, "stage_action_batch", {
          account_id: acct.id,
          title: "Bad relabel from INBOX",
          action_type: "relabel",
          target_label: "Kids/Nico",
          summary_reason: "Missing source_label",
          folder: "INBOX",
          uids: [1],
        })
      ).rejects.toThrow(/Forbidden source_label/i);

      // 2. Whole-label rename: Nico -> Kids/Nico (auto-creates parent "Kids") + Undo
      const renameStaged = (await invokeMcpTool(deps, "stage_label_rename", {
        account_id: acct.id,
        source_label: "Nico",
        target_label: "Kids/Nico",
      })) as { batch_id: string; action_type: string; source_label: string; target_label: string };
      expect(renameStaged.action_type).toBe("rename_label");
      expect(renameStaged.source_label).toBe("Nico");
      expect(renameStaged.target_label).toBe("Kids/Nico");

      const renameExec = await engine.executeActionBatch(renameStaged.batch_id);
      expect(renameExec.executed_count).toBe(1);
      expect(srv.mailboxes.has("Kids")).toBe(true);
      expect(srv.mailboxes.has("Kids/Nico")).toBe(true);
      expect(srv.mailboxes.has("Nico")).toBe(false);
      expect(srv.mailboxes.get("Kids/Nico")!.messages.length).toBe(2);
      expect(srv.mailboxes.get("INBOX")!.messages[0]!.gmLabels).toContain("Kids/Nico");
      expect(srv.mailboxes.get("INBOX")!.messages[0]!.gmLabels).not.toContain("Nico");

      const renameUndo = await engine.undoActionBatch(renameStaged.batch_id);
      expect(renameUndo.restored_count).toBe(1);
      expect(renameUndo.failed_count).toBe(0);
      expect(repo.getActionBatchDetail(renameStaged.batch_id)?.status).toBe("undone");
      expect(srv.mailboxes.has("Nico")).toBe(true);
      expect(srv.mailboxes.has("Kids/Nico")).toBe(false);
      expect(srv.mailboxes.get("Nico")!.messages.length).toBe(2);
      expect(srv.mailboxes.get("INBOX")!.messages[0]!.gmLabels).toContain("Nico");

      // 3. Per-message relabel (own-folder): move ONLY UID 1 from Nico -> Kids/Nico2 + Undo
      await engine.syncHeadersBatch(acct.id, "Nico");
      const relabelOwn = (await invokeMcpTool(deps, "stage_action_batch", {
        account_id: acct.id,
        title: "Relabel 1 msg Nico -> Kids/Soccer",
        action_type: "relabel",
        target_label: "Kids/Soccer",
        summary_reason: "Move soccer email to nested sub-label",
        folder: "Nico",
        uids: [1],
      })) as { batch_id: string; staged_count: number; source_label: string };
      expect(relabelOwn.staged_count).toBe(1);
      expect(relabelOwn.source_label).toBe("Nico");

      const relabelOwnExec = await engine.executeActionBatch(relabelOwn.batch_id);
      expect(relabelOwnExec.executed_count).toBe(1);
      expect(srv.mailboxes.has("Kids/Soccer")).toBe(true);
      expect(srv.mailboxes.get("Nico")!.messages.length).toBe(1); // UID 2 stayed!
      expect(srv.mailboxes.get("Kids/Soccer")!.messages.length).toBe(1);

      const relabelOwnUndo = await engine.undoActionBatch(relabelOwn.batch_id);
      expect(relabelOwnUndo.restored_count).toBe(1);
      expect(relabelOwnUndo.failed_count).toBe(0);
      expect(repo.getActionBatchDetail(relabelOwn.batch_id)?.status).toBe("undone");
      expect(srv.mailboxes.get("Nico")!.messages.length).toBe(2);
      expect(srv.mailboxes.get("Kids/Soccer")!.messages.length).toBe(0);

      // 4. Per-message relabel (cross-folder from INBOX with explicit source_label: Nico -> Kids/Archive) + Undo
      const relabelCross = (await invokeMcpTool(deps, "stage_action_batch", {
        account_id: acct.id,
        title: "Cross-folder relabel Nico -> Kids/Archive from INBOX",
        action_type: "relabel",
        source_label: "Nico",
        target_label: "Kids/Archive",
        summary_reason: "Replace Nico label in-place from INBOX",
        folder: "INBOX",
        uids: [1, 2], // UID 1 has Nico; UID 2 (other-3) does NOT have Nico -> skipped!
      })) as { batch_id: string; staged_count: number };
      expect(relabelCross.staged_count).toBe(2);

      const crossExec = await engine.executeActionBatch(relabelCross.batch_id);
      expect(crossExec.executed_count).toBe(1);
      expect(crossExec.skipped_count).toBe(1);
      expect(srv.mailboxes.get("INBOX")!.messages[0]!.gmLabels).toContain("Kids/Archive");
      expect(srv.mailboxes.get("INBOX")!.messages[0]!.gmLabels).not.toContain("Nico");
      expect(srv.mailboxes.get("INBOX")!.messages[1]!.gmLabels).not.toContain("Kids/Archive");

      const crossUndo = await engine.undoActionBatch(relabelCross.batch_id);
      expect(crossUndo.restored_count).toBe(1);
      expect(crossUndo.failed_count).toBe(0);
      expect(repo.getActionBatchDetail(relabelCross.batch_id)?.status).toBe("undone");
      expect(srv.mailboxes.get("INBOX")!.messages[0]!.gmLabels).toContain("Nico");
      expect(srv.mailboxes.get("INBOX")!.messages[0]!.gmLabels).not.toContain("Kids/Archive");

      // 5. Overwrite protection: rename_label into an already-existing label fails cleanly without clobbering
      const overwriteBatch = (await invokeMcpTool(deps, "stage_label_rename", {
        account_id: acct.id,
        source_label: "Nico",
        target_label: "Kids/Soccer",
      })) as { batch_id: string };
      await expect(engine.executeActionBatch(overwriteBatch.batch_id)).rejects.toThrow(
        /already exists/i
      );
      expect(repo.getActionBatchDetail(overwriteBatch.batch_id)?.status).toBe("pending");
      expect(srv.mailboxes.has("Nico")).toBe(true);

      // 6. Generic IMAP per-message relabel (Nico -> Kids/Nico) + Undo
      const genSrv = new MockImapServer("g@example.com", "pw", {
        capabilities: ["IMAP4rev1", "UIDPLUS", "MOVE", "SPECIAL-USE"],
        createDefaultGmailFolders: false,
      });
      genSrv.ensureMailbox("Trash", "\\Trash");
      genSrv.ensureMailbox("Sent", "\\Sent");
      genSrv.ensureMailbox("Nico");
      genSrv.addEmail("Nico", {
        flags: [],
        from: "school@example.com",
        to: ["g@example.com"],
        subject: "Generic Nico msg",
        date: "Thu, 18 Dec 2026 08:00:00 +0000",
        messageId: "<gen-nico-1@example.com>",
        textBody: "Body",
      });
      await genSrv.start();
      try {
        const genAcct = repo.createAccount({
          id: "acct-gen-relabel",
          label: "GenericRelabel",
          provider_kind: "generic",
          username: "g@example.com",
          imap_host: "127.0.0.1",
          imap_port: genSrv.port,
          use_tls: false,
          auth_type: "app_password",
          secret_ref: accountSecretKey("acct-gen-relabel"),
          trash_folder: "Trash",
          sent_folder: "Sent",
        });
        await secrets.set(genAcct.secret_ref, "pw");
        await engine.syncHeadersBatch(genAcct.id, "Nico");
        const genStage = (await invokeMcpTool(deps, "stage_action_batch", {
          account_id: genAcct.id,
          title: "Generic relabel Nico -> Kids/Nico",
          action_type: "relabel",
          target_label: "Kids/Nico",
          summary_reason: "Move to nested folder",
          folder: "Nico",
          uids: [1],
        })) as { batch_id: string; staged_count: number };
        expect(genStage.staged_count).toBe(1);
        const genExec = await engine.executeActionBatch(genStage.batch_id);
        expect(genExec.executed_count).toBe(1);
        expect(genSrv.mailboxes.get("Nico")!.messages.length).toBe(0);
        expect(genSrv.mailboxes.get("Kids/Nico")!.messages.length).toBe(1);
        const genUndo = await engine.undoActionBatch(genStage.batch_id);
        expect(genUndo.restored_count).toBe(1);
        expect(genSrv.mailboxes.get("Nico")!.messages.length).toBe(1);
        expect(genSrv.mailboxes.get("Kids/Nico")!.messages.length).toBe(0);
      } finally {
        await genSrv.stop();
      }
    } finally {
      await engine.closeAll();
      await srv.stop();
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Post-review P0 & P1 hardening: folder-rename cache invalidation, safeArchive All-Mail & SEARCH guards, Undo verification & rename-undo status, approval_revision binding, and honest action-bound confidence", async () => {
    const tmpDir = makeTempDir("email-triage-p0p1-");
    const db = openDatabase(join(tmpDir, "test.db"));
    const repo = new TriageRepository(db);
    const secrets = new MemorySecretStore();
    const srv = new MockImapServer("u@gmail.com", "pw", {
      capabilities: ["IMAP4rev1", "UIDPLUS", "MOVE", "SPECIAL-USE", "X-GM-EXT-1"],
      createDefaultGmailFolders: true,
    });
    srv.ensureMailbox("Offers");
    srv.addEmail("Offers", {
      flags: [],
      gmLabels: ["Offers"],
      gmMsgid: "gm-offer-1",
      from: "promo@shop.com",
      to: ["u@gmail.com"],
      subject: "Sneaker sale",
      date: "Thu, 18 Dec 2026 08:00:00 +0000",
      messageId: "<offer-1@shop.com>",
      textBody: "50% off sneakers",
    });
    srv.addEmail("[Gmail]/All Mail", {
      flags: [],
      gmLabels: [],
      gmMsgid: "gm-am-only-1",
      from: "notes@example.com",
      to: ["u@gmail.com"],
      subject: "Already archived note",
      date: "Thu, 18 Dec 2026 08:00:00 +0000",
      messageId: "<am-1@example.com>",
      textBody: "Important archived note",
    });
    srv.addEmail("INBOX", {
      flags: [],
      gmLabels: ["\\Inbox"],
      gmMsgid: "gm-in-1",
      from: "news@example.com",
      to: ["u@gmail.com"],
      subject: "Daily Digest 1",
      date: "Thu, 18 Dec 2026 09:00:00 +0000",
      messageId: "<in-1@example.com>",
      textBody: "Digest 1",
    });
    srv.addEmail("INBOX", {
      flags: [],
      gmLabels: ["\\Inbox"],
      gmMsgid: "gm-in-2",
      from: "news@example.com",
      to: ["u@gmail.com"],
      subject: "Daily Digest 2",
      date: "Thu, 18 Dec 2026 09:05:00 +0000",
      messageId: "<in-2@example.com>",
      textBody: "Digest 2",
    });
    await srv.start();

    const engine = new ImapEngine(repo, secrets, {
      rejectUnauthorized: false,
      allowInsecureLocalTest: true,
    });
    const deps = { repo, imap: engine, decisions: new DecisionsRunner(repo, secrets) };

    try {
      const acct = repo.createAccount({
        id: "acct-p0p1",
        label: "P0P1Gmail",
        provider_kind: "gmail",
        username: "u@gmail.com",
        imap_host: "127.0.0.1",
        imap_port: srv.port,
        use_tls: false,
        auth_type: "app_password",
        secret_ref: accountSecretKey("acct-p0p1"),
        trash_folder: "[Gmail]/Trash",
        sent_folder: "[Gmail]/Sent Mail",
        archive_folder: "[Gmail]/All Mail",
      });
      await secrets.set(acct.secret_ref, "pw");
      await engine.syncHeadersBatch(acct.id, "[Gmail]/Sent Mail");
      await engine.syncHeadersBatch(acct.id, "Offers");
      await engine.syncHeadersBatch(acct.id, "[Gmail]/All Mail");
      await engine.syncHeadersBatch(acct.id, "INBOX");

      // P0-A1: Rename Offers -> OldOffers, then recreate Offers with a sensitive message reusing UID 1!
      const ren = (await invokeMcpTool(deps, "stage_label_rename", {
        account_id: acct.id,
        source_label: "Offers",
        target_label: "OldOffers",
      })) as { batch_id: string };
      await engine.executeActionBatch(ren.batch_id);
      // Old cached messages for Offers must be completely purged!
      expect(repo.getMessage(acct.id, "Offers", 1)).toBeNull();

      // Recreate Offers with an unrelated sensitive email (Verification code) at UID 1
      srv.ensureMailbox("Offers");
      srv.addEmail("Offers", {
        flags: [],
        gmLabels: ["Offers"],
        gmMsgid: "gm-payroll-1",
        from: "payroll@company.com",
        to: ["u@gmail.com"],
        subject: "Payroll Verification code 992104",
        date: "Thu, 18 Dec 2026 10:00:00 +0000",
        messageId: "<payroll-1@company.com>",
        textBody: "Your verification code is 992104",
      });
      await engine.syncHeadersBatch(acct.id, "Offers");
      const freshOffer = repo.getMessage(acct.id, "Offers", 1);
      expect(freshOffer?.subject).toBe("Payroll Verification code 992104");
      expect(freshOffer?.sender_address).toBe("payroll@company.com");
      // Critical protection rule MUST now block trashing it!
      const badStage = repo.stageActionBatch({
        account_id: acct.id,
        title: "Try trash recreated Offers",
        action_type: "trash",
        summary_reason: "Test protection",
        folder: "Offers",
        items: [{ uid: 1, confidence: 0.99, reason: "Promo" }],
        require_sent_sync: true,
      });
      expect(badStage.staged_count).toBe(0);
      expect(badStage.skipped_protected_count).toBe(1);

      // P0-A3 (Half A): Failed rename_label Undo (because Offers already exists!) MUST keep status='executed', NOT 'undone'!
      const failedRenameUndo = await engine.undoActionBatch(ren.batch_id);
      expect(failedRenameUndo.restored_count).toBe(0);
      expect(failedRenameUndo.failed_count).toBe(1);
      expect(failedRenameUndo.remaining_executed_count).toBe(1);
      expect(repo.getActionBatchDetail(ren.batch_id)?.status).toBe("executed");

      // P0-A2 + Follow-up Fix B: Gmail archive and label_and_archive strictly refuse non-INBOX folders
      // (All Mail or custom label folders) so archiving never strips custom labels or misreports All Mail!
      const amCountBefore = srv.mailboxes.get("[Gmail]/All Mail")!.messages.length;
      expect(() =>
        repo.stageActionBatch({
          account_id: acct.id,
          title: "Label+Archive already-in-All-Mail",
          action_type: "label_and_archive",
          target_label: "SavedNotes",
          summary_reason: "Label archived msg",
          folder: "[Gmail]/All Mail",
          items: [{ uid: 1, confidence: 0.95, reason: "Label note" }],
        })
      ).toThrow(/only applies to INBOX/i);
      expect(() =>
        repo.stageActionBatch({
          account_id: acct.id,
          title: "Archive custom label Offers",
          action_type: "archive",
          summary_reason: "Should reject non-INBOX archive",
          folder: "Offers",
          items: [{ uid: 1, confidence: 0.95, reason: "Offer" }],
        })
      ).toThrow(/only applies to INBOX/i);
      expect(srv.mailboxes.get("[Gmail]/All Mail")!.messages.length).toBe(amCountBefore);

      // P0-A2 (Scenario B): Failed UID SEARCH verification inside safeArchive MUST mark uncertain, NOT executed!
      const archBatch = repo.stageActionBatch({
        account_id: acct.id,
        title: "Archive with failed verify SEARCH",
        action_type: "archive",
        summary_reason: "Test failed verify",
        folder: "INBOX",
        items: [{ uid: 1, confidence: 0.95, reason: "Archive" }],
      });
      // Next UID SEARCH inside safeArchive fails -> must not report executed!
      srv.rejectNextSearchCount = 1;
      const archExec = await engine.executeActionBatch(archBatch.batch!.id);
      expect(archExec.executed_count).toBe(0);
      expect(archExec.uncertain_count).toBe(1);
      // Reconcile via Undo so UID 1 is clean again
      await engine.undoActionBatch(archBatch.batch!.id);

      // P0-A3 (Half B): Trash UID 2, then permanently remove it from Trash -> Undo MUST fail (NOT claim restored)!
      const trashB = repo.stageActionBatch({
        account_id: acct.id,
        title: "Trash then empty Trash",
        action_type: "trash",
        summary_reason: "Test missing undo target",
        folder: "INBOX",
        items: [{ uid: 2, confidence: 0.95, reason: "Digest" }],
        require_sent_sync: true,
      });
      const trashExec = await engine.executeActionBatch(trashB.batch!.id);
      expect(trashExec.executed_count).toBe(1);
      // Simulate user emptying Trash in another client
      srv.mailboxes.get("[Gmail]/Trash")!.messages = [];
      const missingUndo = await engine.undoActionBatch(trashB.batch!.id);
      expect(missingUndo.restored_count).toBe(0);
      expect(missingUndo.failed_count).toBe(1);
      expect(repo.getActionBatchDetail(trashB.batch!.id)?.status).toBe("executed");

      // P1-B1: Approval bound to batch revision (rule add + remove changes revision -> stale revision rejected with ConflictError!)
      srv.addEmail("INBOX", {
        flags: [],
        gmLabels: ["\\Inbox"],
        gmMsgid: "gm-rev-3",
        from: "rev@example.com",
        to: ["u@gmail.com"],
        subject: "Rev Test 1",
        date: "Thu, 18 Dec 2026 11:00:00 +0000",
        messageId: "<rev-1@example.com>",
        textBody: "Body",
      });
      srv.addEmail("INBOX", {
        flags: [],
        gmLabels: ["\\Inbox"],
        gmMsgid: "gm-rev-4",
        from: "rev2@example.com",
        to: ["u@gmail.com"],
        subject: "Rev Test 2",
        date: "Thu, 18 Dec 2026 11:05:00 +0000",
        messageId: "<rev-2@example.com>",
        textBody: "Body",
      });
      await engine.syncHeadersBatch(acct.id, "INBOX");
      const revStage = repo.stageActionBatch({
        account_id: acct.id,
        title: "Revision binding test",
        action_type: "trash",
        summary_reason: "Test revision",
        folder: "INBOX",
        items: [
          { uid: 3, confidence: 0.95, reason: "Test" },
          { uid: 4, confidence: 0.95, reason: "Test" },
        ],
        require_sent_sync: true,
      });
      const rule = repo.addSenderRule({
        account_id: acct.id,
        pattern: "rev2@example.com",
        rule_type: "whitelist",
        note: "temp",
        created_by: "agent",
      });
      const reviewedWhileExcluded = repo.getActionBatchDetail(revStage.batch!.id)!;
      expect(reviewedWhileExcluded.active_count).toBe(1);
      // Agent removes its whitelist rule -> auto-restores UID 4 -> revision MUST change!
      repo.removeSenderRule(rule.id, { actor: "agent" });
      const afterRestore = repo.getActionBatchDetail(revStage.batch!.id)!;
      expect(afterRestore.active_count).toBe(2);
      expect(afterRestore.approval_revision).not.toBe(
        reviewedWhileExcluded.approval_revision
      );
      await expect(
        engine.executeActionBatch(revStage.batch!.id, {
          expectedRevision: reviewedWhileExcluded.approval_revision,
        })
      ).rejects.toThrow(/changed since you reviewed/i);
      expect(repo.getActionBatchDetail(revStage.batch!.id)?.status).toBe("pending");
      repo.markBatchDismissed(revStage.batch!.id);

      // P1-B2: Honest confidence — unscored query defaults to Unscored (confidence: null), and Archive high_certainty is NOT matched or reused for Trash!
      repo.updateMessageScore({
        account_id: acct.id,
        folder: "INBOX",
        uid: 3,
        score: 0.99,
        tier: "tier1_decisions",
        bucket: "high_certainty",
        action_type: "archive",
        reason: "High certainty archive",
      });
      // Querying high_certainty for TRASH must NOT select an ARCHIVE-scored message!
      const wrongActionQuery = (await invokeMcpTool(deps, "stage_action_batch", {
        account_id: acct.id,
        title: "Trash high certainty",
        action_type: "trash",
        summary_reason: "Should skip archive-only score",
        folder: "INBOX",
        query: { decision_bucket: "high_certainty", limit: 10 },
      })) as { batch_id: string | null; staged_count: number };
      expect(wrongActionQuery.batch_id).toBeNull();
      expect(wrongActionQuery.staged_count).toBe(0);

      // Staging UID 3 (scored 0.99 for archive) and UID 4 (never scored) for Trash without default_confidence -> both Unscored (confidence: null) + conflict warning on UID 3!
      const honestStage = (await invokeMcpTool(deps, "stage_action_batch", {
        account_id: acct.id,
        title: "Unscored & mismatched trash",
        action_type: "trash",
        summary_reason: "Check honest confidence",
        folder: "INBOX",
        uids: [3, 4],
      })) as { batch_id: string; staged_count: number };
      expect(honestStage.staged_count).toBe(2);
      const honestDetail = repo.getActionBatchDetail(honestStage.batch_id)!;
      expect(honestDetail.unscored_count).toBe(2);
      const it3 = honestDetail.items.find((i) => i.uid === 3)!;
      const it4 = honestDetail.items.find((i) => i.uid === 4)!;
      expect(it3.confidence).toBeNull();
      expect(it3.tier).toBe("unscored");
      expect(it3.reason).toContain("Prior AI score was for archive, not trash");
      expect(it4.confidence).toBeNull();
      expect(it4.tier).toBe("unscored");
    } finally {
      await engine.closeAll();
      await srv.stop();
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Re-review hardening: Undo post-SEARCH vanish & COPYUID check, Gmail archive missing-COPYUID/absent-UID uncertain, rename-Undo disconnect recovery, stale-batch active_count & UIDVALIDITY-scoped dismiss, and UI approval/preview guards", async () => {
    const tmpDir = makeTempDir("email-triage-rereview-");
    const db = openDatabase(join(tmpDir, "staging.db"));
    const repo = new TriageRepository(db);
    const secrets = new MemorySecretStore();
    const srv = new MockImapServer("tester@gmail.com", "pass", {
      capabilities: ["IMAP4rev1", "UIDPLUS", "MOVE", "SPECIAL-USE", "X-GM-EXT-1"],
      createDefaultGmailFolders: true,
    });
    srv.ensureMailbox("LegacyOffers");
    srv.addEmail("INBOX", {
      flags: [],
      gmLabels: ["\\Inbox"],
      from: "m1@example.com",
      to: ["tester@gmail.com"],
      subject: "Undo race msg",
      date: new Date("2025-11-01T10:00:00Z").toUTCString(),
      messageId: "<rr-undo-1@example.com>",
      gmMsgid: "9001",
      gmThrid: "t9001",
      textBody: "Undo race",
    });
    srv.addEmail("INBOX", {
      flags: [],
      gmLabels: ["\\Inbox"],
      from: "m2@example.com",
      to: ["tester@gmail.com"],
      subject: "Archive missing COPYUID",
      date: new Date("2025-11-02T10:00:00Z").toUTCString(),
      messageId: "<rr-arch-1@example.com>",
      gmMsgid: "9002",
      gmThrid: "t9002",
      textBody: "Archive test",
    });
    srv.addEmail("INBOX", {
      flags: [],
      gmLabels: ["\\Inbox"],
      from: "m3@example.com",
      to: ["tester@gmail.com"],
      subject: "Archive vanished UID",
      date: new Date("2025-11-03T10:00:00Z").toUTCString(),
      messageId: "<rr-arch-2@example.com>",
      gmMsgid: "9003",
      gmThrid: "t9003",
      textBody: "Vanished test",
    });
    srv.addEmail("LegacyOffers", {
      flags: [],
      gmLabels: ["LegacyOffers"],
      from: "promo@example.com",
      to: ["tester@gmail.com"],
      subject: "Old deal",
      date: new Date("2025-11-04T10:00:00Z").toUTCString(),
      messageId: "<rr-old-1@example.com>",
      gmMsgid: "9004",
      gmThrid: "t9004",
      textBody: "Old deal",
    });
    await srv.start();

    const engine = new ImapEngine(repo, secrets, { allowInsecureLocalTest: true });
    try {
      const acct = repo.createAccount({
        label: "ReReview Gmail",
        username: "tester@gmail.com",
        imap_host: "127.0.0.1",
        imap_port: srv.port,
        use_tls: false,
        secret_ref: "acct-rereview",
      });
      await secrets.set(accountSecretKey(acct.id), "pass");
      const disc = await engine.verifyAndDiscover(acct);
      repo.updateAccountDiscovery(acct.id, {
        provider_kind: disc.provider_kind,
        trash_folder: disc.trash_folder,
        sent_folder: disc.sent_folder,
        archive_folder: disc.archive_folder,
      });
      await engine.syncHeadersBatch(acct.id, "[Gmail]/Sent Mail", { batch_size: 50 });
      await engine.syncHeadersBatch(acct.id, "INBOX", { batch_size: 50 });
      await engine.syncHeadersBatch(acct.id, "LegacyOffers", { batch_size: 50 });

      // 1. Undo post-SEARCH vanish race: Trash message is deleted right after presence SEARCH,
      //    so UID MOVE returns OK with no COPYUID. Undo MUST fail (never claim restored/undone)!
      const trashStage = repo.stageActionBatch({
        account_id: acct.id,
        title: "Trash for undo race",
        action_type: "trash",
        summary_reason: "Test",
        folder: "INBOX",
        items: [{ uid: 1, confidence: 0.95, reason: "Test" }],
        require_sent_sync: true,
      });
      const trExec = await engine.executeActionBatch(trashStage.batch!.id);
      expect(trExec.executed_count).toBe(1);
      srv.clearTrashAfterNextSearch = true;
      const trUndo = await engine.undoActionBatch(trashStage.batch!.id);
      expect(trUndo.restored_count).toBe(0);
      expect(trUndo.failed_count).toBe(1);
      expect(repo.getActionBatchDetail(trashStage.batch!.id)?.status).toBe("executed");

      // 2. Gmail archive with missing COPYUID MUST NOT report executed -> must record uncertain!
      const archStage = repo.stageActionBatch({
        account_id: acct.id,
        title: "Archive missing COPYUID",
        action_type: "archive",
        summary_reason: "Test",
        folder: "INBOX",
        items: [{ uid: 2, confidence: 0.95, reason: "Test" }],
      });
      srv.omitNextCopyUidCount = 1;
      const archRes = await engine.executeActionBatch(archStage.batch!.id);
      expect(archRes.executed_count).toBe(0);
      expect(archRes.uncertain_count).toBe(1);

      // 3. Gmail archive on an absent source UID MUST NOT report executed!
      const inboxBox = srv.mailboxes.get("INBOX")!;
      inboxBox.messages = inboxBox.messages.filter((m) => m.uid !== 3);
      const absentArchStage = repo.stageActionBatch({
        account_id: acct.id,
        title: "Archive absent UID",
        action_type: "archive",
        summary_reason: "Test",
        folder: "INBOX",
        items: [{ uid: 3, confidence: 0.95, reason: "Test" }],
      });
      const absentArchRes = await engine.executeActionBatch(absentArchStage.batch!.id);
      expect(absentArchRes.executed_count).toBe(0);
      expect(absentArchRes.uncertain_count).toBe(1);

      // 4. Stale pending batch after folder rename reports active_count=0 & uidvalidity_verified=false,
      //    and dismissing the old batch does NOT reset the replacement UID's staged status!
      const oldOfferBatch = repo.stageActionBatch({
        account_id: acct.id,
        title: "Old LegacyOffers batch",
        action_type: "label",
        target_label: "OldOffersTag",
        summary_reason: "Old",
        folder: "LegacyOffers",
        items: [{ uid: 1, confidence: 0.95, reason: "Old" }],
      });
      const renameBatch = repo.stageLabelRename({
        account_id: acct.id,
        source_label: "LegacyOffers",
        target_label: "ArchivedLegacyOffers",
      });
      await engine.executeActionBatch(renameBatch.id);

      const staleDetail = repo.getActionBatchDetail(oldOfferBatch.batch!.id)!;
      const staleSummary = repo
        .listActionBatchSummaries(acct.id, "pending")
        .find((b) => b.id === oldOfferBatch.batch!.id)!;
      expect(staleDetail.active_count).toBe(0);
      expect(staleDetail.uidvalidity_verified).toBe(false);
      expect(staleSummary.active_count).toBe(0);
      expect(staleSummary.uidvalidity_verified).toBe(false);

      // Recreate LegacyOffers with new UIDVALIDITY and stage replacement UID 1
      srv.mailboxes.set("LegacyOffers", {
        name: "LegacyOffers",
        uidValidity: 9999,
        nextUid: 1,
        messages: [],
      });
      srv.addEmail("LegacyOffers", {
        flags: [],
        gmLabels: ["LegacyOffers"],
        from: "boss@company.com",
        to: ["tester@gmail.com"],
        subject: "New Q4 plan",
        date: new Date("2025-11-05T10:00:00Z").toUTCString(),
        messageId: "<rr-new-1@company.com>",
        gmMsgid: "9005",
        gmThrid: "t9005",
        textBody: "New plan",
      });
      await engine.syncHeadersBatch(acct.id, "LegacyOffers", { batch_size: 50 });
      const newOfferBatch = repo.stageActionBatch({
        account_id: acct.id,
        title: "New LegacyOffers batch",
        action_type: "label",
        target_label: "Work",
        summary_reason: "New",
        folder: "LegacyOffers",
        items: [{ uid: 1, confidence: 0.9, reason: "New" }],
      });
      expect(newOfferBatch.staged_count).toBe(1);
      // Dismissing the OLD batch must NOT clear triage_status='staged' on the NEW UIDVALIDITY=9999 message!
      expect(repo.markBatchDismissed(oldOfferBatch.batch!.id)).toBe(true);
      expect(repo.getMessage(acct.id, "LegacyOffers", 1)?.triage_status).toBe("staged");

      // 5. Follow-up Fix A: External archive from phone before Gmail `label` execution MUST skip the absent UID
      //    instead of assuming `had_target_label_before = false` and letting Undo strip a pre-existing label!
      srv.ensureMailbox("Offers");
      srv.addEmail("INBOX", {
        flags: [],
        gmLabels: ["\\Inbox", "Offers"],
        from: "shop@example.com",
        to: ["tester@gmail.com"],
        subject: "Pre-labeled offer",
        date: new Date("2025-11-06T10:00:00Z").toUTCString(),
        messageId: "<rr-prelabel-1@example.com>",
        gmMsgid: "9006",
        gmThrid: "t9006",
        textBody: "Already labeled Offers",
      });
      srv.addEmail("[Gmail]/All Mail", {
        flags: [],
        gmLabels: ["Offers"],
        from: "shop@example.com",
        to: ["tester@gmail.com"],
        subject: "Pre-labeled offer",
        date: new Date("2025-11-06T10:00:00Z").toUTCString(),
        messageId: "<rr-prelabel-1@example.com>",
        gmMsgid: "9006",
        gmThrid: "t9006",
        textBody: "Already labeled Offers",
      });
      await engine.syncHeadersBatch(acct.id, "INBOX", { batch_size: 50 });
      const preLabelStage = repo.stageActionBatch({
        account_id: acct.id,
        title: "Apply Offers label",
        action_type: "label",
        target_label: "Offers",
        summary_reason: "Test pre-existing label preservation",
        folder: "INBOX",
        items: [{ uid: 4, confidence: 0.95, reason: "Offer" }],
      });
      // User archives UID 4 from their phone before approving -> absent from INBOX, still in All Mail with "Offers"
      inboxBox.messages = inboxBox.messages.filter((m) => m.uid !== 4);
      const preLabelExec = await engine.executeActionBatch(preLabelStage.batch!.id);
      expect(preLabelExec.executed_count).toBe(0);
      expect(preLabelExec.skipped_count).toBe(1);
      await engine.undoActionBatch(preLabelStage.batch!.id);
      const allMailPreLabel = srv.mailboxes
        .get("[Gmail]/All Mail")!
        .messages.find((m) => m.gmMsgid === "9006")!;
      expect(allMailPreLabel.gmLabels).toContain("Offers");

      // 5b. Reviewer repro (Medium): Gmail `label_and_archive` partial failure MUST preserve pre-mutation
      //     `skipped` status on an already-archived UID so Undo NEVER strips its pre-existing label or restores it to INBOX!
      srv.addEmail("INBOX", {
        flags: [],
        gmLabels: ["\\Inbox", "Offers"],
        from: "shop@example.com",
        to: ["tester@gmail.com"],
        subject: "Already archived offer",
        date: new Date("2025-11-06T11:00:00Z").toUTCString(),
        messageId: "<rr-partial-skip-1@example.com>",
        gmMsgid: "9007",
        gmThrid: "t9007",
        textBody: "Already labeled Offers",
      });
      srv.addEmail("[Gmail]/All Mail", {
        flags: [],
        gmLabels: ["Offers"],
        from: "shop@example.com",
        to: ["tester@gmail.com"],
        subject: "Already archived offer",
        date: new Date("2025-11-06T11:00:00Z").toUTCString(),
        messageId: "<rr-partial-skip-1@example.com>",
        gmMsgid: "9007",
        gmThrid: "t9007",
        textBody: "Already labeled Offers",
      });
      srv.addEmail("INBOX", {
        flags: [],
        gmLabels: ["\\Inbox"],
        from: "shop@example.com",
        to: ["tester@gmail.com"],
        subject: "Second offer whose archive fails",
        date: new Date("2025-11-06T12:00:00Z").toUTCString(),
        messageId: "<rr-partial-skip-2@example.com>",
        gmMsgid: "9008",
        gmThrid: "t9008",
        textBody: "Will fail archive",
      });
      await engine.syncHeadersBatch(acct.id, "INBOX", { batch_size: 50 });
      const inboxMsgsForPartial = srv.mailboxes.get("INBOX")!.messages;
      const uidSkip = inboxMsgsForPartial.find((m) => m.gmMsgid === "9007")!.uid;
      const uidFail = inboxMsgsForPartial.find((m) => m.gmMsgid === "9008")!.uid;
      const partialBatch = repo.stageActionBatch({
        account_id: acct.id,
        title: "Partial failure label+archive",
        action_type: "label_and_archive",
        target_label: "Offers",
        summary_reason: "Test skipped preservation on exception",
        folder: "INBOX",
        items: [
          { uid: uidSkip, confidence: 0.95, reason: "Offer 1" },
          { uid: uidFail, confidence: 0.95, reason: "Offer 2" },
        ],
      });
      // Externally archive uidSkip before approval, and force archive (COPY/MOVE to All Mail) to fail on uidFail!
      inboxBox.messages = inboxBox.messages.filter((m) => m.uid !== uidSkip);
      srv.rejectCommands.add("COPY");
      srv.rejectCommands.add("MOVE");
      const partialExec = await engine.executeActionBatch(partialBatch.batch!.id);
      srv.rejectCommands.delete("COPY");
      srv.rejectCommands.delete("MOVE");
      expect(partialExec.skipped_count).toBe(1);
      const partialDetail = repo.getActionBatchDetail(partialBatch.batch!.id)!;
      expect(
        partialDetail.items.find((it) => it.uid === uidSkip)?.execution_state
      ).toBe("skipped");
      expect(
        partialDetail.items.find((it) => it.uid === uidFail)?.execution_state
      ).toBe("failed");

      await engine.undoActionBatch(partialBatch.batch!.id);
      const allMailSkipped = srv.mailboxes
        .get("[Gmail]/All Mail")!
        .messages.find((m) => m.gmMsgid === "9007")!;
      expect(allMailSkipped.gmLabels).toContain("Offers");
      expect(
        srv.mailboxes
          .get("INBOX")!
          .messages.some((m) => m.gmMsgid === "9007")
      ).toBe(false);

      // 6. Failed rename_label Undo due to connection failure MUST release back to 'executed' (never stuck in 'undoing')!
      await engine.closeAll();
      await srv.stop();
      const disconnectedUndo = await engine.undoActionBatch(renameBatch.id);
      expect(disconnectedUndo.restored_count).toBe(0);
      expect(disconnectedUndo.failed_count).toBe(1);
      expect(disconnectedUndo.remaining_executed_count).toBe(1);
      expect(repo.getActionBatchDetail(renameBatch.id)?.status).toBe("executed");

      // 6. UI approval-revision & preview-race structural guards in src/ui/app.ts
      const uiSource = readFileSync(
        join(import.meta.dir, "..", "src", "ui", "app.ts"),
        "utf8"
      );
      expect(uiSource).toContain('data-execute-revision=');
      expect(uiSource).toContain("isCachedDetailFresh");
      expect(uiSource).toContain("fetchLivePreviewForItem");
      expect(uiSource).toContain("getMatchingCurrentSelection");
    } finally {
      await engine.closeAll();
      await srv.stop();
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
