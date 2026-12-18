import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AppPaths } from "../shared/paths.ts";
import { ensureAppDirs } from "../shared/paths.ts";
import { WindowsDpapiSecretStore } from "./dpapi-win.ts";
import { LinuxKeyringSecretStore } from "./keyring-linux.ts";
import {
  atomicWriteFile,
  EncryptedVaultStore,
  MemorySecretStore,
  type SecretStore,
} from "./vault-local.ts";

export { EncryptedVaultStore, MemorySecretStore, type SecretStore };

export const GEMINI_API_KEY_SECRET = "google_decisions_api_key";

export function accountSecretKey(accountId: string): string {
  return `imap_account_${accountId}`;
}

/**
 * Selects the OS-appropriate encrypted secret store once at startup.
 * - Windows: DPAPI (CurrentUser scope)
 * - Desktop Linux with D-Bus + libsecret: secret-tool (unless EMAIL_TRIAGE_USE_VAULT=1)
 * - WSL2 / headless Linux / fallback: AES-256-GCM local vault (0600 master key)
 */
export function createSecretStore(paths: AppPaths): SecretStore {
  if (process.platform === "win32" && process.env["EMAIL_TRIAGE_USE_VAULT"] !== "1") {
    return new WindowsDpapiSecretStore(paths);
  }
  const vault = new EncryptedVaultStore(paths);
  if (process.env["EMAIL_TRIAGE_USE_VAULT"] === "1") {
    // Even when vault mode is forced, best-effort clear any prior Linux keyring entry on delete (R2-04)
    if (LinuxKeyringSecretStore.isAvailable()) {
      return new VaultWithKeyringCleanupStore(vault, new LinuxKeyringSecretStore());
    }
    return vault;
  }
  if (LinuxKeyringSecretStore.isAvailable()) {
    return new ResilientSecretStore(
      new LinuxKeyringSecretStore(),
      vault,
      join(paths.configDir, "pending-keyring-deletes.json"),
      paths
    );
  }
  return vault;
}

class VaultWithKeyringCleanupStore implements SecretStore {
  constructor(
    private readonly vault: SecretStore,
    private readonly keyring: SecretStore
  ) {}

  get backendName(): string {
    return this.vault.backendName;
  }

  set(key: string, secret: string): Promise<void> {
    return this.vault.set(key, secret);
  }

  get(key: string): Promise<string | null> {
    return this.vault.get(key);
  }

  async delete(key: string): Promise<void> {
    await this.vault.delete(key);
    try {
      await this.keyring.delete(key);
    } catch {
      // Best-effort cleanup of any legacy keyring entry when vault mode is forced
    }
  }

  has(key: string): Promise<boolean> {
    return this.vault.has(key);
  }
}

export class ResilientSecretStore implements SecretStore {
  private useFallback = false;

  constructor(
    private readonly primary: SecretStore,
    private readonly fallback: SecretStore,
    private readonly pendingDeletePath?: string,
    private readonly paths?: AppPaths
  ) {}

  get backendName(): string {
    return this.useFallback
      ? this.fallback.backendName
      : this.primary.backendName;
  }

  private readPendingDeletes(): Set<string> {
    if (!this.pendingDeletePath || !existsSync(this.pendingDeletePath)) {
      return new Set();
    }
    try {
      const parsed = JSON.parse(readFileSync(this.pendingDeletePath, "utf8"));
      if (Array.isArray(parsed)) {
        return new Set(parsed.filter((x): x is string => typeof x === "string"));
      }
    } catch {
      // ignore malformed tombstone file
    }
    return new Set();
  }

  private writePendingDeletes(keys: Set<string>): void {
    if (!this.pendingDeletePath) return;
    if (this.paths) ensureAppDirs(this.paths);
    atomicWriteFile(
      this.pendingDeletePath,
      JSON.stringify(Array.from(keys), null, 2),
      0o600
    );
  }

  private recordPendingDelete(key: string): void {
    const s = this.readPendingDeletes();
    if (!s.has(key)) {
      s.add(key);
      this.writePendingDeletes(s);
    }
  }

  private clearPendingDelete(key: string): void {
    const s = this.readPendingDeletes();
    if (s.delete(key)) {
      this.writePendingDeletes(s);
    }
  }

  async set(key: string, secret: string): Promise<void> {
    this.clearPendingDelete(key);
    if (!this.useFallback) {
      try {
        await this.primary.set(key, secret);
        return;
      } catch {
        this.useFallback = true;
      }
    }
    await this.fallback.set(key, secret);
  }

  async get(key: string): Promise<string | null> {
    // R3-03b: If a key was deleted while primary keyring was unavailable, never resurrect it!
    // Try to clear it from primary now; return null even if primary is still unreachable.
    const pending = this.readPendingDeletes();
    if (pending.has(key)) {
      try {
        await this.primary.delete(key);
        this.clearPendingDelete(key);
      } catch {
        // Primary still unavailable; keep tombstone and never return stale primary secret
      }
      return await this.fallback.get(key);
    }

    if (!this.useFallback) {
      try {
        const v = await this.primary.get(key);
        if (v !== null) return v;
      } catch {
        this.useFallback = true;
      }
    }
    return await this.fallback.get(key);
  }

  /**
   * Always attempts deletion from BOTH primary and fallback backends.
   * R3-03a/b: When the credential lived in the fallback vault (including after a daemon restart)
   * or fallback mode is active, a failed primary clear records a pending-delete tombstone (preventing
   * resurrection on keyring recovery) and warns instead of deadlocking account deletion!
   */
  async delete(key: string): Promise<void> {
    const existedInFallback = await this.fallback.has(key);
    let primaryErr: string | null = null;
    let fallbackErr: string | null = null;
    try {
      await this.primary.delete(key);
      this.clearPendingDelete(key);
    } catch (err) {
      primaryErr = `primary (${this.primary.backendName}): ${err instanceof Error ? err.message : String(err)}`;
    }
    try {
      await this.fallback.delete(key);
    } catch (err) {
      fallbackErr = `fallback (${this.fallback.backendName}): ${err instanceof Error ? err.message : String(err)}`;
    }
    if (fallbackErr) {
      const details = [primaryErr, fallbackErr].filter(Boolean).join("; ");
      throw new Error(`Incomplete credential deletion for "${key}": ${details}`);
    }
    if (primaryErr) {
      if (this.useFallback || existedInFallback) {
        this.recordPendingDelete(key);
        console.warn(
          `[email-triage] Primary secret backend unavailable during delete("${key}"); fallback vault entry removed and primary clear queued (${primaryErr}).`
        );
        return;
      }
      throw new Error(`Incomplete credential deletion for "${key}": ${primaryErr}`);
    }
  }

  async has(key: string): Promise<boolean> {
    const val = await this.get(key);
    return val !== null;
  }
}
