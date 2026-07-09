#!/usr/bin/env node
// Claude Monitor — rate-limit fetcher.
// The statusline never runs under the VS Code extension, so hooks spawn this
// (throttled) to keep limits.json fresh. Uses the same OAuth usage endpoint
// as community usage monitors — undocumented, may break on Anthropic changes.

'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const MONITOR_DIR = path.join(os.homedir(), '.claude', 'monitor');
const OUT = path.join(MONITOR_DIR, 'limits.json');
const MAX_AGE_MS = 60_000;

function isFresh() {
  try {
    // keyed on our own stamp: statusline.js bumps updated_at but can't refresh
    // the fable window, which only this fetcher provides
    return Date.now() - (JSON.parse(fs.readFileSync(OUT, 'utf8')).oauth_updated_at || 0) < MAX_AGE_MS;
  } catch {
    return false;
  }
}

async function main() {
  if (isFresh()) return;

  let oauth;
  try {
    const creds = JSON.parse(
      fs.readFileSync(path.join(os.homedir(), '.claude', '.credentials.json'), 'utf8')
    );
    oauth = creds.claudeAiOauth || creds;
  } catch {
    return;
  }
  if (!oauth.accessToken || (oauth.expiresAt && oauth.expiresAt < Date.now())) return;

  let data;
  try {
    const r = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: {
        Authorization: `Bearer ${oauth.accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return;
    data = await r.json();
  } catch {
    return;
  }

  const conv = (w) =>
    w && typeof w.utilization === 'number'
      ? {
          used_percentage: w.utilization,
          resets_at: w.resets_at ? Math.round(Date.parse(w.resets_at) / 1000) : null,
        }
      : null;

  // The weekly Fable limit only appears in the limits[] array, as a
  // model-scoped weekly window.
  const fable = (Array.isArray(data.limits) ? data.limits : []).find(
    (l) =>
      l &&
      l.kind === 'weekly_scoped' &&
      /fable/i.test((l.scope && l.scope.model && l.scope.model.display_name) || '')
  );

  const out = {
    five_hour: conv(data.five_hour),
    seven_day: conv(data.seven_day),
    seven_day_fable:
      fable && typeof fable.percent === 'number'
        ? {
            used_percentage: fable.percent,
            resets_at: fable.resets_at ? Math.round(Date.parse(fable.resets_at) / 1000) : null,
          }
        : null,
    source: 'oauth',
    updated_at: Date.now(),
    // statusline.js refreshes updated_at without fable data; hooks use this
    // stamp to know when a new OAuth fetch is due
    oauth_updated_at: Date.now(),
  };
  if (!out.five_hour && !out.seven_day) return;

  fs.mkdirSync(MONITOR_DIR, { recursive: true });
  const tmp = OUT + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out));
  fs.renameSync(tmp, OUT);
}

main();
