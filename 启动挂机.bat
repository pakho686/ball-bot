@echo off
chcp 936 >nul
cd /d "%~dp0"
if not exist "runtime\node.exe" goto :no_runtime
set "PID="
if exist "bot.lock" set /p PID=<"bot.lock"
if not defined PID goto :launch
%SystemRoot%\System32\tasklist.exe /FI "PID eq %PID%" /NH 2>nul | %SystemRoot%\System32\findstr.exe /C:"%PID%" >nul
if errorlevel 1 goto :launch
echo 挂机已在运行中（PID %PID%），无需重复启动。
echo 看日志：logs 文件夹；要停止请双击 停止挂机.bat
ping -n 4 127.0.0.1 >nul
exit /b 0

:no_runtime
echo [错误] 缺少 runtime\node.exe，请把整个文件夹完整拷贝过来。
pause
exit /b 1

:launch
powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "Start-Process -FilePath '%~dp0runtime\node.exe' -ArgumentList '%~dp0bot.js' -WorkingDirectory '%~dp0' -WindowStyle Hidden"
ping -n 3 127.0.0.1 >nul
set "PID="
if exist "bot.lock" set /p PID=<"bot.lock"
echo 已启动后台挂机（PID %PID%），无窗口，关掉本黑框不影响。
echo 每 15 分钟自动领金币、领免费包，并买金/紫/绿色英雄包。
echo 日志：logs\bot-日期.log ；停止请双击 停止挂机.bat
ping -n 4 127.0.0.1 >nul
exit /b 0
