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
});
