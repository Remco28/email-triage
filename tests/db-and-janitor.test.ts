import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EphemeralJanitor } from "../src/db/janitor.ts";
import { computeThreadKey, TriageRepository } from "../src/db/repository.ts";
import { openDatabase } from "../src/db/schema.ts";
import { EncryptedVaultStore } from "../src/platform/vault-local.ts";
import { resolveAppPaths } from "../src/shared/paths.ts";

describe("Milestone 1: SQLite Staging Layer, Janitor & Encrypted Vault", () => {
  test("janitor purges expired ephemeral bodies automatically while preserving sender_rules", () => {
    const dir = mkdtempSync(join(tmpdir(), "email-triage-m1-"));
    try {
      const db = openDatabase(join(dir, "staging.db"));
      const repo = new TriageRepository(db);
      const janitor = new EphemeralJanitor(repo, 60_000);

      // Verify WAL mode
      const mode = db.query("PRAGMA journal_mode;").get() as {
        journal_mode: string;
      };
      expect(mode.journal_mode.toLowerCase()).toBe("wal");

      const acct = repo.createAccount({
        label: "Test Gmail",
        imap_host: "imap.gmail.com",
        imap_port: 993,
        username: "frank@gmail.com",
        secret_ref: "imap_account_test",
      });

      repo.addSenderRule({
        account_id: acct.id,
        pattern: "orders@rei.com",
        rule_type: "whitelist",
        created_by: "user",
      });

      // Insert one expired body and one fresh body
      const past = new Date(Date.now() - 10_000).toISOString();
      const future = new Date(Date.now() + 60 * 60_000).toISOString();

      repo.upsertEphemeralBody({
        account_id: acct.id,
        folder: "INBOX",
        uid: 101,
        plain_snippet: "Expired promo snippet",
        sanitized_html: "<p>Expired</p>",
        blocked_image_count: 1,
        ttl_minutes: 1,
        expires_at: past,
      });

      repo.upsertEphemeralBody({
        account_id: acct.id,
        folder: "INBOX",
        uid: 102,
        plain_snippet: "Active snippet",
        sanitized_html: "<p>Active</p>",
        blocked_image_count: 0,
        ttl_minutes: 60,
        expires_at: future,
      });

      const purged = janitor.runOnce();
      expect(purged).toBe(1);
      expect(repo.getEphemeralBody(acct.id, "INBOX", 101)).toBeNull();
      expect(repo.getEphemeralBody(acct.id, "INBOX", 102)?.plain_snippet).toBe(
        "Active snippet"
      );

      // Sender rules must survive janitor purge
      const rules = repo.listSenderRules(acct.id);
      expect(rules).toHaveLength(1);
      expect(rules[0]!.pattern).toBe("orders@rei.com");

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reconstructs full conversation threads across Inbox and Sent via RFC 5322 headers", () => {
    const dir = mkdtempSync(join(tmpdir(), "email-triage-thread-"));
    try {
      const db = openDatabase(join(dir, "staging.db"));
      const repo = new TriageRepository(db);
      const acct = repo.createAccount({
        label: "Workspace",
        imap_host: "imap.gmail.com",
        imap_port: 993,
        username: "frank@company.com",
        secret_ref: "imap_ws",
        trash_folder: "[Gmail]/Trash",
        sent_folder: "[Gmail]/Sent Mail",
      });

      repo.upsertMessages([
        {
          account_id: acct.id,
          folder: "INBOX",
          uid: 1,
          uidvalidity: 500,
          gm_thrid: null,
          gm_msgid: null,
          gm_labels: [],
          thread_key: computeThreadKey({
            message_id: "<msg-1@vendor.com>",
            subject: "Quick question about your order",
          }),
          message_id: "<msg-1@vendor.com>",
          in_reply_to: null,
          references: [],
          is_from_self: false,
          sender_address: "alice@vendor.com",
          sender_domain: "vendor.com",
          to_addresses: ["frank@company.com"],
          cc_addresses: [],
          subject: "Quick question about your order",
          sent_at: "2026-12-01T10:00:00.000Z",
          size_bytes: 2048,
          flags: [],
          has_list_unsubscribe: false,
          triage_status: "unprocessed",
          decision_score: null,
          decision_tier: null,
          decision_reason: null,
          staged_at: null,
        },
        {
          account_id: acct.id,
          folder: "[Gmail]/Sent Mail",
          uid: 10,
          uidvalidity: 501,
          gm_thrid: null,
          gm_msgid: null,
          gm_labels: [],
          thread_key: computeThreadKey({
            in_reply_to: "<msg-1@vendor.com>",
            references: ["<msg-1@vendor.com>"],
            message_id: "<msg-2@company.com>",
            subject: "Re: Quick question about your order",
          }),
          message_id: "<msg-2@company.com>",
          in_reply_to: "<msg-1@vendor.com>",
          references: ["<msg-1@vendor.com>"],
          is_from_self: true,
          sender_address: "frank@company.com",
          sender_domain: "company.com",
          to_addresses: ["alice@vendor.com"],
          cc_addresses: [],
          subject: "Re: Quick question about your order",
          sent_at: "2026-12-01T11:00:00.000Z",
          size_bytes: 1800,
          flags: ["\\Seen"],
          has_list_unsubscribe: false,
          triage_status: "unprocessed",
          decision_score: null,
          decision_tier: null,
          decision_reason: null,
          staged_at: null,
        },
        {
          account_id: acct.id,
          folder: "INBOX",
          uid: 2,
          uidvalidity: 500,
          gm_thrid: null,
          gm_msgid: null,
          gm_labels: [],
          thread_key: computeThreadKey({
            in_reply_to: "<msg-2@company.com>",
            references: ["<msg-1@vendor.com>", "<msg-2@company.com>"],
            message_id: "<msg-3@vendor.com>",
            subject: "Automated Survey: How did we do?",
          }),
          message_id: "<msg-3@vendor.com>",
          in_reply_to: "<msg-2@company.com>",
          references: ["<msg-1@vendor.com>", "<msg-2@company.com>"],
          is_from_self: false,
          sender_address: "noreply@vendor.com",
          sender_domain: "vendor.com",
          to_addresses: ["frank@company.com"],
          cc_addresses: [],
          subject: "Automated Survey: How did we do?",
          sent_at: "2026-12-02T09:00:00.000Z",
          size_bytes: 4000,
          flags: [],
          has_list_unsubscribe: true,
          triage_status: "unprocessed",
          decision_score: null,
          decision_tier: null,
          decision_reason: null,
          staged_at: null,
        },
      ]);

      const topMsg = repo.getMessage(acct.id, "INBOX", 2)!;
      const history = repo.inspectThreadHistory(acct.id, topMsg.thread_key);
      expect(history.message_count).toBe(3);
      expect(history.has_user_reply).toBe(true);

      // Attempting to stage the automated top message for Trash must be blocked by thread protection!
      const staged = repo.stageActionBatch({
        account_id: acct.id,
        title: "Attempted Trash on Replied Thread",
        action_type: "trash",
        summary_reason: "Test",
        items: [{ uid: 2, confidence: 0.99, reason: "Looks automated on top" }],
      });
      expect(staged.staged_count).toBe(0);
      expect(staged.skipped_replied_trash_count).toBe(1);

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("encrypted vault stores credentials as AES-256-GCM ciphertext (never plaintext)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "email-triage-vault-"));
    try {
      const paths = resolveAppPaths(dir);
      const vault = new EncryptedVaultStore(paths);

      const secret = "super-secret-app-password-1234";
      await vault.set("imap_account_1", secret);

      const rawDisk = readFileSync(paths.vaultPath, "utf8");
      expect(rawDisk.includes(secret)).toBe(false);

      const decrypted = await vault.get("imap_account_1");
      expect(decrypted).toBe(secret);

      await vault.delete("imap_account_1");
      expect(await vault.get("imap_account_1")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("batch summary and detail expose oldest_sent_at and newest_sent_at across multi-year mail", () => {
    const dir = mkdtempSync(join(tmpdir(), "email-triage-dates-"));
    try {
      const db = openDatabase(join(dir, "triage.db"));
      const repo = new TriageRepository(db);
      const acct = repo.createAccount({
        label: "Archive Mail",
        provider_kind: "gmail",
        imap_host: "imap.gmail.com",
        imap_port: 993,
        username: "frank@example.com",
        secret_ref: "acct-dates",
        trash_folder: "[Gmail]/Trash",
        sent_folder: "[Gmail]/Sent Mail",
      });

      const dates = [
        "2012-03-15T10:00:00.000Z",
        "2019-07-22T14:30:00.000Z",
        "2026-11-04T08:15:00.000Z",
      ];
      repo.upsertMessages(
        dates.map((sentAt, idx) => ({
          account_id: acct.id,
          folder: "INBOX",
          uid: idx + 10,
          uidvalidity: 7,
          gm_thrid: `t-${idx}`,
          gm_msgid: `m-${idx}`,
          gm_labels: ["\\Inbox"],
          thread_key: `gmail:t-${idx}`,
          message_id: `<msg-${idx}@promo.example>`,
          in_reply_to: null,
          references: [],
          is_from_self: false,
          sender_address: "deals@promo.example",
          sender_domain: "promo.example",
          to_addresses: ["frank@example.com"],
          cc_addresses: [],
          subject: `Old promo ${idx + 1}`,
          sent_at: sentAt,
          size_bytes: 1200,
          flags: [],
          has_list_unsubscribe: true,
          triage_status: "unprocessed",
          decision_score: 0.99,
          decision_tier: "tier1_decisions",
          decision_reason: "Promo",
          staged_at: null,
        }))
      );

      const staged = repo.stageActionBatch({
        account_id: acct.id,
        title: "Old Promos",
        action_type: "trash",
        summary_reason: "Bulk promos",
        items: [
          { uid: 10, confidence: 0.99, tier: "tier1_decisions", reason: "Promo" },
          { uid: 11, confidence: 0.99, tier: "tier1_decisions", reason: "Promo" },
          { uid: 12, confidence: 0.99, tier: "tier1_decisions", reason: "Promo" },
        ],
      });
      expect(staged.staged_count).toBe(3);

      const summaries = repo.listActionBatchSummaries(acct.id);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]!.oldest_sent_at).toBe("2012-03-15T10:00:00.000Z");
      expect(summaries[0]!.newest_sent_at).toBe("2026-11-04T08:15:00.000Z");

      expect(staged.batch).not.toBeNull();
      const detail = repo.getActionBatchDetail(staged.batch!.id)!;
      expect(detail.oldest_sent_at).toBe("2012-03-15T10:00:00.000Z");
      expect(detail.newest_sent_at).toBe("2026-11-04T08:15:00.000Z");

      // Legacy/orphaned 0-item pending batch gets auto-dismissed on startup reconciliation,
      // while non-empty pending batches and rename_label batches stay pending.
      db.query(
        `INSERT INTO action_batches
          (id, account_id, title, action_type, source_label, target_label, summary_reason, status, created_by, created_at)
         VALUES
          ('legacy-empty', ?, 'Empty Archive', 'archive', NULL, NULL, 'Legacy empty batch', 'pending', 'agent', '2026-12-18T00:00:00.000Z'),
          ('valid-rename', ?, 'Rename Nico', 'rename_label', 'Nico', 'Kids/Nico', 'Label rename', 'pending', 'agent', '2026-12-18T00:01:00.000Z')`
      ).run(acct.id, acct.id);

      const reconciled = repo.reconcileInterruptedBatchesOnStartup();
      expect(reconciled).toBe(1);
      expect(repo.getActionBatchDetail("legacy-empty")!.status).toBe("dismissed");
      expect(repo.getActionBatchDetail("valid-rename")!.status).toBe("pending");
      expect(repo.getActionBatchDetail(staged.batch!.id)!.status).toBe("pending");

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
