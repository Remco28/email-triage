#!/usr/bin/env bun
import { openInBrowser } from "./platform/browser.ts";
import { startDaemon } from "./server/daemon.ts";

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1]) return args[idx + 1];
  return undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function printHelp(): void {
  console.log(`Email Triage v0.1.0 — Local-first, agent-operated, human-approved email cleanup

Usage:
  email-triage serve [--port 4820] [--open] [--data-dir <dir>]
      Start the local daemon (owns IMAP connections, SQLite cache, and Web UI).
      Pass --open to launch the Review UI in your default browser.

  email-triage status [--port 4820]
      Check whether the local daemon is running and print connection stats.

  email-triage open [--port 4820]
      Open the running Review UI in your default browser.

  email-triage-mcp [--connect http://127.0.0.1:4820] [--client "T3 Code"]
      Run the thin stdio MCP bridge for T3 Code, Claude Code, Codex, or Antigravity.
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "serve";

  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  const port = Number(
    parseFlag(args, "--port") ?? process.env["EMAIL_TRIAGE_PORT"] ?? 4820
  );
  const host = parseFlag(args, "--host") ?? "127.0.0.1";
  const dataDir = parseFlag(args, "--data-dir");

  if (cmd === "open") {
    const url = `http://${host}:${port}`;
    const ok = openInBrowser(url);
    console.log(ok ? `Opened ${url}` : `Open ${url} in your browser.`);
    return;
  }

  if (cmd === "status") {
    const url = `http://${host}:${port}/api/health`;
    try {
      const res = await fetch(url);
      const data = await res.json();
      console.log(JSON.stringify(data, null, 2));
    } catch {
      console.error(`Email Triage daemon is not running at http://${host}:${port}`);
      process.exit(1);
    }
    return;
  }

  if (cmd === "serve") {
    const daemon = await startDaemon({ port, host, dataDir });
    console.log(`Email Triage daemon listening at ${daemon.url}`);
    console.log(`Credential store: ${daemon.secrets.backendName}`);
    console.log(`Database: ${daemon.paths.dbPath}`);

    if (hasFlag(args, "--open")) {
      openInBrowser(daemon.url);
    }

    const shutdown = async () => {
      console.log("\nShutting down Email Triage daemon cleanly...");
      await daemon.stop();
      process.exit(0);
    };

    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

if (import.meta.main) {
  await main();
}
