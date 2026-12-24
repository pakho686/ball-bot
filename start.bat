@echo off
chcp 65001 >nul
cd /d "%~dp0"
title ball1 market bot
set "NODE="
if exist "%~dp0runtime\node.exe" set "NODE=%~dp0runtime\node.exe"
if not defined NODE where node >nul 2>nul && set "NODE=node"
if not defined NODE if exist "%USERPROFILE%\.workbuddy\binaries\node\versions\22.23.4-6\node.exe" set "NODE=%USERPROFILE%\.workbuddy\binaries\node\versions\22.23.4-6\node.exe"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE (
  echo [ERROR] node.exe not found. Install Node.js or edit the NODE path in this bat.
  pause
  exit /b 1
)
"%NODE%" bot.js
echo.
echo [bot exited]
pause
