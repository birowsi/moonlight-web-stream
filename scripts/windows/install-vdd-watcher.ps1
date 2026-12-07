$ErrorActionPreference = "Stop"

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Error "관리자 권한으로 실행해야 합니다. install-vdd-watcher.bat 를 실행해 주세요."
    exit 1
}

$taskName = "MoonlightWebVddWatcher"
$watcherScript = Join-Path $PSScriptRoot "watch-web-server-vdd.ps1"
$psExe = "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
$devcon = "C:\Users\hanbi\Downloads\VDD.Control.25.7.23\Dependencies\devcon.exe"

Write-Output "[1/3] Stopping any existing watcher..."
$existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existingTask) {
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
}
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match "watch-web-server-vdd\.ps1" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

Write-Output "[2/3] Registering Scheduled Task ($taskName as SYSTEM)..."
$action = New-ScheduledTaskAction -Execute $psExe -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$watcherScript`""
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

Write-Output "[3/3] Starting watcher and syncing MttVDD with web-server.exe..."
Start-ScheduledTask -TaskName $taskName
Start-Sleep -Seconds 2

$webRunning = [bool](Get-Process -Name "web-server" -ErrorAction SilentlyContinue)
$taskState = (Get-ScheduledTask -TaskName $taskName).State
Write-Output "Task State   : $taskState"
Write-Output "web-server   : $webRunning"
& $devcon status "Root\MttVDD"
