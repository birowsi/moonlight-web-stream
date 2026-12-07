$ErrorActionPreference = "Continue"

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Error "관리자 권한으로 실행해야 합니다. fix-moonlight-all.bat 를 실행해 주세요."
    exit 1
}

Add-Type -TypeDefinition @"
using System.Runtime.InteropServices;
public class WtsSessionHelper {
    [DllImport("kernel32.dll")]
    public static extern uint WTSGetActiveConsoleSessionId();
}
"@

$logFile = Join-Path $PSScriptRoot "fix-moonlight-all.log"
function Write-FixLog([string]$Msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Msg
    Write-Output $line
    Add-Content -Path $logFile -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
}

Set-Content -Path $logFile -Value "" -Encoding UTF8
Write-FixLog "=== Moonlight All-in-One Fix Started ==="

Write-FixLog "[1/5] Fixing network adapter metrics (prioritize real Ethernet over Tailscale/VirtualBox/WSL)..."
Get-NetAdapter | Where-Object { $_.Status -eq 'Up' } | ForEach-Object {
    $alias = $_.Name
    if ($_.InterfaceDescription -match "VirtualBox|Hyper-V|WSL|VMware|NordLynx|OpenVPN") {
        Set-NetIPInterface -InterfaceAlias $alias -AddressFamily IPv4 -InterfaceMetric 5000 -ErrorAction SilentlyContinue
        Write-FixLog "  Set low priority (metric 5000) on: $alias ($($_.InterfaceDescription))"
    } elseif ($alias -match "Tailscale" -or $_.InterfaceDescription -match "Tailscale") {
        Set-NetIPInterface -InterfaceAlias $alias -AddressFamily IPv4 -InterfaceMetric 500 -ErrorAction SilentlyContinue
        Write-FixLog "  Set secondary priority (metric 500) on: $alias ($($_.InterfaceDescription))"
    } elseif ($alias -eq "이더넷" -or $_.InterfaceDescription -match "Realtek|Intel|Ethernet") {
        Set-NetIPInterface -InterfaceAlias $alias -AddressFamily IPv4 -InterfaceMetric 10 -ErrorAction SilentlyContinue
        Write-FixLog "  Set high priority (metric 10) on: $alias ($($_.InterfaceDescription))"
    }
}

$tailscaleCli = Get-Command "tailscale" -ErrorAction SilentlyContinue
if (-not $tailscaleCli -and (Test-Path "C:\Program Files\Tailscale\tailscale.exe")) {
    $tailscaleCli = Get-Command "C:\Program Files\Tailscale\tailscale.exe"
}
if ($tailscaleCli) {
    & $tailscaleCli.Source set --accept-routes=false 2>&1 | ForEach-Object { Write-FixLog "  tailscale: $_" }
    Write-FixLog "  Disabled Tailscale --accept-routes so peer subnet routes (galaxy-s8 192.168.0.0/24) do not hijack LAN."
}

Write-FixLog "[2/5] Ensuring firewall rules for Moonlight, Steam Remote Play, and Caddy allow LAN/WAN access..."
Get-NetFirewallRule -Enabled True -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName -match "web-server|streamer|caddy" } |
    Set-NetFirewallRule -Profile Any -ErrorAction SilentlyContinue

if (-not (Get-NetFirewallRule -DisplayName "Moonlight-Web-8080" -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName "Moonlight-Web-8080" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8080 -Profile Any | Out-Null
}
if (-not (Get-NetFirewallRule -DisplayName "Sunshine-Extra-Ports-TCP" -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName "Sunshine-Extra-Ports-TCP" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 47984,47989,47990,48010 -Profile Any | Out-Null
}
if (-not (Get-NetFirewallRule -DisplayName "Sunshine-Extra-Ports-UDP" -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName "Sunshine-Extra-Ports-UDP" -Direction Inbound -Action Allow -Protocol UDP -LocalPort 47998-48010 -Profile Any | Out-Null
}
$steamStreamingExe = "C:\Program Files (x86)\Steam\streaming_client.exe"
if ((Test-Path $steamStreamingExe) -and -not (Get-NetFirewallRule -DisplayName "Steam-RemotePlay-Client-TCP" -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName "Steam-RemotePlay-Client-TCP" -Direction Inbound -Action Allow -Program $steamStreamingExe -Protocol TCP -Profile Any | Out-Null
}
if ((Test-Path $steamStreamingExe) -and -not (Get-NetFirewallRule -DisplayName "Steam-RemotePlay-Client-UDP" -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName "Steam-RemotePlay-Client-UDP" -Direction Inbound -Action Allow -Program $steamStreamingExe -Protocol UDP -Profile Any | Out-Null
}
if (-not (Get-NetFirewallRule -DisplayName "Steam-RemotePlay-Ports-UDP" -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName "Steam-RemotePlay-Ports-UDP" -Direction Inbound -Action Allow -Protocol UDP -LocalPort 27031-27036 -Profile Any | Out-Null
}
if (-not (Get-NetFirewallRule -DisplayName "Steam-RemotePlay-Ports-TCP" -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName "Steam-RemotePlay-Ports-TCP" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 27036-27037 -Profile Any | Out-Null
}

$sunshineConf = "C:\Program Files\Sunshine\config\sunshine.conf"
if (Test-Path $sunshineConf) {
    $confText = Get-Content -Path $sunshineConf -Raw -Encoding UTF8
    if ($confText -notmatch "(?m)^\s*origin_web_ui_allowed\s*=") {
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        $updatedConf = ($confText.TrimEnd() + "`r`norigin_web_ui_allowed = lan`r`n")
        [System.IO.File]::WriteAllText($sunshineConf, $updatedConf, $utf8NoBom)
        Write-FixLog "  Added origin_web_ui_allowed = lan to sunshine.conf"
    }
}

$steamExe = "C:\Program Files (x86)\Steam\steam.exe"
if ((Test-Path $steamExe) -and -not (Get-Process -Name "steam" -ErrorAction SilentlyContinue)) {
    $desktopUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $tmpTask = "LaunchSteamNonElevatedTemp"
    $act = New-ScheduledTaskAction -Execute $steamExe -Argument "-silent"
    $prin = New-ScheduledTaskPrincipal -UserId $desktopUser -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $tmpTask -Action $act -Principal $prin -Force | Out-Null
    Start-ScheduledTask -TaskName $tmpTask
    Start-Sleep -Seconds 1
    Unregister-ScheduledTask -TaskName $tmpTask -Confirm:$false -ErrorAction SilentlyContinue
    Write-FixLog "  Started Steam (-silent, non-elevated) for Steam Link."
}

Write-FixLog "[3/5] Ensuring MoonlightWebVddWatcher and web-server.exe are running..."
$webProc = Get-Process -Name "web-server" -ErrorAction SilentlyContinue
if (-not $webProc) {
    if (Get-ScheduledTask -TaskName "MoonlightWebServer" -ErrorAction SilentlyContinue) {
        Start-ScheduledTask -TaskName "MoonlightWebServer"
    } else {
        Start-Process -FilePath (Join-Path $PSScriptRoot "web-server.exe") -WorkingDirectory $PSScriptRoot -WindowStyle Minimized
    }
    Start-Sleep -Seconds 1
}
$watcherInstaller = Join-Path $PSScriptRoot "install-vdd-watcher.ps1"
if (Test-Path $watcherInstaller) {
    & $watcherInstaller | ForEach-Object { Write-FixLog "  $_" }
}
$caddyTask = Get-ScheduledTask -TaskName "CaddyMoonlightHTTPS" -ErrorAction SilentlyContinue
$caddyUpdater = "C:\Users\hanbi\caddy\update-caddy-task.ps1"
if ($caddyTask -and $caddyTask.Actions.Execute -match "caddy\.exe" -and (Test-Path $caddyUpdater)) {
    Write-FixLog "  Updating CaddyMoonlightHTTPS task to sync with web-server.exe..."
    & $caddyUpdater | ForEach-Object { Write-FixLog "  $_" }
}

Write-FixLog "[4/5] Checking session vs physical console and transferring if needed..."
$currentSession = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
$consoleSession = [WtsSessionHelper]::WTSGetActiveConsoleSessionId()
Write-FixLog "  CurrentSession=$currentSession, ConsoleSession=$consoleSession"

$queryExe = Join-Path $env:WINDIR "System32\query.exe"
$tsconExe = Join-Path $env:WINDIR "System32\tscon.exe"
if (Test-Path $queryExe) {
    (& $queryExe session 2>&1) | ForEach-Object { Write-FixLog "  query: $_" }
}

if ($currentSession -ne $consoleSession -and $currentSession -gt 0) {
    Write-FixLog "  Transferring session $currentSession -> console (RDP window will close)..."
    $tsOut = & $tsconExe $currentSession /dest:console 2>&1 | Out-String
    Write-FixLog "  tscon exit=$LASTEXITCODE out=$($tsOut.Trim())"
    Start-Sleep -Seconds 2
    $afterConsole = [WtsSessionHelper]::WTSGetActiveConsoleSessionId()
    Write-FixLog "  ConsoleSession after tscon: $afterConsole"
} else {
    Write-FixLog "  Already attached to physical console (session $currentSession)."
}

Write-FixLog "[5/5] Restarting SunshineService on console session and waiting for readiness..."
Restart-Service -Name "SunshineService" -Force
$ready = $false
for ($i = 0; $i -lt 45; $i++) {
    try {
        $resp = Invoke-WebRequest -Uri "http://127.0.0.1:47989/serverinfo" -TimeoutSec 2 -UseBasicParsing -ErrorAction Stop
        if ($resp.StatusCode -eq 200) {
            $ready = $true
            break
        }
    } catch {
    }
    Start-Sleep -Seconds 1
}
Write-FixLog "Sunshine ready: $ready"
Write-FixLog "=== Moonlight All-in-One Fix Finished ==="
Start-Sleep -Seconds 3
