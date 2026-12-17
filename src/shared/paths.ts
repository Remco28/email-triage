import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";

export interface AppPaths {
  dataDir: string;
  configDir: string;
  dbPath: string;
  vaultPath: string;
  vaultKeyPath: string;
  tokenPath: string;
  ledgerPath: string;
}

export function resolveAppPaths(overrideDataDir?: string): AppPaths {
  const custom = overrideDataDir ?? process.env["EMAIL_TRIAGE_DATA_DIR"];
  let dataDir: string;
  let configDir: string;

  if (custom) {
    dataDir = custom;
    configDir = custom;
  } else if (process.platform === "win32") {
    const localAppData =
      process.env["LOCALAPPDATA"] ?? join(homedir(), "AppData", "Local");
    dataDir = join(localAppData, "EmailTriage");
    configDir = dataDir;
  } else if (process.platform === "darwin") {
    dataDir = join(homedir(), "Library", "Application Support", "email-triage");
    configDir = dataDir;
  } else {
    const xdgData =
      process.env["XDG_DATA_HOME"] ?? join(homedir(), ".local", "share");
    const xdgConfig =
      process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config");
    dataDir = join(xdgData, "email-triage");
    configDir = join(xdgConfig, "email-triage");
  }

  return {
    dataDir,
    configDir,
    dbPath: join(dataDir, "staging.db"),
    vaultPath: join(configDir, "vault.enc.json"),
    vaultKeyPath: join(configDir, "vault.key"),
    tokenPath: join(configDir, "daemon.token"),
    ledgerPath: join(configDir, "install-ledger.json"),
  };
}

export function ensureAppDirs(paths: AppPaths): void {
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.configDir, { recursive: true, mode: 0o700 });
}
