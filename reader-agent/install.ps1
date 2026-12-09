# 2CQR reader agent: one-time setup on an operator PC.
#
# After this, the agent starts by itself (hidden, no window) every time this user logs in to Windows, and starts
# again if it ever stops. Opening the 2CQR web app then finds the reader by itself: plug the reader in at any time
# and the page shows "Reader online" within a few seconds. Nothing to start by hand.
#
#   Double-click Install-Reader.cmd   (or: powershell -ExecutionPolicy Bypass -File install.ps1)
#   Run it "as administrator" too, to let Chrome and Edge reach the agent without asking (optional).
param([string]$Site = 'https://dataentry.2cqr.in')
$ErrorActionPreference = 'Stop'
$src = $PSScriptRoot
$dest = Join-Path $env:LOCALAPPDATA '2CQR\ReaderAgent'
$startup = [Environment]::GetFolderPath('Startup')
$launcher = Join-Path $dest 'run-hidden.vbs'
$link = Join-Path $startup '2CQR Reader Agent.vbs'

function Say($m, $c = 'Gray') { Write-Host $m -ForegroundColor $c }
Say "2CQR reader agent setup" Cyan

# 1. Node.js (the agent is a small Node program)
$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) {
  Say "Node.js is not installed. Installing it (Node.js LTS)..." Yellow
  if (Get-Command winget.exe -ErrorAction SilentlyContinue) {
    winget install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements | Out-Host
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    $node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
    if (-not $node -and (Test-Path "$env:ProgramFiles\nodejs\node.exe")) { $node = "$env:ProgramFiles\nodejs\node.exe" }
  }
  if (-not $node) { Say "Could not install Node.js. Install it from https://nodejs.org (LTS), then run this setup again." Red; exit 1 }
}
Say "Node.js: $node"

# 2. Copy the agent to a fixed place (the downloaded folder can then be deleted)
# Stop a copy already running (its hidden launcher first, so it does not start it again)
Get-CimInstance Win32_Process -Filter "Name='wscript.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'run-hidden.vbs|2CQR Reader Agent' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'ReaderAgent\\agent.js|reader-agent[\\/]agent.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
New-Item -ItemType Directory -Force -Path $dest | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $dest 'sdk') | Out-Null
foreach ($f in 'agent.js', 'package.json', 'pcsc.ps1', 'Pcsc.cs', 'uninstall.ps1') { Copy-Item -Force (Join-Path $src $f) $dest }
Copy-Item -Force (Join-Path $src 'sdk\*') (Join-Path $dest 'sdk')
Say "Agent copied to $dest"

# 3. Hidden launcher: runs the agent with no window and starts it again if it stops
$agent = Join-Path $dest 'agent.js'
@"
' 2CQR reader agent: runs hidden, restarts if it stops. Made by install.ps1.
Set sh = CreateObject("WScript.Shell")
sh.Environment("PROCESS")("READER_AGENT_ORIGINS") = "$Site"
sh.Environment("PROCESS")("READER_AGENT_HIDDEN") = "1"
Do
  sh.Run """$node"" ""$agent""", 0, True
  WScript.Sleep 10000
Loop
"@ | Set-Content -Encoding ASCII -LiteralPath $launcher

# 4. Start with Windows (this user's Startup folder: no administrator needed)
Copy-Item -Force $launcher $link
Say "Starts by itself at every Windows login ($link)"

# 5. Optional, needs administrator: let Chrome and Edge reach the agent on this PC without asking
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($admin) {
  foreach ($k in 'HKLM:\SOFTWARE\Policies\Google\Chrome\LocalNetworkAccessAllowedForUrls', 'HKLM:\SOFTWARE\Policies\Microsoft\Edge\LocalNetworkAccessAllowedForUrls') {
    New-Item -Force -Path $k | Out-Null
    $names = (Get-Item $k).Property
    $have = $names | Where-Object { (Get-ItemPropertyValue $k $_) -eq $Site }
    if (-not $have) { $n = 1; while ($names -contains "$n") { $n++ }; New-ItemProperty -Force -Path $k -Name "$n" -Value $Site -PropertyType String | Out-Null }
  }
  Say "Chrome and Edge may use the agent from $Site without asking."
} else {
  Say "Tip: the first time, the browser may ask to allow '$Site' to use devices on your local network. Click Allow." Yellow
}

# 6. Start it now
Start-Process wscript.exe -ArgumentList "`"$launcher`"" -WindowStyle Hidden
Start-Sleep -Seconds 4
try {
  $s = Invoke-RestMethod -Uri 'http://127.0.0.1:47800/status' -TimeoutSec 5
  if ($s.online) { Say "Done. Reader found: $($s.reader). Open the 2CQR web app; it shows 'Reader online'." Green }
  else { Say "Done. The agent is running. Plug in the card reader; the web app shows 'Reader online' by itself." Green }
} catch { Say "Set up, but the agent did not answer yet. Restart the PC, or see $dest\agent.log." Yellow }
