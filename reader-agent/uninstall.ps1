# 2CQR reader agent: removes the setup made by install.ps1 (stops it and no longer starts it with Windows).
$ErrorActionPreference = 'Continue'
$dest = Join-Path $env:LOCALAPPDATA '2CQR\ReaderAgent'
Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path ([Environment]::GetFolderPath('Startup')) '2CQR Reader Agent.vbs')
Get-CimInstance Win32_Process -Filter "Name='wscript.exe'" | Where-Object { $_.CommandLine -match 'run-hidden.vbs|2CQR Reader Agent' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'ReaderAgent\\agent.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1
Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $dest
Write-Host "2CQR reader agent removed. It no longer starts with Windows." -ForegroundColor Green
