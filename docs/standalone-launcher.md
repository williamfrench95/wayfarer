# Standalone Windows launcher

tools/Start-Wayfarer.ps1 is a foreground supervisor with one hidden Node child.
It requires Windows, PowerShell 7.2+, Node 24+, and a prepared standalone
installation. It does not register a service/task, install packages, change
configuration, replace another backend, or retry a run.

## Explicit launch

Select existing reviewed directories at the prompts below. Create and authorize
state/project directories separately before launch; initial state must be empty. Installation,
project and state must be disjoint. Junction/symlink directory paths are refused.
Use a dedicated PowerShell 7 console under the intended Windows account:

~~~powershell
$launch = @{
    InstallRoot = (Resolve-Path -LiteralPath (Read-Host 'Reviewed installation directory')).ProviderPath
    StateRoot   = (Resolve-Path -LiteralPath (Read-Host 'Reviewed state directory')).ProviderPath
    ProjectRoot = (Resolve-Path -LiteralPath (Read-Host 'Reviewed project directory')).ProviderPath
    UserHome    = [Environment]::GetFolderPath('UserProfile')
    NodePath    = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    Port        = [int](Read-Host 'Reviewed loopback port')
}
& (Join-Path $launch.InstallRoot 'tools/Start-Wayfarer.ps1') @launch
~~~

The examples select the current account's user profile. Use the same reviewed
selection when stopping. The backend
binds state to installation, project, home and service scopes. Optional
-GitHubRepository @('owner/repository') and -NetlifySite @('reviewed-site-id')
must describe approved scope. Changing a binding requires separately reviewed
fresh state. This launcher deliberately requires an explicit project.

NodePath is optional: lookup accepts only an application named node.exe and
checks --version with a five-second wait. A regular executable and Node >=24
are required. This does not verify publisher trust; trust the selected binary.
A hung version probe is left intact, never killed. NODE_OPTIONS, NODE_PATH and
inherited Git redirections are removed from child environments only.

DEEPSEEK_API_KEY is required by default. Only that selected key name is queried
in the current process environment, then the current Windows account's User
environment. Values never enter command arguments, output or logs. The launcher
does not enumerate User environment values or read another account's registry.
-RequiredProviderKeyNames @() is available only for an intentionally reviewed
deployment without DeepSeek. Other existing process environment is inherited.

Native clients use their existing authentication and the explicit home's
configuration. UserHome does not impersonate another Windows account. The
launcher does not repair stale integrations, grant AGY permissions or attest
provider readiness. Backend startup can perform its normal account checks.

## Ownership and shutdown

Exclusive creation of <StateRoot>.wayfarer-launcher.lock reserves this launcher
scope. It is beside state so initial state remains empty. The record includes
scope, port and process IDs, never credentials. Any existing lock is a refusal:
there is no stale-PID takeover. Start also refuses any .legacy-adoption entry in
StateRoot, even if installation-context.json already exists: import may be only
partially published. It checks before Node lookup and again before backend start.
The launcher never removes the importer's latch; importer recovery must complete
first. Stop remains available for a matching ready owner. An exclusive loopback
bind probes the supplied
port; the backend itself handles a later bind race without retry. This lock
coordinates this script, not arbitrary programs or manual backend starts.

The supervisor stays in its console; Node has no visible window. Only fixed
readiness/exit diagnostics and sanitized failure codes are displayed. Other
stdout/stderr is drained without logging or echoing. Readiness means the backend
reported its listener started, not that providers work. Startup observation is
bounded to 30 seconds. If unconfirmed, the supervisor reports uncertainty once
and continues holding the child, pipes and lock without retrying. Later readiness
permits Stop; otherwise investigate before closing the supervisor.

Drain active work and stop submissions before shutdown. In a second PowerShell
7 console, reconstruct the same scope and request stop:

~~~powershell
$stop = @{
    Action      = 'Stop'
    InstallRoot = (Resolve-Path -LiteralPath (Read-Host 'Reviewed installation directory')).ProviderPath
    StateRoot   = (Resolve-Path -LiteralPath (Read-Host 'Reviewed state directory')).ProviderPath
    ProjectRoot = (Resolve-Path -LiteralPath (Read-Host 'Reviewed project directory')).ProviderPath
    UserHome    = [Environment]::GetFolderPath('UserProfile')
    Port        = [int](Read-Host 'Reviewed loopback port')
}
& (Join-Path $stop.InstallRoot 'tools/Start-Wayfarer.ps1') @stop
~~~

Stop requires a matching ready lock. It sends one authenticated loopback
POST /admin/stop using only the selected state's administration token, held in
memory and never printed. Redirects/proxies are disabled and the request has a
five-second timeout. Acknowledgment does not prove native workers have exited.
The backend closes its listener and, after ten seconds, can cancel remaining
HTTP requests. This is not a transactional drain of provider or native work.

Ctrl+C/unwinding in the supervisor attempts the same endpoint only after
confirmed startup, then waits at most 15 seconds for the owned child. Forced
console closure or OS termination cannot promise cleanup. No process or child
tree is killed. There is no automatic restart or retry, even on exit code zero.

Only preflight failures before backend start remove their own marker. Every
backend start attempt retains its lock for operator review, including after a
separate Stop or Ctrl+C. Confirm backend/worker exit, a free port, and reconciled
partial work before manually removing only that exact lock. Preserve state and
project data. PID disappearance alone is insufficient evidence.

## Cutover and rollback limits

Preparation only: parent/operator must exercise disposable canaries for native
configuration, provider environment, permission attestation and graceful-stop
behavior before live cutover. Syntax validation alone proves none of these.
This script never replaces the incumbent supervisor or live port owner.

Rollback requires stopping submissions, draining/reconciling work and confirming
standalone backend/worker exit before the parent restores the previous reviewed
supervisor. Do not point an older backend at new standalone state or restore
stale snapshots over completed work. The launcher does not migrate conversations
or reverse project edits, provider actions, configuration or state bindings.

Syntax-only validation (does not execute the launcher):

~~~powershell
$launcherPath = Join-Path (Resolve-Path -LiteralPath (Read-Host 'Reviewed installation directory')).ProviderPath 'tools/Start-Wayfarer.ps1'
$tokens = $null
$parseErrors = $null
[void][System.Management.Automation.Language.Parser]::ParseFile(
    $launcherPath,
    [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw 'Launcher syntax validation failed' }
~~~
