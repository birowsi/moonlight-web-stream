param(
    [int]$Percent = 150
)

$ErrorActionPreference = "Stop"
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Error "관리자 권한으로 실행해야 합니다. install-sunshine-vdd.bat 를 실행해 주세요."
    exit 1
}

$psExe = "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
$scaleScript = Join-Path $PSScriptRoot "set-display-scale.ps1"
$stateFile = Join-Path $PSScriptRoot "display-scale-state.json"
$devcon = "C:\Users\hanbi\Downloads\VDD.Control.25.7.23\Dependencies\devcon.exe"
$vddInf = "C:\Users\hanbi\Downloads\VDD.Control.25.7.23\SignedDrivers\x86\VDD\MttVDD.inf"
$hwid = "Root\MttVDD"
$appsPath = "C:\Program Files\Sunshine\config\apps.json"
$confPath = "C:\Program Files\Sunshine\config\sunshine.conf"

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class MonitorRecover {
    [StructLayout(LayoutKind.Sequential)]
    public struct POINTL { public int x; public int y; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
    public struct DISPLAY_DEVICE {
        public int cb;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string DeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string DeviceString;
        public int StateFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string DeviceID;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string DeviceKey;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
    public struct DEVMODE {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string dmDeviceName;
        public short dmSpecVersion;
        public short dmDriverVersion;
        public short dmSize;
        public short dmDriverExtra;
        public int dmFields;
        public POINTL dmPosition;
        public int dmDisplayOrientation;
        public int dmDisplayFixedOutput;
        public short dmColor;
        public short dmDuplex;
        public short dmYResolution;
        public short dmTTOption;
        public short dmCollate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string dmFormName;
        public short dmLogPixels;
        public int dmBitsPerPel;
        public int dmPelsWidth;
        public int dmPelsHeight;
        public int dmDisplayFlags;
        public int dmDisplayFrequency;
    }

    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    private static extern bool EnumDisplayDevices(string lpDevice, uint iDevNum, ref DISPLAY_DEVICE lpDisplayDevice, uint dwFlags);

    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    private static extern bool EnumDisplaySettings(string lpszDeviceName, int iModeNum, ref DEVMODE lpDevMode);

    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    private static extern int ChangeDisplaySettingsEx(string lpszDeviceName, ref DEVMODE lpDevMode, IntPtr hwnd, int dwflags, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    private static extern int ChangeDisplaySettingsEx(string lpszDeviceName, IntPtr lpDevMode, IntPtr hwnd, int dwflags, IntPtr lParam);

    public static void RestorePhysicalDisplay1() {
        var dm = new DEVMODE();
        dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
        int bestFreq = 0;
        int i = 0;
        var probe = new DEVMODE();
        probe.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
        while (EnumDisplaySettings("\\\\.\\DISPLAY1", i++, ref probe)) {
            if (probe.dmPelsWidth == 1920 && probe.dmPelsHeight == 1080 && probe.dmDisplayFrequency > bestFreq) {
                bestFreq = probe.dmDisplayFrequency;
            }
        }
        if (bestFreq == 0) return;

        dm.dmPosition = new POINTL { x = 0, y = 0 };
        dm.dmPelsWidth = 1920;
        dm.dmPelsHeight = 1080;
        dm.dmDisplayFrequency = bestFreq;
        dm.dmFields = 0x20 | 0x80000 | 0x100000 | 0x400000;
        ChangeDisplaySettingsEx("\\\\.\\DISPLAY1", ref dm, IntPtr.Zero, 0x01 | 0x10 | 0x10000000, IntPtr.Zero);

        uint idx = 0;
        while (true) {
            var dd = new DISPLAY_DEVICE();
            dd.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
            if (!EnumDisplayDevices(null, idx++, ref dd, 0)) break;
            if ((dd.StateFlags & 0x1) != 0 && dd.DeviceString.Contains("Virtual Display")) {
                var off = new DEVMODE();
                off.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
                off.dmFields = 0x20 | 0x80000 | 0x100000;
                ChangeDisplaySettingsEx(dd.DeviceName, ref off, IntPtr.Zero, 0x01 | 0x10000000, IntPtr.Zero);
            }
        }
        ChangeDisplaySettingsEx(null, IntPtr.Zero, IntPtr.Zero, 0, IntPtr.Zero);
    }
}
"@

Write-Output "[1/5] Ensuring MttVDD is installed and restoring physical monitor as baseline..."
$statusOut = & $devcon status $hwid 2>&1 | Out-String
if ($statusOut -match "No matching devices found") {
    & $devcon install $vddInf $hwid
} else {
    & $devcon enable $hwid | Out-Null
}
[MonitorRecover]::RestorePhysicalDisplay1()
if (Test-Path $stateFile) {
    Remove-Item $stateFile -Force -ErrorAction SilentlyContinue
}

Write-Output "[2/5] Configuring Sunshine Display Device + auto-revert on disconnect (sunshine.conf)..."
if (Test-Path $confPath) {
    Copy-Item -Path $confPath -Destination "$confPath.bak.$(Get-Date -Format 'yyyyMMdd_HHmmss')" -Force
    $lines = Get-Content -Path $confPath -Encoding UTF8
} else {
    $lines = @("locale = ko")
}

$desired = [ordered]@{
    "output_name" = "{5eb52002-659f-5729-bdd8-9cdc4efd1bf5}"
    "dd_configuration_option" = "ensure_only_display"
    "dd_resolution_option" = "auto"
    "dd_refresh_rate_option" = "auto"
    "dd_config_revert_on_disconnect" = "enabled"
}

$newLines = New-Object System.Collections.Generic.List[string]
$seenKeys = New-Object System.Collections.Generic.HashSet[string]
foreach ($line in $lines) {
    $matched = $false
    foreach ($k in $desired.Keys) {
        if ($line -match "^\s*$([regex]::Escape($k))\s*=") {
            $newLines.Add("$k = $($desired[$k])")
            [void]$seenKeys.Add($k)
            $matched = $true
            break
        }
    }
    if (-not $matched) {
        $newLines.Add($line)
    }
}
foreach ($k in $desired.Keys) {
    if (-not $seenKeys.Contains($k)) {
        $newLines.Add("$k = $($desired[$k])")
    }
}
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllLines($confPath, $newLines, $utf8NoBom)

Write-Output "[3/5] Updating Sunshine apps.json..."
Copy-Item -Path $appsPath -Destination "$appsPath.bak.$(Get-Date -Format 'yyyyMMdd_HHmmss')" -Force
$json = Get-Content -Path $appsPath -Raw -Encoding UTF8 | ConvertFrom-Json

$prepScale = [PSCustomObject]@{
    do = "$psExe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$scaleScript`" -Percent $Percent"
    undo = "$psExe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$scaleScript`" -Restore"
    elevated = $false
}

foreach ($app in $json.apps) {
    if ($app.name -eq "Desktop" -or $app.name -eq "Steam Big Picture") {
        $existing = @()
        if ($app.'prep-cmd') {
            $existing = @($app.'prep-cmd' | Where-Object {
                $_.do -notmatch "vdd-session\.ps1|set-display-scale\.ps1" -and
                $_.undo -notmatch "vdd-session\.ps1|set-display-scale\.ps1"
            })
        }
        $merged = New-Object System.Collections.ArrayList
        [void]$merged.Add($prepScale)
        foreach ($e in $existing) { [void]$merged.Add($e) }
        $app | Add-Member -NotePropertyName "prep-cmd" -NotePropertyValue ($merged.ToArray()) -Force
    }
}
[System.IO.File]::WriteAllText($appsPath, ($json | ConvertTo-Json -Depth 10), $utf8NoBom)

Write-Output "[4/5] Restarting SunshineService..."
Restart-Service -Name "SunshineService"

$watcherInstaller = Join-Path $PSScriptRoot "install-vdd-watcher.ps1"
if (Test-Path $watcherInstaller) {
    Write-Output "[5/5] Installing web-server VDD auto-watcher..."
    & $watcherInstaller
} else {
    Write-Output "[5/5] DONE!"
}
