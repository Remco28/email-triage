param(
  [string]$InstallDir = "$env:LOCALAPPDATA\EmailTriage\bin",
  [switch]$NoStartMenu
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$DataDir = "$env:LOCALAPPDATA\EmailTriage"
$LedgerPath = Join-Path $DataDir "install-ledger.json"

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

$CreatedFiles = @()

# Create thin command shims
$CliCmd = Join-Path $InstallDir "email-triage.cmd"
"@echo off`r`nbun run `"$RepoRoot\src\cli.ts`" %*`r`n" | Set-Content -Encoding ASCII $CliCmd
$CreatedFiles += $CliCmd

$McpCmd = Join-Path $InstallDir "email-triage-mcp.cmd"
"@echo off`r`nbun run `"$RepoRoot\src\mcp\stdio-bridge.ts`" %*`r`n" | Set-Content -Encoding ASCII $McpCmd
$CreatedFiles += $McpCmd

# Optional user-level Start Menu shortcut launching the system tray app
if (-not $NoStartMenu) {
  $StartMenuDir = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
  $ShortcutPath = Join-Path $StartMenuDir "Email Triage.lnk"
  $WshShell = New-Object -ComObject WScript.Shell
  $Shortcut = $WshShell.CreateShortcut($ShortcutPath)
  $Shortcut.TargetPath = "powershell.exe"
  $Shortcut.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$RepoRoot\scripts\tray-windows.ps1`""
  $Shortcut.WorkingDirectory = $RepoRoot
  $Shortcut.Description = "Email Triage — Agent-Operated, Human-Approved Inbox Cleanup"
  $Shortcut.Save()
  $CreatedFiles += $ShortcutPath
}

$Ledger = @{
  schema = "clean-install-ledger/v1"
  installed_at = (Get-Date).ToString("o")
  install_dir = $InstallDir
  files = $CreatedFiles
} | ConvertTo-Json -Depth 4

$Ledger | Set-Content -Encoding UTF8 $LedgerPath
Write-Host "Installed Email Triage cleanly. Ledger recorded at $LedgerPath"
Write-Host "Add $InstallDir to your user PATH if you want to invoke 'email-triage' or 'email-triage-mcp' from any terminal."
