$ErrorActionPreference = "Continue"

$devcon = "C:\Users\hanbi\Downloads\VDD.Control.25.7.23\Dependencies\devcon.exe"
$hwid = "Root\MttVDD"
$vddScript = Join-Path $PSScriptRoot "vdd-session.ps1"
$logFile = Join-Path $PSScriptRoot "vdd-watcher.log"

$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Global\MoonlightWebVddWatcher", [ref]$createdNew)
if (-not $createdNew) {
    exit 0
}

function Write-WatcherLog([string]$Message) {
    try {
        $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
        Add-Content -Path $logFile -Value $line -Encoding UTF8
        if ((Get-Item $logFile -ErrorAction SilentlyContinue).Length -gt 65536) {
            $tail = Get-Content -Path $logFile -Tail 100 -Encoding UTF8
            Set-Content -Path $logFile -Value $tail -Encoding UTF8
        }
    } catch {
    }
}

function Get-VddRunningState {
    $out = & $devcon status $hwid 2>&1 | Out-String
    if ($out -match "Driver is running") { return "Running" }
    if ($out -match "Device is disabled") { return "Disabled" }
    if ($out -match "No matching devices found") { return "Missing" }
    return "Unknown"
}

function Sync-VddState([bool]$IsWebRunning) {
    $vddState = Get-VddRunningState
    if ($IsWebRunning) {
        if ($vddState -ne "Running") {
            Write-WatcherLog "web-server.exe detected -> enabling MttVDD (was: $vddState)"
            & $vddScript -EnableVdd
            Write-WatcherLog "MttVDD state is now: $(Get-VddRunningState)"
        }
    } else {
        # Ensure orphan Moonlight Web streamer processes do not keep Sunshine audio/display locked after web-server exits.
        $orphanStreamers = [System.Diagnostics.Process]::GetProcessesByName("streamer")
        if ($orphanStreamers -and $orphanStreamers.Count -gt 0) {
            Write-WatcherLog "Stopping $($orphanStreamers.Count) orphan streamer.exe process(es)..."
            foreach ($sp in $orphanStreamers) {
                try { $sp.Kill() } catch {}
                try { $sp.Dispose() } catch {}
            }
            Start-Sleep -Seconds 5
        }
        if ($vddState -eq "Running") {
            Write-WatcherLog "web-server.exe not running -> disabling MttVDD"
            & $vddScript -DisableVdd
            Write-WatcherLog "MttVDD state is now: $(Get-VddRunningState)"
        }
    }
}

try {
    Write-WatcherLog "Watcher started."
    $lastWebRunning = $null

    while ($true) {
        $procs = @()
        try {
            $procs = [System.Diagnostics.Process]::GetProcessesByName("web-server")
            $isWebRunning = ($procs -and $procs.Count -gt 0)

            if ($null -eq $lastWebRunning -or $isWebRunning -ne $lastWebRunning) {
                Sync-VddState -IsWebRunning $isWebRunning
                $lastWebRunning = $isWebRunning
            } elseif ($isWebRunning) {
                $pnp = Get-CimInstance Win32_PnPEntity -Filter "PNPDeviceID='ROOT\\DISPLAY\\0001'" -ErrorAction SilentlyContinue
                if ($pnp -and $pnp.ConfigManagerErrorCode -ne 0) {
                    Write-WatcherLog "MttVDD error code $($pnp.ConfigManagerErrorCode) detected while web-server running -> recovering"
                    & $vddScript -EnableVdd
                    Write-WatcherLog "MttVDD state after recovery: $(Get-VddRunningState)"
                }
            }

            if ($isWebRunning) {
                try {
                    [void]$procs[0].WaitForExit(10000)
                } catch {
                    Start-Sleep -Milliseconds 1500
                }
                if ($procs[0].HasExited) {
                    Start-Sleep -Milliseconds 500
                }
            } else {
                Start-Sleep -Milliseconds 1500
            }
        } catch {
            Write-WatcherLog "Loop error: $($_.Exception.Message)"
            Start-Sleep -Seconds 3
        } finally {
            foreach ($p in $procs) {
                try { $p.Dispose() } catch {}
            }
        }
    }
} finally {
    try { $mutex.ReleaseMutex() } catch {}
    $mutex.Dispose()
}
