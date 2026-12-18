import type { AppPaths } from "../shared/paths.ts";
import { WindowsDpapiSecretStore } from "./dpapi-win.ts";
import { LinuxKeyringSecretStore } from "./keyring-linux.ts";
import {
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
    return new ResilientSecretStore(new LinuxKeyringSecretStore(), vault);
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
    private readonly fallback: SecretStore
  ) {}

  get backendName(): string {
    return this.useFallback
      ? this.fallback.backendName
      : this.primary.backendName;
  }

  async set(key: string, secret: string): Promise<void> {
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
   * When fallback mode is already active (broken/missing desktop keyring daemon) and fallback
   * deletion succeeds, warns rather than permanently deadlocking account removal (R2-04).
   */
  async delete(key: string): Promise<void> {
    let primaryErr: string | null = null;
    let fallbackErr: string | null = null;
    try {
      await this.primary.delete(key);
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
      if (this.useFallback) {
        console.warn(
          `[email-triage] Primary secret backend unavailable during delete("${key}"); fallback vault entry was removed (${primaryErr}).`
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
