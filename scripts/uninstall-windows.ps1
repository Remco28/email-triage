param(
  [switch]$PurgeData,
  [int]$Port = 4820
)

$ErrorActionPreference = "Stop"
$DataDir = "$env:LOCALAPPDATA\EmailTriage"
$LedgerPath = Join-Path $DataDir "install-ledger.json"
$TokenPath = Join-Path $DataDir "daemon.token"
$Marker = "REM managed-by: email-triage"

# Gracefully stop a running daemon before removing files (F23b-1)
if (Test-Path $TokenPath) {
  try {
    $Token = (Get-Content -Raw $TokenPath).Trim()
    if ($Token) {
      Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/api/shutdown" `
        -Headers @{ Authorization = "Bearer $Token"; "Content-Type" = "application/json" } `
        -Body "{}" -TimeoutSec 5 | Out-Null
      for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 300
        try {
          Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 1 | Out-Null
        } catch {
          break
        }
      }
    }
  } catch {}
}

if (Test-Path $LedgerPath) {
  $Ledger = Get-Content -Raw $LedgerPath | ConvertFrom-Json
  foreach ($file in $Ledger.files) {
    if (Test-Path $file) {
      if ($file.EndsWith(".cmd")) {
        $raw = Get-Content -Raw $file -ErrorAction SilentlyContinue
        if (-not ($raw -and $raw.Contains($Marker))) {
          Write-Warning "Skipping unmanaged file: $file"
          continue
        }
      }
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
