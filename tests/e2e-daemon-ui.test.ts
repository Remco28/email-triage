import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySecretStore } from "../src/platform/secrets.ts";
import { startDaemon, type RunningDaemon } from "../src/server/daemon.ts";
import { MockImapServer } from "./mock-imap-server.ts";

describe("Milestone 5: End-to-End Daemon + UI API + Undo + Clean Install Footprint", () => {
  let mockImap: MockImapServer;
  let daemon: RunningDaemon;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "email-triage-e2e-"));
    mockImap = new MockImapServer("dad@gmail.com", "dad-app-password");

    for (let i = 1; i <= 5; i++) {
      mockImap.addEmail("INBOX", {
        gmThrid: `e2e-${i}`,
        flags: [],
        from: "deals@saksfifthavenue.com",
        to: ["dad@gmail.com"],
        subject: `Saks Holiday Promo #${i}`,
        date: "Thu, 11 Dec 2026 08:00:00 +0000",
        messageId: `<e2e-saks-${i}@saksfifthavenue.com>`,
        listUnsubscribe: "<mailto:unsub@saksfifthavenue.com>",
        textBody: `Promotional deal #${i} from Saks.`,
        htmlBody: `<p>Promotional deal #${i}</p><img src="https://track.saks.com/open.gif" width="1" height="1">`,
      });
    }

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

  test("full flow: UI account onboarding -> UI API key -> MCP staging -> UI exclude -> UI execute -> body purge -> UI undo", async () => {
    // 1. UI serves HTML, CSS, bundled JS, and site icons/favicons
    const indexRes = await fetch(`${daemon.url}/`);
    expect(indexRes.status).toBe(200);
    const indexHtml = await indexRes.text();
    expect(indexHtml).toContain("Email Triage");
    expect(indexHtml).toContain('href="/favicon.svg"');
    expect(indexHtml).toContain('href="/favicon.ico"');
    expect(indexHtml).toContain('href="/apple-touch-icon.png"');

    const svgRes = await fetch(`${daemon.url}/favicon.svg`);
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toContain("image/svg+xml");
    expect(await svgRes.text()).toContain("<svg");

    const icoRes = await fetch(`${daemon.url}/favicon.ico`);
    expect(icoRes.status).toBe(200);
    expect(icoRes.headers.get("content-type")).toContain("image/x-icon");
    const icoBytes = new Uint8Array(await icoRes.arrayBuffer());
    expect(icoBytes.length).toBeGreaterThan(100);
    // ICO header: reserved=0x0000, type=0x0001 (icon)
    expect(icoBytes[0]).toBe(0);
    expect(icoBytes[1]).toBe(0);
    expect(icoBytes[2]).toBe(1);
    expect(icoBytes[3]).toBe(0);

    const pngRes = await fetch(`${daemon.url}/apple-touch-icon.png`);
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-type")).toContain("image/png");
    const pngBytes = new Uint8Array(await pngRes.arrayBuffer());
    // PNG magic signature: 89 50 4E 47
    expect(Array.from(pngBytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

    const cssRes = await fetch(`${daemon.url}/styles.css`);
    expect(cssRes.status).toBe(200);

    const jsRes = await fetch(`${daemon.url}/app.js`);
    expect(jsRes.status).toBe(200);

    // 1b. Unlock human browser session with startup unlock code
    const unlockRes = await fetch(`${daemon.url}/api/auth/unlock`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: daemon.url,
      },
      body: JSON.stringify({ code: daemon.uiUnlockCode }),
    });
    expect(unlockRes.status).toBe(200);
    const { session_token: humanToken } = (await unlockRes.json()) as {
      ok: boolean;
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

    // 2. Onboard account via UI REST API
    const createAcct = await fetch(`${daemon.url}/api/accounts`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        label: "Dad Gmail",
        username: "dad@gmail.com",
        password: "dad-app-password",
        imap_host: "127.0.0.1",
        imap_port: mockImap.port,
        use_tls: false,
        verify: true,
      }),
    });
    expect(createAcct.status).toBe(201);
    const acctData = (await createAcct.json()) as {
      ok: boolean;
      account: { id: string; trash_folder: string };
    };
    expect(acctData.ok).toBe(true);
    expect(acctData.account.trash_folder).toBe("[Gmail]/Trash");
    const accountId = acctData.account.id;

    // 3. Save Google Decisions API key via UI REST API (no .env file!)
    const saveKeyRes = await fetch(`${daemon.url}/api/settings/decisions-key`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({ api_key: "AIzaSyTestUiManagedKey1234", verify: false }),
    });
    const keyData = (await saveKeyRes.json()) as {
      ok: boolean;
      configured: boolean;
      masked: string;
    };
    expect(keyData.ok).toBe(true);
    expect(keyData.configured).toBe(true);
    expect(keyData.masked).toBe("••••••••••••1234");

    // 4. Agent syncs Inbox + Sent headers + fetches ephemeral snippets + stages batch via MCP endpoint
    await fetch(`${daemon.url}/api/mcp/call`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        tool: "sync_headers_batch",
        arguments: { account_id: accountId, folder: "INBOX" },
        client_name: "T3 Code",
      }),
    });

    await fetch(`${daemon.url}/api/mcp/call`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        tool: "sync_headers_batch",
        arguments: { account_id: accountId, folder: "[Gmail]/Sent Mail" },
        client_name: "T3 Code",
      }),
    });

    await fetch(`${daemon.url}/api/mcp/call`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        tool: "fetch_ephemeral_snippets",
        arguments: { account_id: accountId, folder: "INBOX", uids: [1, 2, 3, 4] },
        client_name: "T3 Code",
      }),
    });

    const stageRes = await fetch(`${daemon.url}/api/mcp/call`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        tool: "stage_action_batch",
        arguments: {
          account_id: accountId,
          title: "Saks Holiday Promos",
          action_type: "trash",
          summary_reason: "Marketing blasts with List-Unsubscribe",
          items: [
            { uid: 1, confidence: 0.99, reason: "Promo #1" },
            { uid: 2, confidence: 0.99, reason: "Promo #2" },
            { uid: 3, confidence: 0.85, tier: "tier2_agent", reason: "Borderline #3" },
            { uid: 4, confidence: 0.99, reason: "Promo #4" },
          ],
        },
        client_name: "T3 Code",
      }),
    });
    const stageJson = (await stageRes.json()) as {
      ok: boolean;
      result: { batch_id: string };
    };
    const batchId = stageJson.result.batch_id;

    // 5. User excludes borderline item UID 3 in UI
    const exclRes = await fetch(
      `${daemon.url}/api/batches/${batchId}/items/exclude`,
      {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({ folder: "INBOX", uid: 3, excluded: true }),
      }
    );
    expect(exclRes.status).toBe(200);
    const exclJson = (await exclRes.json()) as {
      ok: boolean;
      batch: { approval_revision: string };
    };

    // 5b. Verify C1 summary-only batch list, include_bodies=0 detail, and on-demand cached preview read
    const sumRes = await fetch(`${daemon.url}/api/batches?summary=1`, {
      headers: humanHeaders,
    });
    expect(sumRes.status).toBe(200);
    const sumJson = (await sumRes.json()) as {
      ok: boolean;
      batches: Array<{ id: string; approval_revision: string; active_count: number; items?: unknown }>;
    };
    const summaryRow = sumJson.batches.find((b) => b.id === batchId)!;
    expect(summaryRow.items).toBeUndefined();
    expect(summaryRow.active_count).toBe(3);
    expect(summaryRow.approval_revision).toBe(exclJson.batch.approval_revision);

    const lightDetailRes = await fetch(
      `${daemon.url}/api/batches/${batchId}?include_bodies=0`,
      { headers: humanHeaders }
    );
    expect(lightDetailRes.status).toBe(200);
    const lightDetailJson = (await lightDetailRes.json()) as {
      ok: boolean;
      batch: { items: Array<{ uid: number; has_cached_body: boolean; sanitized_html?: string }> };
    };
    const item1Light = lightDetailJson.batch.items.find((i) => i.uid === 1)!;
    expect(item1Light.has_cached_body).toBe(true);
    expect(item1Light.sanitized_html).toBeUndefined();

    const cachedPrevRes = await fetch(
      `${daemon.url}/api/messages/preview?account_id=${encodeURIComponent(accountId)}&folder=INBOX&uid=1`,
      { headers: humanHeaders }
    );
    expect(cachedPrevRes.status).toBe(200);
    const cachedPrevJson = (await cachedPrevRes.json()) as {
      ok: boolean;
      preview: { sanitized_html: string } | null;
    };
    expect(cachedPrevJson.preview?.sanitized_html).toBeTruthy();

    // 6. User clicks Approve & Move to Trash in UI (bound to exact reviewed revision)
    const execRes = await fetch(`${daemon.url}/api/batches/${batchId}/execute`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({ expected_revision: exclJson.batch.approval_revision }),
    });
    const execJson = (await execRes.json()) as {
      ok: boolean;
      result: { executed_count: number; skipped_count: number; purged_body_rows: number };
    };
    expect(execJson.ok).toBe(true);
    expect(execJson.result.executed_count).toBe(3); // UIDs 1, 2, 4 moved; UID 3 excluded!
    expect(execJson.result.skipped_count).toBe(1);
    expect(execJson.result.purged_body_rows).toBe(3);

    // Verify IMAP state: 3 in Trash, 2 remaining in INBOX (UID 3 & UID 5)
    expect(mockImap.mailboxes.get("[Gmail]/Trash")!.messages.length).toBe(3);
    expect(mockImap.mailboxes.get("INBOX")!.messages.length).toBe(2);

    // Verify ephemeral bodies for executed UIDs 1,2,4 are purged while excluded UID 3 remains cached
    expect(daemon.repo.getEphemeralBody(accountId, "INBOX", 1)).toBeNull();
    expect(daemon.repo.getEphemeralBody(accountId, "INBOX", 3)).not.toBeNull();

    // 7. User clicks Undo in UI -> all 3 restored back to INBOX!
    const undoRes = await fetch(`${daemon.url}/api/batches/${batchId}/undo`, {
      method: "POST",
      headers: humanHeaders,
      body: "{}",
    });
    const undoJson = (await undoRes.json()) as {
      ok: boolean;
      result: { restored_count: number };
    };
    expect(undoJson.ok).toBe(true);
    expect(undoJson.result.restored_count).toBe(3);
    expect(mockImap.mailboxes.get("INBOX")!.messages.length).toBe(5);
    expect(mockImap.mailboxes.get("[Gmail]/Trash")!.messages.length).toBe(0);

    // 8. Cross-origin CSRF protection blocks foreign browser origins
    const csrfRes = await fetch(`${daemon.url}/api/cache/purge`, {
      method: "POST",
      headers: {
        ...humanHeaders,
        origin: "https://evil.example.com",
      },
      body: "{}",
    });
    expect(csrfRes.status).toBe(403);
  });

  test("clean-install footprint: install-linux.sh then uninstall-linux.sh leaves zero trace", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "email-triage-clean-install-"));
    const binDir = join(sandbox, "bin");
    const cfgHome = join(sandbox, "config");
    const dataHome = join(sandbox, "data");

    try {
      const env = {
        ...process.env,
        EMAIL_TRIAGE_BIN_DIR: binDir,
        XDG_CONFIG_HOME: cfgHome,
        XDG_DATA_HOME: dataHome,
      };

      const inst = Bun.spawnSync(["bash", "scripts/install-linux.sh"], { env });
      expect(inst.exitCode).toBe(0);
      expect(existsSync(join(binDir, "email-triage"))).toBe(true);
      expect(existsSync(join(binDir, "email-triage-mcp"))).toBe(true);
      expect(existsSync(join(cfgHome, "email-triage", "install-ledger.json"))).toBe(
        true
      );

      const uninst = Bun.spawnSync(["bash", "scripts/uninstall-linux.sh"], {
        env,
      });
      expect(uninst.exitCode).toBe(0);

      // Zero installed files left behind!
      expect(readdirSync(binDir)).toEqual([]);
      expect(existsSync(join(cfgHome, "email-triage"))).toBe(false);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
