@echo off
chcp 936 >nul
cd /d "%~dp0"
set "NODE=%~dp0runtime\node.exe"
if not exist "%NODE%" set "NODE=node"
powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath '%NODE%' -ArgumentList 'logview.js','--open' -WorkingDirectory '%~dp0' -WindowStyle Hidden"
exit /b 0
