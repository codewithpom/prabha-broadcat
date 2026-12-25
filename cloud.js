'use strict';
// Pushes live match data to a Firebase Realtime Database over REST.

const AUTH_URL = 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword';
const REQUIRED = ['FIREBASE_API_KEY', 'FIREBASE_DATABASE_URL', 'FIREBASE_EMAIL', 'FIREBASE_PASSWORD', 'FIREBASE_MATCH_ID'];
const MIN_GAP = 1000;
const MAX_BACKOFF = 30000;
const TOKEN_TTL = 50 * 60 * 1000;
const TIMEOUT = 10000;
const FLUSH_TIMEOUT = 3000;
// What an untouched match looks like. These are never written over the website's data.
const DEFAULTS = {
  homeScore: 0,
  awayScore: 0,
  'stats/possession': [50, 50],
  'stats/shots': [0, 0],
  'stats/shotsOnTarget': [0, 0],
  'stats/fouls': [0, 0],
  'stats/corners': [0, 0],
};

const num = (v, fallback = 0) => {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

function toFields(s) {
  const fields = {
    homeScore: num(s.score1),
    awayScore: num(s.score2),
    'stats/possession': [num(s.poss1, 50), num(s.poss2, 50)],
    'stats/shots': [num(s.shotsTotal1) || num(s.shots1), num(s.shotsTotal2) || num(s.shots2)],
    'stats/shotsOnTarget': [num(s.shots1), num(s.shots2)],
    'stats/fouls': [num(s.fouls1), num(s.fouls2)],
    'stats/corners': [num(s.corners1), num(s.corners2)],
  };
  if (s.matchPhase === 'FT') fields.status = 'FINISHED';
  else if (s.clockRunning === true) fields.status = 'LIVE';
  return fields;
}

function createCloudSync(env, log = console) {
  const say = (level, msg) => {
    try { (typeof log === 'function' ? log : log[level] || log.log).call(log, `[cloud] ${msg}`); } catch { /* logging must never break sync */ }
  };

  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length) {
    say('log', missing.length === REQUIRED.length ? 'cloud sync off' : `cloud sync off, missing: ${missing.join(', ')}`);
    return { sync() {}, flush: () => Promise.resolve() };
  }

  const authUrl = env.FIREBASE_AUTH_URL || AUTH_URL;
  const db = env.FIREBASE_DATABASE_URL.replace(/\/+$/, '');
  const matchPath = `${db}/matches/${encodeURIComponent(env.FIREBASE_MATCH_ID)}.json`;

  let latest = null;
  // field -> JSON of the last value written; defaults count as already there.
  const sent = Object.fromEntries(Object.entries(DEFAULTS).map(([k, v]) => [k, JSON.stringify(v)]));
  let scoresSent = false;
  let running = null; // the write in progress
  let token = null;
  let tokenAt = 0;
  let exists = false;
  let off = false;
  let busy = false;
  let timer = null;
  let lastWrite = -MIN_GAP;
  let failures = 0;

  // Errors carry only a step name and status, so URLs and secrets never reach the log.
  const fail = (step, status) => Object.assign(new Error(status ? `${step} failed (HTTP ${status})` : `${step} failed`), { status, safe: true });

  async function request(step, url, options) {
    let res;
    let body;
    try {
      res = await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT) });
      if (res.ok) body = await res.json();
      else await res.arrayBuffer();
    } catch {
      throw fail(step);
    }
    if (!res.ok) throw fail(step, res.status);
    return body;
  }

  async function signIn() {
    const body = await request('sign in', `${authUrl}?key=${encodeURIComponent(env.FIREBASE_API_KEY)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: env.FIREBASE_EMAIL, password: env.FIREBASE_PASSWORD, returnSecureToken: true }),
    });
    if (!body || !body.idToken) throw fail('sign in');
    token = body.idToken;
    tokenAt = Date.now();
  }

  async function dbRequest(step, options) {
    if (!token || Date.now() - tokenAt >= TOKEN_TTL) await signIn();
    const call = () => request(step, `${matchPath}?auth=${encodeURIComponent(token)}`, options);
    try {
      return await call();
    } catch (err) {
      if (err.status !== 401) throw err;
      token = null;
      await signIn();
      return call();
    }
  }

  const changes = () => {
    const out = {};
    const fields = toFields(latest);
    // We wrote FINISHED and the phase has left FT again: undo the mis-tap.
    if (!fields.status && sent.status === JSON.stringify('FINISHED')) fields.status = 'LIVE';
    for (const [key, value] of Object.entries(fields)) {
      if (sent[key] !== JSON.stringify(value)) out[key] = value;
    }
    // The first time either score is written, write both.
    if (!scoresSent && ('homeScore' in out || 'awayScore' in out)) {
      out.homeScore = fields.homeScore;
      out.awayScore = fields.awayScore;
    }
    return out;
  };

  function schedule(delay) {
    if (timer || busy || off) return;
    timer = setTimeout(() => {
      timer = null;
      push();
    }, delay);
    timer.unref();
  }

  const nextDelay = () => Math.max(0, lastWrite + MIN_GAP - Date.now());

  function push() {
    running = write().finally(() => { running = null; });
    return running;
  }

  async function write() {
    busy = true;
    let delay = null;
    try {
      if (!exists) {
        const match = await dbRequest('match lookup', { method: 'GET' });
        if (match === null) {
          off = true;
          say('warn', 'match does not exist, cloud sync off');
          return;
        }
        if (match.status === 'FINISHED') {
          off = true;
          say('warn', 'match is already FINISHED, nothing will be written');
          return;
        }
        exists = true;
      }
      // Computed after the awaits above, so it reflects the newest state.
      const patch = changes();
      if (Object.keys(patch).length) {
        const snapshot = Object.entries(patch).map(([k, v]) => [k, JSON.stringify(v)]);
        lastWrite = Date.now();
        await dbRequest('write', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        });
        // Measure the gap from completion too, so a slow request cannot bunch writes.
        lastWrite = Date.now();
        for (const [k, v] of snapshot) sent[k] = v;
        if ('homeScore' in patch) scoresSent = true;
      }
      failures = 0;
      if (Object.keys(changes()).length) delay = nextDelay();
    } catch (err) {
      delay = Math.min(MAX_BACKOFF, 1000 * 2 ** failures++);
      say('warn', `${err && err.safe ? err.message : 'sync failed'}, retrying in ${delay / 1000}s`);
    } finally {
      busy = false;
      if (delay !== null) schedule(delay);
    }
  }

  // Sends what is pending now, ignoring the write gap and any retry delay.
  async function drain() {
    while (!off && latest) {
      if (running) {
        await running;
        continue;
      }
      if (!Object.keys(changes()).length) return;
      clearTimeout(timer);
      timer = null;
      await push();
      if (failures) return; // the scheduled retry takes over
    }
  }

  return {
    flush() {
      return new Promise((resolve) => {
        const limit = setTimeout(resolve, FLUSH_TIMEOUT);
        drain()
          .catch(() => say('warn', 'sync failed'))
          .finally(() => {
            clearTimeout(limit);
            resolve();
          });
      });
    },
    sync(state) {
      try {
        if (off || !state) return;
        latest = { ...state };
        if (Object.keys(changes()).length) schedule(nextDelay());
      } catch {
        say('warn', 'sync failed');
      }
    },
  };
}

module.exports = { createCloudSync };
