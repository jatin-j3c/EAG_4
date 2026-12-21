@echo off
rem Starts the Taskglow key proxy. Key file: %USERPROFILE%\.taskglow\.env
cd /d "%~dp0"
node proxy.js
pause
