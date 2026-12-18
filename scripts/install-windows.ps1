param(
  [string]$InstallDir = "$env:LOCALAPPDATA\EmailTriage\bin",
  [switch]$NoStartMenu,
  [switch]$Force
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$DataDir = "$env:LOCALAPPDATA\EmailTriage"
$LedgerPath = Join-Path $DataDir "install-ledger.json"
$Marker = "REM managed-by: email-triage"

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

function Assert-ManagedOrMissing([string]$Path) {
  if ((Test-Path $Path) -and (-not $Force)) {
    $raw = Get-Content -Raw $Path -ErrorAction SilentlyContinue
    if (-not ($raw -and $raw.Contains($Marker))) {
      throw "Refusing to overwrite unmanaged existing file: $Path (pass -Force to override)"
    }
  }
}

$CreatedFiles = @()

$CliCmd = Join-Path $InstallDir "email-triage.cmd"
Assert-ManagedOrMissing $CliCmd
"@echo off`r`n$Marker`r`nbun run `"$RepoRoot\src\cli.ts`" %*`r`n" | Set-Content -Encoding ASCII $CliCmd
$CreatedFiles += $CliCmd

$McpCmd = Join-Path $InstallDir "email-triage-mcp.cmd"
Assert-ManagedOrMissing $McpCmd
"@echo off`r`n$Marker`r`nbun run `"$RepoRoot\src\mcp\stdio-bridge.ts`" %*`r`n" | Set-Content -Encoding ASCII $McpCmd
$CreatedFiles += $McpCmd

if (-not $NoStartMenu) {
  $StartMenuDir = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
  $ShortcutPath = Join-Path $StartMenuDir "Email Triage.lnk"
  $WshShell = New-Object -ComObject WScript.Shell
  $ShortcutMarker = "managed-by: email-triage"
  if ((Test-Path $ShortcutPath) -and (-not $Force)) {
    $Existing = $WshShell.CreateShortcut($ShortcutPath)
    if (-not ($Existing.Description -and $Existing.Description.Contains($ShortcutMarker))) {
      throw "Refusing to overwrite unmanaged Start Menu shortcut: $ShortcutPath (pass -Force to override)"
    }
  }
  $Shortcut = $WshShell.CreateShortcut($ShortcutPath)
  $Shortcut.TargetPath = "powershell.exe"
  $Shortcut.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$RepoRoot\scripts\tray-windows.ps1`""
  $Shortcut.WorkingDirectory = $RepoRoot
  $Shortcut.Description = "Email Triage — Agent-Operated, Human-Approved Inbox Cleanup ($ShortcutMarker)"
  $IconPath = Join-Path $RepoRoot "src\ui\favicon.ico"
  if (Test-Path $IconPath) {
    $Shortcut.IconLocation = "$IconPath,0"
  }
  $Shortcut.Save()
  $CreatedFiles += $ShortcutPath
}

# Merge prior ledger paths instead of overwriting
$AllFiles = @()
if (Test-Path $LedgerPath) {
  try {
    $Prev = Get-Content -Raw $LedgerPath | ConvertFrom-Json
    if ($Prev.files) { $AllFiles += $Prev.files }
  } catch {}
}
$AllFiles = @($AllFiles + $CreatedFiles | Select-Object -Unique)

$Ledger = @{
  schema = "clean-install-ledger/v1"
  installed_at = (Get-Date).ToString("o")
  install_dir = $InstallDir
  files = $AllFiles
} | ConvertTo-Json -Depth 4

$TmpLedger = "$LedgerPath.tmp.$PID"
$Ledger | Set-Content -Encoding UTF8 $TmpLedger
Move-Item -Force $TmpLedger $LedgerPath
Write-Host "Installed Email Triage cleanly. Ledger recorded at $LedgerPath"
Write-Host "Add $InstallDir to your user PATH if you want to invoke 'email-triage' or 'email-triage-mcp' from any terminal."
