# AGY task-scope implementation status

Requested behavior: inherit authorized parent workspaces; enforce read-only Plan and workspace-write Build. This behavior is NOT enabled by the registration helper below.

## Verified blocker (Windows CLI 1.2.2)

The native `plan` flag adds a planning instruction; it is not a filesystem write boundary. A no-tool invocation with `--sandbox` succeeds, but the actual sandbox command probe stopped at an `escalate_admin` denial. Its sacrificial sentinel remained unchanged because the command never executed, not because filesystem containment was proved. No administrator escalation, global allow rule or native permission change was applied.

Sources: https://www.antigravity.google/docs/cli/modes/ and https://www.antigravity.google/docs/cli/sandbox/ . SDK policies provide per-tool callbacks, but the documented SDK quickstart uses a Gemini API key; do not silently switch subscription-backed AGY to paid API traffic.

A complete implementation requires a host-supplied, enforceable task execution boundary and trusted parent mode/workspace metadata. Neither a model-supplied cwd nor a persistent list of writable roots establishes those properties. Do not claim mode enforcement from the existing guard. Existing scoped native operations remain supported under their native rules.

The operator registration helper below is retained as tested preparatory code, not installed or invoked. It does NOT satisfy the automatic task-inheritance requirement and must not be used as a substitute.

# AGY workspace setup and capability verification

AGY uses three distinct gates: task mode, registered workspace, and native tool
permissions. A working directory is not an operating-system sandbox. Registration
is authorization, not proof that an edit or test ran successfully.

The shared Codex/Claude MCP guard reads the user-owned registry at
`~/.codex/wayfarer/agy-workspaces.json` for every delegation. After one restart of
an older MCP guard, future registrations require no MCP configuration edits.
Plan remains read-only. `accept-edits` requires an explicitly registered write
workspace. Public research roots remain separate from repository workspaces.

Use the operator tool only for an explicitly authorized workspace:

```text
node cockpit-agy-workspaces.cjs --workspace <absolute-workspace> --access read
node cockpit-agy-workspaces.cjs --workspace <absolute-workspace> --access write --command "<exact authorized test command>"
```

The default is preview. Add `--apply` after approving the displayed scope. The tool
backs up native settings and the registry, retains existing rules, adds exact
workspace read/write rules and anchored exact-command rules, and denies access
to the workspace's Git metadata, environment file, private state, local launch
configuration, verification output and agent runtime configuration. These named
protections are not a guarantee that every secret elsewhere in a repository is
protected; keep task scope explicit. Native deny rules take precedence. No global
shell allow, permission bypass, OAuth copying, or automatic private GitHub access
is introduced. Read-only registration does not authorize commands that can mutate
files; approve commands separately for their actual effects.

After enrollment, verify a small ordinary file read in Plan, then (if authorized)
a disposable edit and a meaningful test in accept-edits. Inspect the real files
and run the test independently. Only then record the exact verified roots and
current CLI/settings hashes in Wayfarer's `agy-worker-policy.json`. Changing
native settings invalidates its existing hash attestation; never refresh that
attestation just because configuration changed. Reload the Wayfarer worker after
verified policy changes, coordinated with active tasks.

Use authenticated lead-side GitHub/Netlify tools for private resources and supply
only the relevant excerpts to AGY. Public read_url permission supplies no private
repository authentication. Do not assign shell-heavy repository inspections from
a public research directory when their actual tools are unavailable.

The shared wrapper now marks native denied actions, headless permission denials,
empty JSON responses, timeouts and truncated output as errors even if the native
process exits zero. Partial output is retained and is not a completed review.
Never automatically replay uncertain writes after failure. A denied call may
have already changed files; inspect them before handing off or retrying.

## Authentication investigation — 2026-09-12

The initial experimental sign-in helper was defective: AGY's print-mode manual code prompt did not consume input through the sandbox's ordinary pipes. A fixed-string Node stdin check was insufficient. An invalid-code probe reproduced a 60-second timeout, while the pseudo-terminal probe submitted and rejected the deliberately invalid code immediately. The corrected helper is `.verification/SignIn-AgyPty.cjs`; it uses the already installed node-pty within the elevated sandbox. No authorization codes are copied into prompts or logs by the helper.

The same-user Windows sandbox successfully reused the normal AGY login and enforced fixture Plan/Build write boundaries, but rejected the profile's restricted-read rules. It is NOT an acceptable fallback for this executor. The executor explicitly retains the elevated backend and protected read paths. Its CLI runtime must be distinct from the workspace and writable for AGY's own settings normalization; the normal user profile/settings remain unchanged.

The fresh isolated-runtime pseudo-terminal diagnostic verified: code submitted, invalid code rejected, no auth timeout, no settings-write failure. Real sign-in and subsequent AGY edit/test acceptance remain pending. This experimental executor is not deployed or installed as the default integration.
