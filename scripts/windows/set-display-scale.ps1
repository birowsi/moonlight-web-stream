param(
    [int]$Percent = 0,
    [int]$Width = 0,
    [int]$Height = 0,
    [switch]$Restore,
    [switch]$Status
)

$ErrorActionPreference = "Stop"
$stateFile = Join-Path $PSScriptRoot "display-scale-state.json"

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class WindowsDpiScaler {
    private static readonly int[] DpiValues = new int[] { 100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500 };

    [StructLayout(LayoutKind.Sequential)]
    public struct LUID { public uint LowPart; public int HighPart; }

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

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
    public struct DEVMODE {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string dmDeviceName;
        public short dmSpecVersion;
        public short dmDriverVersion;
        public short dmSize;
        public short dmDriverExtra;
        public int dmFields;
        public int dmPositionX;
        public int dmPositionY;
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

    private const int ENUM_CURRENT_SETTINGS = -1;
    private const int DISPLAY_DEVICE_ATTACHED_TO_DESKTOP = 0x1;
    private const int DM_PELSWIDTH = 0x80000;
    private const int DM_PELSHEIGHT = 0x100000;
    private const int DM_DISPLAYFREQUENCY = 0x400000;
    private const int CDS_UPDATEREGISTRY = 0x01;
    private const int DISP_CHANGE_SUCCESSFUL = 0;

    [DllImport("user32.dll")]
    private static extern int GetDisplayConfigBufferSizes(uint flags, out uint numPathArrayElements, out uint numModeInfoArrayElements);

    [DllImport("user32.dll")]
    private static extern int QueryDisplayConfig(uint flags, ref uint numPathArrayElements, [Out] DISPLAYCONFIG_PATH_INFO[] pathArray, ref uint numModeInfoArrayElements, [Out] DISPLAYCONFIG_MODE_INFO[] modeInfoArray, IntPtr currentTopologyId);

    [DllImport("user32.dll")]
    private static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_SOURCE_DPI_SCALE_GET requestPacket);

    [DllImport("user32.dll")]
    private static extern int DisplayConfigSetDeviceInfo(ref DISPLAYCONFIG_SOURCE_DPI_SCALE_SET setPacket);

    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    private static extern bool EnumDisplayDevices(string lpDevice, uint iDevNum, ref DISPLAY_DEVICE lpDisplayDevice, uint dwFlags);

    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    private static extern bool EnumDisplaySettings(string lpszDeviceName, int iModeNum, ref DEVMODE lpDevMode);

    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    private static extern int ChangeDisplaySettings(ref DEVMODE lpDevMode, int dwFlags);

    public static bool IsVirtualDisplayAttached() {
        uint idx = 0;
        while (true) {
            var dd = new DISPLAY_DEVICE();
            dd.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
            if (!EnumDisplayDevices(null, idx++, ref dd, 0)) break;
            if ((dd.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP) != 0 &&
                (dd.DeviceString.Contains("Virtual Display") || dd.DeviceString.Contains("MttVDD"))) {
                return true;
            }
        }
        return false;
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

    public class ResolutionInfo {
        public int Width;
        public int Height;
        public int Frequency;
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

    public static ResolutionInfo GetCurrentResolution() {
        var dm = new DEVMODE();
        dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
        if (!EnumDisplaySettings(null, ENUM_CURRENT_SETTINGS, ref dm)) {
            throw new InvalidOperationException("EnumDisplaySettings failed");
        }
        return new ResolutionInfo { Width = dm.dmPelsWidth, Height = dm.dmPelsHeight, Frequency = dm.dmDisplayFrequency };
    }

    public static int SetResolution(int width, int height, int frequency) {
        var dm = new DEVMODE();
        dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
        if (!EnumDisplaySettings(null, ENUM_CURRENT_SETTINGS, ref dm)) {
            return -1;
        }
        int bestFreq = 0;
        int i = 0;
        var probe = new DEVMODE();
        probe.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
        while (EnumDisplaySettings(null, i++, ref probe)) {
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
        if (bestFreq == 0) {
            return -2;
        }
        dm.dmPelsWidth = width;
        dm.dmPelsHeight = height;
        dm.dmDisplayFrequency = bestFreq;
        dm.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY;
        return ChangeDisplaySettings(ref dm, CDS_UPDATEREGISTRY);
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

$sources = [WindowsDpiScaler]::GetActiveSources()
$curRes = [WindowsDpiScaler]::GetCurrentResolution()

if ($Status -or ($Percent -le 0 -and $Width -le 0 -and $Height -le 0 -and -not $Restore)) {
    Write-Output ("Resolution: {0}x{1}@{2}Hz" -f $curRes.Width, $curRes.Height, $curRes.Frequency)
    $sources | Select-Object SourceId, CurrentPercent, MinRel, CurRel, MaxRel | Format-Table -AutoSize
    exit 0
}

if ($Restore) {
    if (Test-Path $stateFile) {
        for ($i = 0; $i -lt 12; $i++) {
            if (-not [WindowsDpiScaler]::IsVirtualDisplayAttached()) { break }
            Start-Sleep -Milliseconds 200
        }
        if (-not [WindowsDpiScaler]::IsVirtualDisplayAttached()) {
            $sources = [WindowsDpiScaler]::GetActiveSources()
            $saved = Get-Content $stateFile -Raw | ConvertFrom-Json
            if ($saved.Resolution -and $saved.Resolution.Width -gt 0 -and $saved.Resolution.Height -gt 0) {
                [void][WindowsDpiScaler]::SetResolution([int]$saved.Resolution.Width, [int]$saved.Resolution.Height, [int]$saved.Resolution.Frequency)
            }
            $dpiSources = if ($saved.Sources) { @($saved.Sources) } else { @($saved) }
            foreach ($item in $dpiSources) {
                $match = $sources | Where-Object { $_.AdapterLow -eq [uint32]$item.AdapterLow -and $_.AdapterHigh -eq [int]$item.AdapterHigh -and $_.SourceId -eq [uint32]$item.SourceId } | Select-Object -First 1
                if ($match) {
                    $rc = [WindowsDpiScaler]::SetSourceRel($match.AdapterLow, $match.AdapterHigh, $match.SourceId, $match.MinRel, $match.MaxRel, [int]$item.CurRel)
                    if ($rc -ne 0) {
                        throw "DisplayConfigSetDeviceInfo restore failed with code $rc"
                    }
                }
            }
        }
        Remove-Item $stateFile -Force -ErrorAction SilentlyContinue
    }
    exit 0
}

if ($Width -le 0 -and $Height -le 0 -and $Percent -gt 0) {
    for ($i = 0; $i -lt 15; $i++) {
        if ([WindowsDpiScaler]::IsVirtualDisplayAttached()) { break }
        Start-Sleep -Milliseconds 200
    }
    if (-not [WindowsDpiScaler]::IsVirtualDisplayAttached()) {
        exit 0
    }
    $sources = [WindowsDpiScaler]::GetActiveSources()
    $curRes = [WindowsDpiScaler]::GetCurrentResolution()
}

if (-not (Test-Path $stateFile)) {
    $stateObj = @{
        Resolution = $curRes
        Sources = @($sources | Select-Object AdapterLow, AdapterHigh, SourceId, CurRel, CurrentPercent)
    }
    $stateObj | ConvertTo-Json -Depth 4 | Set-Content -Path $stateFile -Encoding UTF8
}

if ($Width -gt 0 -and $Height -gt 0) {
    $resCode = [WindowsDpiScaler]::SetResolution($Width, $Height, 0)
    if ($resCode -ne 0) {
        Write-Warning "Resolution ${Width}x${Height} is not available in Windows display modes (code=$resCode)."
    }
    $sources = [WindowsDpiScaler]::GetActiveSources()
}

if ($Percent -gt 0) {
    foreach ($s in $sources) {
        $rc = [WindowsDpiScaler]::SetSourcePercent($s, $Percent)
        if ($rc -ne 0) {
            throw "DisplayConfigSetDeviceInfo set failed with code $rc"
        }
    }
}
