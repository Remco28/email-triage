import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DecisionsRunner, type FetchLike } from "../src/decisions/client.ts";
import { TriageRepository } from "../src/db/repository.ts";
import { openDatabase } from "../src/db/schema.ts";
import { ImapEngine } from "../src/imap/engine.ts";
import { invokeMcpTool } from "../src/mcp/tools.ts";
import {
  accountSecretKey,
  GEMINI_API_KEY_SECRET,
  MemorySecretStore,
} from "../src/platform/secrets.ts";
import { startDaemon } from "../src/server/daemon.ts";
import { MockImapServer } from "./mock-imap-server.ts";

describe("Milestones 3 & 4: Decisions API Triage, Thread Protection & Live MCP Stdio Bridge", () => {
  let mockImap: MockImapServer;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "email-triage-m34-"));
    mockImap = new MockImapServer("frank@gmail.com", "frank-app-pass");

    // 1-4: Pure marketing promos
    for (let i = 1; i <= 4; i++) {
      mockImap.addEmail("INBOX", {
        gmThrid: `promo-${i}`,
        flags: [],
        from: "promo@rei.com",
        to: ["frank@gmail.com"],
        subject: `REI Holiday Sale #${i}: 30% Off Fleece`,
        date: "Thu, 11 Dec 2026 09:00:00 +0000",
        messageId: `<rei-promo-${i}@rei.com>`,
        listUnsubscribe: "<mailto:unsub@rei.com>",
        textBody: "Shop winter jackets and save 30% this weekend only!",
      });
    }

    // 5: Transactional receipt (must NEVER be trashed)
    mockImap.addEmail("INBOX", {
      gmThrid: "receipt-5",
      flags: [],
      from: "orders@rei.com",
      to: ["frank@gmail.com"],
      subject: "REI Order Confirmation #REI-77412",
      date: "Thu, 11 Dec 2026 10:00:00 +0000",
      messageId: "<rei-receipt-5@rei.com>",
      textBody: "Thank you for your purchase. Order #REI-77412 total $142.50.",
    });

    // 6: Ambiguous promo mentioning points (Tier 2 escalation target)
    mockImap.addEmail("INBOX", {
      gmThrid: "ambig-6",
      flags: [],
      from: "promo@rei.com",
      to: ["frank@gmail.com"],
      subject: "Member Co-op Reward Reminder",
      date: "Thu, 11 Dec 2026 11:00:00 +0000",
      messageId: "<rei-ambig-6@rei.com>",
      listUnsubscribe: "<mailto:unsub@rei.com>",
      textBody: "Learn how to earn more rewards on gear this holiday season.",
    });

    // 7 + Sent 1: Multi-message thread where an automated follow-up sits ABOVE an earlier user reply!
    mockImap.addEmail("[Gmail]/Sent Mail", {
      gmThrid: "replied-thread-7",
      flags: ["\\Seen"],
      from: "frank@gmail.com",
      to: ["support@rei.com"],
      subject: "Re: Tent pole warranty question",
      date: "Wed, 10 Dec 2026 15:00:00 +0000",
      messageId: "<frank-reply-7@gmail.com>",
      textBody: "Hi, yes I attached a photo of the bent tent pole.",
    });
    mockImap.addEmail("INBOX", {
      gmThrid: "replied-thread-7",
      flags: [],
      from: "noreply@rei.com",
      to: ["frank@gmail.com"],
      subject: "Automated Reminder: Tell us how REI Support did!",
      date: "Thu, 11 Dec 2026 12:00:00 +0000",
      messageId: "<rei-survey-7@rei.com>",
      inReplyTo: "<frank-reply-7@gmail.com>",
      references: ["<frank-reply-7@gmail.com>"],
      listUnsubscribe: "<mailto:unsub@rei.com>",
      textBody: "Take our 1-minute customer satisfaction survey.",
    });

    await mockImap.start();
  });

  afterAll(async () => {
    await mockImap.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const mockDecisionsFetch: FetchLike = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      model?: string;
      input?: Array<{ type?: string; text?: string }>;
      questions?: Record<string, { type?: string; instructions?: string }>;
    };
    // Verify official live /v1beta/decisions wire schema!
    expect(body.model).toBe("gemini-decision-2");
    expect(Array.isArray(body.input)).toBe(true);
    expect(body.input?.[0]?.type).toBe("text");
    expect(body.questions && !Array.isArray(body.questions)).toBe(true);
    expect(body.questions?.["is_pure_promo"]?.type).toBe("noul");

    const text = body.input?.[0]?.text ?? "";
    const isAmbig = text.includes("Member Co-op Reward Reminder");
    return new Response(
      JSON.stringify({
        answers: {
          is_pure_promo: {
            noul: isAmbig ? 0.78 : 0.98,
            confidence: isAmbig ? 0.78 : 0.98,
          },
        },
        usage: { total_input_tokens: 220 },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  test("full pipeline protects receipts and replied threads while routing borderline items to Tier 2", async () => {
    const db = openDatabase(join(tmpDir, "pipeline.db"));
    const repo = new TriageRepository(db);
    const secrets = new MemorySecretStore();
    await secrets.set(GEMINI_API_KEY_SECRET, "AIza-test-key");

    const acct = repo.createAccount({
      id: "acct-frank",
      label: "Frank Gmail",
      imap_host: "127.0.0.1",
      imap_port: mockImap.port,
      use_tls: false,
      username: "frank@gmail.com",
      secret_ref: accountSecretKey("acct-frank"),
    });
    await secrets.set(acct.secret_ref, "frank-app-pass");

    const imap = new ImapEngine(repo, secrets, {
      rejectUnauthorized: false,
      allowInsecureLocalTest: true,
    });
    const decisions = new DecisionsRunner(repo, secrets, mockDecisionsFetch);
    const deps = { repo, imap, decisions };

    try {
      await imap.verifyAndDiscover(acct);

      // Sync both INBOX and Sent so full-chain thread history is reconstructed
      await invokeMcpTool(deps, "sync_headers_batch", {
        account_id: acct.id,
        folder: "INBOX",
      });
      await invokeMcpTool(deps, "sync_headers_batch", {
        account_id: acct.id,
        folder: "[Gmail]/Sent Mail",
      });

      const evalReport = (await invokeMcpTool(deps, "evaluate_with_decisions", {
        account_id: acct.id,
        folder: "INBOX",
        uids: [1, 2, 3, 4, 5, 6, 7],
        include_body: true,
        rubric: {
          name: "rei-promo-triage",
          goal: "Identify pure promotional marketing blasts with zero receipts or personal replies.",
          questions: [
            {
              id: "is_pure_promo",
              type: "noul",
              instructions: "Is this 100% promotional marketing?",
              act_on: ["yes"],
            },
          ],
        },
      })) as {
        high_certainty_uids: number[];
        escalate_tier2_uids: number[];
        protected_uids: number[];
      };

      // Promos 1-4 -> high certainty
      expect(evalReport.high_certainty_uids.sort()).toEqual([1, 2, 3, 4]);
      // Ambiguous 6 -> Tier 2 escalation
      expect(evalReport.escalate_tier2_uids).toEqual([6]);
      // Receipt 5 & Replied-Thread Automated Survey 7 -> Protected!
      expect(evalReport.protected_uids.sort()).toEqual([5, 7]);

      // Even if a buggy agent tries to stage UID 7 for Trash, stage_action_batch blocks it!
      const stageRes = (await invokeMcpTool(deps, "stage_action_batch", {
        account_id: acct.id,
        title: "REI Promotional Blasts",
        action_type: "trash",
        summary_reason: "100% marketing promos",
        items: [
          { uid: 1, confidence: 0.98, reason: "Holiday sale promo" },
          { uid: 2, confidence: 0.98, reason: "Holiday sale promo" },
          { uid: 7, confidence: 0.98, reason: "Should be blocked by reply guard" },
        ],
      })) as { staged_count: number; skipped_replied_trash_count: number };

      expect(stageRes.staged_count).toBe(2);
      expect(stageRes.skipped_replied_trash_count).toBe(1);

      // Direct delete tool must not exist on MCP surface
      await expect(
        invokeMcpTool(deps, "delete_messages", { account_id: acct.id, uids: [1] })
      ).rejects.toThrow(/forbidden/i);

      // Graceful fallback when no Google Decisions API key is configured
      await secrets.delete(GEMINI_API_KEY_SECRET);
      const fallback = (await invokeMcpTool(deps, "evaluate_with_decisions", {
        account_id: acct.id,
        folder: "INBOX",
        uids: [1, 5, 7],
        include_body: false,
        rubric: {
          name: "fallback-check",
          goal: "Test fallback without API key",
          questions: [
            { id: "q1", type: "noul", instructions: "Is promo?" },
          ],
        },
      })) as {
        api_key_configured: boolean;
        escalate_tier2_uids: number[];
        protected_uids: number[];
      };
      expect(fallback.api_key_configured).toBe(false);
      expect(fallback.escalate_tier2_uids).toEqual([1]);
      expect(fallback.protected_uids.sort()).toEqual([5, 7]);
    } finally {
      await imap.closeAll();
      db.close();
    }
  });

  test("real MCP stdio client connects to stdio-bridge and drives the running daemon", async () => {
    const daemonDir = mkdtempSync(join(tmpdir(), "email-triage-mcp-daemon-"));
    const secrets = new MemorySecretStore();
    await secrets.set(GEMINI_API_KEY_SECRET, "AIza-test-mcp-key");
    const daemon = await startDaemon({
      port: 0,
      dataDir: daemonDir,
      secrets,
      decisionsFetch: mockDecisionsFetch,
      rejectUnauthorizedTls: false,
      allowInsecureLocalImapTest: true,
    });

    const acct = daemon.repo.createAccount({
      id: "acct-mcp",
      label: "Frank MCP",
      imap_host: "127.0.0.1",
      imap_port: mockImap.port,
      use_tls: false,
      username: "frank@gmail.com",
      secret_ref: accountSecretKey("acct-mcp"),
    });
    await secrets.set(acct.secret_ref, "frank-app-pass");
    await daemon.imap.verifyAndDiscover(acct);

    const transport = new StdioClientTransport({
      command: "bun",
      args: [
        "run",
        "src/mcp/stdio-bridge.ts",
        "--connect",
        daemon.url,
        "--token-file",
        daemon.paths.tokenPath,
        "--client",
        "TestAgent",
      ],
    });
    const client = new Client({ name: "test-mcp-client", version: "1.0.0" });

    try {
      await client.connect(transport);
      const serverInstructions = client.getInstructions() ?? "";
      expect(serverInstructions).toContain("imap_count_messages");
      expect(serverInstructions).toContain("stage_action_batch");
      expect(serverInstructions).toContain("Review UI");
      const toolsRes = await client.listTools();
      const names = toolsRes.tools.map((t) => t.name);
      expect(names).toContain("imap_count_messages");
      expect(names).toContain("sync_headers_batch");
      expect(names).toContain("evaluate_with_decisions");
      expect(names).toContain("stage_action_batch");
      // Confirm no direct deletion tool is advertised
      expect(names.some((n) => n.includes("delete") || n.includes("expunge"))).toBe(
        false
      );

      const countCall = await client.callTool({
        name: "imap_count_messages",
        arguments: { account_id: acct.id, folder: "INBOX" },
      });
      const countText = (
        countCall.content as Array<{ type: string; text: string }>
      )[0]!.text;
      expect(JSON.parse(countText).count).toBe(7);

      const syncInboxCall = await client.callTool({
        name: "sync_headers_batch",
        arguments: { account_id: acct.id, folder: "INBOX", batch_size: 50 },
      });
      const syncInboxPayload = JSON.parse(
        (syncInboxCall.content as Array<{ type: string; text: string }>)[0]!.text
      );
      expect(syncInboxPayload.synced_uids).toEqual([1, 2, 3, 4, 5, 6, 7]);
      await client.callTool({
        name: "sync_headers_batch",
        arguments: {
          account_id: acct.id,
          folder: "[Gmail]/Sent Mail",
          batch_size: 50,
        },
      });

      // Verify evaluate_with_decisions defaults to details="non_high_certainty" (omitting high_certainty rows
      // while attaching sender_address/subject to escalated/protected items) and supports details="all"
      const evalCompactCall = await client.callTool({
        name: "evaluate_with_decisions",
        arguments: {
          account_id: acct.id,
          folder: "INBOX",
          uids: syncInboxPayload.synced_uids,
          include_body: false,
          rubric: {
            name: "Promo sweep",
            goal: "Identify pure promotional blasts",
            intended_action: "trash",
            high_certainty_threshold: 0.9,
            questions: [
              {
                id: "is_pure_promo",
                type: "noul",
                instructions: "Is this a pure promotional blast?",
                act_on: ["yes"],
              },
            ],
          },
        },
      });
      const evalCompact = JSON.parse(
        (evalCompactCall.content as Array<{ type: string; text: string }>)[0]!.text
      );
      expect(evalCompact.details_mode).toBe("non_high_certainty");
      expect(evalCompact.high_certainty_uids.length).toBeGreaterThan(0);
      expect(evalCompact.omitted_high_certainty_results_count).toBe(
        evalCompact.high_certainty_uids.length
      );
      expect(
        evalCompact.results.every(
          (r: { bucket: string }) => r.bucket !== "high_certainty"
        )
      ).toBe(true);
      expect(evalCompact.results.length).toBeGreaterThan(0);
      expect(typeof evalCompact.results[0].sender_address).toBe("string");
      expect(typeof evalCompact.results[0].subject).toBe("string");

      const evalAllCall = await client.callTool({
        name: "evaluate_with_decisions",
        arguments: {
          account_id: acct.id,
          folder: "INBOX",
          uids: [1, 4],
          include_body: false,
          details: "all",
          rubric: {
            name: "Promo sweep all",
            goal: "Identify pure promotional blasts",
            intended_action: "trash",
            high_certainty_threshold: 0.9,
            questions: [
              {
                id: "is_pure_promo",
                type: "noul",
                instructions: "Is this a pure promotional blast?",
                act_on: ["yes"],
              },
            ],
          },
        },
      });
      const evalAll = JSON.parse(
        (evalAllCall.content as Array<{ type: string; text: string }>)[0]!.text
      );
      expect(evalAll.details_mode).toBe("all");
      expect(evalAll.omitted_high_certainty_results_count).toBe(0);
      expect(evalAll.results.length).toBe(2);

      // Verify /api/health hides mcp_bridge when locked and serves resolved bridge command when unlocked
      const lockedHealth = (await (
        await fetch(`${daemon.url}/api/health`)
      ).json()) as Record<string, unknown>;
      expect(lockedHealth["mcp_bridge"]).toBeUndefined();
      const unlockRes = (await (
        await fetch(`${daemon.url}/api/auth/unlock`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: daemon.url,
          },
          body: JSON.stringify({ code: daemon.uiUnlockCode }),
        })
      ).json()) as { session_token: string };
      const unlockedHealth = (await (
        await fetch(`${daemon.url}/api/health`, {
          headers: { authorization: `Bearer ${unlockRes.session_token}` },
        })
      ).json()) as { mcp_bridge?: { command: string; args_prefix: string[] } };
      expect(unlockedHealth.mcp_bridge?.command).toBe(process.execPath);
      expect(unlockedHealth.mcp_bridge?.args_prefix[1]).toContain(
        "stdio-bridge.ts"
      );
      expect(unlockedHealth.mcp_bridge?.args_prefix[2]).toBe("--token-file");
      expect(unlockedHealth.mcp_bridge?.args_prefix[3]).toBe(
        join(daemonDir, "daemon.token")
      );

      const stageCall = await client.callTool({
        name: "stage_action_batch",
        arguments: {
          account_id: acct.id,
          title: "REI Promos via Stdio MCP",
          action_type: "trash",
          summary_reason: "Verified promotional blasts",
          items: [{ uid: 1, confidence: 0.99, reason: "Holiday promo" }],
        },
      });
      const stagePayload = JSON.parse(
        (stageCall.content as Array<{ type: string; text: string }>)[0]!.text
      );
      expect(stagePayload.staged_count).toBe(1);
      expect(stagePayload.awaiting_ui_approval).toBe(true);
    } finally {
      await client.close();
      await daemon.stop();
      rmSync(daemonDir, { recursive: true, force: true });
    }
  });

  test("expired 2FA & security alert opt-in enforces age floors, permanent backup-code blocks, sticky protected_reason, and execute-time preflight", async () => {
    const dir = mkdtempSync(join(tmpdir(), "email-triage-exp-auth-"));
    const srv = new MockImapServer("frank@gmail.com", "pw");
    const dayMs = 24 * 60 * 60 * 1000;
    const daysAgoUtc = (days: number) =>
      new Date(Date.now() - days * dayMs).toUTCString();

    try {
      // UID 1: Old 2FA verification code (60d old -> eligible ONLY with opt-in)
      srv.addEmail("INBOX", {
        gmThrid: "auth-1",
        flags: [],
        from: "no-reply@substack.com",
        to: ["frank@gmail.com"],
        subject: "483180 is your Substack verification code",
        date: daysAgoUtc(60),
        messageId: "<auth-1@substack.com>",
        textBody: "Your one-time verification code is 483180.",
      });
      // UID 2: Old sign-in alert (90d old -> eligible ONLY with opt-in)
      srv.addEmail("INBOX", {
        gmThrid: "auth-2",
        flags: [],
        from: "no-reply@dropbox.com",
        to: ["frank@gmail.com"],
        subject: "Security alert: New sign-in to your account",
        date: daysAgoUtc(90),
        messageId: "<auth-2@dropbox.com>",
        textBody: "We noticed a new sign-in from Linux.",
      });
      // UID 3: Fresh 2FA code (2d old -> MUST stay blocked even with opt-in)
      srv.addEmail("INBOX", {
        gmThrid: "auth-3",
        flags: [],
        from: "no-reply@paypal.com",
        to: ["frank@gmail.com"],
        subject: "Your PayPal security code is 991122",
        date: daysAgoUtc(2),
        messageId: "<auth-3@paypal.com>",
        textBody: "Enter 991122 within 10 minutes.",
      });
      // UID 4: Recent sign-in alert (15d old < 30d -> MUST stay blocked even with opt-in)
      srv.addEmail("INBOX", {
        gmThrid: "auth-4",
        flags: [],
        from: "no-reply@google.com",
        to: ["frank@gmail.com"],
        subject: "Security alert: New sign-in on Chrome",
        date: daysAgoUtc(15),
        messageId: "<auth-4@google.com>",
        textBody: "New sign-in detected.",
      });
      // UID 5: Old permanent 2FA backup/recovery codes (365d old -> NEVER bypassable)
      srv.addEmail("INBOX", {
        gmThrid: "auth-5",
        flags: [],
        from: "security@github.com",
        to: ["frank@gmail.com"],
        subject: "Your 2FA backup codes and recovery key",
        date: daysAgoUtc(365),
        messageId: "<auth-5@github.com>",
        textBody: "Store these backup codes in a safe place.",
      });
      // UID 6: Old order confirmation receipt (365d old -> NEVER bypassable)
      srv.addEmail("INBOX", {
        gmThrid: "auth-6",
        flags: [],
        from: "orders@vendor.com",
        to: ["frank@gmail.com"],
        subject: "Order confirmation #99221",
        date: daysAgoUtc(365),
        messageId: "<auth-6@vendor.com>",
        textBody: "Thanks for your order.",
      });
      // UID 7: Reviewer repro — "Your 2FA setup is complete" with recovery codes in body (90d -> NEVER bypassable)
      srv.addEmail("INBOX", {
        gmThrid: "auth-7",
        flags: [],
        from: "security@service.com",
        to: ["frank@gmail.com"],
        subject: "Your 2FA setup is complete",
        date: daysAgoUtc(90),
        messageId: "<auth-7@service.com>",
        textBody: "Save these recovery codes in case you lose your phone.",
      });
      // UID 8: Reviewer repro — "Two-factor authentication was disabled" (9d -> NEVER bypassable)
      srv.addEmail("INBOX", {
        gmThrid: "auth-8",
        flags: [],
        from: "security@service.com",
        to: ["frank@gmail.com"],
        subject: "Two-factor authentication was disabled",
        date: daysAgoUtc(9),
        messageId: "<auth-8@service.com>",
        textBody: "Two-factor authentication was disabled on your account.",
      });
      // UID 9: Verification code subject whose body ALSO contains recovery codes (90d -> NEVER bypassable)
      srv.addEmail("INBOX", {
        gmThrid: "auth-9",
        flags: [],
        from: "security@service.com",
        to: ["frank@gmail.com"],
        subject: "Your verification code is 554433",
        date: daysAgoUtc(90),
        messageId: "<auth-9@service.com>",
        textBody: "Code 554433. Also save these recovery codes for your account.",
      });
      // Sent message so Sent sync is verified
      srv.addEmail("[Gmail]/Sent Mail", {
        gmThrid: "sent-other",
        flags: ["\\Seen"],
        from: "frank@gmail.com",
        to: ["friend@example.com"],
        subject: "Hi",
        date: daysAgoUtc(5),
        messageId: "<sent-other@gmail.com>",
        textBody: "Hello",
      });

      const port = await srv.start();
      const db = openDatabase(join(dir, "triage.db"));
      const repo = new TriageRepository(db);
      const secrets = new MemorySecretStore();
      const imap = new ImapEngine(repo, secrets, { allowInsecureLocalTest: true });
      const approveAllFetch: FetchLike = async () =>
        new Response(
          JSON.stringify({
            answers: {
              is_expired_auth: { noul: 0.99, confidence: 0.99 },
            },
            usage: { total_input_tokens: 150 },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      const decisions = new DecisionsRunner(repo, secrets, approveAllFetch);
      await secrets.set(GEMINI_API_KEY_SECRET, "AIza-test-exp-auth");

      const acct = repo.createAccount({
        label: "Frank",
        imap_host: "127.0.0.1",
        imap_port: port,
        use_tls: false,
        username: "frank@gmail.com",
        secret_ref: "acct-exp-auth",
        provider_kind: "gmail",
      });
      await secrets.set(accountSecretKey(acct.id), "pw");
      await imap.verifyAndDiscover(acct);
      await imap.syncHeadersBatch(acct.id, "INBOX", { batch_size: 50 });
      await imap.syncHeadersBatch(acct.id, "[Gmail]/Sent Mail", { batch_size: 50 });

      const deps = { repo, imap, decisions };
      const rubric = {
        name: "Expired 2FA sweep",
        goal: "Identify expired one-time login codes and old sign-in alerts",
        intended_action: "trash" as const,
        high_certainty_threshold: 0.9,
        questions: [
          {
            id: "is_expired_auth",
            type: "noul" as const,
            instructions: "Is this an expired one-time auth code or routine old sign-in alert?",
            act_on: ["yes"],
          },
        ],
      };

      const allUids = [1, 2, 3, 4, 5, 6, 7, 8, 9];

      // 1. Default (allow_expired_auth_cleanup omitted -> false): ALL 9 are hard-protected
      //    and their protected_reason is persisted in SQLite.
      const defaultEval = (await invokeMcpTool(
        deps,
        "evaluate_with_decisions",
        {
          account_id: acct.id,
          folder: "INBOX",
          uids: allUids,
          include_body: false,
          rubric,
        },
        "test-agent"
      )) as { protected_uids: number[]; high_certainty_uids: number[] };
      expect(defaultEval.protected_uids.sort((a, b) => a - b)).toEqual(allUids);
      expect(defaultEval.high_certainty_uids).toEqual([]);
      expect(repo.getMessage(acct.id, "INBOX", 1)!.protected_reason).toContain(
        "Critical transactional/security keyword matched"
      );

      // Default staging also blocks all 9
      const defaultStage = (await invokeMcpTool(
        deps,
        "stage_action_batch",
        {
          account_id: acct.id,
          title: "Blocked default sweep",
          action_type: "trash",
          summary_reason: "Should be blocked without opt-in",
          uids: allUids,
        },
        "test-agent"
      )) as { batch_id: string | null; staged_count: number; skipped_protected_count: number };
      expect(defaultStage.batch_id).toBeNull();
      expect(defaultStage.staged_count).toBe(0);
      expect(defaultStage.skipped_protected_count).toBe(9);

      // 2a. Opt-in WITHOUT body inspection (headers-only): MUST stay blocked for all 9
      //     (so uninspected bodies with recovery codes can never slip through!)
      const headersOnlyOptIn = (await invokeMcpTool(
        deps,
        "evaluate_with_decisions",
        {
          account_id: acct.id,
          folder: "INBOX",
          uids: allUids,
          include_body: false,
          allow_expired_auth_cleanup: true,
          rubric,
        },
        "test-agent"
      )) as { protected_uids: number[]; high_certainty_uids: number[] };
      expect(headersOnlyOptIn.high_certainty_uids).toEqual([]);
      expect(headersOnlyOptIn.protected_uids.sort((a, b) => a - b)).toEqual(
        allUids
      );

      // Direct staging without cached body inspection must also block all 9
      const headersOnlyStage = (await invokeMcpTool(
        deps,
        "stage_action_batch",
        {
          account_id: acct.id,
          title: "Blocked headers-only auth cleanup",
          action_type: "trash",
          summary_reason: "No body inspected yet",
          allow_expired_auth_cleanup: true,
          uids: allUids,
        },
        "test-agent"
      )) as { batch_id: string | null; staged_count: number; skipped_protected_count: number };
      expect(headersOnlyStage.batch_id).toBeNull();
      expect(headersOnlyStage.staged_count).toBe(0);
      expect(headersOnlyStage.skipped_protected_count).toBe(9);

      // 2b. Opt-in WITH body inspection (include_body: true):
      //     UIDs 1 (60d code) & 2 (90d alert) unlock despite sticky protected_reason;
      //     UIDs 3 (<7d code), 4 (<30d alert), 5 (backup codes), 6 (order receipt),
      //     7 (2FA setup complete + recovery codes), 8 (2FA disabled), and 9 (code + recovery codes in body)
      //     ALL stay hard-blocked!
      const optInEval = (await invokeMcpTool(
        deps,
        "evaluate_with_decisions",
        {
          account_id: acct.id,
          folder: "INBOX",
          uids: allUids,
          include_body: true,
          allow_expired_auth_cleanup: true,
          rubric,
        },
        "test-agent"
      )) as { protected_uids: number[]; high_certainty_uids: number[] };
      expect(optInEval.high_certainty_uids.sort((a, b) => a - b)).toEqual([1, 2]);
      expect(optInEval.protected_uids.sort((a, b) => a - b)).toEqual([
        3, 4, 5, 6, 7, 8, 9,
      ]);

      // Staging WITHOUT opt-in still blocks UIDs 1 & 2 even after opt-in evaluation!
      const defaultStageAfter = (await invokeMcpTool(
        deps,
        "stage_action_batch",
        {
          account_id: acct.id,
          title: "Still blocked without opt-in",
          action_type: "trash",
          summary_reason: "No opt-in on stage",
          uids: [1, 2],
        },
        "test-agent"
      )) as { batch_id: string | null; staged_count: number };
      expect(defaultStageAfter.batch_id).toBeNull();
      expect(defaultStageAfter.staged_count).toBe(0);

      // Staging WITH opt-in stages ONLY UIDs 1 & 2 (skipping 3..9)
      const optInStage = (await invokeMcpTool(
        deps,
        "stage_action_batch",
        {
          account_id: acct.id,
          title: "Expired 2FA & Sign-in Alerts",
          action_type: "trash",
          summary_reason: "Expired auth cleanup",
          allow_expired_auth_cleanup: true,
          uids: allUids,
        },
        "test-agent"
      )) as { batch_id: string | null; staged_count: number; skipped_protected_count: number };
      expect(optInStage.batch_id).not.toBeNull();
      expect(optInStage.staged_count).toBe(2);
      expect(optInStage.skipped_protected_count).toBe(7);

      const detail = repo.getActionBatchDetail(optInStage.batch_id!)!;
      expect(detail.allow_expired_auth_cleanup).toBe(true);
      expect(detail.items.map((it) => it.uid).sort((a, b) => a - b)).toEqual([1, 2]);

      const summaries = repo.listActionBatchSummaries(acct.id);
      expect(summaries[0]!.allow_expired_auth_cleanup).toBe(true);

      // Even if ephemeral body cache expires before human clicks Approve, execute MUST still succeed
      repo.purgeEphemeralBodies(acct.id, "all_bodies");
      const execRes = await imap.executeActionBatch(optInStage.batch_id!);
      expect(execRes.executed_count).toBe(2);
      expect(execRes.skipped_count).toBe(0);
      expect(execRes.failed_count).toBe(0);

      // Undo restores both back to INBOX cleanly
      const undoRes = await imap.undoActionBatch(optInStage.batch_id!);
      expect(undoRes.restored_count).toBe(2);
      expect(undoRes.failed_count).toBe(0);

      // 3. Non-destructive intended_action ("archive" / "label_and_archive") MUST NOT be blocked by
      //    Trash-only transactional/order# guardrails (even when UID 6 already has a sticky protected_reason
      //    from an earlier Trash evaluation!), while Trash stays strictly blocked afterward!
      const archiveEval = (await invokeMcpTool(
        deps,
        "evaluate_with_decisions",
        {
          account_id: acct.id,
          folder: "INBOX",
          uids: [6],
          include_body: false,
          rubric: {
            name: "Archive old order confirmations",
            goal: "Archive descriptive order and delivery emails out of INBOX",
            intended_action: "archive",
            high_certainty_threshold: 0.9,
            questions: [
              {
                id: "is_expired_auth",
                type: "noul",
                instructions: "Should this order email be archived?",
                act_on: ["yes"],
              },
            ],
          },
        },
        "test-agent"
      )) as { protected_uids: number[]; high_certainty_uids: number[] };
      expect(archiveEval.protected_uids).toEqual([]);
      expect(archiveEval.high_certainty_uids).toEqual([6]);

      const archiveStage = (await invokeMcpTool(
        deps,
        "stage_action_batch",
        {
          account_id: acct.id,
          title: "Archive Order Confirmations",
          action_type: "archive",
          summary_reason: "Archive old delivery/order emails",
          uids: [6],
        },
        "test-agent"
      )) as { batch_id: string | null; staged_count: number };
      expect(archiveStage.batch_id).not.toBeNull();
      expect(archiveStage.staged_count).toBe(1);
      const archDetail = repo.getActionBatchDetail(archiveStage.batch_id!)!;
      expect(archDetail.items[0]!.tier).toBe("tier1_decisions");
      repo.markBatchDismissed(archiveStage.batch_id!);

      // Trashing UID 6 afterward MUST STILL remain blocked!
      const trashOrderAttempt = (await invokeMcpTool(
        deps,
        "stage_action_batch",
        {
          account_id: acct.id,
          title: "Attempt Trash Order",
          action_type: "trash",
          summary_reason: "Should remain blocked",
          uids: [6],
        },
        "test-agent"
      )) as { batch_id: string | null; staged_count: number; skipped_protected_count: number };
      expect(trashOrderAttempt.batch_id).toBeNull();
      expect(trashOrderAttempt.staged_count).toBe(0);
      expect(trashOrderAttempt.skipped_protected_count).toBe(1);

      db.close();
    } finally {
      await srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
