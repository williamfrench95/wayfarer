<#
.SYNOPSIS
  Install (or remove) the user-facing Wayfarer entry points on this machine.

.DESCRIPTION
  Creates, for the current user only (no elevation):
    * Scheduled task "Wayfarer": runs tools/Launch-Wayfarer.ps1 -NoBrowser at
      logon and every 5 minutes after that. The wrapper is idempotent, so the
      repetition is a heartbeat: if the backend has died and left a stale
      lock, the next tick archives the lock and restarts it.
    * Desktop and Start Menu shortcuts "Wayfarer" that run the same wrapper
      with the browser enabled, using bridge-ui/wayfarer.ico.
  Disables (does not delete) the legacy "Codex Selective Bridge" task, which
  ran the fail-closed supervisor directly and could never recover on its own.

.PARAMETER Uninstall
  Remove the "Wayfarer" task and both shortcuts. The legacy task is left in
  whatever state it is in.
#>
[CmdletBinding()]
param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'

$install = Split-Path $PSScriptRoot -Parent
$wrapper = Join-Path $install 'tools\Launch-Wayfarer.ps1'
# wscript.exe (a GUI-subsystem host) runs the .js, which starts PowerShell with
# window style 0. Running powershell.exe directly from a shortcut or task
# flashes a console no matter what -WindowStyle says; see Launch-Wayfarer.js.
$host_ = Join-Path $install 'tools\Launch-Wayfarer.js'
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$icon = Join-Path $install 'bridge-ui\wayfarer.ico'
$taskName = 'Wayfarer'
$legacyTaskName = 'Codex Selective Bridge'
$shortcuts = @(
    (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Wayfarer.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'Wayfarer.lnk')
)

if ($Uninstall) {
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
        Write-Host "Removed scheduled task '$taskName'."
    }
    foreach ($path in $shortcuts) {
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force; Write-Host "Removed $path" }
    }
    exit 0
}

foreach ($required in @($wrapper, $host_, $wscript)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "Missing $required" }
}

# --- Scheduled task -----------------------------------------------------------
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$userId = "$env:USERDOMAIN\$env:USERNAME"
$arguments = '//B //Nologo "{0}" -NoBrowser' -f $host_
$xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Keeps the Wayfarer bridge (Codex/Claude/DeepSeek/AGY proxy and dashboard on 127.0.0.1) running for this user. Idempotent heartbeat; see tools/Launch-Wayfarer.ps1.</Description>
    <URI>\$taskName</URI>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>$userId</UserId>
    </LogonTrigger>
    <!-- A repetition hangs off the trigger that fired, so a logon-only trigger
         registered mid-session never repeats until the next logon. The daily
         calendar trigger with a 24 h repetition window is the Task Scheduler
         idiom for "every five minutes, from now, forever". -->
    <CalendarTrigger>
      <StartBoundary>$((Get-Date).ToString('yyyy-MM-dd'))T00:00:00</StartBoundary>
      <Repetition>
        <Interval>PT5M</Interval>
        <Duration>P1D</Duration>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <Enabled>true</Enabled>
      <ScheduleByDay>
        <DaysInterval>1</DaysInterval>
      </ScheduleByDay>
    </CalendarTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$sid</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT5M</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>$wscript</Command>
      <Arguments>$([Security.SecurityElement]::Escape($arguments))</Arguments>
      <WorkingDirectory>$install</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@
Register-ScheduledTask -TaskName $taskName -Xml $xml -Force | Out-Null
Write-Host "Registered scheduled task '$taskName' (logon + every 5 min, current user)."

$legacy = Get-ScheduledTask -TaskName $legacyTaskName -ErrorAction SilentlyContinue
if ($legacy -and $legacy.State -ne 'Disabled') {
    Disable-ScheduledTask -TaskName $legacyTaskName | Out-Null
    Write-Host "Disabled legacy task '$legacyTaskName' (kept for reference; it cannot self-recover)."
}

# --- Shortcuts ----------------------------------------------------------------
$shell = New-Object -ComObject WScript.Shell
foreach ($path in $shortcuts) {
    $link = $shell.CreateShortcut($path)
    $link.TargetPath = $wscript
    $link.Arguments = '//B //Nologo "{0}"' -f $host_
    $link.WorkingDirectory = $install
    $link.Description = 'Start Wayfarer and open its dashboard'
    if (Test-Path -LiteralPath $icon -PathType Leaf) { $link.IconLocation = "$icon,0" }
    $link.Save()
    Write-Host "Wrote $path"
}
$legacyUrl = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Wayfarer.url'
if (Test-Path -LiteralPath $legacyUrl) {
    Remove-Item -LiteralPath $legacyUrl -Force
    Write-Host "Removed old bookmark $legacyUrl (superseded by Wayfarer.lnk)."
}
Write-Host 'Done. Double-click the Wayfarer icon on the desktop or find it in the Start Menu.'
