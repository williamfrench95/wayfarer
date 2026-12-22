# Codex model catalog

`codex-models.json` is the `model_catalog_json` that Codex desktop loads. It
lists the models Codex may offer in its picker and, for models that are not
OpenAI's, the base instructions Codex sends them. Every slug here must be a
model the bridge routes (`src/bridge/proxy/routing.cjs` and `src/bridge/cockpit-model-agents.cjs`):
`deepseek-flash` and `deepseek-v4-pro` go to DeepSeek, the `gpt-*` and `codex-auto-review`
slugs go to the ChatGPT Codex backend, and unknown slugs are rejected.

This file is the source of truth. `tools/Launch-Wayfarer.ps1` copies it to
`<state parent>\codex-models.json` on every start, and `~/.codex/config.toml`
points `model_catalog_json` at that runtime copy, so a checkout move or a
branch switch never breaks Codex. Edit here, restart Wayfarer, then start a
fresh Codex thread (Codex reads the catalog when a thread is created).

Imported 2026-09-14 byte-for-byte from the legacy
`.selective-bridge-state/models.json` (sha256 prefix in the commit message).

`context_window`/`max_context_window` decide when Codex triggers its own
automatic compaction (at `effective_context_window_percent`), not just how
much a model can hold — a wrong number changes behaviour. `deepseek-flash`
carries its real 1,048,576 (1M) token window per
api-docs.deepseek.com/quick_start/pricing (verified 2026-09-15); it was
previously capped at 262144, which made the issue below roughly 4x more
frequent than necessary.

## Compaction does not work on any non-OpenAI route

Codex's automatic compaction (`compact_remote_v2`) is unconditional across
every provider, and it requires the model to answer with exactly one
`ResponseItem::Compaction`-tagged output item — a wire type only the real
Codex/OpenAI backend is known to produce. `deepseek-flash` (routed directly)
and the agent slugs below (routed through the facade) all fail this the
same way once their thread genuinely fills up: Codex answers with its own
ordinary output items, none tagged `Compaction`, and its own client throws
`remote compaction v2 expected exactly one compaction output item, got 0 from
N output items`. This bridge cannot see or intercept it — the failure is
entirely client-side, after a normal 200 response — and synthesizing a fake
compaction item was deliberately rejected (see `compaction.cjs`): there is no
proven way to continue a vendor turn on an opaque item shaped for OpenAI's own
continuation format.

There is no fix, only mitigation: the corrected context window above pushes
the trigger point out to where these models' real limits are, so it happens
far less often, but a long enough thread on any of these routes will
still eventually hit it. When it does: do not retry in the same thread —
recover whatever work was already verified and continue in a fresh thread, or
route sustained implementation to DSH directly (`worker_dispatch` or a
Wayfarer Build turn), which runs its own tool loop and never touches Codex's
compaction machinery at all.

## Agent models ("model = agent")

The default agent entries are `claude-code`, `dsh` and `agy-research`.
The pinned variants use the same drivers and permissions. Claude IDs
select native Claude Code. The `agy-` prefix selects Antigravity research,
including for Claude handles. `dsh-v4-pro` selects official DeepSeek Pro.
`dsh-entrim-flash-1214` explicitly routes the task to Entrim, using
`ENTRIM_API_KEY`. Neither automatic dispatch nor default DSH uses Entrim.
Picking one in Codex hands the turn to that agent through the bridge
(`cockpit-model-agents.cjs`): the request becomes a turn on a Wayfarer chat
tied to the Codex thread (one per thread and mode, titled
`Codex thread · <agent>: …`), run by the agent with its own tools and its
own permissions, and the answer streams back to Codex as a Responses stream.
Codex's sandbox decides the mode — `read-only` → Plan, `workspace-write` →
Build (DSH edits inside its linked worktree; Claude on harness permissions,
see docs/PERMISSIONS.md) — and AGY is always research-only. Approval cards
appear in the Wayfarer console, and the stream says so while it waits.
Nothing in such a request leaves the machine.


## New OpenAI models and client compatibility (2026-10-10)

GPT-6.1 Sol, GPT-6 Sol and GPT-6 Luna entries were imported without metadata
changes from the account's official model catalog fetched by Codex 0.162.1.
All pre-existing entries, including the four Wayfarer agents, are preserved.
This update does not change the default model.

Codex 0.153.4 rejected native Sol 6.1 and Luna 6 requests with an upstream
HTTP 400 (model not supported with a ChatGPT account). Codex 0.162.1 completed
native ephemeral requests with both models through the unchanged Wayfarer
bridge using the existing sign-in. A successful hand-built Responses request
alone does not establish native Codex compatibility. Use an updated desktop
client, not merely a new session in the old app.

Keep the source catalog and the runtime copy configured by `model_catalog_json`
in sync. Catalog-only changes do not require restarting Wayfarer. Restart
Codex after its official app update to load the new client and catalog.

Sources: https://learn.chatgpt.com/docs/models and the authenticated native
Codex 0.162.1 model-cache response on 2026-10-10.

### Catalog refresh (2026-12-13 / 2026-12-22)

Refreshed from the `codex-cli` model catalog, importing `gpt-6.3-astra`,
`gpt-6.2-sol`, `gpt-6.2-astra`, and `gpt-6.1-terra` while preserving
`deepseek-flash`, `claude-code`, `dsh`, and `agy-research`. Updated on
2026-12-22 to expose the latest Anthropic (`claude-opus-5-6`,
`claude-sonnet-5-6`, `claude-haiku-5-5`, `claude-fable-5-2`,
`claude-opus-5-5`, `claude-sonnet-5-5`) and Antigravity Gemini 4 / Helium
(`agy-gemini-4-neon-*`, `agy-gemini-4-carbon-*`, `agy-gemini-helium-*`,
`agy-gemini-4-hydrogen-*`) picker entries.

> **Public export note:** Upstream OpenAI `model_messages` system-prompt blobs
> and internal account-availability flags are stripped from this repository's
> copy of `codex-models.json`. Codex desktop supplies its own built-in prompts
> or can refresh a local runtime catalog from your own signed-in session.
