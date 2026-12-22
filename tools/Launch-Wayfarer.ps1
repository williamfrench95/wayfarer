<#
.SYNOPSIS
  Idempotent "make sure Wayfarer is up, then open it" entry point.

.DESCRIPTION
  Runs under Windows PowerShell 5.1 (the shell every shortcut and scheduled
  task gets by default), so it can be the target of a desktop icon, a Start
  Menu entry and a logon/heartbeat task without any extra install.

  Start-Wayfarer.ps1 is deliberately fail-closed: after any backend exit it
  retains its lock and refuses to start again until a human removes it. That
  is the right call for an operator reviewing an incident, but it also means
  one crash leaves every Codex session stranded until someone notices. This
  wrapper adds exactly one thing on top: it recognises a lock that is
  *provably* stale (nothing listens on the port AND both recorded PIDs are
  gone), archives it beside the state directory for later review, and starts
  the supervisor again. It never kills a process and never removes a lock
  whose owner might still be alive.

  Sequence:
    1. GET /dashboard on the configured port. 200 => already up.
    2. Otherwise wait briefly for a backend that is still starting.
    3. Otherwise archive a provably stale lock and start the supervisor
       (tools/Start-Wayfarer.ps1 via .local/Run-Wayfarer.ps1) detached.
    4. Wait for /dashboard to answer, then open it (Chrome app window when
       Chrome is installed, else the default browser).

.PARAMETER NoBrowser
  Ensure the backend is running but do not open a browser window. Used by the
  logon/heartbeat scheduled task.

.PARAMETER Stop
  Ask the running backend to stop gracefully (delegates to Start-Wayfarer.ps1
  -Action Stop) and exit.

.NOTES
  Reads .local/live-config.json for the machine-specific state root, project
  root, port and repositories. Appends a short log to
  <stateRoot parent>\wayfarer-launcher.log so a failed logon start can be
  diagnosed after the fact.
#>
[CmdletBinding()]
param(
    [switch]$NoBrowser,
    [switch]$Stop,
    # Wait until the bridge reports no in-flight requests (up to -RestartWaitSeconds), then stop
    # and start it again so a new build is picked up without cutting a running turn.
    [switch]$Restart,
    [int]$RestartWaitSeconds = 900
)
$ErrorActionPreference = 'Stop'

$install = Split-Path $PSScriptRoot -Parent
$configPath = Join-Path $install '.local\live-config.json'
if (-not (Test-Path -LiteralPath $configPath)) { throw "Missing $configPath" }
$config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
$port = [int]$config.port
$stateRoot = [string]$config.stateRoot
$stateParent = Split-Path $stateRoot -Parent
$lockPath = $stateRoot + '.wayfarer-launcher.lock'
$logPath = Join-Path $stateParent 'wayfarer-launcher.log'
$dashboardUrl = "http://127.0.0.1:$port/dashboard"

function Write-Log([string]$Message) {
    $line = '{0:yyyy-MM-dd HH:mm:ss} {1}' -f (Get-Date), $Message
    try { Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8 } catch {}
    Write-Host $line
}

function Test-Dashboard {
    try {
        $response = Invoke-WebRequest -Uri $dashboardUrl -UseBasicParsing -TimeoutSec 3
        return ($response.StatusCode -eq 200)
    } catch { return $false }
}

function Wait-Dashboard([int]$Seconds) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        if (Test-Dashboard) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Test-ProcessAlive($ProcessId) {
    if ($null -eq $ProcessId) { return $false }
    try { Get-Process -Id ([int]$ProcessId) -ErrorAction Stop | Out-Null; return $true } catch { return $false }
}

function Get-PortListener {
    try {
        return Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction Stop |
            Where-Object { $_.LocalAddress -eq '127.0.0.1' -or $_.LocalAddress -eq '0.0.0.0' } |
            Select-Object -First 1
    } catch { return $null }
}

function Find-Pwsh7 {
    # Start-Wayfarer.ps1 needs PowerShell 7.2+. Prefer a real install; fall back
    # to the copy the Codex runtime ships (its hash directory rotates on
    # updates, so it is resolved by glob, newest first).
    $candidates = @()
    try { $candidates += (Get-Command pwsh.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source } catch {}
    $candidates += (Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe')
    $codexGlob = Join-Path $env:USERPROFILE '.cache\codex-runtimes\*\dependencies\native\powershell\pwsh.exe'
    $codexCopies = Get-ChildItem -Path $codexGlob -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending
    foreach ($copy in $codexCopies) { $candidates += $copy.FullName }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
    }
    throw 'PowerShell 7.2+ (pwsh.exe) not found. Install it with: winget install Microsoft.PowerShell'
}

function Open-Dashboard {
    if ($NoBrowser) { return }
    $chrome = @(
        (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
        (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
    if ($chrome) {
        # --app gives Wayfarer its own window and taskbar entry instead of a tab
        # lost among the others. The page's manifest/icon supplies the icon.
        Start-Process -FilePath $chrome -ArgumentList ('--app=' + $dashboardUrl)
        Write-Log "Opened $dashboardUrl in a Chrome app window."
    } else {
        Start-Process $dashboardUrl
        Write-Log "Opened $dashboardUrl in the default browser."
    }
}

function Sync-Catalog {
    # catalog/codex-models.json is the source of truth for Codex's model
    # picker; ~/.codex/config.toml points model_catalog_json at the runtime
    # copy beside the state directory so checkout moves never break Codex.
    $source = Join-Path $install 'catalog\codex-models.json'
    $target = Join-Path $stateParent 'codex-models.json'
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { return }
    $sourceHash = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash
    $targetHash = if (Test-Path -LiteralPath $target -PathType Leaf) { (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash } else { '' }
    if ($sourceHash -ne $targetHash) {
        Copy-Item -LiteralPath $source -Destination $target -Force
        Write-Log "Synced model catalog to $target ($($sourceHash.Substring(0, 12)))."
    }
}

function Get-InFlight {
    # The admin token authorises the snapshot read; null when the bridge is not answering.
    try {
        $tokenFile = Join-Path $stateRoot 'admin-token.txt'
        $adminToken = ([IO.File]::ReadAllText($tokenFile)).Trim()
        $snapshot = Invoke-WebRequest -Uri "http://127.0.0.1:$port/dashboard/api/snapshot" -UseBasicParsing -TimeoutSec 5 `
            -Headers @{ 'x-dashboard-token' = $adminToken } | Select-Object -ExpandProperty Content | ConvertFrom-Json
        return [int]$snapshot.stats.active
    } catch { return $null }
}

if ($Restart) {
    if (-not (Test-Dashboard)) { Write-Log 'Restart requested but the bridge is not serving; starting it instead.' }
    else {
        $deadline = (Get-Date).AddSeconds($RestartWaitSeconds)
        $inFlight = Get-InFlight
        while ($null -ne $inFlight -and $inFlight -gt 0 -and (Get-Date) -lt $deadline) {
            Write-Log "Restart waiting: $inFlight request(s) in flight."
            Start-Sleep -Seconds 10
            $inFlight = Get-InFlight
        }
        if ($null -ne $inFlight -and $inFlight -gt 0) { Write-Log 'Restart abandoned: the bridge never went idle.'; exit 4 }
        $pwsh = Find-Pwsh7
        $launch = @{ Action = 'Stop'; InstallRoot = $install; StateRoot = $stateRoot; ProjectRoot = $config.projectRoot
            UserHome = $config.userHome; Port = $port }
        & $pwsh -NoProfile -NonInteractive -File (Join-Path $install 'tools\Start-Wayfarer.ps1') @launch | Out-Null
        Write-Log 'Restart: graceful stop requested while idle.'
        $gone = (Get-Date).AddSeconds(30)
        while ((Get-PortListener) -and (Get-Date) -lt $gone) { Start-Sleep -Milliseconds 500 }
    }
    # Fall through to the normal ensure-running path (which archives the retained lock).
}

if ($Stop) {
    $pwsh = Find-Pwsh7
    $launch = @{ Action = 'Stop'; InstallRoot = $install; StateRoot = $stateRoot; ProjectRoot = $config.projectRoot
        UserHome = $config.userHome; Port = $port }
    & $pwsh -NoProfile -NonInteractive -File (Join-Path $install 'tools\Start-Wayfarer.ps1') @launch
    Write-Log "Graceful stop requested (exit $LASTEXITCODE)."
    exit $LASTEXITCODE
}

Sync-Catalog

if (Test-Dashboard) {
    Write-Log "Wayfarer already serving on port $port."
    Open-Dashboard
    exit 0
}

# Something may be listening but not ready yet (backend still starting).
$listener = Get-PortListener
if ($listener) {
    Write-Log "Port $port is held by PID $($listener.OwningProcess); waiting for the dashboard."
    if (Wait-Dashboard 20) { Write-Log 'Dashboard came up.'; Open-Dashboard; exit 0 }
    Write-Log "Port $port is held by PID $($listener.OwningProcess) but /dashboard never answered. Not touching it."
    exit 2
}

# Nothing listens. Decide whether an existing lock is stale.
if (Test-Path -LiteralPath $lockPath) {
    $record = $null
    try { $record = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json } catch {}
    $childAlive = $false; $launcherAlive = $false
    if ($record) {
        $childAlive = Test-ProcessAlive $record.childPid
        $launcherAlive = Test-ProcessAlive $record.launcherPid
    }
    if ($childAlive) {
        # A live child that is not yet listening: give it time rather than race it.
        Write-Log "Lock child PID $($record.childPid) is alive (phase $($record.phase)); waiting."
        if (Wait-Dashboard 30) { Write-Log 'Dashboard came up.'; Open-Dashboard; exit 0 }
        Write-Log 'Child is alive but never became ready. Leaving it for review.'
        exit 3
    }
    if ($launcherAlive) {
        # Supervisor still unwinding after its child exited; let it finish.
        Start-Sleep -Seconds 3
        $launcherAlive = Test-ProcessAlive $record.launcherPid
    }
    if ($launcherAlive) {
        Write-Log "Lock launcher PID $($record.launcherPid) is still alive without a child. Leaving it for review."
        exit 3
    }
    # Provably stale: no listener, no child, no launcher. Archive, never delete.
    $archive = '{0}.stale-{1:yyyyMMdd-HHmmss}' -f $lockPath, (Get-Date)
    Move-Item -LiteralPath $lockPath -Destination $archive -Force
    Write-Log "Archived stale lock (child $($record.childPid), launcher $($record.launcherPid), phase $($record.phase)) to $archive"
}

$pwsh = Find-Pwsh7
$runner = Join-Path $install '.local\Run-Wayfarer.ps1'
if (-not (Test-Path -LiteralPath $runner)) { throw "Missing $runner" }
Write-Log "Starting supervisor: $pwsh -File $runner"
Start-Process -FilePath $pwsh -WorkingDirectory $install -WindowStyle Hidden `
    -ArgumentList @('-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-File', $runner)

if (Wait-Dashboard 45) {
    Write-Log "Wayfarer is serving on port $port."
    Open-Dashboard
    exit 0
}
Write-Log 'Wayfarer did not become ready within 45 seconds. Check the lock file phase and the supervisor.'
exit 1
