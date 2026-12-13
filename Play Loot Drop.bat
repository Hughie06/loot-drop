@echo off
rem Double-click to play: starts the local game server and opens it in your browser.
rem Close this window to stop the server.
cd /d "%~dp0"
if not exist node_modules\wrangler call npm.cmd install
start "" cmd /c "timeout /t 6 /nobreak >nul & start http://localhost:8787"
call npm.cmd run dev
