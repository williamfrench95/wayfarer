<#
.SYNOPSIS
  Start one Claude Code session that goes through the Wayfarer bridge.

.DESCRIPTION
  Sets ANTHROPIC_BASE_URL for this one process only — never in your user
  environment or settings — so Claude Code's own `claude-*` traffic passes
  through the bridge to Anthropic with Claude Code's own credential, and the
  Wayfarer agents become pickable models:

    /model codex-astra      Codex (Astra) runs the turn, Plan mode
    /model codex-sol        Codex (Sol) runs the turn, Plan mode
    /model deepseek-flash   DeepSeek Flash answers (text only)
    /model dsh              the DSH worker implements in its linked worktree
    /model agy-research     AGY (Gemini) research, citations only

  Each such turn runs as a Wayfarer chat tied to this Claude Code session
  (titled "Claude Code thread · …"), visible in the console; approval cards
  appear there. `/model claude-…` switches back to Claude at any time.

  The bridge must be running (the Wayfarer icon, or tools/Launch-Wayfarer.ps1).
  A stopped bridge would make this session's Claude calls fail, which is why
  the setting is per process: every other Claude Code session is unaffected.

.PARAMETER Port
  Bridge port (default from .local/live-config.json, else 4000).

.EXAMPLE
  powershell -File tools\Start-Claude-Wayfarer.ps1
  powershell -File tools\Start-Claude-Wayfarer.ps1 -- --model codex-astra
#>
[CmdletBinding()]
param(
    [int]$Port = 0,
    [Parameter(ValueFromRemainingArguments = $true)][string[]]$ClaudeArgs = @()
)
$ErrorActionPreference = 'Stop'
$install = Split-Path $PSScriptRoot -Parent
if ($Port -le 0) {
    $configPath = Join-Path $install '.local\live-config.json'
    $Port = if (Test-Path -LiteralPath $configPath) { [int]((Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json).port) } else { 4000 }
}
$base = "http://127.0.0.1:$Port/anthropic"
try {
    $health = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/dashboard" -UseBasicParsing -TimeoutSec 3
    if ($health.StatusCode -ne 200) { throw 'not serving' }
} catch {
    Write-Error "Wayfarer is not serving on port $Port. Start it first (Wayfarer icon or tools\Launch-Wayfarer.ps1)."
    exit 2
}
$claude = Get-Command claude -ErrorAction SilentlyContinue
if (-not $claude) { Write-Error 'claude was not found on PATH.'; exit 3 }
Write-Host "Claude Code via Wayfarer: ANTHROPIC_BASE_URL=$base (this process only). Agent models: codex-astra, codex-sol, deepseek-flash, dsh, agy-research."
$env:ANTHROPIC_BASE_URL = $base
& $claude.Source @ClaudeArgs
exit $LASTEXITCODE
