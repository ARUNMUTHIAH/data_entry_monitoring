# Makes client/public/reader-setup.zip (served by the web app, so each PC can download the reader setup).
$ErrorActionPreference = 'Stop'
$src = $PSScriptRoot
$tmp = Join-Path ([IO.Path]::GetTempPath()) "2cqr-reader-setup-$PID"
$out = Join-Path $src '..\client\public\reader-setup.zip'
Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $tmp
New-Item -ItemType Directory -Force -Path "$tmp\2CQR Reader Setup\sdk" | Out-Null
foreach ($f in 'Install-Reader.cmd', 'Uninstall-Reader.cmd', 'install.ps1', 'uninstall.ps1', 'agent.js', 'package.json', 'pcsc.ps1', 'Pcsc.cs') { Copy-Item (Join-Path $src $f) "$tmp\2CQR Reader Setup" }
Copy-Item (Join-Path $src 'sdk\*') "$tmp\2CQR Reader Setup\sdk"
Compress-Archive -Force -Path "$tmp\2CQR Reader Setup" -DestinationPath $out
Remove-Item -Recurse -Force $tmp
Write-Host "Made $((Resolve-Path $out).Path)"
