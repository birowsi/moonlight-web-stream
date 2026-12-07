param(
    [switch]$EnableVdd,
    [switch]$DisableVdd,
    [switch]$SwitchToVdd,
    [switch]$RestoreDisplay,
    [switch]$Status,
    [int]$Width = 2360,
    [int]$Height = 1640,
    [int]$Percent = 150
)

$ErrorActionPreference = "Stop"
$devcon = "C:\Users\hanbi\Downloads\VDD.Control.25.7.23\Dependencies\devcon.exe"
$vddInf = "C:\Users\hanbi\Downloads\VDD.Control.25.7.23\SignedDrivers\x86\VDD\MttVDD.inf"
$hwid = "Root\MttVDD"
$stateFile = Join-Path $PSScriptRoot "vdd-display-state.json"

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class VddDisplayHelper {
    private static readonly int[] DpiValues = new int[] { 100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500 };

    [StructLayout(LayoutKind.Sequential)]
    public struct LUID { public uint LowPart; public int HighPart; }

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

    [StructLayout(LayoutKind.Sequential)]
    public struct DISPLAYCONFIG_PATH_SOURCE_INFO {
        public LUID adapterId;
        public uint id;
        public uint modeInfoIdx;
        public uint statusFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct DISPLAYCONFIG_PATH_TARGET_INFO {
        public LUID adapterId;
        public uint id;
        public uint modeInfoIdx;
        public uint outputTechnology;
        public uint rotation;
        public uint scaling;
        public uint refreshRateNum;
        public uint refreshRateDen;
        public uint scanLineOrdering;
        public bool targetAvailable;
        public uint statusFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct DISPLAYCONFIG_PATH_INFO {
        public DISPLAYCONFIG_PATH_SOURCE_INFO sourceInfo;
        public DISPLAYCONFIG_PATH_TARGET_INFO targetInfo;
        public uint flags;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct DISPLAYCONFIG_MODE_INFO {
        public uint infoType;
        public uint id;
        public LUID adapterId;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 48)]
        public byte[] data;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct DISPLAYCONFIG_SOURCE_DPI_SCALE_GET {
        public int type;
        public uint size;
        public LUID adapterId;
        public uint id;
        public int minScaleRel;
        public int curScaleRel;
        public int maxScaleRel;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct DISPLAYCONFIG_SOURCE_DPI_SCALE_SET {
        public int type;
        public uint size;
        public LUID adapterId;
        public uint id;
        public int scaleRel;
    }

    public const int DISPLAY_DEVICE_ATTACHED_TO_DESKTOP = 0x1;
    public const int DISPLAY_DEVICE_PRIMARY_DEVICE = 0x4;
    public const int DISPLAY_DEVICE_MIRRORING_DRIVER = 0x8;
    private const int ENUM_CURRENT_SETTINGS = -1;
    private const int DM_POSITION = 0x20;
    private const int DM_PELSWIDTH = 0x80000;
    private const int DM_PELSHEIGHT = 0x100000;
    private const int DM_DISPLAYFREQUENCY = 0x400000;
    private const int CDS_UPDATEREGISTRY = 0x01;
    private const int CDS_SET_PRIMARY = 0x10;
    private const int CDS_NORESET = 0x10000000;

    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    private static extern bool EnumDisplayDevices(string lpDevice, uint iDevNum, ref DISPLAY_DEVICE lpDisplayDevice, uint dwFlags);

    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    private static extern bool EnumDisplaySettings(string lpszDeviceName, int iModeNum, ref DEVMODE lpDevMode);

    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    private static extern int ChangeDisplaySettingsEx(string lpszDeviceName, ref DEVMODE lpDevMode, IntPtr hwnd, int dwflags, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    private static extern int ChangeDisplaySettingsEx(string lpszDeviceName, IntPtr lpDevMode, IntPtr hwnd, int dwflags, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern int GetDisplayConfigBufferSizes(uint flags, out uint numPathArrayElements, out uint numModeInfoArrayElements);

    [DllImport("user32.dll")]
    private static extern int QueryDisplayConfig(uint flags, ref uint numPathArrayElements, [Out] DISPLAYCONFIG_PATH_INFO[] pathArray, ref uint numModeInfoArrayElements, [Out] DISPLAYCONFIG_MODE_INFO[] modeInfoArray, IntPtr currentTopologyId);

    [DllImport("user32.dll")]
    private static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_SOURCE_DPI_SCALE_GET requestPacket);

    [DllImport("user32.dll")]
    private static extern int DisplayConfigSetDeviceInfo(ref DISPLAYCONFIG_SOURCE_DPI_SCALE_SET setPacket);

    public class DisplaySummary {
        public string DeviceName;
        public string DeviceString;
        public bool Attached;
        public bool Primary;
        public int PosX;
        public int PosY;
        public int Width;
        public int Height;
        public int Frequency;
        public bool SupportsTarget;
    }

    public class SourceDpiInfo {
        public uint AdapterLow;
        public int AdapterHigh;
        public uint SourceId;
        public int MinRel;
        public int CurRel;
        public int MaxRel;
        public int CurrentPercent;
    }

    public static List<DisplaySummary> GetDisplays(int targetWidth, int targetHeight) {
        var result = new List<DisplaySummary>();
        uint idx = 0;
        while (true) {
            var dd = new DISPLAY_DEVICE();
            dd.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
            if (!EnumDisplayDevices(null, idx++, ref dd, 0)) break;
            if ((dd.StateFlags & DISPLAY_DEVICE_MIRRORING_DRIVER) != 0) continue;

            bool attached = (dd.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP) != 0;
            bool primary = (dd.StateFlags & DISPLAY_DEVICE_PRIMARY_DEVICE) != 0;
            int w = 0, h = 0, f = 0, px = 0, py = 0;
            if (attached) {
                var cur = new DEVMODE();
                cur.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
                if (EnumDisplaySettings(dd.DeviceName, ENUM_CURRENT_SETTINGS, ref cur)) {
                    w = cur.dmPelsWidth;
                    h = cur.dmPelsHeight;
                    f = cur.dmDisplayFrequency;
                    px = cur.dmPosition.x;
                    py = cur.dmPosition.y;
                }
            }

            bool supportsTarget = false;
            if (targetWidth > 0 && targetHeight > 0) {
                int m = 0;
                var probe = new DEVMODE();
                probe.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
                while (EnumDisplaySettings(dd.DeviceName, m++, ref probe)) {
                    if (probe.dmPelsWidth == targetWidth && probe.dmPelsHeight == targetHeight) {
                        supportsTarget = true;
                        break;
                    }
                }
            }

            result.Add(new DisplaySummary {
                DeviceName = dd.DeviceName,
                DeviceString = dd.DeviceString,
                Attached = attached,
                Primary = primary,
                PosX = px,
                PosY = py,
                Width = w,
                Height = h,
                Frequency = f,
                SupportsTarget = supportsTarget
            });
        }
        return result;
    }

    public static int EnablePrimaryMode(string deviceName, int width, int height, int frequency, int posX, int posY, bool setPrimary) {
        int bestFreq = 0;
        int m = 0;
        var probe = new DEVMODE();
        probe.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
        while (EnumDisplaySettings(deviceName, m++, ref probe)) {
            if (probe.dmPelsWidth == width && probe.dmPelsHeight == height) {
                if (frequency > 0 && probe.dmDisplayFrequency == frequency) {
                    bestFreq = frequency;
                    break;
                }
                if (probe.dmDisplayFrequency > bestFreq) {
                    bestFreq = probe.dmDisplayFrequency;
                }
            }
        }
        if (bestFreq == 0) return -2;

        var dm = new DEVMODE();
        dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
        dm.dmPosition = new POINTL { x = posX, y = posY };
        dm.dmPelsWidth = width;
        dm.dmPelsHeight = height;
        dm.dmDisplayFrequency = bestFreq;
        dm.dmFields = DM_POSITION | DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY;
        int flags = CDS_UPDATEREGISTRY | CDS_NORESET | (setPrimary ? CDS_SET_PRIMARY : 0);
        return ChangeDisplaySettingsEx(deviceName, ref dm, IntPtr.Zero, flags, IntPtr.Zero);
    }

    public static int DetachDisplay(string deviceName) {
        var dm = new DEVMODE();
        dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
        dm.dmPelsWidth = 0;
        dm.dmPelsHeight = 0;
        dm.dmPosition = new POINTL { x = 0, y = 0 };
        dm.dmFields = DM_POSITION | DM_PELSWIDTH | DM_PELSHEIGHT;
        return ChangeDisplaySettingsEx(deviceName, ref dm, IntPtr.Zero, CDS_UPDATEREGISTRY | CDS_NORESET, IntPtr.Zero);
    }

    public static int CommitDisplayChanges() {
        return ChangeDisplaySettingsEx(null, IntPtr.Zero, IntPtr.Zero, 0, IntPtr.Zero);
    }

    private static int RelToPercent(int minRel, int rel) {
        int idx = rel - minRel;
        if (idx < 0) idx = 0;
        if (idx >= DpiValues.Length) idx = DpiValues.Length - 1;
        return DpiValues[idx];
    }

    private static int PercentToRel(int minRel, int maxRel, int percent) {
        int bestIdx = 0;
        int bestDiff = int.MaxValue;
        int maxIdx = Math.Min(DpiValues.Length - 1, maxRel - minRel);
        for (int i = 0; i <= maxIdx; i++) {
            int diff = Math.Abs(DpiValues[i] - percent);
            if (diff < bestDiff) {
                bestDiff = diff;
                bestIdx = i;
            }
        }
        return bestIdx + minRel;
    }

    public static List<SourceDpiInfo> GetActiveSources() {
        uint pc, mc;
        int err = GetDisplayConfigBufferSizes(2, out pc, out mc);
        if (err != 0) throw new InvalidOperationException("GetDisplayConfigBufferSizes failed: " + err);
        var paths = new DISPLAYCONFIG_PATH_INFO[pc];
        var modes = new DISPLAYCONFIG_MODE_INFO[mc];
        err = QueryDisplayConfig(2, ref pc, paths, ref mc, modes, IntPtr.Zero);
        if (err != 0) throw new InvalidOperationException("QueryDisplayConfig failed: " + err);

        var seen = new HashSet<string>();
        var list = new List<SourceDpiInfo>();
        for (int i = 0; i < pc; i++) {
            var src = paths[i].sourceInfo;
            string key = src.adapterId.LowPart + ":" + src.adapterId.HighPart + ":" + src.id;
            if (!seen.Add(key)) continue;

            var req = new DISPLAYCONFIG_SOURCE_DPI_SCALE_GET();
            req.type = -3;
            req.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_SOURCE_DPI_SCALE_GET));
            req.adapterId = src.adapterId;
            req.id = src.id;
            if (DisplayConfigGetDeviceInfo(ref req) == 0) {
                list.Add(new SourceDpiInfo {
                    AdapterLow = src.adapterId.LowPart,
                    AdapterHigh = src.adapterId.HighPart,
                    SourceId = src.id,
                    MinRel = req.minScaleRel,
                    CurRel = req.curScaleRel,
                    MaxRel = req.maxScaleRel,
                    CurrentPercent = RelToPercent(req.minScaleRel, req.curScaleRel)
                });
            }
        }
        return list;
    }

    public static int SetSourceRel(uint adapterLow, int adapterHigh, uint sourceId, int minRel, int maxRel, int targetRel) {
        int clamped = Math.Max(minRel, Math.Min(maxRel, targetRel));
        var setPkt = new DISPLAYCONFIG_SOURCE_DPI_SCALE_SET();
        setPkt.type = -4;
        setPkt.size = (uint)Marshal.SizeOf(typeof(DISPLAYCONFIG_SOURCE_DPI_SCALE_SET));
        setPkt.adapterId = new LUID { LowPart = adapterLow, HighPart = adapterHigh };
        setPkt.id = sourceId;
        setPkt.scaleRel = clamped;
        return DisplayConfigSetDeviceInfo(ref setPkt);
    }

    public static int SetSourcePercent(SourceDpiInfo info, int percent) {
        int targetRel = PercentToRel(info.MinRel, info.MaxRel, percent);
        return SetSourceRel(info.AdapterLow, info.AdapterHigh, info.SourceId, info.MinRel, info.MaxRel, targetRel);
    }
}
"@

function Set-AllDpiPercent([int]$TargetPercent) {
    if ($TargetPercent -le 0) { return }
    $sources = [VddDisplayHelper]::GetActiveSources()
    foreach ($s in $sources) {
        [void][VddDisplayHelper]::SetSourcePercent($s, $TargetPercent)
    }
}

if ($Status -or (-not $EnableVdd -and -not $DisableVdd -and -not $SwitchToVdd -and -not $RestoreDisplay)) {
    [VddDisplayHelper]::GetDisplays($Width, $Height) | Format-Table DeviceName, DeviceString, Attached, Primary, Width, Height, Frequency, SupportsTarget -AutoSize
    [VddDisplayHelper]::GetActiveSources() | Select-Object SourceId, CurrentPercent, MinRel, CurRel, MaxRel | Format-Table -AutoSize
    exit 0
}

if ($EnableVdd) {
    $statusOut = & $devcon status $hwid 2>&1 | Out-String
    if ($statusOut -match "No matching devices found") {
        & $devcon install $vddInf $hwid | Out-Null
    } elseif ($statusOut -match "problem:") {
        & $devcon disable $hwid | Out-Null
        Start-Sleep -Milliseconds 600
        & $devcon enable $hwid | Out-Null
    } elseif ($statusOut -notmatch "Driver is running") {
        & $devcon enable $hwid | Out-Null
    }
    for ($i = 0; $i -lt 30; $i++) {
        $vdd = [VddDisplayHelper]::GetDisplays($Width, $Height) | Where-Object { $_.SupportsTarget -or $_.DeviceString -match "Virtual Display|MttVDD|Indirect Display" } | Select-Object -First 1
        if ($vdd) { break }
        Start-Sleep -Milliseconds 200
    }
    exit 0
}

if ($DisableVdd) {
    $statusOut = & $devcon status $hwid 2>&1 | Out-String
    if ($statusOut -notmatch "No matching devices found" -and $statusOut -notmatch "Device is disabled") {
        # Best-effort fallback if streaming was interrupted while physical display was detached.
        try {
            $displays = [VddDisplayHelper]::GetDisplays(0, 0)
            $d1 = $displays | Where-Object { $_.DeviceName -eq "\\.\DISPLAY1" } | Select-Object -First 1
            if ($d1 -and -not $d1.Attached) {
                [void][VddDisplayHelper]::EnablePrimaryMode("\\.\DISPLAY1", 1920, 1080, 165, 0, 0, $true)
                [void][VddDisplayHelper]::CommitDisplayChanges()
                Start-Sleep -Milliseconds 400
                $scaleScript = Join-Path $PSScriptRoot "set-display-scale.ps1"
                if (Test-Path $scaleScript) {
                    & $scaleScript -Restore | Out-Null
                }
            }
        } catch {
        }
        & $devcon disable $hwid | Out-Null
    }
    exit 0
}

if ($SwitchToVdd) {
    if (-not (Test-Path $stateFile)) {
        $prevDisplays = [VddDisplayHelper]::GetDisplays(0, 0) | Where-Object { $_.Attached }
        $prevDpi = [VddDisplayHelper]::GetActiveSources()
        @{
            Displays = @($prevDisplays)
            Dpi = @($prevDpi)
        } | ConvertTo-Json -Depth 4 | Set-Content -Path $stateFile -Encoding UTF8
    }

    $allDisplays = @()
    $vdd = $null
    for ($i = 0; $i -lt 25; $i++) {
        $allDisplays = [VddDisplayHelper]::GetDisplays($Width, $Height)
        $vdd = $allDisplays | Where-Object { $_.SupportsTarget -and $_.DeviceString -match "Virtual Display|MttVDD|Indirect Display" } | Select-Object -First 1
        if (-not $vdd) {
            $vdd = $allDisplays | Where-Object { $_.SupportsTarget -and -not $_.Attached } | Select-Object -First 1
        }
        if ($vdd) { break }
        Start-Sleep -Milliseconds 200
    }
    if (-not $vdd) {
        throw "Virtual Display supporting ${Width}x${Height} was not found."
    }

    [void][VddDisplayHelper]::EnablePrimaryMode($vdd.DeviceName, $Width, $Height, 60, 0, 0, $true)
    foreach ($d in $allDisplays) {
        if ($d.DeviceName -ne $vdd.DeviceName -and $d.Attached) {
            [void][VddDisplayHelper]::DetachDisplay($d.DeviceName)
        }
    }
    [void][VddDisplayHelper]::CommitDisplayChanges()
    Start-Sleep -Milliseconds 400
    Set-AllDpiPercent -TargetPercent $Percent
    exit 0
}

if ($RestoreDisplay) {
    if (Test-Path $stateFile) {
        $saved = Get-Content $stateFile -Raw | ConvertFrom-Json
        $currentDisplays = [VddDisplayHelper]::GetDisplays(0, 0)
        $savedList = @($saved.Displays)
        foreach ($sd in $savedList) {
            [void][VddDisplayHelper]::EnablePrimaryMode($sd.DeviceName, [int]$sd.Width, [int]$sd.Height, [int]$sd.Frequency, [int]$sd.PosX, [int]$sd.PosY, [bool]$sd.Primary)
        }
        foreach ($cd in $currentDisplays) {
            $wasSaved = $savedList | Where-Object { $_.DeviceName -eq $cd.DeviceName } | Select-Object -First 1
            if (-not $wasSaved -and $cd.Attached) {
                [void][VddDisplayHelper]::DetachDisplay($cd.DeviceName)
            }
        }
        [void][VddDisplayHelper]::CommitDisplayChanges()
        Start-Sleep -Milliseconds 400

        $curSources = [VddDisplayHelper]::GetActiveSources()
        foreach ($item in @($saved.Dpi)) {
            $match = $curSources | Where-Object { $_.AdapterLow -eq [uint32]$item.AdapterLow -and $_.AdapterHigh -eq [int]$item.AdapterHigh -and $_.SourceId -eq [uint32]$item.SourceId } | Select-Object -First 1
            if ($match) {
                [void][VddDisplayHelper]::SetSourceRel($match.AdapterLow, $match.AdapterHigh, $match.SourceId, $match.MinRel, $match.MaxRel, [int]$item.CurRel)
            }
        }
        Remove-Item $stateFile -Force -ErrorAction SilentlyContinue
    }
    exit 0
}
