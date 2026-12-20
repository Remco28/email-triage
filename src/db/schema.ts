import { Database } from "bun:sqlite";

export function openDatabase(dbPath: string): Database {
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA secure_delete = ON;");
  runMigrations(db);
  return db;
}

export function runMigrations(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const row = db
    .query("SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations")
    .get() as { v: number } | null;
  const currentVersion = row?.v ?? 0;

  if (currentVersion < 1) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        imap_host TEXT NOT NULL,
        imap_port INTEGER NOT NULL DEFAULT 993,
        use_tls INTEGER NOT NULL DEFAULT 1,
        username TEXT NOT NULL,
        auth_type TEXT NOT NULL DEFAULT 'app_password',
        secret_ref TEXT NOT NULL,
        provider_kind TEXT NOT NULL DEFAULT 'generic',
        trash_folder TEXT,
        sent_folder TEXT,
        archive_folder TEXT,
        delete_mode TEXT NOT NULL DEFAULT 'trash',
        last_connected_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS folder_state (
        account_id TEXT NOT NULL,
        folder TEXT NOT NULL,
        uidvalidity INTEGER NOT NULL,
        uidnext INTEGER,
        total_messages INTEGER NOT NULL DEFAULT 0,
        unseen_messages INTEGER NOT NULL DEFAULT 0,
        last_uid_synced INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, folder),
        FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS messages (
        account_id TEXT NOT NULL,
        folder TEXT NOT NULL,
        uid INTEGER NOT NULL,
        uidvalidity INTEGER NOT NULL,
        gm_thrid TEXT,
        gm_msgid TEXT,
        gm_labels_json TEXT NOT NULL DEFAULT '[]',
        thread_key TEXT NOT NULL,
        message_id TEXT,
        in_reply_to TEXT,
        references_json TEXT NOT NULL DEFAULT '[]',
        is_from_self INTEGER NOT NULL DEFAULT 0,
        sender_address TEXT NOT NULL,
        sender_domain TEXT NOT NULL,
        to_addresses_json TEXT NOT NULL DEFAULT '[]',
        cc_addresses_json TEXT NOT NULL DEFAULT '[]',
        subject TEXT NOT NULL DEFAULT '',
        sent_at TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        flags_json TEXT NOT NULL DEFAULT '[]',
        has_list_unsubscribe INTEGER NOT NULL DEFAULT 0,
        triage_status TEXT NOT NULL DEFAULT 'unprocessed',
        decision_score REAL,
        decision_tier TEXT,
        decision_reason TEXT,
        staged_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, folder, uid),
        FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(account_id, thread_key);
      CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(account_id, sender_address);
      CREATE INDEX IF NOT EXISTS idx_messages_domain ON messages(account_id, sender_domain);
      CREATE INDEX IF NOT EXISTS idx_messages_status ON messages(account_id, triage_status);
      CREATE INDEX IF NOT EXISTS idx_messages_msgid ON messages(account_id, message_id);

      CREATE TABLE IF NOT EXISTS ephemeral_bodies (
        account_id TEXT NOT NULL,
        folder TEXT NOT NULL,
        uid INTEGER NOT NULL,
        plain_snippet TEXT NOT NULL,
        sanitized_html TEXT NOT NULL,
        blocked_image_count INTEGER NOT NULL DEFAULT 0,
        fetched_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (account_id, folder, uid),
        FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_ephemeral_expires ON ephemeral_bodies(expires_at);

      CREATE TABLE IF NOT EXISTS sender_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT,
        pattern TEXT NOT NULL,
        rule_type TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT 'user',
        created_at TEXT NOT NULL,
        FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_sender_rules_unique
        ON sender_rules(COALESCE(account_id, '*'), LOWER(pattern), rule_type);

      CREATE TABLE IF NOT EXISTS action_batches (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        title TEXT NOT NULL,
        action_type TEXT NOT NULL,
        target_label TEXT,
        summary_reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_by TEXT NOT NULL DEFAULT 'agent',
        created_at TEXT NOT NULL,
        executed_at TEXT,
        undone_at TEXT,
        FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_batches_account_status
        ON action_batches(account_id, status, created_at DESC);

      CREATE TABLE IF NOT EXISTS action_batch_items (
        batch_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        folder TEXT NOT NULL,
        uid INTEGER NOT NULL,
        uidvalidity INTEGER NOT NULL,
        confidence REAL NOT NULL,
        tier TEXT NOT NULL DEFAULT 'tier1_decisions',
        category TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        excluded INTEGER NOT NULL DEFAULT 0,
        execution_state TEXT NOT NULL DEFAULT 'pending',
        result_uid INTEGER,
        original_folder TEXT NOT NULL,
        message_id TEXT,
        PRIMARY KEY (batch_id, folder, uid),
        FOREIGN KEY (batch_id) REFERENCES action_batches(id) ON DELETE CASCADE,
        FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS sync_metrics (
        account_id TEXT NOT NULL,
        window_date TEXT NOT NULL,
        bytes_downloaded INTEGER NOT NULL DEFAULT 0,
        headers_fetched INTEGER NOT NULL DEFAULT 0,
        bodies_fetched INTEGER NOT NULL DEFAULT 0,
        decisions_calls INTEGER NOT NULL DEFAULT 0,
        decisions_input_tokens INTEGER NOT NULL DEFAULT 0,
        decisions_cost_usd REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (account_id, window_date),
        FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mcp_activity (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_name TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        account_id TEXT,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      INSERT INTO schema_migrations (version, applied_at) VALUES (1, datetime('now'));
    `);
  }

  if (currentVersion < 2) {
    const tx = db.transaction(() => {
      db.exec(`
        ALTER TABLE accounts ADD COLUMN self_addresses_json TEXT NOT NULL DEFAULT '[]';
        UPDATE accounts SET delete_mode = 'trash' WHERE delete_mode != 'trash';

        ALTER TABLE folder_state ADD COLUMN full_sync_completed_uidvalidity INTEGER;
        ALTER TABLE folder_state ADD COLUMN full_sync_completed_at TEXT;

        ALTER TABLE messages ADD COLUMN decision_bucket TEXT;
        ALTER TABLE messages ADD COLUMN protected_reason TEXT;
        UPDATE messages SET decision_score = NULL, decision_tier = NULL, decision_bucket = NULL;

        DELETE FROM ephemeral_bodies;
        ALTER TABLE ephemeral_bodies ADD COLUMN uidvalidity INTEGER NOT NULL DEFAULT 0;

        ALTER TABLE action_batch_items ADD COLUMN result_uidvalidity INTEGER;
        ALTER TABLE action_batch_items ADD COLUMN dest_folder TEXT;
        ALTER TABLE action_batch_items ADD COLUMN gm_msgid TEXT;
        ALTER TABLE action_batch_items ADD COLUMN had_target_label_before INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE action_batch_items ADD COLUMN last_error TEXT;

        CREATE INDEX IF NOT EXISTS idx_messages_gm_msgid ON messages(account_id, gm_msgid);
        CREATE INDEX IF NOT EXISTS idx_batch_items_state ON action_batch_items(account_id, execution_state);

        INSERT INTO schema_migrations (version, applied_at) VALUES (2, datetime('now'));
      `);
    });
    tx();
  }

  if (currentVersion < 3) {
    const tx = db.transaction(() => {
      db.exec(`
        ALTER TABLE messages ADD COLUMN decision_action_type TEXT;
        INSERT INTO schema_migrations (version, applied_at) VALUES (3, datetime('now'));
      `);
    });
    tx();
  }

  if (currentVersion < 4) {
    const tx = db.transaction(() => {
      db.exec(`
        ALTER TABLE action_batches ADD COLUMN source_label TEXT;
        INSERT INTO schema_migrations (version, applied_at) VALUES (4, datetime('now'));
      `);
    });
    tx();
  }

  if (currentVersion < 5) {
    const tx = db.transaction(() => {
      db.exec(`
        ALTER TABLE action_batches ADD COLUMN allow_expired_auth_cleanup INTEGER NOT NULL DEFAULT 0;
        INSERT INTO schema_migrations (version, applied_at) VALUES (5, datetime('now'));
      `);
    });
    tx();
  }

  if (currentVersion < 6) {
    const tx = db.transaction(() => {
      db.exec(`
        ALTER TABLE messages ADD COLUMN has_attachments INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE messages ADD COLUMN attachment_names_json TEXT NOT NULL DEFAULT '[]';
        INSERT INTO schema_migrations (version, applied_at) VALUES (6, datetime('now'));
      `);
    });
    tx();
  }
}
