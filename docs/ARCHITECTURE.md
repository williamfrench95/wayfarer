# Wayfarer architecture

A code-level map of Wayfarer's runtime modules, routing boundaries, delegation
seams, and verification layout.

## Process shape

`node wayfarer.cjs --state-root <dir> --project-root <dir> --port 4000`
starts the HTTP bridge created by `createBridge()` in
`src/bridge/selective-bridge.js`, a small entry point over two halves:

- `src/bridge/proxy/`: `handler` runs the gates and picks a route, `routing`
  decides the provider and which headers it may see, `upstream` streams the
  answer back, and `exchange` owns one request's deadline, cancellation and
  accounting.
- `src/bridge/dashboard/`: `routes` serves the console and its API under the
  nonce policy, `assets` is the static allowlist, `chat-mount` mounts the chat
  backend, and `request-ledger`, `usage-tap`, `worktree-scan`,
  `resource-reader` and `snapshot` hold the bounded observations it publishes.

`npm run build` has two steps. `tools/build-ui.cjs` bundles the console modules
in `bridge-ui/src/` into `bridge-ui/wayfarer.js`, the only generated source file.
`.dashboard-build/build.py` then verifies the static contracts (every local
`require()` resolves, the CSP keeps its nonces, the asset allowlist matches
`bridge-ui/`) and hashes every reviewed file into
`.dashboard-build/review-manifest.json`. Both outputs are committed and
reproducible, so CI rebuilds them and refuses a difference, and
`tools/verify.cjs` refuses to run the test battery when a file no longer matches
its hash.

One Node 24 HTTP server on `127.0.0.1:<port>` serves three surfaces:

1. **The proxy** (`/v1/*`, `/responses`, `/alpha/search`, `/anthropic/*`):
   - **Codex desktop** points `openai_base_url` at `http://127.0.0.1:<port>/v1`.
     Requests carrying the account's ChatGPT token are routed by model:
     `deepseek-flash` / `deepseek-v4-pro` → DeepSeek, Wayfarer agent slugs
     (`claude-code`, `claude-opus-5-6`, `dsh`, `agy-*`) → local Wayfarer chat
     turns streamed back as OpenAI Responses SSE (`src/bridge/cockpit-model-agents.cjs`),
     everything else → the ChatGPT Codex backend. Usage and rate-limit headers
     are tapped; upstream bodies are forwarded untouched.
   - **Claude Code** (via `tools/Start-Claude-Wayfarer.ps1`) points
     `ANTHROPIC_BASE_URL` at `http://127.0.0.1:<port>/anthropic`. Native
     `claude-*` traffic passes straight through to Anthropic with Claude Code's
     own credential untouched (`src/bridge/cockpit-anthropic-route.cjs`), while
     cross-provider slugs (`codex-gpt-6.3-astra`, `deepseek-flash`, `dsh`,
     `agy-*`) run as local Wayfarer turns streamed back as Anthropic Messages
     SSE.
2. **The dashboard** (`/dashboard`, `/dashboard/operations`,
   `/dashboard?view=operations`, `/dashboard/assets/*`,
   `/dashboard/api/snapshot`): serves the Wayfarer chat console
   (`bridge-ui/wayfarer.html` + css/js) and the Operations diagnostics surface
   (`bridge-ui/operations.html` + css/js). Static assets come from an explicit
   allowlist; HTML pages receive a per-process cryptographic nonce for both CSP
   (`script-src 'nonce-...'`, `style-src 'nonce-...'`, `frame-ancestors 'none'`)
   and `x-dashboard-token` write authentication.
3. **The chat backend** (`/dashboard/api/chat/*`, `src/chat/cockpit-chat.cjs`):
   sessions, turns, branches, child chats, SQLite memory, planning tools,
   project access policies, and native handoff. `cockpit-chat.cjs` only composes:
   `settings` validates the options, `core/` holds pure rules and text, `state/`
   owns what is stored, held or locked, `runners/` run one provider attempt each,
   `turns/` plan, run and steer a turn, `planning/` serves the tools a running
   turn may call, and `http/routes` is one table of method, path, auth level and
   handler. Every class names the collaborators it takes in its constructor.
   All delegated workers share `planning/delegation`: persist a child chat, run
   it against the call's deadline, judge it by the tool's own success rule, bill
   it, store it.

State lives strictly outside the checkout in the bound `--state-root` directory
(`src/bridge/wayfarer-boundary.cjs` pins install root, user home, workspace, and
service scopes on first start via `installation-context.json`):
`cockpit-chat.json`, `memory.sqlite`, `bridge-usage.json`,
`account-observations.json`, `admin-token.txt`, and DSH worker state.

## The chat console

`bridge-ui/wayfarer.html` loads one script, `bridge-ui/wayfarer.js`. It is
committed unminified, so a checkout or a package runs without a bundler and the
served file stays readable. Its source is `bridge-ui/src/`, one directory per
part of the page:

| Directory | Owns |
|---|---|
| `core/` | element lookup, configuration, the view state, API transport, storage, the status line |
| `app/` | the full render, event wiring, keyboard shortcuts, boot |
| `session/`, `sidebar/`, `projects/`, `header/` | loading and changing conversations, the rail, projects, the header menu |
| `thread/`, `markdown/`, `interactions/` | the transcript, live activity, inert Markdown, permission and question cards |
| `composer/`, `delivery/` | route and mode controls; sending, steering, and the journal of unconfirmed deliveries |
| `workers/`, `native/`, `memory/`, `context/`, `layout/` | child chats, native history and handoff, the Memory and Context drawers |

`main.js` is the entry point. Imports never form a cycle: views import the
actions their buttons start, and an action that needs a repaint asks
`core/repaint.js`, where `main.js` registers the views.

A message is journaled in the browser before it is written, under an id that a
retry reuses. A 4xx answer settles it; after a timeout, a lost connection or a
5xx the console reports the delivery as unconfirmed and never resends it by
itself.

## Providers and orchestrators

All provider model lists are centralized in `src/chat/cockpit-models.cjs` and
published to the UI via `GET /dashboard/api/chat/sessions`.

| Provider | Role | Implementation |
|---|---|---|
| `codex` | orchestrator (default for `auto`) | `src/workers/cockpit-codex-interactive.cjs` over `src/workers/codex/`: live `codex app-server` over JSON-RPC stdio; durable threads via `thread/resume` |
| `claude` | orchestrator | `src/workers/cockpit-claude-interactive.cjs` over `src/workers/claude/`: `@anthropic-ai/claude-agent-sdk` with injectable `queryFn`; durable via SDK `resume` |
| `deepseek` | text-only leaf, no tools | `src/chat/runners/deepseek.cjs` (direct HTTPS) |
| `agy` | read-only public research (`agy --print --mode plan`) | `src/workers/cockpit-agy-worker.cjs`, `src/workers/cockpit-agy-guard.cjs` |
| `dsh` | write-capable implementation worker (linked git worktree) | `src/workers/cockpit-dsh.cjs` → `src/workers/cockpit-dsh-runner.py` → `wayfarer_dsh/worker.py` |

Turn routing (`src/chat/turns/plan.cjs` + `src/chat/cockpit-worker-routing.cjs`):
`auto` defaults to Codex; explicit leading commands (`spawn astra`,
`run in sol`, `spawn opus`, `delegate to fable`, `delegate to agy`, `ask flash`,
`get luna review`) override provider/model; pinned models select their owning
provider; Build edits in isolated worktrees route through DSH or harness-native
approvals.

Quota policy (`src/chat/cockpit-policy.cjs`): shifts automatic turns at ≥85%
window pressure and releases at ≤75% with 5-minute freshness and 60-second
cooldowns across Codex, Claude, and DSH. Manual and command-routed turns are
never silently remapped.

## Delegation from a Wayfarer turn

All model delegation flows through one per-turn stdio MCP server,
`wayfarer_plan` (`src/workers/cockpit-plan-mcp.cjs`), launched with an ephemeral
loopback URL and token. It forwards tool calls to
`POST /dashboard/api/chat/planning-tool`, which re-validates every call against
the turn's live mode and capability boundary.

| Tool | Runs | Writes? |
|---|---|---|
| `worker_dispatch` | AGY, DeepSeek Flash, DSH, or Plan-only Codex/Claude leaves (`src/chat/cockpit-worker-routing.cjs`) | `implement`/`test` kinds, Build only |
| `flash_inspect` | DeepSeek Flash with bounded search/read/worktree tools (`src/workers/cockpit-plan-workers.cjs`) | no |
| `agy_research` | `agy` CLI in the registered research root | no |
| `claude_review` | headless `claude -p` with no tools, no MCP, no hooks (`src/workers/cockpit-claude-review.cjs`) | no |
| `dsh_implement` | DSH in an isolated linked git worktree, 1800 s budget | **yes** (worktree-scoped) |
| `service_read` / `service_write` | GitHub / Netlify within bound scope (`src/workspace/cockpit-services.cjs` over `src/workspace/services/`); writes approval-gated | write (approved) |
| `open_artifact`, `workspace_inspect`, `worktree_inspect` | bounded desktop opener (`src/workspace/cockpit-artifacts.cjs`), inventory, read-only git audit | no |
| `chat_list` / `chat_read` / `chat_send` | durable two-hop relay to existing chats (`src/chat/cockpit-relay.cjs`) | message only |

The names, modes, budgets and deadlines of these tools, and the validation of
the loopback URL and token that reach them, are defined once in
`src/shared/planning-tools.cjs`. The backend, the MCP shim and the three runners
all read that table, and each still enforces it independently. `src/shared/`
likewise owns path containment for trusted execution scopes
(`execution-scope.cjs`), credential redaction (`redaction.cjs`) and shape checks
(`validate.cjs`).

User-started child chats (`src/chat/cockpit-child-chats.cjs`) run as strict
non-nesting leaves in Plan mode.

## Telemetry and external visibility

| Signal | Mode | Module |
|---|---|---|
| Codex proxy & model=agent traffic | live tap | `src/bridge/selective-bridge.js` |
| Wayfarer-launched runs (all providers) | live trajectories | `src/chat/turns/execute.cjs` |
| Native Codex & Claude desktop sessions | read-only transcript index | `src/telemetry/resource-worker.cjs`, `src/chat/cockpit-native-history.cjs` |
| DeepSeek pricing & usage parsing | deterministic estimator | `src/telemetry/resource-costs.cjs`, `src/telemetry/resource-parsers.cjs` |
| Antigravity usage / quotas | local reader | `src/telemetry/resource-agy.cjs` |

## Context, git trust, and handoff

- **Memory ledger (`src/chat/cockpit-memory.cjs`):** SQLite + FTS5 durable store
  for global preferences, project facts, session state, and provider resume
  handles.
- **Context compiler (`src/chat/cockpit-context-compiler.cjs`):** deterministic,
  token-budgeted context envelope assembled per turn.
- **Process-only Git trust (`src/workspace/cockpit-git-context.cjs`):** injects
  exact-path `safe.directory` entries through `GIT_CONFIG_*` environment
  variables for cross-account Windows worktrees without mutating `~/.gitconfig`.
- **Workmap & topology (`src/workspace/cockpit-workmap.cjs`,
  `src/workspace/cockpit-topology.cjs`):** bounded, cached read-only git status
  and workspace dependency maps.
- **Compaction diagnostics (`src/bridge/compaction.cjs`):** classifies and logs
  Codex `/responses/compact` outcomes without leaking prompt payloads.
- **Native handoff:** every top-level Codex/Claude turn records its native
  session ID (`codex://threads/<id>` deep link or `claude --resume <id>` copy
  command) with explicit `handoff` / `reclaim` control locking.

## Launch and recovery

`tools/Start-Wayfarer.ps1` (PowerShell 7) is a fail-closed supervisor: it
validates paths, acquires an exclusive lock beside `--state-root`, launches Node
with a scrubbed environment, and retains its lock after any unexpected exit.
`tools/Launch-Wayfarer.ps1` (PowerShell 5.1, wrapped console-free by
`tools/Launch-Wayfarer.js`) checks `/dashboard`, archives only *provably* stale
locks (dead PIDs + unbound port), waits for zero in-flight requests on
`-Restart`, and syncs `catalog/codex-models.json`. See
`docs/launcher-recovery.md` for full runbook details.

## Known trade-offs & architectural debt

1. Some older modules still hold several concerns each, among them the plan
   workers, the headless reviewer, the topology and worktree inspectors, the
   resource worker and the Operations scripts. Every file over the size limits is
   listed with a ceiling in `eslint.config.mjs`, so it can shrink but not grow.
2. In-memory planning caps, budgets, and writer locks reset on daemon restart
   while chats, trajectories, and the relay journal persist on disk.
