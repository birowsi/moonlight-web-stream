@echo off
schtasks /run /tn "MoonlightWebServer" >nul 2>&1
if errorlevel 1 (
    cd /d "%~dp0"
    start "" /min "%~dp0web-server.exe"
)
