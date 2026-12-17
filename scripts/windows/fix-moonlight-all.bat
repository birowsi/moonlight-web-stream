@echo off
setlocal
set "FIX_MOONLIGHT_SCRIPT=%~dp0fix-moonlight-all.ps1"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -Command "$exe = Join-Path $PSHOME 'powershell.exe'; $arguments = '-NoProfile -ExecutionPolicy Bypass -File ' + [char]34 + $env:FIX_MOONLIGHT_SCRIPT + [char]34; try { $child = Start-Process -FilePath $exe -Verb RunAs -ArgumentList $arguments -Wait -PassThru -ErrorAction Stop; exit $child.ExitCode } catch { Write-Error $_; exit 1 }"
if errorlevel 1 (
    echo Moonlight repair failed. Check fix-moonlight-all.log.
    pause
    exit /b 1
)
