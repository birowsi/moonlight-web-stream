@echo off
setlocal
set "MOONLIGHT_WEB_PACKAGE=%~dp0"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -Command "$ErrorActionPreference = 'Stop'; foreach ($name in 'web-server','streamer') { $path = Join-Path $env:MOONLIGHT_WEB_PACKAGE ($name + '.exe'); Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $path } | Stop-Process -Force }"
exit /b %errorlevel%
