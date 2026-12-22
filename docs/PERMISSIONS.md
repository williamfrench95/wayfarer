# Permissions and approvals

What each worker may do inside Wayfarer, who authorises it, how it is
enforced, and how a prompt reaches the person. Written 2026-09-14 from the
code (pointers, not contracts). The principle this file is converging on:

> **Harness-native permissions, relayed.** Each native harness keeps its own
> permission system — Codex its sandbox and approval requests, Claude the
> Agent SDK's `permissionMode` and `canUseTool`, DSH its linked-worktree
> rule, AGY its CLI tool rules. Wayfarer relays prompts to whichever UI the
> person is in and records the answers. It does not invent a sandbox, and it
> never shows a capability the backend does not enforce.

## The reference: how it works in Codex desktop

Native Codex subagent roles (`~/.codex/agents/*.toml`: `flash`,
`deepseek-implementer`, `luna`, `luna-implementer`, `opus-reviewer`,
`sonnet-implementer`) set only model, provider, reasoning and developer
instructions — **no sandbox or approval fields**. They inherit the parent's
sandbox (`[windows] sandbox = "elevated"`) and their approvals surface in the
one desktop UI; "always allow" answers persist as prefix rules in
`~/.codex/rules/default.rules`. MCP tools are pre-approved (`approval_mode =
"approve"`) or prompt (`"prompt"`). DeepSeek Flash works as a native role
because the bridge is a raw model route: Codex stays the harness.

That is the bar: the person answers a prompt once, in the app they are
using, and the harness enforces it.

## Matrix (state on 2026-09-14)

| Worker | Reads / writes | Who authorises | Enforcement | Prompt reaches the UI | Timeouts / persistence |
|---|---|---|---|---|---|
| **Codex orchestrator** (native profile) | Plan: read-only. Build: `workspace-write` over the trusted project's write roots, git roots and caches (`cockpit-codex-interactive.cjs`). | Build needs a project with configured Development access (`project_access_required`, `cockpit-chat.cjs`); per-action approval outside the grants; `allow_session` only in native Build; protected-root approvals auto-denied. | `codex app-server` sandbox policy, `approvalPolicy: on-request`, `approvalsReviewer: user`. Legacy sessions strip MCP/hooks/multi-agent and deny every escalation. | `ask()` → `onInteraction` → interaction record persisted before publish; turn status `waiting_for_user`; UI answers `POST /sessions/:id/interactions/:iid {decision}`. | Turn deadline 30–120 min cancels pending prompts; a restart marks them `interrupted`. |
| **Codex native subagent** inside a Wayfarer run | Inherits the parent sandbox. | Nobody can answer: an approval whose `threadId` differs from the active turn is rejected with `-32602`. *Unverified whether the app-server tags subagent approvals with the child thread id.* | — | — | — |
| **Claude** (Agent SDK) | Plan: `permissionMode: plan`, tools Read/Glob/Grep. Build: `default` with `canUseTool`; scoped edits inside write roots auto-allow in trusted Build. | Same broker as Codex; Plan shell asks default to *no*. | Policy checks plus the SDK sandbox. Trusted projects run `preflightClaudeTrustedSandbox` **before any model call** and fail closed on this host (`native_sandbox_unavailable`: the Windows sandbox feature gate is off). | Same card. | No adapter idle timeout; SDK abort on cancel. |
| **DeepSeek Flash** | Text-only, no tools; as `flash_inspect` a read-only helper. | Never writes; `provider=deepseek` + Build → `capability_unsupported`. | Tool allowlist. | none | — |
| **DSH** | Plan: no tools (`toolfree.patch.yml`). Build: filesystem, shell and web tools (`cockpit-dsh.patch.yml`, `tool-web` included); subagent/workflow rows stay disabled (no recursion, matches every other worker in this system). Edits only when the worker *observes* write capability (both overlays composed, `cockpit-dsh-runner.py`). | `allowEdits: true` with provider `dsh` in Build, or the orchestrator's `dsh_implement`/`worker_dispatch`, both of which may now name an explicit `worktree` (see below). | `wayfarer_dsh/worker.py` requires a **linked** git worktree, refuses primary checkouts and protected roots; per-worktree writer lease. Not an OS sandbox — a Build-mode DSH turn has real outbound network reach and a real shell, contained only by the worktree/protected-root policy checks, same caveat the overlay's own header states. | none (no per-action prompts) | Trusted project: preflight **always** `DSH_TRUSTED_SCOPE_UNAVAILABLE` (`cockpit-dsh.cjs`). |
| **AGY** | Plan read-only. Build only with the operator attestation `~/.codex/wayfarer/agy-worker-policy.json` (hashes of `agy.exe` and `~/.gemini/antigravity-cli/settings.json`) **and**, for trusted projects, a task executor. | Operator, out of band. | The CLI's `plan` flag is a prompt instruction, not a boundary (`docs/agy-workspaces.md:7`). The experimental executor wraps `agy.exe` in `codex sandbox` and requires a verified boundary; the boundary test contained writes but allowed outside reads. | none; denials are detected after the fact and the worker is marked revoked. | Trusted runs capped at 120 s; `worker_dispatch` retries twice then hands back to the lead. |

Capabilities published by `GET /dashboard/api/chat/sessions`
(`cockpit-chat.cjs`): `projectExecution, models, codex, claude,
deepseek, deepseekMode, executionProfile, workerPreference, agyWorker,
agyCoding, agy, dsh, dshWriteCapable, localImplementation, workerBudget`.
Turn body: `provider, model, effort, mode, allowEdits, text, requiresTools`.
Permission-related rejections: `mode_conflict`, `edits_unsupported`,
`capability_unsupported`, `provider_unavailable`, `project_access_required`,
`workspace_busy`, `dispatch_paused`, `project_scope_invalid`,
`workspace_unconfigured`, `planning_forbidden`, `native_sandbox_unavailable`.

Quota shift (`cockpit-policy.cjs`) applies only to `auto` turns without
`allowEdits`, prefers the other frontier and only then DSH, and always with
`allowEdits: false` — the legacy copy "DSH at 85 % quota" overstates it, and
edits are never handed to DSH by quota.

## Constraints that led to the 2026-09-14 change

1. **Build requires project access, and project access disables every
   worker except native Codex.** With `project.execution` set, the trusted
   policy is passed everywhere: DSH preflight returns unavailable
   (`cockpit-dsh.cjs`), the AGY worker is constructed without its
   executor (`cockpit-chat.cjs` → `AGY_TASK_EXECUTOR_UNAVAILABLE`), and
   routing answers "No suitable worker is ready … continue with your native
   tools". Only native Codex can build.
2. **Claude Build is blocked by the host**, not by policy: the adapter fails
   closed on the Windows sandbox gate before any model call.
3. **AGY's OS boundary is unproven** and its workspace registry
   (`~/.codex/wayfarer/agy-workspaces.json`) does not exist; the helper is
   "not installed or invoked".
4. **UI copy is grounded on the wrong fact.** Every "implementation
   available/unavailable" string reads `dshWriteCapable` only
   (`bridge-ui/src/composer/route.js`); a native Codex
   Build that *can* edit is labelled "no write-capable DSH worker".
5. **Repeated shell approvals are unsolved for Claude.** The broker accepts
   `allow|deny|cancel` (+ Codex-only `allow_session`) and rejects any other
   field, so the SDK's `updatedPermissions` (session rules) are unreachable.
6. **Quota handoff can shift a Build turn to a provider that cannot build**
   (Claude sandbox-blocked, DSH scope-blocked) → `dispatch_paused`.

## What changed on 2026-09-14

Three boundary changes, each reported honestly in the UI.

- **Claude Build without the OS sandbox.** The trusted preflight still runs,
  but when the host cannot provide the SDK sandbox the run proceeds on
  harness permissions instead of failing closed: `permissionMode` from the
  turn mode, `canUseTool` relayed as the existing card, scoped edits inside
  the write roots auto-allowed, shell and out-of-scope edits ask
  (`cockpit-claude-interactive.cjs`, look for `boundaryNotice`). The result
  carries `boundary: native-sandbox | harness-permissions | read-only`; the
  trajectory announces it; a policy with `requireNativeSandbox: true` keeps
  the old fail-closed behaviour.
- **"Allow for session" for Claude.** A session rule is derived from the
  exact request — command prefix (first two tokens, never for chained or
  substituted commands), edit directory, or tool name — offered on the card
  (`details.canAllowSession`, `details.sessionRule`), matched before any
  later prompt, never in Plan, never for a request the SDK flagged. Rules are
  reported on the result and kept by the chat session
  (`session.permissionRules[provider]`), handed back on the next turn, and
  never written to native settings.
- **DSH Build under a trusted policy.** `cockpit-dsh.cjs` preflight now
  admits its own linked worktree when it lies inside a parent write root
  (`DSH_WORKSPACE_NOT_WRITABLE` otherwise, `DSH_NO_WRITE_CAPABILITY` until
  the edit overlay is observed) and reports `boundary: git-worktree`. The
  dispatcher takes the scoped runner's readiness and the preflight's write
  verdict as the facts.
- **Capabilities gain `build`** (`{available, boundary, approvals, note |
  reason}` per provider); the console derives its Build labels from it and
  falls back to the DSH fact only for an older backend.

Not changed, deliberately:

- **Codex native subagent approvals from a child thread are still refused**
  (`cockpit-codex-interactive.cjs`). Whether the app-server tags child
  approvals with a different thread id remains unverified. Follow-up: verify
  on the wire, then relay with a `subagent` tag.
- AGY stays research-only; routing never sends write kinds to AGY unless
  `agyCoding` is true (already the case in `cockpit-worker-routing.cjs`).
- Quota shift is unchanged: with the above, every shift target can build.

## What changed on 2026-09-15: DSH is no longer pinned to one worktree

DSH has **no interactive approval layer at all** — it is spawned once, headless, and runs to completion with
no per-action human-in-the-loop, unlike Codex (sandbox + approval prompts)
or Claude (`permissionMode` + relayed `canUseTool`). Before this change, the
single fixed worktree a chat was bound to at startup was effectively the
*entire* safety net standing in for that absent approval layer. One half of
that net was loosened and the other kept:

- **Removed:** the single-fixed-worktree pinning. `worker_dispatch` and
  `dsh_implement` both accept an optional explicit `worktree` (absolute
  path); a fresh one is pooled on first use via the existing
  `createDshRunnerFactory` (bounded, default 8 concurrent worktrees) and
  reused after that — the same pooling the trusted-project system already
  used, now reachable without registering one. One chat can drive bounded
  DSH work across as many different repos, branches or worktrees as it
  needs, sequentially (the writer lease still serializes DSH work within one
  chat session; concurrent writes to different worktrees from the same
  session were not requested and were not added).
- **Kept:** DSH must still be a **linked, isolated git worktree** — never a
  primary checkout (`require_isolated_worktree`, unchanged). A destructive
  shell mistake still lands in a disposable copy, never real uncommitted
  work. `cockpit-dsh.cjs`'s own construction-time validation (existing
  directory, linked worktree marker, no protected-root overlap) runs for
  every explicit path exactly as it always has for the default one; a bad
  path is refused with a clean message before anything is spawned, never an
  unhandled rejection.

DSH has no separate "auto mode" to enable and cannot share Codex's sandbox
or approval policy — those are internal to Codex's own process and unusable
by a spawned `dsh` child. It was already running maximally autonomously in
this integration; nothing about that changed here.

**Extended the same day** to top-level chats: a chat with provider `dsh`
(talked to directly in the Wayfarer console, no Codex or Claude involved at
all — no quota from either) may also send an explicit `worktree` on the
turn body, resolved and refused on exactly the same terms as
`worker_dispatch`/`dsh_implement`. This is the path that matters when
Codex/Claude quota is unavailable: DSH's own turn loop never goes through
Codex's client at all (`nativeFor()` only recognises `codex`/`claude`), so
it was never exposed to `compact_remote_v2` in the first place — a long
top-level DSH chat degrades gracefully (Wayfarer's own prompt window drops
the oldest messages with a noted omission) instead of hitting a hard,
unrecoverable client-side crash.

Implementation: `cockpit-worker-routing.cjs` (`worktree` in the schema,
shape-checked, no filesystem I/O in this pure module), `cockpit-chat.cjs`
(`dshForWorkspace` now serves both the trusted-project and general case;
`runWorkerTask`/`runDshImplementTool`/`runDshImplementOnce` resolve and
await the target runner's readiness before trusting `writeCapable`, catch
the factory's synchronous refusal instead of crashing, and key in-flight/
replay dedup by worktree so the same prompt in two different repos is never
treated as the same job), `cockpit-plan-mcp.cjs` (both the advertised
`dsh_implement` schema and its own independent `validateToolArguments`
closed-shape check, which is separate from the server-side one and had to
be updated too).

## Do not break

- `~/.codex/plugins/cache/antigravity-subagent/…/.mcp.json` and
  `~/.claude.json` `mcpServers.agy_worker` both execute
  `<wayfarer-checkout>\cockpit-agy-guard.cjs` with `WAYFARER_AGY_WORK_ROOTS`;
  renaming that file or changing its env contract breaks AGY delegation in
  **both** desktop apps. A plugin update overwrites `.mcp.json` to upstream.
- `~/.codex/config.toml` is co-owned: the `# BEGIN/END CODEX SELECTIVE
  BRIDGE` blocks (`openai_base_url`, `model_catalog_json`, `[features]`,
  `[projects.*]`) sit beside desktop-managed `notify`, `mcp_servers.node_repl`
  and plugin tables. Edit surgically, back up first, parse-check after.
- `~/.gemini/antigravity-cli/settings.json` is hash-attested by
  `agy-worker-policy.json`; any edit silently disables AGY write capability
  until re-attested.
- `~/.claude/settings.json` (`SessionStart` hook → `relay.py`, enabled
  `claude-codex-bridge` plugin) is loaded by Wayfarer's native Claude
  profile through `settingSources: ['user','project','local']`; trusted mode
  excludes it.
