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
  if (process.env["EMAIL_TRIAGE_USE_VAULT"] === "1") {
    return new EncryptedVaultStore(paths);
  }
  if (process.platform === "win32") {
    return new WindowsDpapiSecretStore(paths);
  }
  if (LinuxKeyringSecretStore.isAvailable()) {
    return new ResilientSecretStore(
      new LinuxKeyringSecretStore(),
      new EncryptedVaultStore(paths)
    );
  }
  return new EncryptedVaultStore(paths);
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
   * F23c: Always attempts deletion from BOTH primary and fallback backends,
   * even after fallback mode activated, and surfaces any incomplete cleanup error.
   */
  async delete(key: string): Promise<void> {
    const errors: string[] = [];
    try {
      await this.primary.delete(key);
    } catch (err) {
      errors.push(
        `primary (${this.primary.backendName}): ${err instanceof Error ? err.message : String(err)}`
      );
    }
    try {
      await this.fallback.delete(key);
    } catch (err) {
      errors.push(
        `fallback (${this.fallback.backendName}): ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (errors.length > 0) {
      throw new Error(`Incomplete credential deletion for "${key}": ${errors.join("; ")}`);
    }
  }

  async has(key: string): Promise<boolean> {
    const val = await this.get(key);
    return val !== null;
  }
}
