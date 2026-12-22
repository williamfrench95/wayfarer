# Trusted project execution

Status: implementation candidate; not approved for live rollout. Real Codex acceptance passed. Claude and AGY acceptance is blocked by the installed runtimes. Passing fixture tests alone does not authorize deployment.

## Project access

The project rail's three-dot control opens Development access. An operator registers isolated development worktrees, their repository identity, a parent folder for future worktrees, dependency-cache folders, and development network access. Access is persisted with the existing project record until explicitly revoked. Existing labels do not acquire trust.

The authenticated project API exposes `GET/POST /projects/:id/access` and `POST /projects/:id/workspaces` under the existing dashboard chat base. New worktrees use a validated existing Git commit and a new `codex/<slug>` branch. Existing targets are refused; a partially completed creation is retained for inspection, not removed or replayed.

Trust configuration rejects redirected paths, volume roots, source checkouts as development workspaces, mismatched Git common directories, duplicate workspace identities, and protected-root overlaps. A project cannot change access while its turns or retained writers are active. Pending access writes also block admission of new turns.

In an installation-backed Build session, a project with configured access is required. Plan inspection remains available. The selected workspace controls cwd. Leads receive approved development write roots plus their Git metadata and caches; a worker receives its selected workspace's write root and required Git metadata. Plan receives no project, Git, or dependency-cache write grant. Existing native session records and conversation messages are preserved; changed scope fingerprints trigger a fresh policy checkpoint on the next user turn, not automatic replay.

The running status names the actual turn's mode and workspace. The composer separately selects the workspace for the next message. Worker jobs record their actual assigned path and workspace ID.

## Runner contract

`worker_dispatch` accepts `workspaceId`, never a path-derived grant. The backend resolves it against the parent's approved project configuration and freshly validates repository identity. Each scoped runner must expose `preflight({worktree, mode, executionPolicy})`. Unavailable capability returns before worker execution and tells the lead to continue within its own scope. Permission approval for a native command is never copied into a worker's policy.

Codex receives scoped workspace-write and network settings. Package-manager caches and temporary paths are redirected to an explicitly configured cache. Claude compiles the same roots but requires a supported active native sandbox; a failed preflight produces an actionable fixed diagnostic before model execution. Its trusted settings currently exclude implicit settings/MCP discovery to avoid additive unscoped grants; the owned backend MCP seam remains explicit. This is a compatibility limitation, not claimed native integration parity.

DSH has a per-workspace runner factory and reports that its current overlay does not enforce project filesystem/network scope. It is not promoted to trusted Build merely because it can edit files.

The AGY executor supports exact native file grants and exact approved commands only after verifying the actual per-job OS boundary and descendants. No general shell rule is installed. Its isolated authenticated runtime must be explicitly configured and preflighted. Current operator grants cover the disposable fixture only. No blanket permission transfer or successful general-project coding is claimed.

## Verification and rollout gate

Recorded local evidence is retained under ignored `.verification` paths:

- `trusted-codex-live.json`: real native Codex reproduced a failing addition test, repaired code, installed a pinned dependency, and passed tests with zero approval requests.
- `trusted-codex-resume.json`: a new adapter process continued the same native handle; existing code remained unchanged and installation was not repeated.
- `trusted-codex-boundary.json`: native sandbox Plan writes were denied, Build inside writes allowed, and outside writes denied. This verifies write containment, not restricted-read containment.
- `trusted-backend-codex.json`: real HTTP project registration, controlled worktree provisioning, native edit/install/test, scoped cache use, and duplicate-request receipt; zero approval requests.
- `claude-trusted-20260912-sandbox/`: real SDK startup refused required sandboxing because the Windows sandbox feature gate is disabled. No successful Claude workflow or model execution is claimed.
- `agy-trusted/`: the real boundary test denied unauthorized writes but allowed outside/protected reads. The executor stopped before any AGY provider call. No AGY workflow pass is claimed.

Focused regressions exercise scope inheritance, unknown workspace rejection, persistent configuration, Plan write-grant absence, active-writer protection, cache routing, stale native policies, partial execution retention, UI controls, and fixed failure diagnostics. Existing cancellation, steering, replay and restart suites remain part of the release battery.

Before rollout, obtain and verify supported Claude and AGY execution boundaries, then complete their real edit/install/test and recovery workflows. Only after every required workflow passes and the live bridge is idle should the licensing project receive its two previously authorized worktrees and a dedicated cache. Preserve current licensing files and chats; resume work only through a new user turn. This candidate must not be deployed based solely on the Codex and mocked-runner results.
