#!/usr/bin/env node
// Claude Monitor — statusline command.
// Claude Code pipes its statusline JSON here after every response. We:
//   1. persist rate limits to ~/.claude/monitor/limits.json  (flask data)
//   2. merge model/effort/context into the session state file (tracker data)
//   3. print a one-line statusline back to Claude Code

'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const MONITOR_DIR = path.join(os.homedir(), '.claude', 'monitor');
const SESSIONS_DIR = path.join(MONITOR_DIR, 'sessions');

function atomicWrite(file, data) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

let p;
try {
  p = JSON.parse(fs.readFileSync(0, 'utf8'));
} catch {
  process.exit(0);
}

fs.mkdirSync(SESSIONS_DIR, { recursive: true });

// --- 1. rate limits (global, last write wins) ---
const rl = p.rate_limits || {};
if (rl.five_hour || rl.seven_day) {
  const limitsFile = path.join(MONITOR_DIR, 'limits.json');
  // the statusline payload carries no model-scoped window — keep the weekly
  // Fable data usage.js fetched instead of wiping it
  let prev = {};
  try {
    prev = JSON.parse(fs.readFileSync(limitsFile, 'utf8'));
  } catch {}
  atomicWrite(
    limitsFile,
    JSON.stringify({
      five_hour: rl.five_hour || null,
      seven_day: rl.seven_day || null,
      seven_day_fable: rl.seven_day_fable || prev.seven_day_fable || null,
      updated_at: Date.now(),
      oauth_updated_at: prev.oauth_updated_at || 0,
    })
  );
}

// --- 2. enrich session state ---
if (p.session_id) {
  const file = path.join(SESSIONS_DIR, p.session_id + '.json');
  let s = {};
  try {
    s = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {}
  s.session_id = p.session_id;
  if (p.model && p.model.display_name) s.model = p.model.display_name;
  if (p.effort && p.effort.level) s.effort = p.effort.level;
  if (p.context_window && typeof p.context_window.used_percentage === 'number') {
    s.context_pct = Math.round(p.context_window.used_percentage);
  }
  if (!s.title && p.workspace && p.workspace.project_dir) {
    s.title = path.basename(p.workspace.project_dir);
  }
  s.updated_at = Date.now();
  atomicWrite(file, JSON.stringify(s));
}

// --- 3. statusline text ---
const parts = [];
if (p.model && p.model.display_name) parts.push(p.model.display_name);
if (p.effort && p.effort.level) parts.push(p.effort.level);
if (p.context_window && typeof p.context_window.used_percentage === 'number') {
  parts.push(`ctx ${Math.round(p.context_window.used_percentage)}%`);
}
if (rl.five_hour && typeof rl.five_hour.used_percentage === 'number') {
  parts.push(`5h ${Math.round(rl.five_hour.used_percentage)}%`);
}
if (rl.seven_day && typeof rl.seven_day.used_percentage === 'number') {
  parts.push(`7d ${Math.round(rl.seven_day.used_percentage)}%`);
}
process.stdout.write(parts.join(' | '));
