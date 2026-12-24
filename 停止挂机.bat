@echo off
chcp 936 >nul
cd /d "%~dp0"
set "PID="
if exist "bot.lock" set /p PID=<"bot.lock"
if defined PID goto :kill
echo 当前没有检测到运行中的挂机进程。
ping -n 4 127.0.0.1 >nul
exit /b 0

:kill
%SystemRoot%\System32\taskkill.exe /PID %PID% /T /F >nul 2>nul
if exist "bot.lock" del /q "bot.lock" >nul 2>nul
echo 已停止挂机（PID %PID%）。
ping -n 4 127.0.0.1 >nul
exit /b 0
