@echo off
rem Double-click: removes the 2CQR card reader agent from this PC.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1"
pause
