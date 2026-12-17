param([string]$PackagePath = $PSScriptRoot)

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
