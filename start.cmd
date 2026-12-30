@echo off
setlocal
cd /d "%~dp0" || exit /b 1
node scripts\start-windows.mjs
exit /b %errorlevel%
