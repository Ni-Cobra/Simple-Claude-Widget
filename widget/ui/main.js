'use strict';

const invoke = window.__TAURI__.core.invoke;
const appWin = window.__TAURI__.window.getCurrentWindow();

const HIDE_AFTER_MS = 6 * 60 * 60 * 1000; // drop sessions idle > 6h
const STALE_AFTER_MS = 10 * 60 * 1000;    // dim sessions idle > 10min

// ---------- scaling ----------
// The layout is designed at 514x250; zoom the whole UI to follow window size.

const BASE_W = 514;
const BASE_H = 250;
const rootEl = document.getElementById('root');

function applyScale() {
  const k = Math.max(0.5, Math.min(window.innerWidth / BASE_W, window.innerHeight / BASE_H));
  rootEl.style.zoom = k;
  rootEl.style.width = window.innerWidth / k + 'px';
  rootEl.style.height = window.innerHeight / k + 'px';
}
window.addEventListener('resize', applyScale);
applyScale();

// ---------- chrome ----------

document.getElementById('btn-close').addEventListener('click', () => appWin.close());
document.getElementById('grip').addEventListener('mousedown', (e) => {
  e.preventDefault();
  try {
    appWin.startResizeDragging('NorthWest');
  } catch (_) {}
});
// the drag overlay swallows pointer events; forward the wheel to the tracker list
const trackersEl = document.getElementById('trackers');
document.getElementById('drag-overlay').addEventListener('wheel', (e) => {
  trackersEl.scrollBy(0, e.deltaY);
});

// opacity slider (chrome stays fully visible; content fades)
const contentEl = document.getElementById('content');
const opacityEl = document.getElementById('opacity');
opacityEl.value = localStorage.getItem('cm-opacity-v2') || 70;
function applyOpacity() {
  contentEl.style.opacity = opacityEl.value / 100;
}
opacityEl.addEventListener('input', () => {
  localStorage.setItem('cm-opacity-v2', opacityEl.value);
  applyOpacity();
});
applyOpacity();

// volume slider — ring volume only; the done chime plays at a fixed level
const volumeEl = document.getElementById('volume');
volumeEl.value = localStorage.getItem('cm-volume') || 60;
volumeEl.addEventListener('input', () => localStorage.setItem('cm-volume', volumeEl.value));
function vol() {
  return volumeEl.value / 100;
}

// swap flasks ↔ trackers left/right
const swapEl = document.getElementById('btn-swap');
function applySwap() {
  rootEl.classList.toggle('swapped', localStorage.getItem('cm-swapped') === '1');
}
swapEl.addEventListener('click', () => {
  localStorage.setItem('cm-swapped', localStorage.getItem('cm-swapped') === '1' ? '0' : '1');
  applySwap();
});
applySwap();

// ---------- click-through ----------
// Clicks over empty areas fall through to whatever is underneath. Windows
// only supports whole-window click-through, so Rust reports the cursor
// position (no mouse events reach the webview while it's ignoring them) and
// we hit-test the DOM here, toggling as the cursor crosses opaque parts.
// The top bar counts as opaque even while faded out — stopping there
// re-enables events, which triggers :hover and reveals it.

const OPAQUE_SEL = '#flasks, .card, #placeholder, #chrome';
let passThrough = false;

async function hitTestTick() {
  try {
    const p = await invoke('cursor_probe'); // physical px, window-relative
    let over = false; // opaque by default: cursor outside / probe unavailable
    if (p) {
      const x = p.x / devicePixelRatio;
      const y = p.y / devicePixelRatio;
      if (x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight) {
        over = !document.elementsFromPoint(x, y).some((el) => el.matches(OPAQUE_SEL));
      }
    }
    if (over !== passThrough) {
      passThrough = over;
      await invoke('set_click_through', { on: passThrough });
    }
  } catch (_) {}
  setTimeout(hitTestTick, 70);
}
hitTestTick();

// ---------- incoming-call alarm ----------
// Rings + vibrates while a session waits for approval; any click/drag
// acknowledges it (per permission event) without hiding the card.

let audioCtx = null;
let ringTimer = null;
let ringing = false;
let alarmKey = null; // identifies the current set of unanswered calls
let ackedKey = null;

function ensureAudio() {
  audioCtx = audioCtx || new AudioContext();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}

function ringBurst() {
  const peak = 0.24 * vol();
  if (peak <= 0) return;
  const t0 = audioCtx.currentTime;
  for (const start of [0, 0.6]) {
    const g = audioCtx.createGain();
    g.connect(audioCtx.destination);
    g.gain.setValueAtTime(0, t0 + start);
    g.gain.linearRampToValueAtTime(peak, t0 + start + 0.03);
    g.gain.setValueAtTime(peak, t0 + start + 0.4);
    g.gain.linearRampToValueAtTime(0, t0 + start + 0.45);
    for (const freq of [440, 480]) {
      const o = audioCtx.createOscillator();
      o.frequency.value = freq;
      o.connect(g);
      o.start(t0 + start);
      o.stop(t0 + start + 0.5);
    }
  }
}

// gentle two-note chime when a session finishes its turn — fixed level,
// deliberately not tied to the ring-volume slider
function playDing() {
  const peak = 0.2;
  try {
    ensureAudio();
    const t0 = audioCtx.currentTime;
    for (const [freq, off] of [[880, 0], [1174.66, 0.13]]) {
      const g = audioCtx.createGain();
      g.connect(audioCtx.destination);
      g.gain.setValueAtTime(0, t0 + off);
      g.gain.linearRampToValueAtTime(peak, t0 + off + 0.015);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + off + 0.55);
      const o = audioCtx.createOscillator();
      o.type = 'sine';
      o.frequency.value = freq;
      o.connect(g);
      o.start(t0 + off);
      o.stop(t0 + off + 0.6);
    }
  } catch (_) {}
}

function startAlarm() {
  document.getElementById('root').classList.add('shake');
  if (ringing) return;
  ringing = true;
  try {
    ensureAudio();
    ringBurst();
    ringTimer = setInterval(ringBurst, 2000);
  } catch (_) {}
}

function stopAlarm() {
  ringing = false;
  if (ringTimer) clearInterval(ringTimer);
  ringTimer = null;
  document.getElementById('root').classList.remove('shake');
}

document.getElementById('root').addEventListener('pointerdown', () => {
  if (alarmKey) {
    ackedKey = alarmKey;
    stopAlarm();
  }
});

// ---------- flasks ----------

// svg viewBox is 60x100; liquid surface sits at y=92 (empty) … y=12 (full)
const SURFACE_BOTTOM = 92;
const SURFACE_TOP = 12;
const PX_PER_UNIT = 104 / 100; // svg rendered at 104px tall

// liquid shifts hue as it fills: green→yellow (5h), blue→dark purple (7d),
// orange→red (weekly Fable)
const FLASK_COLORS = {
  five: { base: [74, 222, 128], hot: [250, 204, 21] },
  seven: { base: [96, 165, 250], hot: [109, 40, 217] },
  fable: { base: [251, 146, 60], hot: [220, 38, 38] },
};

const flasks = {
  five: makeFlask('flask-five', 'five'),
  seven: makeFlask('flask-seven', 'seven'),
  fable: makeFlask('flask-fable', 'fable'),
};

function makeFlask(id, key) {
  const el = document.getElementById(id);
  const wave = el.querySelector('.wave');
  // Drive the surface ripple from JS so a splash can ramp its speed up and back
  // down by changing playbackRate — which keeps the wave's phase continuous.
  // Swapping CSS animations of different durations would snap it to a new phase.
  const waveAnim = wave.animate(
    [{ transform: 'translateX(0)' }, { transform: 'translateX(-30px)' }],
    { duration: 3200, iterations: Infinity, easing: 'linear' }
  );
  return {
    key,
    el,
    liquid: el.querySelector('.liquid-g'),
    wave,
    waveAnim,
    splashRaf: 0,
    pctEl: el.querySelector('.pct'),
    resetEl: el.querySelector('.reset'),
    countdownEl: el.querySelector('.countdown'),
    drops: el.querySelector('.drops'),
    lastPct: null,
    resetsAt: null,
    color: FLASK_COLORS[key].base,
  };
}

function flaskColor(key, pct) {
  const { base, hot } = FLASK_COLORS[key];
  const t = Math.max(0, Math.min(1, (pct - 70) / 25)); // shift over 70%→95%
  return base.map((c, i) => Math.round(c + (hot[i] - c) * t));
}

function surfaceY(pct) {
  return SURFACE_BOTTOM - (pct / 100) * (SURFACE_BOTTOM - SURFACE_TOP);
}

function updateFlask(f, info) {
  if (!info || typeof info.used_percentage !== 'number') return;
  const pct = Math.max(0, Math.min(100, info.used_percentage));
  const y = surfaceY(pct);
  f.color = flaskColor(f.key, pct);
  f.liquid.style.transform = `translateY(${y}px)`;
  f.wave.style.fill = `rgba(${f.color.join(',')}, 0.85)`;
  // an empty flask shows no liquid at all — the wave crests otherwise peek
  // above the flask floor and leave a visible sliver at 0%
  f.liquid.style.opacity = Math.round(pct) === 0 ? '0' : '1';
  f.pctEl.textContent = Math.round(pct) + '%';
  f.pctEl.classList.toggle('warn', pct >= 70 && pct < 90);
  f.pctEl.classList.toggle('crit', pct >= 90);
  if (info.resets_at) {
    f.resetsAt = info.resets_at;
    f.resetEl.textContent = formatReset(info.resets_at);
  }

  if (f.lastPct !== null && pct > f.lastPct + 0.5) spawnDrop(f, y);
  f.lastPct = pct;
}

function spawnDrop(f, surfaceYUnits) {
  const drop = document.createElement('div');
  drop.className = 'drop';
  const [r, g, b] = f.color;
  // blend toward white proportionally — a flat offset shifts the hue
  // (blue + 90 turns cyan/green)
  const [lr, lg, lb] = [r, g, b].map((c) => Math.round(c + (255 - c) * 0.55));
  drop.style.background = `radial-gradient(circle at 35% 30%, rgb(${lr},${lg},${lb}), rgb(${r},${g},${b}) 70%)`;
  drop.style.setProperty('--fall', `${surfaceYUnits * PX_PER_UNIT - 6}px`);
  f.drops.appendChild(drop);
  drop.addEventListener('animationend', () => {
    drop.remove();
    splashWave(f);
  });
}

// The drop hits the surface: kick the ripple up to 4× and ease it back to rest.
// Ramping playbackRate keeps the wave's current position, so there's no snap.
function splashWave(f) {
  const PEAK = 4;
  const DECAY_MS = 900;
  cancelAnimationFrame(f.splashRaf);
  const t0 = performance.now();
  const step = (now) => {
    const p = (now - t0) / DECAY_MS;
    if (p >= 1) {
      f.waveAnim.playbackRate = 1;
      return;
    }
    f.waveAnim.playbackRate = 1 + (PEAK - 1) * (1 - p) * (1 - p);
    f.splashRaf = requestAnimationFrame(step);
  };
  f.waveAnim.playbackRate = PEAK;
  f.splashRaf = requestAnimationFrame(step);
}

function formatReset(epochSec) {
  const d = new Date(epochSec * 1000);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (d - Date.now() < 24 * 60 * 60 * 1000) return `resets at ${hm}`;
  return `resets ${d.toLocaleDateString([], { weekday: 'short' })} ${hm}`;
}

function countdownText(epochSec) {
  let ms = epochSec * 1000 - Date.now();
  if (ms <= 0) return '';
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  if (h >= 24) return `in ${Math.floor(h / 24)}d ${h % 24}h`;
  if (h > 0) return `in ${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `in ${m}m ${String(s).padStart(2, '0')}s`;
  return `in ${s}s`;
}

// tick countdowns and running stopwatches every second, independent of the poll loop
setInterval(() => {
  for (const f of Object.values(flasks)) {
    if (f.resetsAt) f.countdownEl.textContent = countdownText(f.resetsAt);
  }
  const now = Date.now();
  for (const c of cards.values()) {
    if (c.runningSince) c.timerEl.textContent = timerText(c, now);
  }
}, 1000);

// ---------- trackers ----------

const placeholderEl = document.getElementById('placeholder');
const cards = new Map(); // session_id -> {el, timerEl, titleEl, statusEl, sig, prevState, runMs, runningSince}

// ---------- run stopwatch ----------
// Tracks how long a session has been working continuously: resets when it
// goes inactive→active, pauses while waiting for permission, and freezes at
// the last value once it's done/interrupted.

const RUN_STATES = ['thinking', 'bash', 'editing', 'reading', 'tool', 'web', 'planning', 'compacting'];

function stateClass(st) {
  if (st === 'permission') return 'pause';
  return RUN_STATES.includes(st) ? 'run' : 'off';
}

function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

function timerText(c, now) {
  if (c.runMs == null) return '';
  return fmtDuration(c.runMs + (c.runningSince ? now - c.runningSince : 0));
}

function esc(s) {
  const div = document.createElement('div');
  div.textContent = s == null ? '' : String(s);
  return div.innerHTML;
}

function statusHtml(s) {
  const d = s.detail || {};
  switch (s.state) {
    case 'thinking':
      return `<span class="icon">💭 Thinking</span>`;
    case 'permission':
      if (d.plan)
        return `📋 <b>Plan ready</b>${d.message ? ` <span class="msg">${esc(d.message)}</span>` : ''}`;
      return `📞 <b>Claude is calling !</b>${d.message ? ` <span class="msg">${esc(d.message)}</span>` : ''}`;
    case 'bash':
      return `❯ <span class="cmd">${esc(d.command || d.description || '')}</span>`;
    case 'editing':
      return `✎ ${esc(d.file)} <span class="add">+${d.added ?? 0}</span> <span class="del">−${d.removed ?? 0}</span>`;
    case 'reading':
      return `📖 ${esc(d.target || 'reading')}`;
    case 'tool':
      return `${d.mcp ? '🔌' : '🔧'} ${esc(d.name || 'tool')}${d.info ? ` <span class="msg">${esc(d.info)}</span>` : ''}`;
    case 'web':
      return d.query
        ? `🔎 <span class="msg">${esc(d.query)}</span>`
        : `🌐 ${esc(d.url || 'fetching')}`;
    case 'planning':
      return `📋 Planning${d.step ? ` <span class="msg">${esc(d.step)}</span>` : ''}`;
    case 'compacting':
      return `🗜 Compacting context…`;
    case 'done':
      return `✅ <b>Done !</b>${d.message ? ` <span class="msg">${esc(d.message)}</span>` : ''}`;
    case 'interrupted': {
      const last = s.last_action ? ` <span class="msg">${esc(s.last_action)}</span>` : '';
      return `🛑 <b>Interrupted</b>${last}`;
    }
    case 'waiting':
    default: {
      const last = s.last_action ? ` <span class="msg">${esc(s.last_action)}</span>` : '';
      const msg = d.message ? ` <span class="msg">${esc(d.message)}</span>` : last;
      return `💤 Waiting${msg}`;
    }
  }
}

function titleHtml(s) {
  const meta = [s.model, s.effort].filter(Boolean).join(' — ');
  const ctx = typeof s.context_pct === 'number' ? ` · ctx ${s.context_pct}%` : '';
  return `${esc(s.title || s.session_id?.slice(0, 8) || 'session')}` +
    (meta || ctx ? `<span class="meta"> — ${esc(meta)}${ctx}</span>` : '');
}

function renderSessions(sessions) {
  const now = Date.now();
  const visible = (sessions || [])
    .filter(
      (s) =>
        s &&
        s.session_id &&
        !s.ended &&
        s.state !== 'idle' && // placeholder sessions that never got a prompt
        now - (s.updated_at || 0) < HIDE_AFTER_MS
    )
    .sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));

  placeholderEl.style.display = visible.length ? 'none' : '';
  if (!visible.length) placeholderEl.textContent = 'no active sessions';

  const seen = new Set();
  for (const s of visible) {
    seen.add(s.session_id);
    const stale = now - (s.updated_at || 0) > STALE_AFTER_MS;
    const state = stale && (s.state === 'thinking' || s.state === 'bash') ? 'waiting' : s.state;
    let c = cards.get(s.session_id);
    if (!c) {
      const el = document.createElement('div');
      el.className = 'card';
      el.innerHTML = `<div class="card-title"><span class="timer"></span><span class="title-text"></span></div><div class="card-status"></div>`;
      trackersEl.appendChild(el);
      // prevState seeded with current state so a card appearing already
      // "done" (e.g. widget startup) doesn't chime; the stopwatch starts
      // mid-run for sessions that are already active
      const cls = stateClass(state);
      c = {
        el,
        timerEl: el.querySelector('.timer'),
        titleEl: el.querySelector('.title-text'),
        statusEl: el.lastChild,
        sig: '',
        prevState: state,
        runMs: cls === 'off' ? null : 0,
        runningSince: cls === 'run' ? now : null,
      };
      cards.set(s.session_id, c);
    }
    if (state === 'done' && c.prevState !== 'done' && !stale) playDing();
    const cls = stateClass(state);
    const prevCls = stateClass(c.prevState);
    if (cls !== prevCls) {
      if (prevCls === 'run') {
        c.runMs = (c.runMs || 0) + now - c.runningSince; // pause or freeze
        c.runningSince = null;
      }
      if (cls === 'run') {
        if (prevCls === 'off') c.runMs = 0; // fresh run, not a resume
        c.runningSince = now;
      } else if (cls === 'pause' && prevCls === 'off') {
        c.runMs = 0; // permission arrived without a visible active state first
      }
    }
    c.prevState = state;
    c.timerEl.className = 'timer ' + cls;
    c.timerEl.textContent = timerText(c, now);
    const sig = JSON.stringify([s.title, s.model, s.effort, s.context_pct, state, s.detail, s.last_action, stale]);
    if (sig !== c.sig) {
      c.sig = sig;
      c.el.dataset.state = state || 'waiting';
      c.el.classList.toggle('stale', stale);
      c.titleEl.innerHTML = titleHtml(s);
      c.statusEl.innerHTML = statusHtml({ ...s, state });
    }
  }

  for (const [id, c] of cards) {
    if (!seen.has(id)) {
      c.el.remove();
      cards.delete(id);
    }
  }

  // ring + vibrate while any session waits for approval; a click acknowledges
  // the current calls (keyed by session+timestamp so new calls ring again)
  const calling = visible.filter(
    (s) => s.state === 'permission' && now - (s.updated_at || 0) < STALE_AFTER_MS
  );
  if (calling.length) {
    alarmKey = calling.map((s) => `${s.session_id}:${s.updated_at}`).sort().join('|');
    if (alarmKey !== ackedKey) startAlarm();
    else stopAlarm();
  } else {
    alarmKey = null;
    ackedKey = null;
    stopAlarm();
  }
}

// ---------- poll loop ----------

async function tick() {
  let delay = 600;
  try {
    const st = await invoke('read_state');
    if (st && st.error) {
      placeholderEl.style.display = '';
      placeholderEl.textContent = 'waiting for Claude Code…';
      delay = 3000;
    } else {
      if (st.limits) {
        updateFlask(flasks.five, st.limits.five_hour);
        updateFlask(flasks.seven, st.limits.seven_day);
        updateFlask(flasks.fable, st.limits.seven_day_fable);
      }
      renderSessions(st.sessions);
    }
  } catch (_) {
    delay = 3000;
  }
  setTimeout(tick, delay);
}

tick();
