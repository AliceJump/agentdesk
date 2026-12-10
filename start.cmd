@echo off
setlocal
title AgentDesk
chcp 65001 >nul
cd /d "%~dp0"
if not defined AGENTDESK_NODE if exist "%~dp0runtime\node.exe" set "AGENTDESK_NODE=%~dp0runtime\node.exe"
if not defined AGENTDESK_NODE if exist "%~dp0node-path.txt" set /p AGENTDESK_NODE=<"%~dp0node-path.txt"
if not defined AGENTDESK_NODE for /f "delims=" %%N in ('where node.exe 2^>nul') do if not defined AGENTDESK_NODE set "AGENTDESK_NODE=%%N"
if not defined AGENTDESK_NODE (
  echo Node.js 22.15 or newer is required. Install Node.js, set AGENTDESK_NODE, or write path to node-path.txt.
  pause
  exit /b 1
)
"%AGENTDESK_NODE%" --disable-warning=ExperimentalWarning src\server.mjs --open
if errorlevel 1 pause
