# Standalone migration status

The independent installation is a preparation candidate. The live 1.9.0 runtime
and its conversations remain owned by the Factory task until coordinated cutover.
Do not point a launcher at this source merely because local tests pass.

## Implemented preparation

- Independently initialized Git metadata, no shared product common directory.
- Named hash-verified runtime/build/test imports and pinned local dependencies.
- Explicit installation, state and selected workspace; canonical path and shared
  Git checks; persistent refusal to reuse state under a different target/scope.
- Workspace descriptor in the API and visible working-folder indicator.
- Scoped service calls retaining approval and ambiguous-outcome handling.
- Locally owned DSH core, explicit runtime storage and telemetry location.
- Selective integration of Factory's frozen 1.9.1 steering chronology and chat
  polish, preserving the standalone workspace and backend boundaries.

## Required before live transition

1. Reconcile any Factory changes after the imported 1.9.1 polish patch, using
   named diffs. Recheck live state at the actual cutover rather than assuming the
   runtime version recorded above remains current.
2. Review native client configuration references and prepare independently owned
   integration settings where existing commands still refer to the old checkout.
   Preserve native account authentication; do not copy credential files into Git
   or automatically rewrite user-global configuration.
3. Verify real provider routing, questions, approvals, continuation, cancellation,
   worker readiness and explicitly selected project development. Fixture passes
   establish local contracts, not live provider compatibility.
4. Prepare a reviewed conversation migration mapping. Preserve messages and
   memory, and retain native handles only when their actual workspace and policy
   still match. Unbound legacy state is deliberately refused by the new launcher.
   Do not silently assign historical conversations to a new development target.
5. Take a private state-preservation snapshot, drain proxy and chat jobs, and
   arrange one supervisor/port owner. Switch only after the above checks and the
   user's review of the concrete result. Rollback must retain newer chat state
   rather than restore an older snapshot over it.

No product branch consolidation, folder retirement, upstream publication or
cleanup is part of this preparation. Preserve separately running feature work.

## Migration tools and rehearsal

The independent private repository is published. `tools/adopt-legacy-state.cjs`
imports only an explicitly offline snapshot into fresh, bound state. It preserves
chat/usage bytes, performs a consistent SQLite backup, and produces identity and
hash evidence. Active work, queued relays, and uncertain service writes are
refused. Terminal failure history stays unchanged and is not replayed.

`tools/Start-Wayfarer.ps1` owns one hidden child, refuses occupied ports or an
incomplete adoption, and supports graceful stop. See standalone-launcher.md.

Real disposable Codex and Claude edit/test, duplicate-send and restart-continuity
checks passed. Claude approval continuation passed. An updated AGY CLI completed
a bounded coding/test canary under unchanged permissions. The private history
rehearsal preserved 60 chats, 248 messages, nine native handles and the external
control flag. These are dated rehearsal counts; remeasure at actual cutover.

Existing chats retain their verified legacy workspace. UI project groups do not
select folders: this release still binds one workspace per state store. Native
handles require their actual provider metadata, not just a v7 label. Older
policies are preserved without promotion, and externally controlled chats are
not resumed. Optional native project relay/model-catalog references remain
residual project dependencies and are not cleared for folder cleanup.

Cutover remains a separate operation after coordinated pause and fresh idle
verification. Preserve the original state and any newer destination state on
rollback. Do not restore an old snapshot over new conversations.
