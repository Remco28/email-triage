import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppPaths } from "../shared/paths.ts";
import { ensureAppDirs } from "../shared/paths.ts";
import type { SecretStore } from "./vault-local.ts";

/**
 * Thin Windows DPAPI adapter (CurrentUser scope).
 * Passes plaintext strictly over stdin (never command-line arguments) to PowerShell
 * System.Security.Cryptography.ProtectedData and stores only base64 DPAPI blobs on disk.
 */
export class WindowsDpapiSecretStore implements SecretStore {
  readonly backendName = "windows-dpapi";
  private readonly storePath: string;

  constructor(private readonly paths: AppPaths) {
    this.storePath = join(paths.configDir, "dpapi-secrets.json");
  }

  private readMap(): Record<string, string> {
    if (!existsSync(this.storePath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.storePath, "utf8"));
      return typeof parsed === "object" && parsed !== null
        ? (parsed as Record<string, string>)
        : {};
    } catch {
      return {};
    }
  }

  private writeMap(map: Record<string, string>): void {
    ensureAppDirs(this.paths);
    writeFileSync(this.storePath, JSON.stringify(map, null, 2), "utf8");
  }

  private async runPowerShell(script: string, stdinText: string): Promise<string> {
    const proc = Bun.spawn(
      ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
      {
        stdin: new Response(stdinText),
        stdout: "pipe",
        stderr: "pipe",
      }
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`Windows DPAPI failed (${exitCode}): ${stderr.trim()}`);
    }
    return stdout.trim();
  }

  async set(key: string, secret: string): Promise<void> {
    const script = [
      "Add-Type -AssemblyName System.Security;",
      "$raw = [Console]::In.ReadToEnd();",
      "$bytes = [System.Text.Encoding]::UTF8.GetBytes($raw);",
      "$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
      "[Convert]::ToBase64String($enc)",
    ].join(" ");
    const blob = await this.runPowerShell(script, secret);
    const map = this.readMap();
    map[key] = blob;
    this.writeMap(map);
  }

  async get(key: string): Promise<string | null> {
    const map = this.readMap();
    const blob = map[key];
    if (!blob) return null;
    const script = [
      "Add-Type -AssemblyName System.Security;",
      "$b64 = [Console]::In.ReadToEnd().Trim();",
      "$bytes = [Convert]::FromBase64String($b64);",
      "$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
      "[System.Text.Encoding]::UTF8.GetString($dec)",
    ].join(" ");
    return await this.runPowerShell(script, blob);
  }

  async delete(key: string): Promise<void> {
    const map = this.readMap();
    if (key in map) {
      delete map[key];
      this.writeMap(map);
    }
  }

  async has(key: string): Promise<boolean> {
    const map = this.readMap();
    return key in map;
  }
}
