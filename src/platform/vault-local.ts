import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import type { AppPaths } from "../shared/paths.ts";
import { ensureAppDirs } from "../shared/paths.ts";

export interface SecretStore {
  readonly backendName: string;
  set(key: string, secret: string): Promise<void>;
  get(key: string): Promise<string | null>;
  delete(key: string): Promise<void>;
  has(key: string): Promise<boolean>;
}

/**
 * In-memory fake for isolated unit and integration tests.
 */
export class MemorySecretStore implements SecretStore {
  readonly backendName = "memory-fake";
  private readonly map = new Map<string, string>();

  async set(key: string, secret: string): Promise<void> {
    this.map.set(key, secret);
  }

  async get(key: string): Promise<string | null> {
    return this.map.get(key) ?? null;
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }

  async has(key: string): Promise<boolean> {
    return this.map.has(key);
  }
}

interface EncryptedEntry {
  iv: string;
  tag: string;
  ct: string;
}

/**
 * AES-256-GCM encrypted file vault.
 * Used as the clean fallback on WSL2 / headless Linux when no desktop keyring daemon is available.
 * Key file is created with mode 0600 (owner read/write only).
 */
export class EncryptedVaultStore implements SecretStore {
  readonly backendName = "encrypted-vault-aes256gcm";

  constructor(private readonly paths: AppPaths) {}

  private getOrCreateMasterKey(): Buffer {
    ensureAppDirs(this.paths);
    if (existsSync(this.paths.vaultKeyPath)) {
      const hex = readFileSync(this.paths.vaultKeyPath, "utf8").trim();
      const buf = Buffer.from(hex, "hex");
      if (buf.length === 32) return buf;
    }
    const key = randomBytes(32);
    writeFileSync(this.paths.vaultKeyPath, key.toString("hex"), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      chmodSync(this.paths.vaultKeyPath, 0o600);
    } catch {
      // chmod may be a no-op on some Windows filesystems
    }
    return key;
  }

  private readVault(): Record<string, EncryptedEntry> {
    if (!existsSync(this.paths.vaultPath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.paths.vaultPath, "utf8"));
      return typeof parsed === "object" && parsed !== null
        ? (parsed as Record<string, EncryptedEntry>)
        : {};
    } catch {
      return {};
    }
  }

  private writeVault(vault: Record<string, EncryptedEntry>): void {
    ensureAppDirs(this.paths);
    writeFileSync(this.paths.vaultPath, JSON.stringify(vault, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      chmodSync(this.paths.vaultPath, 0o600);
    } catch {
      // ignore
    }
  }

  async set(key: string, secret: string): Promise<void> {
    const masterKey = this.getOrCreateMasterKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", masterKey, iv);
    const ct = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    const vault = this.readVault();
    vault[key] = {
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ct: ct.toString("base64"),
    };
    this.writeVault(vault);
  }

  async get(key: string): Promise<string | null> {
    const vault = this.readVault();
    const entry = vault[key];
    if (!entry) return null;
    const masterKey = this.getOrCreateMasterKey();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      masterKey,
      Buffer.from(entry.iv, "base64")
    );
    decipher.setAuthTag(Buffer.from(entry.tag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(entry.ct, "base64")),
      decipher.final(),
    ]);
    return plain.toString("utf8");
  }

  async delete(key: string): Promise<void> {
    const vault = this.readVault();
    if (key in vault) {
      delete vault[key];
      this.writeVault(vault);
    }
  }

  async has(key: string): Promise<boolean> {
    const vault = this.readVault();
    return key in vault;
  }
}
