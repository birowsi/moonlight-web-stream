@echo off
taskkill /im streamer.exe /f >nul 2>&1
timeout /t 5 /nobreak >nul
taskkill /im web-server.exe /f >nul 2>&1
