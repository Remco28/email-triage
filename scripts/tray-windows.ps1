param(
  [int]$Port = 4820,
  [string]$AppDir = $PSScriptRoot
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$RootDir = Split-Path -Parent $AppDir
$Url = "http://127.0.0.1:$Port"

# Start the local Email Triage daemon in the background (hidden window)
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = "bun"
$psi.Arguments = "run `"$RootDir\src\cli.ts`" serve --port $Port"
$psi.WorkingDirectory = $RootDir
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$daemonProc = [System.Diagnostics.Process]::Start($psi)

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
$tray.Icon = [System.Drawing.SystemIcons]::Application
$tray.Text = "Email Triage ($Url)"
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$openItem = $menu.Items.Add("Open Review UI")
$openItem.Add_Click({ Start-Process $Url })

$exitItem = $menu.Items.Add("Exit Email Triage")
$exitItem.Add_Click({
  $tray.Visible = $false
  $tray.Dispose()
  if ($daemonProc -and -not $daemonProc.HasExited) {
    try { $daemonProc.Kill() } catch {}
  }
  [System.Windows.Forms.Application]::Exit()
})

$tray.ContextMenuStrip = $menu
$tray.Add_DoubleClick({ Start-Process $Url })

[System.Windows.Forms.Application]::Run()
