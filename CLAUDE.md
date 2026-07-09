# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A desktop widget that shows what Claude Code sessions are doing in real time. It
has two halves that communicate **only through files** (no sockets, no server):

- **`emitter/`** — Node.js scripts wired into Claude Code's hooks + statusline.
  They run wherever Claude Code runs (inside WSL2 and/or native Windows) and
  write per-session state to `~/.claude/monitor/`.
- **`widget/`** — a Tauri (Rust + WebView2) always-on-top transparent widget
  that runs on Windows, polls those files every ~0.6s, and renders three
  rate-limit "flasks" plus one card per session.

```
Claude Code (WSL and/or Windows)          Windows widget (Tauri)
  ├─ hooks ──────► emitter/hook.js          reads limits.json + sessions/*.json
  └─ statusline ─► emitter/statusline.js    from BOTH the native-Windows home
        └─► ~/.claude/monitor/              and \\wsl.localhost\<distro>\… and
              limits.json                   merges them (freshest limits win).
              sessions/<session_id>.json
```

The widget reads from two roots at once: native `%USERPROFILE%\.claude\monitor`
and the auto-detected default WSL distro's share. `CLAUDE_MONITOR_DIR` overrides
both with a single directory.

## Commands

There is **no build system, test suite, or linter** at the repo root — it's a
handful of standalone scripts. Development means editing an emitter script or
the widget and re-running the relevant installer/runner.

**Wire the emitters into Claude Code:**
```bash
./install.sh                              # WSL/Linux side
```
```powershell
# native Windows side (from the repo on the WSL share):
powershell -ExecutionPolicy Bypass -File \\wsl.localhost\<distro>\<repo>\install.ps1
```
Both are idempotent and back up `settings.json` first. After editing an emitter
script, **no reinstall is needed** on the WSL side (settings.json points at the
repo's `emitter/*.js` in place); on the native-Windows side the emitter is
*copied* to `%LOCALAPPDATA%\ClaudeMonitor\emitter`, so re-run `install.ps1` to
pick up changes. Restart Claude Code (or start a new session) to reload hooks.

**Run / build the widget (Windows, needs Rust + Node):**
```powershell
powershell -ExecutionPolicy Bypass -File \\wsl.localhost\<distro>\<repo>\run.ps1          # tauri dev
powershell -ExecutionPolicy Bypass -File \\wsl.localhost\<distro>\<repo>\run.ps1 -Build   # release exe
```
`run.ps1` **mirrors `widget/` to `%LOCALAPPDATA%\ClaudeMonitor\build` and builds
there** — cargo on the WSL network share is painfully slow. So editing files
under `widget/` and re-running `run.ps1` is the dev loop; the build directory is
a throwaway copy. Release binary lands at
`…\ClaudeMonitor\build\src-tauri\target\release\claude-monitor.exe`.

## Key cross-cutting constraints

These explain most of the non-obvious code and are easy to break:

- **The statusline never runs under the VS Code extension.** So the widget can't
  rely on it for anything. Consequences that live in `emitter/hook.js`:
  it spawns `usage.js` (throttled) to keep rate limits fresh, and it reads the
  model name out of the transcript tail (`detectModel`) instead of the
  statusline payload.

- **No hook fires on user interrupt or permission denial.** A "busy" session
  that was interrupted would otherwise look frozen forever. The widget
  (`src-tauri/src/main.rs` → `maybe_mark_interrupted`) tails the transcript and
  reclassifies the session as `interrupted` when the last entry is a
  `[Request interrupted by user]` marker. This is why `hook.js` persists
  `transcript_path` into every session file.

- **`limits.json` has two timestamps on purpose.** `updated_at` bumps on any
  write (statusline or usage). `oauth_updated_at` bumps *only* when `usage.js`
  does a real OAuth fetch. The weekly **Fable** window comes only from
  `usage.js`, so `statusline.js` must preserve the previous `seven_day_fable`
  rather than overwrite it, and throttling keys off `oauth_updated_at`. Don't
  collapse these into one stamp.

- **All state writes are atomic** (`write .tmp` → `rename`). The widget polls the
  same files an emitter is writing, possibly over a network share — never write
  a file in place.

- **Windows click-through is whole-window only.** WebView2 can't do per-region
  hit-testing, and no mouse events reach the webview while the window ignores
  the cursor. So Rust exposes `cursor_probe` (cursor position) and `main.js`
  hit-tests the DOM against `OPAQUE_SEL` each tick, toggling `set_click_through`.
  Elements listed in `OPAQUE_SEL` catch clicks; everything else falls through.

- **Native Windows hook commands run through PowerShell**, which errors on a line
  starting with a quoted path. `emitter/install.js` therefore uses bare `node`
  on Windows (relying on PATH) but the absolute node path on POSIX (where hooks
  run via `sh` and nvm's node usually isn't on PATH).

- **Subagent tool calls are ignored** so a card tracks the main agent — see the
  `agent_id`/`agent_type === 'main'` guards in `hook.js`.

## Session state model

`hook.js` maps each hook event to a session `state` + `detail`; `ui/main.js`
renders it. States: `idle` (placeholder session that never got a prompt —
hidden), `thinking`, `bash`, `editing`, `reading`, `tool`, `web`, `planning`,
`compacting`, `permission` (rings/shakes the widget), `waiting`, `done`,
`interrupted` (set by the widget, not a hook), `ended`. `install.js` defines
exactly which hook events are wired (`EVENTS`); `SessionEnd` is the only
synchronous one so `ended` is written before Claude Code exits.

The widget maintains a per-card **run stopwatch** in `renderSessions`
(`RUN_STATES`): it counts active states, pauses on `permission`, and freezes on
`done`/`interrupted`. `limits.json` and the session files are the entire API
between the two halves — keep the field names in `hook.js`/`statusline.js`/
`usage.js` in sync with what `main.rs` and `main.js` read.

## Layout of the widget UI

Designed at a fixed 514×250 and scaled via CSS `zoom` (`applyScale`). `index.html`
is the static structure (three SVG flasks + a trackers list + a chrome bar);
`main.js` is all behavior; `style.css` the look. `withGlobalTauri` is on, so the
frontend calls `window.__TAURI__` directly with no bundler — plain files served
from `widget/ui`.
