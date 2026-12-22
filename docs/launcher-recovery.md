# Launcher recovery, startup task and desktop entry points

Added 2026-09-13 by the Claude session that recovered the bridge after the
third outage in two days. Read this before changing `tools/Start-Wayfarer.ps1`,
`tools/Launch-Wayfarer.ps1` or `tools/Install-WayfarerStartup.ps1`.

## What kept happening

Symptom: every Codex thread stuck on "Reconnecting… waiting for network";
`localhost:4000/dashboard` unreachable; the "Codex Selective Bridge" logon task
reporting last result `0x1`.

Chain of events, verified on the machine:

1. The backend exits (2026-09-12 it was an unhandled `ECONNRESET` on a client
   socket during a Codex reconnect storm; `selective-bridge.js` now attaches
   `socket.on('error')` at the connection-tracking site, and `wayfarer.cjs`
   has an `uncaughtException` guard, see below).
2. `Start-Wayfarer.ps1` is fail-closed by design: on backend exit it prints
   "Lock retained for review; no retry" and leaves
   `<stateRoot>.wayfarer-launcher.lock` in place. Its lock open uses
   `FileMode.CreateNew` with the comment "durable no-retry marker. Never
   reclaim by PID."
3. Every later start — the logon task, `Run-Wayfarer.ps1`, a human — fails at
   `lock_exists_or_unavailable` and exits 1. Nothing restarts the backend
   until a person deletes the lock.
4. Codex threads retry a handful of times against the dead port, then give up
   permanently. Even after the bridge is back, those threads stay on
   "Reconnecting" until the Codex app is restarted.

Separately, on 2026-09-13 `~/.codex/config.toml` was found to be 5725 NUL
bytes (NTFS zero-fill: the app was force-closed while rewriting it, most
likely by a user trying to un-stick a "Reconnecting" thread). That removed
`openai_base_url = "http://127.0.0.1:4000/v1"`, so Codex could not even find
the bridge. It was restored from
`config.toml.bak-nicknames-20260911-034854643`; the corrupt file is kept as
`config.toml.corrupt-NUL-20260913-184449`. Codex-managed blocks
(`[mcp_servers.node_repl]`, plugins, marketplaces) re-sync on next start.

## What was added

### `wayfarer.cjs` — process-level guard

```js
process.on('uncaughtException', error => {
  const survivable = ['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code);
  process.stderr.write(`Wayfarer uncaught ${survivable ? '(survived)' : '(fatal)'}: ${error.code || 'ERROR'} ${error.message}\n`);
  if (!survivable) { process.exitCode = 1; stop(); }
});
```

Transient transport errors from any module no longer take the daemon down;
anything else still stops the server through the normal `stop()` path
instead of a hard crash. `wayfarer.cjs` is a hashed input in
`review-manifest.json`, so `tools/verify.cjs` will demand a rebuild.

### `tools/Launch-Wayfarer.ps1` — idempotent front door (PowerShell 5.1)

The only new behaviour on top of `Start-Wayfarer.ps1` is recognising a lock
that is *provably* stale — nothing listens on the port **and** both recorded
PIDs are gone — and moving it to `<lock>.stale-<timestamp>` beside the state
directory (never deleted, so the "review" intent survives). It never kills a
process and never touches a lock whose child or launcher is alive. Sequence:

1. `GET /dashboard` answers 200 → open it (or exit 0 with `-NoBrowser`).
2. Port held but not ready → wait up to 20 s, otherwise exit 2 and leave it.
3. Lock with a live child → wait up to 30 s; live launcher only → exit 3.
4. Stale lock → archive; start the supervisor (`.local/Run-Wayfarer.ps1`
   through a pwsh 7 found on PATH, Program Files or the Codex runtime cache)
   detached and hidden; wait up to 45 s for 200.
5. Open the dashboard as a Chrome `--app` window when Chrome exists (own
   taskbar entry, not a tab), else the default browser.

`-Stop` delegates to `Start-Wayfarer.ps1 -Action Stop`. Log:
`<stateRoot parent>\wayfarer-launcher.log`.

Tested on 2026-09-13: happy path, and graceful stop → retained lock →
wrapper archived it and had the dashboard serving again in about one second.

### `tools/Launch-Wayfarer.js` — console-free host

`powershell.exe` is a console-subsystem binary: Windows allocates and shows
its console before `Main()` runs, so `-WindowStyle Hidden` (and a shortcut's
"Run: Minimized") can only hide a window that already flashed. That is
[PowerShell/PowerShell#3028](https://github.com/PowerShell/PowerShell/issues/3028)
(open since 2017); the fix, [PR #27111](https://github.com/PowerShell/PowerShell/pull/27111),
is unmerged and relies on the Windows 11 24H2 `consoleAllocationPolicy`
manifest, which Windows PowerShell 5.1 will never get. A heartbeat task that
ran `powershell.exe` directly would flash a console every five minutes.

`wscript.exe` is a GUI-subsystem host (no console, ever); the JScript calls
`WshShell.Run(<powershell command>, 0, true)` — window style 0 per
[WshShell.Run](https://learn.microsoft.com/en-us/previous-versions/windows/internet-explorer/ie-developer/windows-scripting/d5fk67ky(v=vs.84))
— and returns the wrapper's exit code so Task Scheduler still records it.
Microsoft's [VBScript deprecation](https://techcommunity.microsoft.com/blog/windows-itpro-blog/vbscript-deprecation-timelines-and-next-steps/4148301)
does not cover JScript under WSH. Both the task and the shortcuts go through
this file; arguments pass straight through to the `.ps1`.

### `tools/Install-WayfarerStartup.ps1` — startup task and shortcuts

Registers scheduled task **`Wayfarer`** for the current user: logon trigger
with `PT5M` repetition, action `wscript.exe //B //Nologo Launch-Wayfarer.js
-NoBrowser`, `IgnoreNew`, no battery stop. Because the wrapper is idempotent
and exits in seconds, the repetition is a heartbeat: a dead backend is back
within five minutes without anyone noticing. Disables (keeps) the legacy
"Codex Selective Bridge" task, which ran the fail-closed supervisor directly
and could never recover. Writes `Wayfarer.lnk` to the Desktop and Start Menu
(target `wscript.exe`, icon `bridge-ui/wayfarer.ico`), and removes the old
`Wayfarer.url` bookmark. `-Uninstall` reverses the task and shortcuts.

### Icon and favicon

`tools/make-icon.py` (Pillow only) renders the Wayfarer eye mark to
`bridge-ui/wayfarer.ico` (16–256 px), `favicon-32.png`, `icon-192.png`,
`icon-512.png`, `icon-1024.png`. The two console documents carry the 32 px
PNG as a `data:` URI in `<link rel="icon">`, which the existing CSP
(`img-src 'self' data:`) already permits — so no change to the deliverable,
the asset whitelist or the six tests that assert the CSP string.

What Chrome does with it, verified against `chromium/main` on 2026-09-13
(AGY research, re-fetched and checked by the Claude session):

- A `--app=URL` window is `TYPE_APP` with no app controller
  (`application_launch.cc` 491–528, `web_app_launch_utils.cc` 664–688), so
  `BrowserView::GetWindowIcon()`/`GetWindowAppIcon()` fall back to the
  current page favicon (`browser_view.cc` 3923–3958,
  `window_metadata_controller.cc` 66–76). **Manifest icons are only read for
  an installed PWA** (`web_app_browser_controller.cc` 489–527), which is why
  the 192 px inline icon was dropped again.
- The favicon pipeline fetches `ceil(16 × scale)` px (`favicon_handler.cc`
  84–95), and the taskbar `ICON_BIG` is that 1x bitmap resized to
  `SM_CXICON` (`hwnd_message_handler.cc` 1076–1094, `icon_util.cc` 235–244).
  So the **running window's taskbar icon is a soft 16→32 px upscale** no
  matter how large the favicon is; the desktop/Start Menu `.ico` is crisp. A
  crisp taskbar icon for the running window needs install-as-PWA (manifest +
  `manifest-src 'self'`) and `--app-id`.
- `--app` windows get their own AppUserModelID
  (`browser_window_property_manager_win.cc` 51–108, `shell_integration_win.cc`
  107–158), hence their own taskbar group without `--user-data-dir`.
  `--app-id` is for installed apps only (`chrome_switches.h` 91–93).

## Suggested follow-ups

- Move the icons to real assets: add `favicon-32.png`, `icon-192.png`,
  `icon-512.png`, `wayfarer.ico` and a `manifest.webmanifest` to the
  allowlist in `src/bridge/dashboard/assets.cjs`, add
  `manifest-src 'self'` to the CSP (and the tests that assert it), then swap
  the `data:` link for a path. With a manifest the dashboard can be installed as a PWA, and only then does the
  window get a crisp manifest-icon taskbar entry (launch with `--app-id`).
- Consider letting `Start-Wayfarer.ps1` itself archive a lock whose
  `childPid`/`launcherPid` are both dead **and** whose port is free, so the
  wrapper's recovery logic lives in one place.
- Codex client side: after a bridge outage the desktop threads never retry.
  Worth reporting upstream; until then, "restart Codex" is part of the
  runbook.
- `Run-Wayfarer.ps1` hardcodes `NodePath='C:\Program Files\nodejs\node.exe'`
  and the only pwsh 7 on this machine lives under
  `~/.cache/codex-runtimes/<hash>/…` (rotates on Codex updates). The wrapper
  globs for it; a real `winget install Microsoft.PowerShell` would remove the
  dependency.

## Runbook

| Symptom | Do |
| --- | --- |
| Codex threads "Reconnecting" | Double-click the Wayfarer icon (or wait ≤5 min for the heartbeat). If the dashboard is up but Codex still spins, restart the Codex app. |
| Dashboard 200 but Codex cannot start at all | Check `~/.codex/config.toml` parses (`python -c "import tomllib;tomllib.load(open(p,'rb'))"`) and still has `openai_base_url`. |
| Wrapper exits 2/3 | Something holds port 4000 or a live PID owns the lock; inspect `wayfarer-launcher.log` and the lock JSON before touching anything. |
| Stop cleanly | `powershell -File tools\Launch-Wayfarer.ps1 -Stop` |
