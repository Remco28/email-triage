import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TriageRepository } from "../src/db/repository.ts";
import { openDatabase } from "../src/db/schema.ts";
import { ImapEngine } from "../src/imap/engine.ts";
import { sanitizeEmailBody } from "../src/imap/sanitizer.ts";
import { accountSecretKey, MemorySecretStore } from "../src/platform/secrets.ts";
import { MockImapServer } from "./mock-imap-server.ts";

describe("Milestone 2: Guardrailed IMAP Engine & HTML Sanitizer", () => {
  let mockImap: MockImapServer;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "email-triage-m2-"));
    mockImap = new MockImapServer("dad@gmail.com", "app-pass-16-chars");

    // Seed 1,000 synthetic emails into INBOX
    for (let i = 1; i <= 1000; i++) {
      const isReceipt = i <= 10;
      mockImap.addEmail("INBOX", {
        gmThrid: String(50000 + i),
        flags: [],
        from: isReceipt
          ? "orders@saksfifthavenue.com"
          : "email@saksfifthavenue.com",
        to: ["dad@gmail.com"],
        subject: isReceipt
          ? `Your Saks Order #SF-${10000 + i} Receipt`
          : `Holiday Flash Sale #${i}: Up to 60% Off`,
        date: "Wed, 10 Dec 2026 12:00:00 +0000",
        messageId: `<saks-${i}@saksfifthavenue.com>`,
        listUnsubscribe: isReceipt
          ? undefined
          : "<mailto:unsub@saksfifthavenue.com>",
        textBody: isReceipt
          ? `Order #SF-${10000 + i} confirmed for $199.00.`
          : `Big seasonal sale promo #${i}! Click here to save.`,
        htmlBody: isReceipt
          ? `<p>Order <b>#SF-${10000 + i}</b> confirmed.</p>`
          : `<html><body><script>alert("xss")</script><img src="https://track.saks.com/pixel.gif" width="1" height="1"><img src="https://cdn.saks.com/hero.jpg" alt="Sale"><p onclick="evil()">Save 60% today!</p></body></html>`,
      });
    }

    await mockImap.start();
  });

  afterAll(async () => {
    await mockImap.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("sanitizer strips scripts, event handlers, tracking pixels, and blocks remote images", () => {
    const res = sanitizeEmailBody({
      html: `<html><head><style>body{color:red}</style></head><body><script>steal()</script><img src="https://track.example.com/px.gif" width="1" height="1"/><img src="https://cdn.example.com/banner.jpg" alt="Banner"/><a href="javascript:alert(1)" onclick="hack()">Click</a><p>Hello world</p></body></html>`,
      maxChars: 500,
    });
    expect(res.sanitized_html).not.toContain("<script");
    expect(res.sanitized_html).not.toContain("onclick");
    expect(res.sanitized_html).not.toContain("javascript:");
    expect(res.sanitized_html).not.toContain(' src="https://');
    expect(res.sanitized_html).toContain('data-blocked-src="https://cdn.example.com/banner.jpg"');
    expect(res.blocked_image_count).toBe(2);
    expect(res.plain_snippet).toContain("Hello world");
  });

  test("syncs 1,000 headers under 5 MB using strictly 1 TCP connection, then moves to Trash and undoes", async () => {
    const db = openDatabase(join(tmpDir, "imap-test.db"));
    const repo = new TriageRepository(db);
    const secrets = new MemorySecretStore();

    const acct = repo.createAccount({
      id: "acct-dad",
      label: "Dad Gmail",
      imap_host: "127.0.0.1",
      imap_port: mockImap.port,
      use_tls: false,
      username: "dad@gmail.com",
      secret_ref: accountSecretKey("acct-dad"),
    });
    await secrets.set(acct.secret_ref, "app-pass-16-chars");

    const engine = new ImapEngine(repo, secrets, {
      rejectUnauthorized: false,
      allowInsecureLocalTest: true,
    });

    try {
      const verify = await engine.verifyAndDiscover(acct);
      expect(verify.ok).toBe(true);
      expect(verify.provider_kind).toBe("gmail");
      expect(verify.trash_folder).toBe("[Gmail]/Trash");
      expect(verify.sent_folder).toBe("[Gmail]/Sent Mail");

      // Pre-flight count
      const count = await engine.countMessages(acct.id, "INBOX");
      expect(count.count).toBe(1000);
      expect(count.uidvalidity).toBe(1001);

      // Sync all 1,000 headers in 2 bounded batches of 500
      const b1 = await engine.syncHeadersBatch(acct.id, "INBOX", {
        batch_size: 500,
      });
      expect(b1.fetched_count).toBe(500);
      expect(b1.next_cursor_uid).toBe(500);

      const b2 = await engine.syncHeadersBatch(acct.id, "INBOX", {
        batch_size: 500,
        cursor_uid: b1.next_cursor_uid,
      });
      expect(b2.fetched_count).toBe(500);
      expect(b2.next_cursor_uid).toBeNull();

      // Sync Sent folder so reply protection is verified
      await engine.syncHeadersBatch(acct.id, "[Gmail]/Sent Mail", {
        batch_size: 500,
      });

      // Bandwidth check: < 5 MB for 1,000 headers!
      const totalHeaderBytes = b1.bytes_downloaded + b2.bytes_downloaded;
      expect(totalHeaderBytes).toBeLessThan(5 * 1024 * 1024);

      // Single-connection multiplexing proof
      expect(mockImap.maxConcurrentConnections).toBe(1);
      expect(engine.getActiveConnectionCount(acct.id)).toBe(1);

      // Fetch snippets for 3 promo emails and verify HTML tracker blocking
      const fetched = await engine.fetchEphemeralSnippets(
        acct.id,
        "INBOX",
        [11, 12, 13],
        { max_chars: 1000 }
      );
      expect(fetched.snippets).toHaveLength(3);
      expect(fetched.snippets[0]!.blocked_image_count).toBe(2);
      expect(fetched.snippets[0]!.sanitized_html).not.toContain("<script");

      // Stage 3 promo emails for Trash
      const staged = repo.stageActionBatch({
        account_id: acct.id,
        title: "Saks Promos Sample",
        action_type: "trash",
        summary_reason: "Promo blasts",
        items: [
          { uid: 11, confidence: 0.99, reason: "Promo" },
          { uid: 12, confidence: 0.99, reason: "Promo" },
          { uid: 13, confidence: 0.99, reason: "Promo" },
        ],
      });
      expect(staged.staged_count).toBe(3);

      // Execute Trash move
      const execRes = await engine.executeActionBatch(staged.batch!);
      expect(execRes.executed_count).toBe(3);
      expect(execRes.purged_body_rows).toBe(3);
      expect(execRes.uidvalidity_mismatch).toBe(false);

      // Verify messages moved to [Gmail]/Trash and ephemeral bodies purged
      expect(mockImap.mailboxes.get("INBOX")!.messages.length).toBe(997);
      expect(mockImap.mailboxes.get("[Gmail]/Trash")!.messages.length).toBe(3);
      expect(repo.getEphemeralBody(acct.id, "INBOX", 11)).toBeNull();

      // Execute Undo and verify all 3 messages return to INBOX!
      const executedDetail = repo.getActionBatchDetail(staged.batch!.id)!;
      const undoRes = await engine.undoActionBatch(executedDetail);
      expect(undoRes.restored_count).toBe(3);
      expect(mockImap.mailboxes.get("INBOX")!.messages.length).toBe(1000);
      expect(mockImap.mailboxes.get("[Gmail]/Trash")!.messages.length).toBe(0);

      // Label + Archive proactive receipt protection test
      const receiptBatch = repo.stageActionBatch({
        account_id: acct.id,
        title: "Saks Receipts -> Label & Archive",
        action_type: "label_and_archive",
        target_label: "Receipts",
        summary_reason: "Proactively protect and archive order receipts",
        items: [
          { uid: 1, confidence: 0.99, reason: "Order receipt #1" },
          { uid: 2, confidence: 0.99, reason: "Order receipt #2" },
        ],
      });
      const labelExec = await engine.executeActionBatch(receiptBatch.batch!);
      expect(labelExec.executed_count).toBe(2);
      expect(mockImap.mailboxes.get("Receipts")!.messages.length).toBe(2);
      expect(mockImap.mailboxes.get("[Gmail]/All Mail")!.messages.length).toBe(2);

      // UIDVALIDITY mismatch protection test (close session so server's new UIDVALIDITY is read fresh)
      const staged2 = repo.stageActionBatch({
        account_id: acct.id,
        title: "Stale UIDVALIDITY Test",
        action_type: "trash",
        summary_reason: "Test",
        items: [{ uid: 20, confidence: 0.99, reason: "Promo" }],
      });
      await engine.closeAccount(acct.id);
      mockImap.mailboxes.get("INBOX")!.uidValidity = 9999;
      const staleExec = await engine.executeActionBatch(staged2.batch!);
      expect(staleExec.uidvalidity_mismatch).toBe(true);
      expect(staleExec.executed_count).toBe(0);
      expect(staleExec.skipped_count).toBe(1);
      // Message 20 must STILL be safely in INBOX!
      expect(
        mockImap.mailboxes.get("INBOX")!.messages.some((m) => m.uid === 20)
      ).toBe(true);

      // Bandwidth hard-pause guard: configure a tiny pause limit and confirm body fetch pauses
      const tightEngine = new ImapEngine(repo, secrets, {
        rejectUnauthorized: false,
        allowInsecureLocalTest: true,
        bandwidthPauseBytes: 100, // already exceeded by earlier sync!
      });
      const paused = await tightEngine.fetchEphemeralSnippets(
        acct.id,
        "INBOX",
        [50, 51]
      );
      expect(paused.paused_for_bandwidth).toBe(true);
      expect(paused.snippets).toHaveLength(0);
      await tightEngine.closeAll();
    } finally {
      await engine.closeAll();
      db.close();
    }
  });
});
