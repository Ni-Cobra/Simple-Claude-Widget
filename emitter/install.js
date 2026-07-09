#!/usr/bin/env node
// Claude Monitor — settings.json wiring, shared by install.sh (WSL/Linux) and
// install.ps1 (native Windows). Inputs via env: NODE_BIN, EMITTER_DIR, SETTINGS.
'use strict';
const fs = require('fs');
const path = require('path');

const { NODE_BIN, EMITTER_DIR, SETTINGS } = process.env;

// Native Windows Claude Code runs hook commands through PowerShell, which
// can't parse a line that STARTS with a quoted path ("C:\...\node.exe" "…" is
// a string expression → parse error). Rely on PATH for node there — install.ps1
// already requires it. POSIX keeps the absolute path: hooks run via sh, where
// the nvm node is usually NOT on PATH.
const nodeCmd = process.platform === 'win32' ? 'node' : `"${NODE_BIN}"`;
const hookCmd = `${nodeCmd} "${path.join(EMITTER_DIR, 'hook.js')}"`;
const statusCmd = `${nodeCmd} "${path.join(EMITTER_DIR, 'statusline.js')}"`;

// A command belongs to Claude Monitor if it points at an emitter/ script —
// this matches prior installs even if the repo was moved or node upgraded.
const isOurs = (cmd, script) =>
  typeof cmd === 'string' && new RegExp(`[/\\\\]emitter[/\\\\]${script}\\b`).test(cmd);

// Which hook events we wire, and how. Tool events match "*"; SessionEnd stays
// synchronous so the "ended" state is written before Claude Code exits.
const EVENTS = [
  { name: 'SessionStart',     matcher: null, async: true },
  { name: 'UserPromptSubmit', matcher: null, async: true },
  { name: 'PreToolUse',       matcher: '*',  async: true },
  { name: 'PostToolUse',      matcher: '*',  async: true },
  { name: 'PermissionRequest', matcher: '*', async: true },
  { name: 'Notification',     matcher: null, async: true },
  { name: 'PreCompact',       matcher: null, async: true },
  { name: 'Stop',             matcher: null, async: true },
  { name: 'SessionEnd',       matcher: null, async: false },
];

let settings = {};
if (fs.existsSync(SETTINGS)) {
  const raw = fs.readFileSync(SETTINGS, 'utf8').trim();
  if (raw) {
    try {
      settings = JSON.parse(raw);
    } catch {
      console.error(`error: ${SETTINGS} is not valid JSON. Fix it (a backup was made) and re-run.`);
      process.exit(1);
    }
  }
}

settings.hooks = settings.hooks || {};

for (const ev of EVENTS) {
  const groups = Array.isArray(settings.hooks[ev.name]) ? settings.hooks[ev.name] : [];

  // Drop any prior Claude Monitor entries, keeping the user's own hooks; drop
  // groups that become empty.
  const kept = [];
  for (const g of groups) {
    if (!g || !Array.isArray(g.hooks)) { kept.push(g); continue; }
    const hooks = g.hooks.filter((h) => !isOurs(h && h.command, 'hook.js'));
    if (hooks.length) kept.push({ ...g, hooks });
  }

  // Add our fresh group.
  const group = { hooks: [{ type: 'command', command: hookCmd, ...(ev.async ? { async: true } : {}) }] };
  if (ev.matcher) group.matcher = ev.matcher;
  kept.push(group);

  settings.hooks[ev.name] = kept;
}

// Statusline is a single slot and optional (rate limits also arrive via
// usage.js). Install it only if free or already ours — never clobber a custom
// one.
const sl = settings.statusLine;
if (!sl) {
  settings.statusLine = { type: 'command', command: statusCmd };
  console.log('statusline: installed');
} else if (isOurs(sl.command, 'statusline.js')) {
  settings.statusLine = { type: 'command', command: statusCmd };
  console.log('statusline: updated');
} else {
  console.log('statusline: left your existing one in place (skipped).');
  console.log('            to use Claude Monitor\'s instead, set statusLine.command to:');
  console.log(`              ${statusCmd}`);
}

const tmp = SETTINGS + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n');
fs.renameSync(tmp, SETTINGS);
console.log(`hooks: wired ${EVENTS.length} events -> emitter/hook.js`);
