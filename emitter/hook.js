#!/usr/bin/env node
// Claude Monitor — hook handler.
// Wired into ~/.claude/settings.json for all hook events; reads the hook
// payload on stdin and updates per-session state files that the Windows
// widget polls over \\wsl.localhost.
//
// State files: ~/.claude/monitor/sessions/<session_id>.json

'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const MONITOR_DIR = path.join(os.homedir(), '.claude', 'monitor');
const SESSIONS_DIR = path.join(MONITOR_DIR, 'sessions');
const STALE_MS = 24 * 60 * 60 * 1000; // prune session files older than a day

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function atomicWrite(file, data) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function loadSession(id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, id + '.json'), 'utf8'));
  } catch {
    return {};
  }
}

function saveSession(id, state) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  atomicWrite(path.join(SESSIONS_DIR, id + '.json'), JSON.stringify(state));
}

function pruneStale() {
  let entries;
  try {
    entries = fs.readdirSync(SESSIONS_DIR);
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_MS;
  for (const name of entries) {
    const file = path.join(SESSIONS_DIR, name);
    try {
      if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
    } catch {}
  }
}

function truncate(s, n) {
  if (typeof s !== 'string') return '';
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function countLines(s) {
  if (!s) return 0;
  return String(s).split('\n').length;
}

// Map a tool invocation to a display state.
function toolState(toolName, input) {
  input = input || {};
  switch (toolName) {
    case 'AskUserQuestion': {
      // Claude is asking the user something — that's an incoming call.
      const qs = Array.isArray(input.questions)
        ? input.questions.map((q) => q && q.question).filter(Boolean).join(' / ')
        : '';
      return { state: 'permission', detail: { message: truncate(qs, 140) || 'Claude has a question' } };
    }
    case 'Bash':
      return {
        state: 'bash',
        detail: { command: truncate(input.command, 120), description: truncate(input.description, 80) },
      };
    case 'Edit': {
      const added = countLines(input.new_string);
      const removed = countLines(input.old_string);
      return {
        state: 'editing',
        detail: { file: path.basename(input.file_path || '?'), added, removed },
      };
    }
    case 'Write':
      return {
        state: 'editing',
        detail: { file: path.basename(input.file_path || '?'), added: countLines(input.content), removed: 0 },
      };
    case 'NotebookEdit':
      return {
        state: 'editing',
        detail: { file: path.basename(input.notebook_path || '?'), added: countLines(input.new_source), removed: 0 },
      };
    case 'Read':
    case 'Glob':
    case 'Grep':
      return {
        state: 'reading',
        detail: { target: truncate(path.basename(input.file_path || input.pattern || ''), 60) },
      };
    case 'WebSearch':
      return { state: 'web', detail: { query: truncate(input.query, 80) } };
    case 'WebFetch':
      return { state: 'web', detail: { url: truncate(input.url, 80) } };
    case 'TodoWrite': {
      // surface the step Claude is currently on, not the whole list
      const todos = Array.isArray(input.todos) ? input.todos : [];
      const active =
        todos.find((t) => t && t.status === 'in_progress') ||
        todos.find((t) => t && t.status !== 'completed');
      const step = active ? active.activeForm || active.content : '';
      return { state: 'planning', detail: { step: truncate(step, 90) } };
    }
    case 'ExitPlanMode':
      // a finished plan is blocking on the user — ring it like a permission
      return { state: 'permission', detail: { plan: true, message: truncate(input.plan, 140) } };
    case 'Agent':
    case 'Task':
      return { state: 'tool', detail: { name: 'Subagent', info: truncate(input.description, 60) } };
    default:
      // MCP tools arrive as mcp__<server>__<tool>; show them as "server: tool"
      if (typeof toolName === 'string' && toolName.startsWith('mcp__')) {
        const parts = toolName.split('__');
        const server = parts[1] || '';
        const tool = parts.slice(2).join('__') || '';
        return { state: 'tool', detail: { name: server ? `${server}: ${tool}` : toolName, info: '', mcp: true } };
      }
      return { state: 'tool', detail: { name: toolName, info: '' } };
  }
}

function main() {
  const raw = readStdin();
  let p;
  try {
    p = JSON.parse(raw);
  } catch {
    process.exit(0);
  }
  const id = p.session_id;
  if (!id) process.exit(0);

  const s = loadSession(id);
  s.session_id = id;
  s.cwd = p.cwd || s.cwd;
  // needed by the widget to tail the transcript for interrupt markers — no
  // hook fires on user interrupt or permission denial, so the trailing
  // "[Request interrupted by user]" entry is the only signal
  if (p.transcript_path) s.transcript_path = p.transcript_path;
  if (p.effort && p.effort.level) s.effort = p.effort.level;
  s.updated_at = Date.now();

  switch (p.hook_event_name) {
    case 'SessionStart':
      s.title = p.session_title || s.title || path.basename(p.cwd || '') || 'session';
      if (p.model) s.model = p.model;
      // Switching conversations in VS Code spawns placeholder sessions that
      // may never receive a prompt — start hidden ('idle') and only surface
      // on real activity. A mid-conversation restart (compact/resume) keeps
      // the live card as-is.
      if (!s.state || s.state === 'idle' || s.ended) {
        s.state = 'idle';
        s.detail = {};
      }
      s.ended = false;
      pruneStale();
      break;
    case 'UserPromptSubmit':
      s.state = 'thinking';
      s.detail = {};
      if (!s.model) s.model = detectModel(p.transcript_path);
      break;
    case 'PreToolUse': {
      // Ignore subagent tool churn so the tracker reflects the main agent.
      if (!p.agent_id || p.agent_type === 'main') {
        Object.assign(s, toolState(p.tool_name, p.tool_input));
      }
      break;
    }
    case 'PostToolUse':
      if (!p.agent_id || p.agent_type === 'main') {
        s.last_action = summarize(s);
        s.state = 'thinking';
        s.detail = {};
      }
      break;
    case 'PermissionRequest': {
      // Fires when a permission prompt is about to be shown — the reliable
      // "Claude is calling" signal (Notification doesn't fire in VS Code).
      const ti = p.tool_input || {};
      const what = ti.command || ti.file_path || ti.description || '';
      s.state = 'permission';
      s.detail = {
        message: truncate([p.tool_name, what].filter(Boolean).join(': '), 140) || 'approval needed',
      };
      break;
    }
    case 'Notification':
      if (p.notification_type === 'permission_prompt') {
        s.state = 'permission';
        s.detail = { message: truncate(p.message, 120) };
      } else {
        s.state = 'waiting';
        s.detail = { message: truncate(p.message, 120) };
      }
      break;
    case 'Stop':
      s.state = 'done';
      s.detail = { message: truncate(p.last_assistant_message, 100) };
      s.model = detectModel(p.transcript_path) || s.model;
      break;
    case 'PreCompact':
      // compaction can stall a turn for a while — say so instead of looking hung
      s.state = 'compacting';
      s.detail = {};
      break;
    case 'SessionEnd':
      s.ended = true;
      s.state = 'ended';
      break;
    default:
      break;
  }

  saveSession(id, s);
  maybeRefreshUsage();
  process.exit(0);
}

// The statusline (which would carry the model name) never runs in VS Code,
// but transcripts record the model of every assistant message — read the
// tail of the file and take the most recent one.
function detectModel(transcriptPath) {
  if (!transcriptPath) return null;
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 131072);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    const matches = buf.toString('utf8').match(/"model"\s*:\s*"(claude-[^"]+)"/g);
    if (!matches) return null;
    const id = matches[matches.length - 1].match(/"(claude-[^"]+)"/)[1];
    return prettyModel(id);
  } catch {
    return null;
  }
}

// claude-opus-4-8 -> "Opus 4.8", claude-fable-5 -> "Fable 5",
// claude-haiku-4-5-20251001 -> "Haiku 4.5"
function prettyModel(id) {
  const parts = id.replace(/^claude-/, '').replace(/-\d{8,}$/, '').split('-');
  const name = parts.shift() || id;
  const ver = parts.join('.');
  return name.charAt(0).toUpperCase() + name.slice(1) + (ver ? ' ' + ver : '');
}

// The VS Code extension never runs the statusline, so hooks keep the
// rate-limit data fresh instead. usage.js self-throttles; the mtime check
// here just avoids pointless spawns.
function maybeRefreshUsage() {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(MONITOR_DIR, 'limits.json'), 'utf8'));
    // key on the OAuth stamp: the statusline keeps updated_at fresh but only
    // usage.js can refresh the weekly Fable window
    if (Date.now() - (st.oauth_updated_at || 0) < 60_000) return;
  } catch {}
  try {
    require('child_process')
      .spawn(process.execPath, [path.join(__dirname, 'usage.js')], {
        detached: true,
        stdio: 'ignore',
      })
      .unref();
  } catch {}
}

// One-line recap of the current state, kept as "last action" once it finishes.
function summarize(s) {
  const d = s.detail || {};
  switch (s.state) {
    case 'bash':
      return '$ ' + (d.command || '');
    case 'editing':
      return `✎ ${d.file} +${d.added} −${d.removed}`;
    case 'reading':
      return 'read ' + (d.target || '');
    case 'web':
      return d.query ? 'searched ' + d.query : 'fetched ' + (d.url || '');
    case 'planning':
      return d.step ? '📋 ' + d.step : 'planning';
    case 'tool':
      return d.name || '';
    default:
      return s.last_action || '';
  }
}

main();
