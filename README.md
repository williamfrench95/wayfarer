# Wayfarer

[![CI](https://github.com/williamfrench95/wayfarer/actions/workflows/ci.yml/badge.svg)](https://github.com/williamfrench95/wayfarer/actions/workflows/ci.yml)

Wayfarer is a local multi-provider AI orchestration backend, HTTP proxy, and Operations console for one developer machine. It puts three front doors — **Codex desktop**, **Claude Code**, and **Wayfarer's own web console** — over a shared pool of workers (**Codex**, **Claude**, **DeepSeek**, the write-capable **DSH** worktree runner, and **Gemini / Antigravity** research), sharing git/worktree context and tracking quotas, usage ledgers, and in-flight turns in one place.

Native Codex, Claude Code, and Antigravity workers run through their existing local subscriptions and client logins; only direct DeepSeek / DSH routes use an API key (`DEEPSEEK_API_KEY`).

## Preview

*(Rendered via Playwright against hermetic mock session and telemetry fixtures.)*

### Chat Console — multi-provider threads, trajectories & Plan/Build mode
![Wayfarer Chat Console](docs/images/wayfarer-console.png)

### Operations Console — live bridge telemetry, provider quota windows & transport events
![Wayfarer Operations Console](docs/images/wayfarer-operations.png)

## Architecture

```mermaid
flowchart LR
    subgraph Clients["Front Doors (127.0.0.1:4000)"]
        CD["Codex Desktop\n(openai_base_url)"]
        CC["Claude Code\n(ANTHROPIC_BASE_URL)"]
        UI["Wayfarer Console & Operations\n(bridge-ui/* + nonce CSP)"]
    end

    subgraph Bridge["Wayfarer Node 24 Loopback Bridge"]
        PX["Selective Proxy & Model=Agent Facades\n(Responses SSE / Anthropic Messages SSE)"]
        CH["Chat & Turn Engine\n(cockpit-chat.cjs + SQLite memory)"]
        PL["Policy, Permissions & Quota Router\n(Plan/Build gates, 85%/75% shifting)"]
        MCP["wayfarer_plan stdio MCP\n(per-turn loopback token)"]
    end

    subgraph Workers["Isolated Workers & Providers"]
        W1["Codex app-server\n(OpenAI GPT-6.x)"]
        W2["Claude Agent SDK\n(Anthropic Claude 5.x)"]
        W3["DSH Python Worker\n(linked git worktree · DeepSeek)"]
        W4["AGY Research Worker\n(read-only · Gemini 4 / Helium)"]
    end

    CD --> PX
    CC --> PX
    UI --> CH
    PX --> CH
    PX -. passthrough .-> W1
    PX -. passthrough .-> W2
    CH --> PL
    PL --> MCP
    MCP --> W1
    MCP --> W2
    MCP --> W3
    MCP --> W4
```

## Repository layout

```text
wayfarer/
├── src/
│   ├── bridge/       # proxy/ and dashboard/ halves of the server, /anthropic route, model=agent facades, compaction
│   ├── chat/         # session/turn engine: core/ state/ runners/ turns/ planning/ http/, SQLite memory, quota policy, relay
│   ├── workers/      # claude/ (Agent SDK) and codex/ (app-server) adapters, zero-tool reviewer, DSH runner, AGY research, plan MCP
│   ├── shared/       # single definitions: planning tools, execution scopes, redaction, shape checks
│   ├── workspace/    # process-only Git trust, worktree/topology/workmap inspectors, artifact opener, services/ (GitHub, Netlify)
│   └── telemetry/    # resource worker, usage parsers, cost estimator, AGY quota reader
├── tests/            # Node and Python suites; tests/ui/ holds the Playwright browser suites
├── bridge-ui/        # Wayfarer chat & Operations console (HTML/CSS/JS/fonts, nonce CSP)
│   └── src/          # ES modules of the chat console, bundled into bridge-ui/wayfarer.js
├── catalog/          # sanitized Codex model catalog
├── docs/             # architecture, permissions, recovery runbook, design notes
├── tools/            # console bundler, build verification, packaging, Windows launchers, icon generator
├── wayfarer_dsh/     # Python worktree worker package
└── wayfarer.cjs      # CLI entrypoint
```

## Key engineering highlights

- **Bidirectional "Model = Agent" facades:** Selecting `claude-code`, `claude-opus-5-6`, `dsh`, or `agy-gemini-4-neon-high` inside Codex desktop runs a real Wayfarer turn with that worker's own tools and approval cards and streams back a compliant OpenAI Responses SSE stream. In the opposite direction, running Claude Code against `/anthropic` passes native `claude-*` traffic through untouched while routing `codex-gpt-6.3-astra`, `deepseek-flash`, `dsh`, or `agy-*` turns back as Anthropic Messages SSE streams.
- **Explicit Plan / Build capability boundary & manual write approval:** Read-only inspection (`flash_inspect`, `agy_research`, headless zero-tool `claude_review`) stays separated from mutations (`dsh_implement`, `service_write`). Write-capable turns require Build mode, an isolated linked Git worktree, and per-action user approval; credentials and tokens are stripped/redacted before approvals or transcripts reach the browser.
- **Process-only Git trust & strict state isolation:** State lives outside the checkout (`--state-root`), bound on first start to its install root, user home, workspace, and service scopes (`wayfarer-boundary.cjs`). Cross-account Windows worktrees receive scoped, process-only `GIT_CONFIG_*` `safe.directory` entries without touching `~/.gitconfig` (`cockpit-git-context.cjs`).
- **Quota-aware routing & fail-closed supervision:** `cockpit-policy.cjs` tracks provider usage windows (shifting at ≥85% pressure, releasing at ≤75% with 60s cooldowns) across Codex, Claude, and DSH without silently remapping pinned manual turns. `tools/Start-Wayfarer.ps1` fails closed on crashes while `tools/Launch-Wayfarer.ps1` archives provably stale locks (dead PIDs + unbound port) and restarts only when in-flight requests reach zero.
- **Hash-verified build & hermetic tests:** `tools/build-ui.cjs` bundles `bridge-ui/src/` with esbuild into the committed, unminified `bridge-ui/wayfarer.js`; CI rebuilds it and refuses any difference. `.dashboard-build/build.py` then discovers every source, test and document, checks that each local `require()` resolves to one of them, that the CSP keeps its nonces and that the asset allowlist matches `bridge-ui/`, then records SHA-256 hashes in `review-manifest.json`. `tools/verify.cjs` refuses to run if any hashed input drifted, then runs the Node, Playwright and Python suites against mock providers and ephemeral loopback ports.

## Supported model catalog

All provider lists are centralized in [src/chat/cockpit-models.cjs](src/chat/cockpit-models.cjs) and published to the console via `GET /dashboard/api/chat/sessions`:

| Provider | Model IDs | Role |
|---|---|---|
| **OpenAI (Codex)** | `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-luna` | Primary orchestrator, planning, review; callable from Claude Code via `codex-astra`, `codex-sol`, `codex-gpt-6.3-astra`, `codex-gpt-6.2-sol`, `codex-gpt-6.1-terra`, `codex-gpt-6-luna` |
| **Anthropic (Claude)** | `claude-opus-5-6`, `claude-sonnet-5-6`, `claude-haiku-5-5`, `claude-fable-5-2` *(default)*, `claude-opus-5-5` *(review default)*, `claude-sonnet-5-5`, `claude-fable-5-1`, `claude-opus-5` | Primary orchestrator, headless zero-tool review (`claude_review`), Codex picker pins |
| **Google Gemini / Antigravity (AGY)** | `gemini-4-neon-{low,medium,high,xhigh}`, `gemini-4-carbon-{low,medium,high}`, `gemini-helium-{low,medium,high,xhigh}`, `gemini-4-hydrogen-{low,medium,high,xhigh}`, `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator`, plus AGY-hosted Claude 5.5 handles | Public read-only research worker (`agy-*` pins from Codex & Claude Code; defaults to `gemini-4-neon-medium`) |
| **DeepSeek & DSH** | `deepseek-flash` *(default)*, `deepseek-v4-pro`, plus explicit opt-in `entrim/deepseek-ai/DeepSeek-V4.1-Flash-1214-Uncensored` (`dsh-entrim-flash-1214`) | Bounded inspection (`flash_inspect`), direct DeepSeek turns, and linked-worktree implementation (`dsh_implement`) |

> **Note on `catalog/codex-models.json`:** Upstream OpenAI `model_messages` system-prompt blobs have been stripped from this public export so no vendor prompt text is redistributed. When running Codex desktop locally against Wayfarer, refresh the runtime copy from your own authenticated Codex model cache or omit `model_messages` to use Codex's built-in prompts.

## Quick start & development

Requires **Node 24+** and **Python 3.14+** (the DSH telemetry reader uses stdlib `compression.zstd`).

```sh
npm ci --ignore-scripts
npx playwright install chromium   # once, for headless browser tests
npm run build                     # bundle bridge-ui/src/ into wayfarer.js, verify static contracts, write review-manifest.json
npm run lint                      # eslint: undefined and unused names, plus size limits that only ratchet down
npm test                          # node tools/verify.cjs: SHA-256 manifest gate, then the Node, Playwright and Python suites
```

Run locally with explicit state outside the repository checkout:

```sh
node wayfarer.cjs --state-root <outside-state-dir> --project-root <your-workspace> --port 4000
```

Then open `http://127.0.0.1:4000/dashboard` (chat) or `http://127.0.0.1:4000/dashboard?view=operations` (bridge health, quotas, in-flight requests, usage ledger, transport events).

On Windows, `tools/Launch-Wayfarer.ps1 [-NoBrowser] [-Stop] [-Restart]` reads `.local/live-config.json` (git-ignored) and drives the fail-closed supervisor (`tools/Start-Wayfarer.ps1`); `tools/Start-Claude-Wayfarer.ps1` launches Claude Code pointed at `http://127.0.0.1:4000/anthropic` for that single process.

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — module map, proxy/dashboard/chat layout, delegation tools, quota shifting
- [docs/PERMISSIONS.md](docs/PERMISSIONS.md) — per-worker capability matrix, approval gates, enforcement boundaries
- [docs/launcher-recovery.md](docs/launcher-recovery.md) — fail-closed supervisor design, stale-lock recovery, runbook
- [docs/PLAN.md](docs/PLAN.md) — design principles and milestone log
- [catalog/README.md](catalog/README.md) — Codex model catalog sync, context windows, and compaction mechanics

## License

[MIT](LICENSE) © 2026 William Hjorth-Johansen. The fonts in `bridge-ui/` (Archivo, Familjen Grotesk and JetBrains Mono) are the work of their own authors and stay under the SIL Open Font License 1.1, as recorded in each file.
