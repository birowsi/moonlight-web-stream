param([Parameter(Mandatory)][string]$PackagePath)

$ErrorActionPreference = 'Stop'
$webPath = Join-Path $PackagePath 'web-server.exe'
$streamerPath = Join-Path $PackagePath 'streamer.exe'
$pnpUtil = Join-Path ([Environment]::SystemDirectory) 'pnputil.exe'
$logFile = Join-Path $PSScriptRoot 'vdd-watcher.log'

function Write-WatcherLog([string]$Message) {
    $line = '[{0:yyyy-MM-dd HH:mm:ss}] {1}' -f (Get-Date), $Message
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
    if ((Get-Item -LiteralPath $logFile).Length -gt 65536) {
        $tail = Get-Content -LiteralPath $logFile -Tail 100 -Encoding UTF8
        Set-Content -LiteralPath $logFile -Value $tail -Encoding UTF8
    }
}

function Get-PackageProcesses {
    Get-CimInstance Win32_Process -Filter "Name='web-server.exe' OR Name='streamer.exe'" |
        Where-Object { $_.ExecutablePath -eq $webPath -or $_.ExecutablePath -eq $streamerPath }
}

function Sync-VddState([bool]$WebRunning) {
    $devices = Get-CimInstance Win32_PnPEntity -Filter "PNPClass='Display'" |
        Where-Object { $_.Present -and $_.HardwareID -contains 'Root\MttVDD' }
    foreach ($device in $devices) {
        $problem = $device.ConfigManagerErrorCode
        $command = if ($WebRunning -and $problem -eq 22) { '/enable-device' }
            elseif ($WebRunning -and $problem -gt 0) { '/restart-device' }
            elseif (-not $WebRunning -and $problem -eq 0) { '/disable-device' }
        if ($command) {
            $output = & $pnpUtil $command $device.PNPDeviceID 2>&1 | Out-String
            if ($LASTEXITCODE -ne 0) {
                throw "PnPUtil $command failed ($LASTEXITCODE): $($output.Trim())"
            }
            Write-WatcherLog "$command $($device.PNPDeviceID)"
        }
    }
}

$lastWebRunning = $null
$nextVddCheck = [datetime]::MinValue
Write-WatcherLog "Watching $webPath."
while ($true) {
    try {
        $processes = @(Get-PackageProcesses)
        $webRunning = @($processes | Where-Object ExecutablePath -eq $webPath).Count -gt 0
        if (-not $webRunning) {
            foreach ($streamer in $processes | Where-Object ExecutablePath -eq $streamerPath) {
                # The PID may be reused. Match the creation time and path again before stopping it.
                $current = @(Get-PackageProcesses)
                if ($current | Where-Object ExecutablePath -eq $webPath) {
                    $webRunning = $true
                    break
                }
                if ($current | Where-Object {
                    $_.ProcessId -eq $streamer.ProcessId -and $_.CreationDate -eq $streamer.CreationDate -and $_.ExecutablePath -eq $streamerPath
                }) {
                    Stop-Process -Id $streamer.ProcessId -Force -ErrorAction SilentlyContinue
                    Write-WatcherLog "Stopped package streamer PID $($streamer.ProcessId)."
                }
            }
        }

        $now = Get-Date
        if ($webRunning -ne $lastWebRunning -or $now -ge $nextVddCheck) {
            Sync-VddState -WebRunning $webRunning
            $lastWebRunning = $webRunning
            $nextVddCheck = $now.AddSeconds(10)
        }
        Start-Sleep -Milliseconds $(if ($webRunning) { 5000 } else { 1500 })
    } catch {
        Write-WatcherLog "Watcher error: $($_.Exception.Message)"
        Start-Sleep -Seconds 5
    }
}
