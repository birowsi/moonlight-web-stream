param([switch]$SignInOnly)

$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Error 'Run fix-moonlight-all.bat to request administrator access.'
}

$logFile = Join-Path $PSScriptRoot 'fix-moonlight-all.log'
function Write-FixLog([string]$Message) {
    $line = '[{0:yyyy-MM-dd HH:mm:ss}] {1}' -f (Get-Date), $Message
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
    Write-Host $line
}

function Add-WindowsSignInApp([string]$AppsPath) {
    $config = Get-Content -LiteralPath $AppsPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($config.apps.name -contains 'Windows Sign-in') {
        return $false
    }

    $config.apps += [pscustomobject]@{
        name = 'Windows Sign-in'
        'image-path' = 'desktop.png'
    }

    $tempPath = Join-Path (Split-Path -Parent $AppsPath) ([IO.Path]::GetRandomFileName())
    $backupPath = '{0}.bak.{1:yyyyMMdd_HHmmss_fff}' -f $AppsPath, (Get-Date)
    try {
        [IO.File]::WriteAllText($tempPath, ($config | ConvertTo-Json -Depth 32) + "`r`n", [Text.UTF8Encoding]::new($false))
        [IO.File]::Replace($tempPath, $AppsPath, $backupPath)
    } finally {
        if (Test-Path -LiteralPath $tempPath) {
            Remove-Item -LiteralPath $tempPath
        }
    }
    return $true
}

try {
    Set-Content -LiteralPath $logFile -Value '=== Moonlight repair ===' -Encoding UTF8
    $appsPath = Join-Path $env:ProgramFiles 'Sunshine\config\apps.json'
    if (Add-WindowsSignInApp $appsPath) {
        Write-FixLog 'Added Windows Sign-in without app launch or DPI preparation commands.'
    } else {
        Write-FixLog 'Windows Sign-in already exists.'
    }
    if ($SignInOnly) {
        return
    }

    if (-not (Get-Process -Name 'web-server' -ErrorAction SilentlyContinue)) {
        $webTask = Get-ScheduledTask -TaskName 'MoonlightWebServer' -ErrorAction SilentlyContinue
        if ($webTask) {
            Start-ScheduledTask -InputObject $webTask
        } else {
            Start-Process -FilePath (Join-Path $PSScriptRoot 'web-server.exe') -WorkingDirectory $PSScriptRoot -WindowStyle Hidden
        }
        Write-FixLog 'Requested Moonlight Web startup.'
    }

    $watcher = Get-ScheduledTask -TaskName 'MoonlightWebVddWatcher' -ErrorAction SilentlyContinue
    $watcherRoot = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'MoonlightWebVddWatcher'
    $watcherPath = Join-Path $watcherRoot 'watch-web-server-vdd.ps1'
    $watcherArguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -PackagePath "{1}"' -f $watcherPath, $PSScriptRoot
    if (-not $watcher -or $watcher.Actions.Argument -ne $watcherArguments) {
        & (Join-Path $PSScriptRoot 'install-vdd-watcher.ps1') | ForEach-Object { Write-FixLog "$_" }
    } elseif ($watcher.State -eq 'Ready') {
        Start-ScheduledTask -InputObject $watcher
        Write-FixLog 'Started the installed VDD watcher.'
    }

    if ($env:SESSIONNAME -like 'RDP-*') {
        $sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
        Write-FixLog "Transferring RDP session $sessionId to the console."
        & (Join-Path $env:SystemRoot 'System32\tscon.exe') $sessionId /dest:console
        if ($LASTEXITCODE -ne 0) {
            throw "tscon exited with code $LASTEXITCODE."
        }
    }

    Restart-Service -Name 'SunshineService'
    $wait = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $response = Invoke-WebRequest -Uri 'http://127.0.0.1:47989/serverinfo' -TimeoutSec 2 -UseBasicParsing
            if ($response.StatusCode -eq 200) {
                Write-FixLog 'Sunshine is responding to host discovery.'
                return
            }
        } catch {
            $lastProbeError = $_.Exception.Message
        }
        Start-Sleep -Milliseconds 500
    } while ($wait.Elapsed.TotalSeconds -lt 45)
    throw "Sunshine host discovery timed out. $lastProbeError"
} catch {
    Write-FixLog "Repair failed: $($_.Exception.Message)"
    exit 1
}
