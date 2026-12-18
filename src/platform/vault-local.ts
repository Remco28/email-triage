import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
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
 * Atomic, owner-only file replacement (`wx` temp file -> fsync -> rename).
 * Retries rename briefly on Windows EPERM/EBUSY (AV scanners holding handles).
 */
export function atomicWriteFile(
  targetPath: string,
  content: string,
  mode = 0o600
): void {
  const dir = dirname(targetPath);
  const tmpPath = join(
    dir,
    `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`
  );
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, "wx", mode);
    writeSync(fd, content, 0, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    try {
      chmodSync(tmpPath, mode);
    } catch {
      // chmod may be a no-op on Windows filesystems
    }
    let lastErr: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        renameSync(tmpPath, targetPath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EPERM" && code !== "EBUSY") throw err;
        // Brief synchronous spin for Windows AV handle release
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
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

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

function isValidEncryptedEntry(v: unknown): v is EncryptedEntry {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o["iv"] === "string" &&
    typeof o["tag"] === "string" &&
    typeof o["ct"] === "string"
  );
}

/**
 * AES-256-GCM encrypted file vault.
 * Used as the default on WSL2 / headless Linux when no desktop keyring daemon is available.
 * Key file is created atomically with mode 0600 (owner read/write only).
 * Corrupt key or vault files throw explicitly instead of being silently clobbered (F25).
 */
export class EncryptedVaultStore implements SecretStore {
  readonly backendName = "encrypted-vault-aes256gcm";

  constructor(private readonly paths: AppPaths) {}

  private getOrCreateMasterKey(allowCreate: boolean): Buffer {
    ensureAppDirs(this.paths);
    if (existsSync(this.paths.vaultKeyPath)) {
      const hex = readFileSync(this.paths.vaultKeyPath, "utf8").trim();
      if (!HEX_64_RE.test(hex)) {
        throw new Error(
          `Vault key file "${this.paths.vaultKeyPath}" is corrupted (expected 64 hex chars). Refusing to overwrite it; move it aside to reset.`
        );
      }
      return Buffer.from(hex, "hex");
    }

    // Never generate a fresh replacement key if an encrypted vault already exists!
    if (existsSync(this.paths.vaultPath)) {
      throw new Error(
        `Vault file "${this.paths.vaultPath}" exists but key file "${this.paths.vaultKeyPath}" is missing. Refusing to generate a new key that would invalidate stored credentials.`
      );
    }

    if (!allowCreate) {
      throw new Error(
        `Vault key file "${this.paths.vaultKeyPath}" does not exist.`
      );
    }

    const key = randomBytes(32);
    atomicWriteFile(this.paths.vaultKeyPath, key.toString("hex"), 0o600);
    return key;
  }

  private readVault(): Record<string, EncryptedEntry> {
    if (!existsSync(this.paths.vaultPath)) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.paths.vaultPath, "utf8"));
    } catch {
      throw new Error(
        `Encrypted vault "${this.paths.vaultPath}" contains invalid JSON. Refusing to overwrite; move it aside to reset.`
      );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(
        `Encrypted vault "${this.paths.vaultPath}" has an unexpected shape. Refusing to overwrite.`
      );
    }
    const rec = parsed as Record<string, unknown>;
    for (const [k, v] of Object.entries(rec)) {
      if (!isValidEncryptedEntry(v)) {
        throw new Error(
          `Encrypted vault entry "${k}" in "${this.paths.vaultPath}" is malformed. Refusing to overwrite.`
        );
      }
    }
    return rec as Record<string, EncryptedEntry>;
  }

  private writeVault(vault: Record<string, EncryptedEntry>): void {
    ensureAppDirs(this.paths);
    atomicWriteFile(this.paths.vaultPath, JSON.stringify(vault, null, 2), 0o600);
  }

  async set(key: string, secret: string): Promise<void> {
    const vault = this.readVault();
    const masterKey = this.getOrCreateMasterKey(true);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", masterKey, iv);
    const ct = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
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
    const masterKey = this.getOrCreateMasterKey(false);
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
