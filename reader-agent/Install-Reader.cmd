@echo off
rem Double-click: sets up the 2CQR card reader agent so it starts by itself with Windows.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
pause
