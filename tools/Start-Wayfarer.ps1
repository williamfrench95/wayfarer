#Requires -Version 7.2
[CmdletBinding()]
param(
    [ValidateSet('Start', 'Stop')][string]$Action = 'Start',
    [Parameter(Mandatory)][string]$InstallRoot,
    [Parameter(Mandatory)][string]$StateRoot,
    [Parameter(Mandatory)][string]$ProjectRoot,
    [Parameter(Mandatory)][string]$UserHome,
    [Parameter(Mandatory)][ValidateRange(1, 65535)][int]$Port,
    [string]$NodePath,
    [ValidateSet('DEEPSEEK_API_KEY')][string[]]$RequiredProviderKeyNames = @('DEEPSEEK_API_KEY'),
    [string[]]$GitHubRepository = @(),
    [string[]]$NetlifySite = @()
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$diagnostic = 'path_validation'

function Resolve-Directory([string]$Value) {
    if (-not [IO.Path]::IsPathFullyQualified($Value)) { throw 'Absolute path required.' }
    $item = Get-Item -LiteralPath $Value -Force
    if (-not $item.PSIsContainer -or $item.PSProvider.Name -ne 'FileSystem') { throw 'Existing directory required.' }
    # Reject aliases of the durable lock, including ancestor junctions.
    for ($cursor = $item; $null -ne $cursor; $cursor = $cursor.Parent) {
        if (($cursor.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Reparse directory refused.' }
    }
    return [IO.Path]::TrimEndingDirectorySeparator($item.FullName)
}
function Test-Contains([string]$ParentPath, [string]$ChildPath) {
    $relative = [IO.Path]::GetRelativePath($ParentPath, $ChildPath)
    return $relative -eq '.' -or (-not [IO.Path]::IsPathRooted($relative) -and
        $relative -ne '..' -and -not $relative.StartsWith('..' + [IO.Path]::DirectorySeparatorChar))
}
function New-NodeStartInfo([string[]]$NodeArguments) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $script:resolvedNode
    $info.WorkingDirectory = $script:install
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    foreach ($argument in $NodeArguments) { $info.ArgumentList.Add($argument) }
    # Child-only environment; injected Node code cannot run in the version probe.
    foreach ($key in @($info.Environment.Keys)) {
        if ($key -match '^(NODE_OPTIONS|NODE_PATH|GIT_.*)$') { [void]$info.Environment.Remove($key) }
    }
    return $info
}
function Request-GracefulStop {
    $tokenFile = Join-Path $script:state 'admin-token.txt'
    $item = Get-Item -LiteralPath $tokenFile -Force
    if ($item.PSIsContainer -or $item.Length -gt 4096 -or
        ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Invalid token file.' }
    $token = [IO.File]::ReadAllText($tokenFile).Trim()
    if ($token -notmatch '^[a-f0-9]{64}$') { throw 'Invalid token format.' }
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.UseProxy = $false
    $handler.AllowAutoRedirect = $false
    $client = [Net.Http.HttpClient]::new($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(5)
    $request = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Post, "http://127.0.0.1:$Port/admin/stop")
    $request.Headers.Add('x-bridge-admin', $token)
    $response = $null
    try {
        $response = $client.SendAsync($request, [Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
        if ([int]$response.StatusCode -ne 200) { throw 'Stop not acknowledged.' }
    } finally {
        if ($null -ne $response) { $response.Dispose() }
        $request.Dispose()
        $client.Dispose()
        $token = $null
    }
}
function Write-LockRecord {
    $bytes = [Text.Encoding]::UTF8.GetBytes(($script:record | ConvertTo-Json -Compress))
    $script:lockStream.Position = 0
    $script:lockStream.SetLength(0)
    $script:lockStream.Write($bytes, 0, $bytes.Length)
    $script:lockStream.Flush($true)
}

$lockStream = $null
$child = $null
$childStarted = $false
$ready = $false
$removeLock = $false
$exitStatus = 1
try {
    if (-not $IsWindows) { throw 'Windows required.' }
    $install = Resolve-Directory $InstallRoot
    $state = Resolve-Directory $StateRoot
    $project = Resolve-Directory $ProjectRoot
    $nativeHome = Resolve-Directory $UserHome
    foreach ($pair in @(@($install, $state), @($install, $project), @($state, $project))) {
        if ((Test-Contains $pair[0] $pair[1]) -or (Test-Contains $pair[1] $pair[0])) { throw 'Overlapping directories.' }
    }
    $entry = Join-Path $install 'wayfarer.cjs'
    if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw 'Missing entrypoint.' }
    # Fresh backend state must remain empty; lock lives beside it.
    $lockPath = $state + '.wayfarer-launcher.lock'
    if ($Action -eq 'Stop') {
        $diagnostic = 'stop_scope_validation'
        $lockItem = Get-Item -LiteralPath $lockPath -Force
        if ($lockItem.Length -gt 16384 -or $lockItem.PSIsContainer -or
            ($lockItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Invalid lock.' }
        $readerStream = [IO.File]::Open($lockPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
        $reader = [IO.StreamReader]::new($readerStream)
        try { $owner = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
        if ($owner.schema -ne 1 -or $owner.installRoot -ine $install -or $owner.stateRoot -ine $state -or
            $owner.projectRoot -ine $project -or $owner.userHome -ine $nativeHome -or $owner.port -ne $Port -or
            $owner.phase -ne 'ready') { throw 'Mismatched or uncertain lock.' }
        $diagnostic = 'graceful_stop'
        Request-GracefulStop
        Write-Output 'Graceful stop acknowledged. Verify backend and worker exit; the durable lock is retained.'
        $exitStatus = 0
    } else {
        $diagnostic = 'legacy_adoption_incomplete'
        if (Test-Path -LiteralPath (Join-Path $state '.legacy-adoption') -ErrorAction Stop) {
            throw 'Importer latch present; state may be partially published.'
        }
        $diagnostic = 'node_lookup'
        if ($NodePath) {
            if (-not [IO.Path]::IsPathFullyQualified($NodePath)) { throw 'Absolute NodePath required.' }
            $nodeItem = Get-Item -LiteralPath $NodePath -Force
        } else {
            $command = Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1
            $nodeItem = Get-Item -LiteralPath $command.Source -Force
        }
        if ($nodeItem.PSIsContainer -or $nodeItem.Name -ine 'node.exe' -or
            ($nodeItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Regular node.exe required.' }
        $resolvedNode = $nodeItem.FullName
        $diagnostic = 'lock_exists_or_unavailable'
        # Exclusive creation is a durable no-retry marker. Never reclaim by PID.
        $lockStream = [IO.File]::Open($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::Read)
        $record = [ordered]@{ schema = 1; installRoot = $install; stateRoot = $state; projectRoot = $project;
            userHome = $nativeHome; port = $Port; launcherPid = $PID; childPid = $null; phase = 'preflight' }
        Write-LockRecord
        $removeLock = $true

        $diagnostic = 'node_version'
        $probe = [Diagnostics.Process]::new()
        $probe.StartInfo = New-NodeStartInfo @('--version')
        [void]$probe.Start()
        $versionTask = $probe.StandardOutput.ReadLineAsync()
        $probeErrors = $probe.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        if (-not $probe.WaitForExit(5000)) {
            $diagnostic = 'node_version_timeout_process_preserved'
            $probe.Dispose()
            throw 'Probe timeout.'
        }
        $version = $versionTask.GetAwaiter().GetResult()
        if ($probe.ExitCode -ne 0 -or $version -notmatch '^v([0-9]+)\.[0-9]+\.[0-9]+$' -or [int]$Matches[1] -lt 24) {
            $probe.Dispose()
            throw 'Unsupported Node.'
        }
        $probe.Dispose()
        $diagnostic = 'port_occupied_or_unavailable'
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $Port)
        $listener.Server.ExclusiveAddressUse = $true
        try { $listener.Start() } finally { $listener.Stop() }

        $arguments = @($entry, '--state-root', $state, '--project-root', $project, '--user-home', $nativeHome, '--port', [string]$Port)
        foreach ($repository in $GitHubRepository) { $arguments += @('--github-repository', $repository) }
        foreach ($site in $NetlifySite) { $arguments += @('--netlify-site', $site) }
        $info = New-NodeStartInfo $arguments
        $info.Environment['HOME'] = $nativeHome
        $info.Environment['USERPROFILE'] = $nativeHome
        $info.Environment['CODEX_HOME'] = Join-Path $nativeHome '.codex'
        $info.Environment['CLAUDE_CONFIG_DIR'] = Join-Path $nativeHome '.claude'
        $info.Environment['APPDATA'] = Join-Path $nativeHome 'AppData/Roaming'
        $info.Environment['LOCALAPPDATA'] = Join-Path $nativeHome 'AppData/Local'
        foreach ($name in $RequiredProviderKeyNames) {
            $diagnostic = 'required_provider_key_missing:' + $name
            # Only selected names, not all User environment values. Process wins.
            $value = [Environment]::GetEnvironmentVariable($name, 'Process')
            if ([string]::IsNullOrWhiteSpace($value)) { $value = [Environment]::GetEnvironmentVariable($name, 'User') }
            if ([string]::IsNullOrWhiteSpace($value)) { throw 'Missing key.' }
            $info.Environment[$name] = $value
            $value = $null
        }
        $child = [Diagnostics.Process]::new()
        $child.StartInfo = $info
        # Recheck after preflight; binding alone does not prove import completed.
        $diagnostic = 'legacy_adoption_incomplete'
        if (Test-Path -LiteralPath (Join-Path $state '.legacy-adoption') -ErrorAction Stop) {
            throw 'Importer latch present; state may be partially published.'
        }
        $diagnostic = 'backend_start_uncertain'
        $removeLock = $false
        $record.phase = 'starting'
        Write-LockRecord
        [void]$child.Start()
        $childStarted = $true
        $record.childPid = $child.Id
        Write-LockRecord
        $stderrDrain = $child.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        $lineTask = $child.StandardOutput.ReadLineAsync()
        $startupDeadline = [DateTime]::UtcNow.AddSeconds(30)
        $startupUncertain = $false
        while (-not $child.HasExited) {
            if ($null -ne $lineTask -and $lineTask.IsCompleted) {
                $line = $lineTask.GetAwaiter().GetResult()
                if ($line -ceq "Wayfarer listening at http://127.0.0.1:$Port") {
                    $ready = $true
                    $record.phase = 'ready'
                    Write-LockRecord
                    Write-Output "Wayfarer listening on 127.0.0.1:$Port (child $($child.Id)); automatic restart disabled."
                    $stdoutDrain = $child.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
                    $lineTask = $null
                } elseif ($null -eq $line) { $lineTask = $null }
                else { $lineTask = $child.StandardOutput.ReadLineAsync() }
            }
            if (-not $ready -and -not $startupUncertain -and [DateTime]::UtcNow -gt $startupDeadline) {
                $startupUncertain = $true
                $record.phase = 'uncertain'
                Write-LockRecord
                Write-Warning 'Startup unconfirmed after 30 seconds. Supervisor retains the child and lock; no retry or termination.'
                # Keep pipes and ownership alive instead of abandoning an uncertain
                # child. Continue observing; a later ready marker permits Stop.
            }
            Start-Sleep -Milliseconds 200
        }
        $exitStatus = $child.ExitCode
        Write-Output "Backend exited with code $exitStatus. Lock retained for review; no retry."
    }
} catch {
    # Never echo exception text, native stderr, request headers or key values.
    Write-Warning "Wayfarer launcher failed ($diagnostic). No process was killed or restarted."
    $exitStatus = 1
} finally {
    # Ctrl+C/unwinding: request graceful stop only after confirmed owned startup.
    if ($null -ne $child) {
        try {
            if ($childStarted -and -not $child.HasExited -and $ready) {
                Request-GracefulStop
                [void]$child.WaitForExit(15000)
            }
            # Child exit alone cannot prove native workers drained. Keep the marker.
        } catch { $removeLock = $false }
        $child.Dispose() # Releases handles, never terminates a process.
    }
    if ($null -ne $lockStream) {
        $lockStream.Dispose()
        if ($removeLock) { Remove-Item -LiteralPath $lockPath -Force }
        else { Write-Warning 'Durable lock retained. Review backend, workers and incomplete work before manually removing this exact lock.' }
    }
}
exit $exitStatus
