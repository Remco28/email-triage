/**
 * Cross-platform browser opener for the local Web UI.
 * Handles Windows, WSL2 (opens Windows default browser via cmd.exe/explorer.exe), macOS, and Linux.
 */
export function openInBrowser(url: string): boolean {
  try {
    if (process.platform === "win32") {
      Bun.spawn(["cmd.exe", "/c", "start", "", url], {
        stdout: "ignore",
        stderr: "ignore",
      });
      return true;
    }
    if (process.platform === "darwin") {
      Bun.spawn(["open", url], { stdout: "ignore", stderr: "ignore" });
      return true;
    }
    // Check for WSL2
    if (process.env["WSL_DISTRO_NAME"]) {
      Bun.spawn(["cmd.exe", "/c", "start", "", url], {
        stdout: "ignore",
        stderr: "ignore",
      });
      return true;
    }
    Bun.spawn(["xdg-open", url], { stdout: "ignore", stderr: "ignore" });
    return true;
  } catch {
    return false;
  }
}
