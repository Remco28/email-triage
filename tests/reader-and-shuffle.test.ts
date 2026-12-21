import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TriageRepository } from "../src/db/repository.ts";
import { openDatabase } from "../src/db/schema.ts";
import { sanitizeEmailBodyForReader } from "../src/imap/sanitizer.ts";
import { MemorySecretStore } from "../src/platform/secrets.ts";
import { startDaemon, type RunningDaemon } from "../src/server/daemon.ts";
import { MockImapServer } from "./mock-imap-server.ts";

describe("Reader sanitizer", () => {
  test("preserves safe layout CSS, resolves cid: inline images, strips scripts & trackers, and rewrites external images", () => {
    const cidMap = new Map<string, string>([
      ["hero@chartr.co", "data:image/png;base64,iVBORw0KGgo="],
    ]);
    const rawHtml = `
      <html>
        <head>
          <style>
            @import url("https://evil.example/track.css");
            body { max-width: 640px; margin: 0 auto; background-image: url(https://track.example/bg.png); }
            .card { padding: 12px; }
          </style>
          <script>alert("xss")</script>
        </head>
        <body>
          <div class="card" onclick="steal()">
            <a href="https://chartr.co/story">Read story</a>
            <a href="javascript:alert(1)">Bad link</a>
            <a href="/api/shutdown">Local path link</a>
            <a href="http://127.0.0.1:4827/api/health">Loopback link</a>
            <img src="cid:hero@chartr.co" alt="Chart" width="600" height="300">
            <img src="https://cdn.chartr.co/espresso.png" alt="Espresso" width="600">
            <img src="http://localhost:4827/api/health" alt="Loopback img" width="200">
            <img src="https://list-manage.com/track/open?u=123&id=456" width="1" height="1">
            <img src="https://cdn.example/hidden.gif" style="display:none;width:1px;height:1px">
            <iframe src="https://evil.example/frame"></iframe>
          </div>
        </body>
      </html>
    `;

    const res = sanitizeEmailBodyForReader({
      html: rawHtml,
      text: "Fallback plain text",
      cidImages: cidMap,
    });

    expect(res.sanitized_html).toContain(".card { padding: 12px; }");
    expect(res.sanitized_html).not.toContain("@import");
    expect(res.sanitized_html).not.toContain("evil.example");
    expect(res.sanitized_html).not.toContain("<script");
    expect(res.sanitized_html).not.toContain("<iframe");
    expect(res.sanitized_html).not.toContain("onclick=");
    expect(res.sanitized_html).not.toContain("javascript:");
    expect(res.sanitized_html).not.toContain("/api/shutdown");
    expect(res.sanitized_html).not.toContain("127.0.0.1");
    expect(res.sanitized_html).not.toContain("localhost");
    expect(res.sanitized_html).toContain('target="_blank" rel="noopener noreferrer"');
    expect(res.sanitized_html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
    expect(res.sanitized_html).toContain('data-blocked-src="https://cdn.chartr.co/espresso.png"');
    expect(res.sanitized_html).not.toContain("list-manage.com/track/open");
    expect(res.sanitized_html).not.toContain("hidden.gif");
    expect(res.inline_image_count).toBe(1);
    expect(res.external_image_count).toBe(1);
    expect(res.trackers_blocked).toBeGreaterThanOrEqual(4); // @import + css url + 2 pixel imgs
  });
});

describe("Shuffle repository sampling", () => {
  let tmpDir: string;
  let db: ReturnType<typeof openDatabase>;
  let repo: TriageRepository;
  let accountId: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "email-triage-shuffle-db-"));
    db = openDatabase(join(tmpDir, "test.db"));
    repo = new TriageRepository(db);
    const acct = repo.createAccount({
      label: "Test Gmail",
      imap_host: "imap.gmail.com",
      imap_port: 993,
      use_tls: true,
      username: "me@gmail.com",
      auth_type: "app_password",
      secret_ref: "acct-test",
    });
    accountId = acct.id;
    repo.updateAccountDiscovery(accountId, {
      provider_kind: "gmail",
      trash_folder: "[Gmail]/Trash",
      sent_folder: "[Gmail]/Sent Mail",
      archive_folder: "[Gmail]/All Mail",
      last_connected_at: new Date().toISOString(),
    });
    repo.upsertFolderState({
      account_id: accountId,
      folder: "INBOX",
      uidvalidity: 100,
      total_messages: 6,
    });
    repo.upsertFolderState({
      account_id: accountId,
      folder: "[Gmail]/All Mail",
      uidvalidity: 200,
      total_messages: 2,
    });

    const base = {
      account_id: accountId,
      uidvalidity: 100,
      gm_labels: ["\\Inbox"],
      in_reply_to: null,
      references: [],
      to_addresses: ["me@gmail.com"],
      cc_addresses: [],
      size_bytes: 2048,
      flags: [],
      triage_status: "unprocessed" as const,
      decision_score: null,
      decision_tier: null,
      decision_reason: null,
      staged_at: null,
    };

    repo.upsertMessages([
      // 1. Direct human email from 2013 on exact day Dec 19
      {
        ...base,
        folder: "INBOX",
        uid: 1,
        gm_thrid: "t1",
        gm_msgid: "gm-1",
        thread_key: "t1",
        message_id: "<m1@example.com>",
        is_from_self: false,
        sender_address: "alice@friend.com",
        sender_domain: "friend.com",
        subject: "Your 100 Trillion Dollar Banknote shipped!",
        sent_at: "2013-12-19T15:00:00.000Z",
        has_list_unsubscribe: false,
      },
      // 2. Bulk newsletter with List-Unsubscribe (excluded from Worth a Look)
      {
        ...base,
        folder: "INBOX",
        uid: 2,
        gm_thrid: "t2",
        gm_msgid: "gm-2",
        thread_key: "t2",
        message_id: "<m2@news.com>",
        is_from_self: false,
        sender_address: "editors@chartr.co",
        sender_domain: "chartr.co",
        subject: "Weekly Chartr Digest",
        sent_at: "2024-06-10T10:00:00.000Z",
        has_list_unsubscribe: true,
      },
      // 3. Automated noreply OTP (excluded from Worth a Look)
      {
        ...base,
        folder: "INBOX",
        uid: 3,
        gm_thrid: "t3",
        gm_msgid: "gm-3",
        thread_key: "t3",
        message_id: "<m3@bank.com>",
        is_from_self: false,
        sender_address: "no-reply@bank.com",
        sender_domain: "bank.com",
        subject: "Your verification code is 482910",
        sent_at: "2025-05-01T10:00:00.000Z",
        has_list_unsubscribe: false,
      },
      // 4. Self-sent message (always excluded from Shuffle)
      {
        ...base,
        folder: "INBOX",
        uid: 4,
        gm_thrid: "t4",
        gm_msgid: "gm-4",
        thread_key: "t4",
        message_id: "<m4@gmail.com>",
        is_from_self: true,
        sender_address: "me@gmail.com",
        sender_domain: "gmail.com",
        subject: "Note to self",
        sent_at: "2018-04-02T10:00:00.000Z",
        has_list_unsubscribe: false,
      },
      // 5. Duplicate gm_msgid in All Mail (should deduplicate cleanly in scope='all')
      {
        ...base,
        folder: "[Gmail]/All Mail",
        uid: 50,
        uidvalidity: 200,
        gm_thrid: "t1",
        gm_msgid: "gm-1",
        thread_key: "t1",
        message_id: "<m1@example.com>",
        is_from_self: false,
        sender_address: "alice@friend.com",
        sender_domain: "friend.com",
        subject: "Your 100 Trillion Dollar Banknote shipped!",
        sent_at: "2013-12-19T15:00:00.000Z",
        has_list_unsubscribe: false,
      },
      // 6. Archive-only memory from 2015
      {
        ...base,
        folder: "[Gmail]/All Mail",
        uid: 51,
        uidvalidity: 200,
        gm_thrid: "t6",
        gm_msgid: "gm-6",
        thread_key: "t6",
        message_id: "<m6@cabin.com>",
        is_from_self: false,
        sender_address: "host@catskills.org",
        sender_domain: "catskills.org",
        subject: "Catskills Cabin Check-in Guide",
        sent_at: "2015-12-21T12:00:00.000Z",
        has_list_unsubscribe: false,
      },
    ]);
  });

  afterAll(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("Worth a Look filters out bulk, noreply, OTP, and self-sent mail", () => {
    const res = repo.pickShuffleMessage(accountId, {
      lens: "worth_a_look",
      scope: "inbox",
      now: new Date("2026-12-19T18:00:00.000Z"),
    });
    expect(res.pool_count).toBe(1);
    expect(res.message?.uid).toBe(1);
    expect(res.message?.year).toBe(2013);
    expect(res.message?.years_ago).toBe(13);
  });

  test("On This Day matches exact month-day and widens to ±3 days when exact day is empty", () => {
    const exact = repo.pickShuffleMessage(accountId, {
      lens: "on_this_day",
      scope: "inbox",
      now: new Date("2026-12-19T18:00:00.000Z"),
    });
    expect(exact.pool_count).toBe(1);
    expect(exact.message?.uid).toBe(1);

    // Dec 20 has no exact-day hit, so ±3 day fallback catches Dec 19 & Dec 21
    const widened = repo.pickShuffleMessage(accountId, {
      lens: "on_this_day",
      scope: "all",
      now: new Date("2026-12-20T18:00:00.000Z"),
    });
    expect(widened.pool_count).toBe(2);
    expect(widened.match_note).toContain("±3 days");
  });

  test("5+ Years Ago and Surprise Me respect age filter, deduplication, and exclude_keys", () => {
    const ancient = repo.pickShuffleMessage(accountId, {
      lens: "five_plus_years",
      scope: "all",
      now: new Date("2026-12-19T18:00:00.000Z"),
    });
    // Only uid 1 (deduped with All Mail uid 50) and uid 51 are >=5y old non-self
    expect(ancient.pool_count).toBe(2);

    const excludingFirst = repo.pickShuffleMessage(accountId, {
      lens: "five_plus_years",
      scope: "all",
      exclude_keys: ["INBOX:1"],
      now: new Date("2026-12-19T18:00:00.000Z"),
    });
    expect(excludingFirst.message?.uid).toBe(51);

    const surprise = repo.pickShuffleMessage(accountId, {
      lens: "surprise_me",
      scope: "inbox",
      now: new Date("2026-12-19T18:00:00.000Z"),
    });
    // Excludes self-sent uid 4, includes uids 1, 2, 3
    expect(surprise.pool_count).toBe(3);
  });
});

describe("End-to-End Reader, Shuffle & Searchable Label APIs", () => {
  let mockImap: MockImapServer;
  let daemon: RunningDaemon;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "email-triage-reader-e2e-"));
    mockImap = new MockImapServer("frank@gmail.com", "app-pw-1234");
    mockImap.mailboxes.set("Newsletters", {
      name: "Newsletters",
      uidValidity: 1010,
      nextUid: 1,
      messages: [],
    });
    mockImap.mailboxes.set("Kids", {
      name: "Kids",
      uidValidity: 1011,
      nextUid: 1,
      messages: [],
    });

    mockImap.addEmail("INBOX", {
      gmThrid: "n1",
      flags: [],
      from: "data@chartr.co",
      to: ["frank@gmail.com"],
      subject: "Home Espresso Boom",
      date: "Thu, 14 Nov 2024 12:00:00 +0000",
      messageId: "<chartr-1@chartr.co>",
      listUnsubscribe: "<mailto:unsub@chartr.co>",
      textBody: "Espresso machines are booming.",
      htmlBody:
        '<div><h1>Espresso</h1><img src="https://cdn.chartr.co/hero.png" width="500"><img src="https://track.chartr.co/open.gif" width="1" height="1"></div>',
    });

    mockImap.addEmail("INBOX", {
      gmThrid: "n2",
      flags: [],
      from: "data@chartr.co",
      to: ["frank@gmail.com"],
      subject: "Mechanical Watches Comeback",
      date: "Thu, 08 Dec 2022 12:00:00 +0000",
      messageId: "<chartr-2@chartr.co>",
      listUnsubscribe: "<mailto:unsub@chartr.co>",
      textBody: "Watches are back.",
      htmlBody: "<p>Mechanical watches survived.</p>",
    });

    // Direct order confirmation (normally protected against AI-bulk trash, but human in Shuffle CAN label & archive or trash it!)
    mockImap.addEmail("INBOX", {
      gmThrid: "m-banknote",
      flags: [],
      from: "seller@rarenotes.com",
      to: ["frank@gmail.com"],
      subject: "Order #99812 shipped: 100 Trillion Zimbabwe Dollars",
      date: "Mon, 18 Mar 2013 16:22:00 +0000",
      messageId: "<note-2013@rarenotes.com>",
      textBody: "Your banknote is on its way!",
      htmlBody: "<p>Your <b>100 Trillion Dollar</b> banknote shipped!</p>",
    });

    await mockImap.start();
    daemon = await startDaemon({
      port: 0,
      dataDir: join(tmpDir, "data"),
      secrets: new MemorySecretStore(),
      rejectUnauthorizedTls: false,
      allowInsecureLocalImapTest: true,
      unlockThrottleMs: 10,
    });
  });

  afterAll(async () => {
    await daemon.stop();
    await mockImap.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("Reader full-body fetch, immediate Trash from Reader with pending-batch sync, Shuffle Label & Archive (creating nested label), Undo, and MCP 403 isolation", async () => {
    // 1. Unlock human session
    const unlockRes = await fetch(`${daemon.url}/api/auth/unlock`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: daemon.url },
      body: JSON.stringify({ code: daemon.uiUnlockCode }),
    });
    expect(unlockRes.status).toBe(200);
    const { session_token: humanToken } = (await unlockRes.json()) as {
      session_token: string;
    };
    const humanHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${humanToken}`,
      origin: daemon.url,
    };
    const mcpHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${daemon.mcpToken}`,
    };

    // 2. Add account
    const createAcct = await fetch(`${daemon.url}/api/accounts`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        label: "Frank Gmail",
        username: "frank@gmail.com",
        password: "app-pw-1234",
        imap_host: "127.0.0.1",
        imap_port: mockImap.port,
        use_tls: false,
        verify: true,
      }),
    });
    expect(createAcct.status).toBe(201);
    const { account } = (await createAcct.json()) as { account: { id: string } };
    const accountId = account.id;

    // 3. Sync Sent & INBOX headers via MCP
    for (const folder of ["[Gmail]/Sent Mail", "INBOX"]) {
      const syncRes = await fetch(`${daemon.url}/api/mcp/call`, {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({
          tool: "sync_headers_batch",
          arguments: { account_id: accountId, folder, batch_size: 50 },
        }),
      });
      expect(syncRes.status).toBe(200);
    }

    // 4. MCP token must be FORBIDDEN (403) from all new human UI routes
    for (const [method, endpoint, body] of [
      ["GET", `/api/accounts/${accountId}/folders`, undefined],
      ["POST", "/api/messages/reader", { account_id: accountId, folder: "INBOX", uid: 1 }],
      ["POST", "/api/shuffle/next", { account_id: accountId, lens: "worth_a_look", scope: "inbox" }],
      [
        "POST",
        "/api/messages/action",
        { account_id: accountId, folder: "INBOX", uid: 1, action_type: "trash", origin: "reader" },
      ],
    ] as const) {
      const r = await fetch(`${daemon.url}${endpoint}`, {
        method,
        headers: mcpHeaders,
        body: body ? JSON.stringify(body) : undefined,
      });
      expect(r.status).toBe(403);
    }

    // 5. Stage a 2-newsletter Trash batch via MCP
    const stageRes = await fetch(`${daemon.url}/api/mcp/call`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        tool: "stage_action_batch",
        arguments: {
          account_id: accountId,
          title: "Newsletters: Chartr",
          action_type: "trash",
          summary_reason: "Old Chartr digests",
          items: [
            { uid: 1, folder: "INBOX", reason: "Newsletter", tier: "tier2_agent", confidence: 0.96 },
            { uid: 2, folder: "INBOX", reason: "Newsletter", tier: "tier2_agent", confidence: 0.96 },
          ],
        },
      }),
    });
    expect(stageRes.status).toBe(200);
    const stagedData = (await stageRes.json()) as {
      result: { batch_id: string };
    };
    const newsletterBatchId = stagedData.result.batch_id;

    // 6. Open UID 1 in Reader (requires valid UIDVALIDITY; missing uidvalidity -> 400)
    const missingUvReader = await fetch(`${daemon.url}/api/messages/reader`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({ account_id: accountId, folder: "INBOX", uid: 1 }),
    });
    expect(missingUvReader.status).toBe(400);

    const inboxUv = mockImap.mailboxes.get("INBOX")!.uidValidity;
    const readerRes = await fetch(`${daemon.url}/api/messages/reader`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        account_id: accountId,
        folder: "INBOX",
        uid: 1,
        uidvalidity: inboxUv,
      }),
    });
    expect(readerRes.status).toBe(200);
    const readerJson = (await readerRes.json()) as {
      ok: boolean;
      reader: {
        sanitized_html: string;
        external_image_count: number;
        trackers_blocked: number;
        not_found_in_folder: boolean;
      };
    };
    expect(readerJson.reader.not_found_in_folder).toBe(false);
    expect(readerJson.reader.external_image_count).toBe(1);
    expect(readerJson.reader.trackers_blocked).toBe(1);
    expect(readerJson.reader.sanitized_html).toContain(
      'data-blocked-src="https://cdn.chartr.co/hero.png"'
    );
    expect(readerJson.reader.sanitized_html).not.toContain("open.gif");

    // 7. Trash UID 1 immediately from Reader -> removes from INBOX, marks skipped in source batch!
    const missingUvAction = await fetch(`${daemon.url}/api/messages/action`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        account_id: accountId,
        folder: "INBOX",
        uid: 1,
        action_type: "trash",
        origin: "reader",
        source_batch_id: newsletterBatchId,
      }),
    });
    expect(missingUvAction.status).toBe(400);

    const trashNowRes = await fetch(`${daemon.url}/api/messages/action`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        account_id: accountId,
        folder: "INBOX",
        uid: 1,
        uidvalidity: inboxUv,
        action_type: "trash",
        origin: "reader",
        source_batch_id: newsletterBatchId,
      }),
    });
    expect(trashNowRes.status).toBe(200);
    const trashNowJson = (await trashNowRes.json()) as {
      result: { batch_id: string; executed_count: number };
      source_batch: { active_count: number; skipped_count: number };
    };
    expect(trashNowJson.result.executed_count).toBe(1);
    expect(trashNowJson.source_batch.active_count).toBe(1);
    expect(trashNowJson.source_batch.skipped_count).toBe(1);
    expect(
      mockImap.mailboxes.get("INBOX")!.messages.map((m) => m.uid)
    ).not.toContain(1);
    expect(mockImap.mailboxes.get("[Gmail]/Trash")!.messages.length).toBe(1);

    // Undo that immediate Trash works cleanly
    const undoTrash = await fetch(
      `${daemon.url}/api/batches/${trashNowJson.result.batch_id}/undo`,
      { method: "POST", headers: humanHeaders, body: "{}" }
    );
    expect(undoTrash.status).toBe(200);
    const undoTrashJson = (await undoTrash.json()) as {
      result: { restored_count: number };
    };
    expect(undoTrashJson.result.restored_count).toBe(1);

    // 8. Shuffle "Worth a Look" surfaces UID 3 (2013 banknote, skipping Chartr newsletters!)
    const shufRes = await fetch(`${daemon.url}/api/shuffle/next`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        account_id: accountId,
        lens: "worth_a_look",
        scope: "inbox",
      }),
    });
    expect(shufRes.status).toBe(200);
    const shufJson = (await shufRes.json()) as {
      pool_count: number;
      message: { uid: number; year: number; subject: string };
    };
    expect(shufJson.pool_count).toBe(1);
    expect(shufJson.message.uid).toBe(3);
    expect(shufJson.message.year).toBe(2013);

    // 9. Fetch custom folders for the searchable Label popover
    const foldersRes1 = await fetch(
      `${daemon.url}/api/accounts/${accountId}/folders`,
      { headers: humanHeaders }
    );
    expect(foldersRes1.status).toBe(200);
    const foldersJson1 = (await foldersRes1.json()) as {
      folders: Array<{ path: string; is_system: boolean }>;
    };
    expect(foldersJson1.folders.some((f) => f.path === "Kids")).toBe(true);

    // 10. Apply a brand-new nested label "Kids/Nico" + Archive on UID 3 from Shuffle
    const labelActRes = await fetch(`${daemon.url}/api/messages/action`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        account_id: accountId,
        folder: "INBOX",
        uid: 3,
        uidvalidity: inboxUv,
        action_type: "label_and_archive",
        target_label: "Kids/Nico",
        origin: "shuffle",
      }),
    });
    expect(labelActRes.status).toBe(200);
    const labelActJson = (await labelActRes.json()) as {
      result: { batch_id: string; executed_count: number };
    };
    expect(labelActJson.result.executed_count).toBe(1);
    expect(
      mockImap.mailboxes.get("INBOX")!.messages.map((m) => m.uid)
    ).not.toContain(3);

    // Folder cache invalidated -> "Kids/Nico" appears immediately in /folders!
    const foldersRes2 = await fetch(
      `${daemon.url}/api/accounts/${accountId}/folders`,
      { headers: humanHeaders }
    );
    const foldersJson2 = (await foldersRes2.json()) as {
      folders: Array<{ path: string }>;
      cached: boolean;
    };
    expect(foldersJson2.cached).toBe(false);
    expect(foldersJson2.folders.some((f) => f.path === "Kids/Nico")).toBe(true);

    // Undo Shuffle's Label & Archive restores UID 3 cleanly!
    const undoLabel = await fetch(
      `${daemon.url}/api/batches/${labelActJson.result.batch_id}/undo`,
      { method: "POST", headers: humanHeaders, body: "{}" }
    );
    expect(undoLabel.status).toBe(200);
    const undoLabelJson = (await undoLabel.json()) as {
      result: { restored_count: number };
    };
    expect(undoLabelJson.result.restored_count).toBe(1);

    // 11. Regression: mailbox UIDVALIDITY reset + UID 1 reuse must NEVER leak replacement body or trash replacement email!
    const inboxBox = mockImap.mailboxes.get("INBOX")!;
    const oldUv = inboxBox.uidValidity;
    inboxBox.uidValidity = oldUv + 1;
    inboxBox.nextUid = 1;
    inboxBox.messages = [];
    mockImap.addEmail("INBOX", {
      gmThrid: "replacement-1",
      flags: [],
      from: "doctor@clinic.example",
      to: ["frank@gmail.com"],
      subject: "Important Lab Results (Replacement UID 1)",
      date: "Sat, 19 Dec 2026 19:00:00 +0000",
      messageId: "<replacement-1@clinic.example>",
      textBody: "Confidential replacement email body.",
      htmlBody: "<p>Confidential replacement email body.</p>",
    });
    const trashCountBefore = mockImap.mailboxes.get("[Gmail]/Trash")!.messages.length;

    // 11a. Stale Reader fetch BEFORE resync -> 409 Conflict, no replacement body returned!
    const staleReaderRes = await fetch(`${daemon.url}/api/messages/reader`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        account_id: accountId,
        folder: "INBOX",
        uid: 1,
        uidvalidity: oldUv,
      }),
    });
    expect(staleReaderRes.status).toBe(409);
    const staleReaderText = await staleReaderRes.text();
    expect(staleReaderText).not.toContain("Confidential replacement");

    // 11b. Resync INBOX under new UIDVALIDITY -> old tab replaying Trash with oldUv still gets 409 and replacement UID 1 stays in INBOX!
    const resyncRes = await fetch(`${daemon.url}/api/mcp/call`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        tool: "sync_headers_batch",
        arguments: { account_id: accountId, folder: "INBOX", batch_size: 50 },
      }),
    });
    expect(resyncRes.status).toBe(200);

    const staleActionRes = await fetch(`${daemon.url}/api/messages/action`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        account_id: accountId,
        folder: "INBOX",
        uid: 1,
        uidvalidity: oldUv,
        action_type: "trash",
        origin: "reader",
      }),
    });
    expect(staleActionRes.status).toBe(409);
    expect(
      mockImap.mailboxes.get("INBOX")!.messages.map((m) => m.uid)
    ).toContain(1);
    expect(mockImap.mailboxes.get("[Gmail]/Trash")!.messages.length).toBe(
      trashCountBefore
    );

    // 11c. Fresh Reader fetch with NEW uidvalidity succeeds cleanly
    const freshReaderRes = await fetch(`${daemon.url}/api/messages/reader`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        account_id: accountId,
        folder: "INBOX",
        uid: 1,
        uidvalidity: oldUv + 1,
      }),
    });
    expect(freshReaderRes.status).toBe(200);
    const freshReaderJson = (await freshReaderRes.json()) as {
      reader: { sanitized_html: string };
    };
    expect(freshReaderJson.reader.sanitized_html).toContain(
      "Confidential replacement email body"
    );
  });

  test("UI source enforces label popover shortcut suppression, focus preservation, repeat guard, UIDVALIDITY binding, and opt-in remote images", async () => {
    const appSrc = await Bun.file(
      join(import.meta.dir, "..", "src", "ui", "app.ts")
    ).text();
    // Remote images default to opt-in (false unless user explicitly enables reader-autoload-images)
    expect(appSrc).toContain(
      'localStorage.getItem("email-triage:reader-autoload-images") === "1"'
    );
    // Label popover suppresses all global mailbox shortcuts when open
    expect(appSrc).toContain("if (state.labelPopoverOpen)");
    // Focus + selection range preserved across async renders for labelSearchInput
    expect(appSrc).toContain('activeBeforeRender.id === "labelSearchInput"');
    expect(appSrc).toContain("inp.setSelectionRange(start, end)");
    // Held-key repeats ignored on mutating shortcuts
    expect(appSrc).toContain("if (ev.repeat) return;");
    // Both /api/messages/reader and /api/messages/action send displayed uidvalidity
    expect(appSrc).toContain("uidvalidity: target.uidvalidity");
    expect(appSrc).toContain("uidvalidity: input.uidvalidity");
    // Reader & Shuffle keyboard shortcuts run directly (work even with left rail collapsed)
    expect(appSrc).toContain("void toggleReaderItemKeep(batch, cur);");
    expect(appSrc).toContain("void trashOrDivertReaderItem(batch, cur);");
    expect(appSrc).toContain('void executeShuffleAction("archive");');
    expect(appSrc).toContain('void executeShuffleAction("trash");');
    expect(appSrc).toContain("toggleShuffleLabelPopover();");
    expect(appSrc).not.toContain('?.click();');
  });

  test("BODYSTRUCTURE attachment visibility and Manual Trash diversion + execution + Undo", async () => {
    const tmp2 = mkdtempSync(join(tmpdir(), "email-triage-mt-att-"));
    const imap2 = new MockImapServer("frank@gmail.com", "app-pw-5678");
    imap2.addEmail("INBOX", {
      gmThrid: "att-1",
      flags: [],
      from: "cpa@firm.example",
      to: ["frank@gmail.com"],
      subject: "Order #44102 — Tax Filing PDF Attached",
      date: "Fri, 15 Mar 2024 14:00:00 +0000",
      messageId: "<att-1@firm.example>",
      textBody: "See attached tax return.",
      htmlBody: '<p>See attached <img src="cid:logo@firm.example"></p>',
      attachments: [
        {
          filename: "tax-2024.pdf",
          contentType: "application/pdf",
          disposition: "attachment",
          size: 82_000,
        },
        {
          filename: "logo.png",
          contentType: "image/png",
          disposition: "inline",
          cid: "logo@firm.example",
          size: 4096,
        },
      ],
    });
    imap2.addEmail("INBOX", {
      gmThrid: "att-2",
      flags: [],
      from: "updates@club.example",
      to: ["frank@gmail.com"],
      subject: "Monthly Club Newsletter",
      date: "Sat, 16 Mar 2024 14:00:00 +0000",
      messageId: "<att-2@club.example>",
      textBody: "Plain club update.",
    });

    await imap2.start();
    const d2 = await startDaemon({
      port: 0,
      dataDir: join(tmp2, "data"),
      secrets: new MemorySecretStore(),
      rejectUnauthorizedTls: false,
      allowInsecureLocalImapTest: true,
      unlockThrottleMs: 10,
    });

    try {
      const unlockRes = await fetch(`${d2.url}/api/auth/unlock`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: d2.url },
        body: JSON.stringify({ code: d2.uiUnlockCode }),
      });
      const { session_token: hTok } = (await unlockRes.json()) as {
        session_token: string;
      };
      const hHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${hTok}`,
        origin: d2.url,
      };
      const mHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${d2.mcpToken}`,
      };

      const acctRes = await fetch(`${d2.url}/api/accounts`, {
        method: "POST",
        headers: hHeaders,
        body: JSON.stringify({
          label: "Frank Gmail",
          username: "frank@gmail.com",
          password: "app-pw-5678",
          imap_host: "127.0.0.1",
          imap_port: imap2.port,
          use_tls: false,
          verify: true,
        }),
      });
      const { account } = (await acctRes.json()) as { account: { id: string } };
      const aid = account.id;

      for (const folder of ["[Gmail]/Sent Mail", "INBOX"]) {
        const sr = await fetch(`${d2.url}/api/mcp/call`, {
          method: "POST",
          headers: mHeaders,
          body: JSON.stringify({
            tool: "sync_headers_batch",
            arguments: { account_id: aid, folder, batch_size: 50 },
          }),
        });
        expect(sr.status).toBe(200);
      }

      // 1. BODYSTRUCTURE extracted real PDF attachment while ignoring inline cid: logo
      const attListRes = await fetch(`${d2.url}/api/mcp/call`, {
        method: "POST",
        headers: mHeaders,
        body: JSON.stringify({
          tool: "list_cached_messages",
          arguments: { account_id: aid, folder: "INBOX", has_attachments: true },
        }),
      });
      expect(attListRes.status).toBe(200);
      const attListJson = (await attListRes.json()) as {
        result: {
          total_count: number;
          messages: Array<{
            uid: number;
            has_attachments: boolean;
            attachment_names: string[];
          }>;
        };
      };
      expect(attListJson.result.total_count).toBe(1);
      expect(attListJson.result.messages[0]!.uid).toBe(1);
      expect(attListJson.result.messages[0]!.has_attachments).toBe(true);
      expect(attListJson.result.messages[0]!.attachment_names).toEqual([
        "tax-2024.pdf",
      ]);

      // 2. Stage an Archive batch with both emails -> detail exposes attachment metadata
      const stageArchive = await fetch(`${d2.url}/api/mcp/call`, {
        method: "POST",
        headers: mHeaders,
        body: JSON.stringify({
          tool: "stage_action_batch",
          arguments: {
            account_id: aid,
            title: "Archive old mail",
            action_type: "archive",
            summary_reason: "Archive older messages",
            items: [
              { uid: 1, folder: "INBOX", reason: "Older email", tier: "tier2_agent", confidence: 0.9 },
              { uid: 2, folder: "INBOX", reason: "Older newsletter", tier: "tier2_agent", confidence: 0.9 },
            ],
          },
        }),
      });
      expect(stageArchive.status).toBe(200);
      const archiveBatchId = (
        (await stageArchive.json()) as { result: { batch_id: string } }
      ).result.batch_id;

      const detRes = await fetch(`${d2.url}/api/batches/${archiveBatchId}`, {
        headers: hHeaders,
      });
      const detJson = (await detRes.json()) as {
        batch: {
          items: Array<{
            uid: number;
            uidvalidity: number;
            has_attachments?: boolean;
            attachment_names?: string[];
          }>;
        };
      };
      const item1 = detJson.batch.items.find((i) => i.uid === 1)!;
      expect(item1.has_attachments).toBe(true);
      expect(item1.attachment_names).toEqual(["tax-2024.pdf"]);

      // 3. MCP token cannot call manual-trash (403); missing/stale uidvalidity rejected (400/409)
      const mcpDivert = await fetch(
        `${d2.url}/api/batches/${archiveBatchId}/items/manual-trash`,
        {
          method: "POST",
          headers: mHeaders,
          body: JSON.stringify({
            folder: "INBOX",
            uid: 1,
            uidvalidity: item1.uidvalidity,
          }),
        }
      );
      expect(mcpDivert.status).toBe(403);

      const staleDivert = await fetch(
        `${d2.url}/api/batches/${archiveBatchId}/items/manual-trash`,
        {
          method: "POST",
          headers: hHeaders,
          body: JSON.stringify({
            folder: "INBOX",
            uid: 1,
            uidvalidity: item1.uidvalidity + 99,
          }),
        }
      );
      expect(staleDivert.status).toBe(409);

      // 4. Divert UID 1 (an Order # email with attachment!) and UID 2 to reusable Manual Trash batch
      const d1Res = await fetch(
        `${d2.url}/api/batches/${archiveBatchId}/items/manual-trash`,
        {
          method: "POST",
          headers: hHeaders,
          body: JSON.stringify({
            folder: "INBOX",
            uid: 1,
            uidvalidity: item1.uidvalidity,
          }),
        }
      );
      expect(d1Res.status).toBe(200);
      const d1Json = (await d1Res.json()) as {
        source_batch: { active_count: number; excluded_count: number };
        manual_trash_batch: {
          id: string;
          title: string;
          active_count: number;
          approval_revision: string;
          items: Array<{ uid: number; reason: string }>;
        };
      };
      expect(d1Json.source_batch.active_count).toBe(1);
      expect(d1Json.source_batch.excluded_count).toBe(1);
      expect(d1Json.manual_trash_batch.title).toBe("Manual Trash");
      expect(d1Json.manual_trash_batch.active_count).toBe(1);
      expect(d1Json.manual_trash_batch.items[0]!.reason).toContain("tax-2024.pdf");

      // Restoring UID 1 in the Archive batch is blocked while it is queued in Manual Trash!
      const restoreConflict = await fetch(
        `${d2.url}/api/batches/${archiveBatchId}/items/exclude`,
        {
          method: "POST",
          headers: hHeaders,
          body: JSON.stringify({ folder: "INBOX", uid: 1, excluded: false }),
        }
      );
      expect(restoreConflict.status).toBe(409);

      // Diverting UID 2 appends to the SAME Manual Trash batch
      const d2Res = await fetch(
        `${d2.url}/api/batches/${archiveBatchId}/items/manual-trash`,
        {
          method: "POST",
          headers: hHeaders,
          body: JSON.stringify({
            folder: "INBOX",
            uid: 2,
            uidvalidity: item1.uidvalidity,
          }),
        }
      );
      expect(d2Res.status).toBe(200);
      const d2Json = (await d2Res.json()) as {
        manual_trash_batch: {
          id: string;
          active_count: number;
          approval_revision: string;
        };
      };
      expect(d2Json.manual_trash_batch.id).toBe(d1Json.manual_trash_batch.id);
      expect(d2Json.manual_trash_batch.active_count).toBe(2);

      // 5. Approve Manual Trash -> executes BOTH (including Order #44102 email!) + supports full Undo
      const execMt = await fetch(
        `${d2.url}/api/batches/${d2Json.manual_trash_batch.id}/execute`,
        {
          method: "POST",
          headers: hHeaders,
          body: JSON.stringify({
            expected_revision: d2Json.manual_trash_batch.approval_revision,
          }),
        }
      );
      expect(execMt.status).toBe(200);
      const execMtJson = (await execMt.json()) as {
        result: { executed_count: number; skipped_count: number };
      };
      expect(execMtJson.result.executed_count).toBe(2);
      expect(execMtJson.result.skipped_count).toBe(0);
      expect(imap2.mailboxes.get("INBOX")!.messages.length).toBe(0);
      expect(imap2.mailboxes.get("[Gmail]/Trash")!.messages.length).toBe(2);

      const undoMt = await fetch(
        `${d2.url}/api/batches/${d2Json.manual_trash_batch.id}/undo`,
        { method: "POST", headers: hHeaders, body: "{}" }
      );
      expect(undoMt.status).toBe(200);
      const undoMtJson = (await undoMt.json()) as {
        result: { restored_count: number };
      };
      expect(undoMtJson.result.restored_count).toBe(2);
      expect(imap2.mailboxes.get("INBOX")!.messages.length).toBe(2);
    } finally {
      await d2.stop();
      await imap2.stop();
      rmSync(tmp2, { recursive: true, force: true });
    }
  });
});
