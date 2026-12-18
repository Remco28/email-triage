import type { SecretStore } from "./vault-local.ts";

/**
 * Thin Linux Secret Service adapter via `secret-tool` (libsecret).
 * Only selected when `secret-tool` and a desktop D-Bus session are available.
 */
export class LinuxKeyringSecretStore implements SecretStore {
  readonly backendName = "linux-libsecret";
  private readonly service = "email-triage";

  static isAvailable(): boolean {
    if (process.platform !== "linux") return false;
    if (!process.env["DBUS_SESSION_BUS_ADDRESS"]) return false;
    try {
      const check = Bun.spawnSync(["which", "secret-tool"]);
      return check.exitCode === 0;
    } catch {
      return false;
    }
  }

  async set(key: string, secret: string): Promise<void> {
    const proc = Bun.spawn(
      [
        "secret-tool",
        "store",
        `--label=Email Triage (${key})`,
        "service",
        this.service,
        "key",
        key,
      ],
      {
        stdin: new Response(secret),
        stdout: "pipe",
        stderr: "pipe",
      }
    );
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      const stderr = await new Response(proc.stderr).text();
      throw new Error(`secret-tool store failed: ${stderr.trim()}`);
    }
  }

  async get(key: string): Promise<string | null> {
    const proc = Bun.spawn(
      ["secret-tool", "lookup", "service", this.service, "key", key],
      { stdout: "pipe", stderr: "pipe" }
    );
    const [stdout, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    if (exitCode !== 0 || !stdout) return null;
    return stdout;
  }

  async delete(key: string): Promise<void> {
    const proc = Bun.spawn(
      ["secret-tool", "clear", "service", this.service, "key", key],
      { stdout: "pipe", stderr: "pipe" }
    );
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(
        `secret-tool clear failed (${exitCode}): ${stderr.trim()}`
      );
    }
    const remaining = await this.get(key);
    if (remaining !== null) {
      throw new Error(
        `secret-tool clear reported success but credential "${key}" still exists in keyring.`
      );
    }
  }

  async has(key: string): Promise<boolean> {
    const val = await this.get(key);
    return val !== null;
  }
}
