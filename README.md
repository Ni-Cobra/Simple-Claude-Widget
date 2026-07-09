# Simple Claude Widget

A transparent, borderless, always-on-top desktop widget for Windows that shows
what Claude Code (running in WSL2 and/or natively on Windows) is doing in real
time:

- **Three flasks** — green = 5-hour session limit, blue = 7-day weekly limit,
  orange = 7-day weekly Fable limit (shifts to red as it fills).
  A drop falls into a flask whenever its percentage rises.
- **Session trackers** — one card per Claude Code session: title, model,
  effort, and current activity (thinking / waiting / bash / editing with
  +/− diff counts / approval needed). The whole widget **shakes** while
  Claude waits for a permission approval.
- Drag it anywhere (any monitor) by grabbing the flasks or a session card;
  clicks over the empty areas in between fall through to whatever is
  underneath. Hover an opaque part to reveal the close button and resize grip.

## How it works

```
WSL2 and/or native Windows                  Windows
────────────────────────────                ─────────────────────────────
Claude Code                                 Tauri widget (WebView2)
  ├─ hooks ───────► emitter/hook.js           │ polls every 0.6s, merging
  └─ statusline ──► emitter/statusline.js     │ %USERPROFILE%\.claude\monitor
        │                                     │ and \\wsl.localhost\<distro>\…
        └─► ~/.claude/monitor/                ▼
              {limits.json, sessions/*.json}
```

- Hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
  `Notification`, `Stop`, `SessionEnd`) update a per-session state file.
- The statusline script receives Claude Code's statusline JSON after every
  response and persists the rate-limit percentages (Pro/Max only) plus
  model/effort/context — and prints a normal statusline back to the CLI.
- No sockets, no servers: plain files over the WSL share, robust to VPNs.

## Install

Requirements: **Node.js** in WSL (you already have it if Claude Code runs), and
**Rust + Node** on the Windows side to build the widget.

### 1. WSL side — wire up the emitter

From the repo root, in WSL:

```bash
./install.sh
```

The script resolves the repo location and your `node` binary at runtime
(nothing is hardcoded — it prints what it picked), backs up your
`~/.claude/settings.json`, and merges in the statusline + hook events that feed
the widget. It's safe to re-run: after moving the repo or upgrading node, just
run it again. Your own hooks and a custom statusline are left untouched.

Restart Claude Code (or start a new session) so the hooks load.

### 1b. Native Windows side — optional, for sessions running outside WSL

If you also run Claude Code directly on Windows, wire its settings too (needs
Node.js for Windows on PATH):

```powershell
powershell -ExecutionPolicy Bypass -File \\wsl.localhost\<distro>\<path-to-repo>\install.ps1
```

It mirrors `emitter/` to `%LOCALAPPDATA%\ClaudeMonitor\emitter` (so hooks keep
working when WSL is down) and merges the same wiring into
`%USERPROFILE%\.claude\settings.json`, with the same backup / re-run / custom
statusline guarantees as `install.sh`. The widget shows sessions from both
sides at once.

### 2. Windows side — build the widget (needs Rust + Node, one-time)

From PowerShell, pointing at wherever the repo lives on the WSL share
(`\\wsl.localhost\<distro>\<path-to-repo>`):

```powershell
powershell -ExecutionPolicy Bypass -File \\wsl.localhost\<distro>\<path-to-repo>\run.ps1          # dev run
powershell -ExecutionPolicy Bypass -File \\wsl.localhost\<distro>\<path-to-repo>\run.ps1 -Build   # release exe
```

The script mirrors `widget/` into `%LOCALAPPDATA%\ClaudeMonitor\build` (cargo
on a WSL network share is painfully slow) and runs `tauri dev` / `tauri build`
there. First build takes a few minutes; later ones are incremental.

The release build lands at
`%LOCALAPPDATA%\ClaudeMonitor\build\src-tauri\target\release\claude-monitor.exe`
— pin it to autostart via `shell:startup` if you want it always around.

## Privacy & security

Everything runs locally. The emitter writes session/limit state to plain files
under `~/.claude/monitor/` and the widget only reads them — no telemetry, no
third-party servers.

To refresh rate limits when the statusline can't (e.g. under the VS Code
extension), `emitter/usage.js` reads your existing Claude OAuth token from
`~/.claude/.credentials.json` and calls Anthropic's own usage endpoint
(`api.anthropic.com`) — the same host and credentials Claude Code already uses.
The token is never copied, logged, or sent anywhere else. This endpoint is
undocumented and may change or break on Anthropic's side.

## Notes & caveats

- **Rate limits appear only after the first Claude response** of a session
  (that's when Claude Code first learns them). Until then the flasks show the
  last persisted values.
- The widget reads `%USERPROFILE%\.claude\monitor` (native Windows sessions)
  and auto-detects the default WSL distro via `wsl.exe`, merging both. Setting
  the `CLAUDE_MONITOR_DIR` environment variable overrides both with a single
  directory (e.g. `\\wsl.localhost\<distro>\home\<user>\.claude\monitor`).
- Clicks pass through the fully transparent areas (gaps between cards, margins)
  to whatever is underneath — so dragging works by grabbing the flask panel or
  a card, not the empty space, and the hover chrome appears only while the
  cursor is over an opaque part.
- Session cards hide after 6 h of inactivity and dim after 10 min; state
  files are pruned after 24 h.
- Subagent tool calls are ignored so a card reflects the main agent.

## License

[MIT](LICENSE) © Ni-Cobra
