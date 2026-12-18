param(
  [int]$Port = 4820,
  [string]$AppDir = $PSScriptRoot
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$RootDir = Split-Path -Parent $AppDir
$Url = "http://127.0.0.1:$Port"

# Generate 32-bit random unlock code in memory (passed strictly over stdin, never CLI args/env/disk)
$rng = New-Object System.Security.Cryptography.RNGCryptoServiceProvider
$bytes = New-Object byte[] 4
$rng.GetBytes($bytes)
$rng.Dispose()
$hex = ($bytes | ForEach-Object { $_.ToString("X2") }) -join ""
$UnlockCode = "$($hex.Substring(0,4))-$($hex.Substring(4,4))"

# Start the local Email Triage daemon with stdin control pipe (F23a, A4, A5)
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = "bun"
$psi.Arguments = "run `"$RootDir\src\cli.ts`" serve --port $Port --stdin-control"
$psi.WorkingDirectory = $RootDir
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardInput = $true
$daemonProc = [System.Diagnostics.Process]::Start($psi)

# Deliver unlock code over private stdin pipe
$daemonProc.StandardInput.WriteLine("unlock-code $UnlockCode")
$daemonProc.StandardInput.Flush()

# Wait briefly for health endpoint before opening browser
for ($i = 0; $i -lt 30; $i++) {
  try {
    Invoke-RestMethod -Uri "$Url/api/health" -TimeoutSec 1 | Out-Null
    break
  } catch {
    Start-Sleep -Milliseconds 200
  }
}

Start-Process $Url

$tray = New-Object System.Windows.Forms.NotifyIcon
$IconPath = Join-Path $RootDir "src\ui\favicon.ico"
$customIcon = $null
if (Test-Path $IconPath) {
  try {
    $customIcon = New-Object System.Drawing.Icon($IconPath)
    $tray.Icon = $customIcon
  } catch {
    $tray.Icon = [System.Drawing.SystemIcons]::Application
  }
} else {
  $tray.Icon = [System.Drawing.SystemIcons]::Application
}
$tray.Text = "Email Triage ($Url)"
$tray.Visible = $true
$tray.ShowBalloonTip(5000, "Email Triage Ready", "Use tray menu > Show Unlock Code to unlock the Review UI.", [System.Windows.Forms.ToolTipIcon]::Info)

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$openItem = $menu.Items.Add("Open Review UI")
$openItem.Add_Click({ Start-Process $Url })

$codeItem = $menu.Items.Add("Show Unlock Code")
$codeItem.Add_Click({
  [System.Windows.Forms.MessageBox]::Show(
    "Human UI Unlock Code: $UnlockCode`r`n`r`nEnter this 8-character code in the Review UI (kept in RAM only; not copied to the clipboard).",
    "Email Triage Unlock Code",
    [System.Windows.Forms.MessageBoxButtons]::OK,
    [System.Windows.Forms.MessageBoxIcon]::Information
  ) | Out-Null
})

$exitItem = $menu.Items.Add("Exit Email Triage")
$exitItem.Add_Click({
  $tray.Visible = $false
  $tray.Dispose()
  if ($customIcon) { $customIcon.Dispose() }
  if ($daemonProc -and -not $daemonProc.HasExited) {
    try {
      # Graceful shutdown over stdin pipe so active IMAP chunks drain and persist undo records!
      $daemonProc.StandardInput.WriteLine("shutdown")
      $daemonProc.StandardInput.Flush()
      $daemonProc.StandardInput.Close()
    } catch {}
    if (-not $daemonProc.WaitForExit(60000)) {
      try { $daemonProc.Kill() } catch {}
    }
  }
  [System.Windows.Forms.Application]::Exit()
})

$tray.ContextMenuStrip = $menu
$tray.Add_DoubleClick({ Start-Process $Url })

[System.Windows.Forms.Application]::Run()
