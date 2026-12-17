param(
  [switch]$PurgeData
)

$ErrorActionPreference = "Stop"
$DataDir = "$env:LOCALAPPDATA\EmailTriage"
$LedgerPath = Join-Path $DataDir "install-ledger.json"

if (Test-Path $LedgerPath) {
  $Ledger = Get-Content -Raw $LedgerPath | ConvertFrom-Json
  foreach ($file in $Ledger.files) {
    if (Test-Path $file) {
      Remove-Item -Force $file
      Write-Host "Removed $file"
    }
  }
  if ($Ledger.install_dir -and (Test-Path $Ledger.install_dir)) {
    $remaining = Get-ChildItem -Force $Ledger.install_dir
    if (-not $remaining) {
      Remove-Item -Force $Ledger.install_dir
      Write-Host "Removed empty directory $($Ledger.install_dir)"
    }
  }
  Remove-Item -Force $LedgerPath
}

if ($PurgeData -and (Test-Path $DataDir)) {
  Remove-Item -Recurse -Force $DataDir
  Write-Host "Purged user data directory $DataDir"
} else {
  Write-Host "Uninstalled cleanly. User data in $DataDir was preserved (pass -PurgeData to delete it)."
}
