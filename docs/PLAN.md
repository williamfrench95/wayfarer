# Wayfarer design principles & milestone log

This document captures Wayfarer's core architecture goals, non-negotiable
engineering invariants, and delivery milestones.

## Vision

Provide three equivalent front doors — **Codex desktop**, **Claude Code**, and
**Wayfarer's own web console** — over one local agent fabric:

- Any orchestrator can delegate bounded work to any worker (Codex, Claude,
  DeepSeek Flash, the write-capable DSH worktree runner, and Gemini/Antigravity
  public research).
- When Codex or Claude quota hits pressure, automatic turns shift cleanly to the
  other frontier provider or DSH without stranding work.
- Every run is observable in Wayfarer's Operations console under its true
  provider, model, and route.
- A Wayfarer chat can be handed off to its native app (`codex://threads/...`
  deep link or `claude --resume ...`) and reclaimed cleanly.
- Shared context (SQLite memory, work map, git trust) travels with the work.
- Native harness permissions are relayed rather than weakened or bypassed.
- Bidirectional **"model = agent"** pickers let Codex select `claude-code`,
  `claude-opus-5-6`, `dsh`, or `agy-*` and let Claude Code select
  `codex-gpt-6.3-astra`, `deepseek-flash`, `dsh`, or `agy-*`.

## Engineering principles

1. **Harness-native permissions, relayed.** Codex uses Codex's sandbox and
   approval requests; Claude uses the Agent SDK permission system
   (`permissionMode`, `canUseTool`) with prompts relayed to the console; DSH
   edits only inside an isolated linked Git worktree; AGY stays strictly
   read-only public research. Every capability shown in the UI is enforced by
   the backend.
2. **Identity contract.** Every run carries `{surface, provider, model, route}`
   from spawn to telemetry.
3. **One owner per fact.** Model catalogs (`src/chat/cockpit-models.cjs`),
   capabilities, and CSP policies have a single source of truth; generated
   artifacts are never hand-edited.
4. **Fail-closed verification.** Every change rebuilds the SHA-256 manifest
   (`.dashboard-build/review-manifest.json`) and passes the full hermetic Node,
   Playwright, and Python battery (`npm test`) before merge.
5. **Graceful live restarts.** Restarts wait until `/dashboard/api/snapshot`
   reports zero in-flight requests so active sessions are never cut mid-turn.

## Milestones

### M1 — Standalone consolidation
- [x] Deterministic build (`npm run build`) + SHA-256 manifest gate
      (`tools/verify.cjs`).
- [x] Hermetic test isolation (environment scrubbing so unit tests never touch
      live keys or network).
- [x] Fail-closed supervisor + stale-lock recovery (`tools/Start-Wayfarer.ps1`,
      `tools/Launch-Wayfarer.ps1`).
- [x] Architecture, permissions, and launcher recovery docs (`docs/`).

### M2 — Stability & single-source model catalog
- [x] Unified model registry in `src/chat/cockpit-models.cjs`, published via
      `GET /dashboard/api/chat/sessions` and mirrored into
      `catalog/codex-models.json`.
- [x] Support for OpenAI GPT-6.x (`gpt-6.3-astra`, `gpt-6.2-sol`,
      `gpt-6.1-terra`, `gpt-6-luna`), Anthropic Claude 5.x (`claude-opus-5-6`,
      `claude-sonnet-5-6`, `claude-haiku-5-5`, `claude-fable-5-2`,
      `claude-opus-5-5`, `claude-sonnet-5-5`), Google Gemini 4 / Helium (23 AGY
      handles), and DeepSeek (`deepseek-flash`, `deepseek-v4-pro`).
- [ ] Operations health card summarizing bridge uptime, active branch/dirty
      count, lock phase, and heartbeat status.
- [ ] Per-workspace DSH telemetry indexing in `src/telemetry/resource-worker.cjs`.

### M3 — Delegation symmetry & context
- [x] `worker_dispatch` supports Plan-only Codex/Claude leaves alongside AGY,
      Flash, and DSH (`src/chat/cockpit-worker-routing.cjs`).
- [x] Quota-aware fallback chain (`frontier -> other frontier -> DSH`) with
      honest worker-specific instruction prefixes (`src/chat/cockpit-policy.cjs`).
- [x] Deterministic context compiler (`src/chat/cockpit-context-compiler.cjs`)
      and workspace workmap/topology mounting.
- [ ] Route internal DeepSeek helper clients through the bridge usage tap.

### M4 — Native-grade permissions & multi-worktree DSH
- [x] Claude Build mode relaying SDK `canUseTool` prompts and session-scoped
      allow rules to the Wayfarer permission card.
- [x] Multi-worktree DSH execution (`dsh_implement` and top-level DSH turns
      accept explicit linked Git worktrees; primary checkouts remain blocked).
- [x] Strict read-only enforcement for AGY research workers.
- [ ] Relay Codex child-thread (native subagent) approvals once exposed on the
      upstream wire protocol.

### M5 — Bidirectional "Model = Agent" pickers
- [x] Codex side: OpenAI Responses SSE facade (`src/bridge/cockpit-model-agents.cjs`)
      routing `claude-*`, `dsh*`, and `agy-*` picker slugs to live Wayfarer
      turns.
- [x] Claude Code side: `/anthropic` passthrough + Anthropic Messages SSE facade
      (`src/bridge/cockpit-anthropic-route.cjs`, `tools/Start-Claude-Wayfarer.ps1`)
      routing `codex-*`, `deepseek-*`, `dsh*`, and `agy-*`.

### M6 — Maintainability & packaging follow-ups
- [x] Runtime source lives in the repository as ordinary modules; the build
      verifies and hashes it.
- [x] Chat engine, bridge, Codex and Claude adapters and scoped services split
      into focused modules under `src/`.
- [x] Chat console written as ES modules in `bridge-ui/src/` and bundled into
      `bridge-ui/wayfarer.js`.
- [x] Size limits enforced by `npm run lint`, with a ceiling for every file that
      still exceeds them.
- [ ] Empty the `OVERSIZED` list in `eslint.config.mjs`.
- [ ] Claude desktop resume deep-link support if exposed upstream.
