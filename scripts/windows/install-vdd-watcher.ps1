param(
    [string]$PackagePath = $PSScriptRoot,
    [string]$DevConPath = (Join-Path ([Environment]::GetFolderPath('UserProfile')) 'Downloads\VDD.Control.25.7.23\Dependencies\devcon.exe')
)

$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if (-not [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run install-vdd-watcher.bat to request administrator access.'
}

$package = (Resolve-Path -LiteralPath $PackagePath).ProviderPath
if (-not (Test-Path -LiteralPath (Join-Path $package 'web-server.exe') -PathType Leaf)) {
    throw "web-server.exe was not found in $package."
}

$taskName = 'MoonlightWebVddWatcher'
$installDir = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'MoonlightWebVddWatcher'
$watcherScript = Join-Path $installDir 'watch-web-server-vdd.ps1'
$systemSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$adminsSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($adminsSid)
$acl.SetAccessRuleProtection($true, $false)
foreach ($sid in @($systemSid, $adminsSid)) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
}
if (Test-Path -LiteralPath $installDir) {
    $directory = Get-Item -LiteralPath $installDir
    if (-not $directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "The watcher directory must be a regular directory: $installDir"
    }
    $existingAcl = Get-Acl -LiteralPath $installDir
    $rules = $existingAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    if (-not $existingAcl.AreAccessRulesProtected -or
        $existingAcl.GetOwner([Security.Principal.SecurityIdentifier]) -notin @($systemSid, $adminsSid) -or
        ($rules | Where-Object { $_.IdentityReference -notin @($systemSid, $adminsSid) })) {
        throw "The existing watcher directory does not have the expected administrator-only permissions: $installDir"
    }
} else {
    [void][IO.Directory]::CreateDirectory($installDir, $acl)
}

$source = Join-Path $PSScriptRoot 'watch-web-server-vdd.ps1'
$installedDevCon = Join-Path $installDir 'devcon.exe'
if (Test-Path -LiteralPath $installedDevCon) {
    $existingDevCon = Get-Item -LiteralPath $installedDevCon -Force
    if ($existingDevCon.PSIsContainer -or ($existingDevCon.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "The installed DevCon must be a regular file: $installedDevCon"
    }
} else {
    $stagedDevCon = Join-Path $installDir ("devcon-" + [guid]::NewGuid().ToString('N') + '.exe')
    try {
        Copy-Item -LiteralPath $DevConPath -Destination $stagedDevCon
        $signature = Get-AuthenticodeSignature -LiteralPath $stagedDevCon
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '^CN=Microsoft Corporation,') {
            throw 'The VDD watcher requires a valid Microsoft-signed DevCon executable.'
        }
        [IO.File]::Move($stagedDevCon, $installedDevCon)
    } finally {
        if (Test-Path -LiteralPath $stagedDevCon) {
            Remove-Item -LiteralPath $stagedDevCon
        }
    }
}
$signature = Get-AuthenticodeSignature -LiteralPath $installedDevCon
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '^CN=Microsoft Corporation,') {
    throw 'The installed DevCon must have a valid Microsoft signature.'
}
$existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existingTask -and $existingTask.State -eq 'Running') {
    Stop-ScheduledTask -InputObject $existingTask
}
$staged = Join-Path $installDir ([IO.Path]::GetRandomFileName())
try {
    [IO.File]::WriteAllBytes($staged, [IO.File]::ReadAllBytes($source))
    if (Test-Path -LiteralPath $watcherScript) {
        Remove-Item -LiteralPath $watcherScript
    }
    [IO.File]::Move($staged, $watcherScript)
} finally {
    if (Test-Path -LiteralPath $staged) {
        Remove-Item -LiteralPath $staged
    }
}

$psExe = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
$arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -PackagePath "{1}"' -f $watcherScript, $package
$action = New-ScheduledTaskAction -Execute $psExe -Argument $arguments -WorkingDirectory $installDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Write-Output "Started $taskName from $installDir."
