#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { openInBrowser } from "./platform/browser.ts";
import { startDaemon } from "./server/daemon.ts";
import { resolveAppPaths } from "./shared/paths.ts";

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
  email-triage [serve] [--port 4820] [--open] [--data-dir <dir>] [--stdin-control]
      Start the local daemon on loopback (127.0.0.1). Start this yourself (never via an AI agent).
      Prints a one-time Human UI Unlock Code required to unlock the Review UI.
      Pass --open to launch the Review UI in your default browser.
      Pass --stdin-control (used by the Windows tray) to accept unlock-code / shutdown over stdin.

  email-triage status [--port 4820]
      Check whether the local daemon is running.

  email-triage stop [--port 4820] [--data-dir <dir>]
      Gracefully drain active operations and stop the running local daemon.

  email-triage open [--port 4820]
      Open the running Review UI in your default browser.

  email-triage-mcp [--connect http://127.0.0.1:4820] [--client "T3 Code"]
      Run the thin stdio MCP bridge for T3 Code, Claude Code, Codex, or Antigravity.
`);
}

function assertLoopbackHost(host: string): string {
  const h = host.trim().toLowerCase();
  if (h === "127.0.0.1" || h === "localhost" || h === "::1") return h;
  console.error(
    `Error: --host must be a loopback address (127.0.0.1, localhost, or ::1). Got "${host}".`
  );
  process.exit(1);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const firstArg = args[0];
  const cmd =
    !firstArg ||
    (firstArg.startsWith("-") && firstArg !== "-h" && firstArg !== "--help")
      ? "serve"
      : firstArg;

  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  const port = Number(
    parseFlag(args, "--port") ?? process.env["EMAIL_TRIAGE_PORT"] ?? 4820
  );
  const host = assertLoopbackHost(parseFlag(args, "--host") ?? "127.0.0.1");
  const hostDisplay = host === "::1" ? "[::1]" : host;
  const dataDir = parseFlag(args, "--data-dir");

  if (cmd === "open") {
    const url = `http://${hostDisplay}:${port}`;
    const ok = openInBrowser(url);
    console.log(ok ? `Opened ${url}` : `Open ${url} in your browser.`);
    return;
  }

  if (cmd === "status") {
    const url = `http://${hostDisplay}:${port}/api/health`;
    try {
      const res = await fetch(url);
      const data = await res.json();
      console.log(JSON.stringify(data, null, 2));
    } catch {
      console.error(
        `Email Triage daemon is not running at http://${hostDisplay}:${port}`
      );
      process.exit(1);
    }
    return;
  }

  if (cmd === "stop") {
    const paths = resolveAppPaths(dataDir);
    const token = existsSync(paths.tokenPath)
      ? readFileSync(paths.tokenPath, "utf8").trim()
      : "";
    if (!token) {
      console.error("No daemon token found; daemon does not appear to be running.");
      process.exit(1);
    }
    try {
      const res = await fetch(`http://${hostDisplay}:${port}/api/shutdown`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: "{}",
      });
      if (!res.ok) {
        const body = await res.text();
        console.error(`Shutdown request failed (${res.status}): ${body}`);
        process.exit(1);
      }
      console.log("Graceful shutdown requested.");
    } catch {
      console.error(
        `Could not reach Email Triage daemon at http://${hostDisplay}:${port}`
      );
      process.exit(1);
    }
    return;
  }

  if (cmd === "serve") {
    const stdinControl = hasFlag(args, "--stdin-control");
    let suppliedUnlockCode: string | undefined;
    let rl: ReturnType<typeof createInterface> | null = null;

    if (stdinControl) {
      rl = createInterface({ input: process.stdin });
      suppliedUnlockCode = await new Promise<string | undefined>((resolveCode) => {
        const timer = setTimeout(() => resolveCode(undefined), 3000);
        rl!.once("line", (line) => {
          clearTimeout(timer);
          const trimmed = line.trim();
          if (trimmed.toLowerCase().startsWith("unlock-code ")) {
            resolveCode(trimmed.slice("unlock-code ".length).trim());
          } else {
            resolveCode(undefined);
          }
        });
        rl!.once("close", () => {
          clearTimeout(timer);
          resolveCode(undefined);
        });
      });
    }

    let shuttingDown = false;
    let daemonRef: Awaited<ReturnType<typeof startDaemon>> | null = null;

    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log("\nShutting down Email Triage daemon cleanly...");
      rl?.close();
      await daemonRef?.stop();
      process.exit(0);
    };

    const daemon = await startDaemon({
      port,
      host,
      dataDir,
      uiUnlockCode: suppliedUnlockCode,
      onShutdownRequested: () => void shutdown(),
    });
    daemonRef = daemon;

    console.log(`Email Triage daemon listening at ${daemon.url}`);
    console.log(`Human UI Unlock Code: ${daemon.uiUnlockCode}`);
    console.log(`Credential store: ${daemon.secrets.backendName}`);
    console.log(`Database: ${daemon.paths.dbPath}`);

    if (hasFlag(args, "--open")) {
      openInBrowser(daemon.url);
    }

    if (stdinControl && rl) {
      rl.on("line", (line) => {
        if (line.trim().toLowerCase() === "shutdown") {
          void shutdown();
        }
      });
      // If the tray launcher exits or crashes, stdin closes -> daemon exits cleanly instead of orphaning!
      rl.on("close", () => {
        void shutdown();
      });
    }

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
