// Phone-facing HTTP server: the only thing that is tunneled to the internet.
// It serves the two phone pages and their small JSON API, nothing else.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PAGE_FILE = path.join(__dirname, 'phone.html');
const MAX_BODY_BYTES = 1024;
const MAX_REMEMBERED_OPS = 500;
const STATS = ['shot', 'onTarget', 'foul', 'corner'];
const ROLE_FOR_TYPE = { stat: 'stats', possession: 'possession' };

// Environment keys win; otherwise keys are random and kept in `file` until --fresh.
function loadKeys(file, fresh) {
  let saved = {};
  if (!fresh) {
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
    } catch (err) {
      if (err.code !== 'ENOENT') console.error('Could not read keys file, making new keys:', err.message);
    }
  }
  const pick = (env, stored) =>
    env || (typeof stored === 'string' && stored) || crypto.randomBytes(12).toString('hex');
  const keys = {
    possession: pick(process.env.BROADCAST_KEY_POSSESSION, saved.possession),
    stats: pick(process.env.BROADCAST_KEY_STATS, saved.stats),
  };
  if (keys.possession === keys.stats) {
    console.error('The possession and stats keys must be different.');
    process.exit(1);
  }
  try {
    fs.writeFileSync(file, JSON.stringify(keys), { mode: 0o600 });
  } catch (err) {
    console.error('Could not save keys file:', err.message);
  }
  return keys;
}

const digest = (text) => crypto.createHash('sha256').update(text).digest();

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, {
    'Content-Type': `${type}; charset=utf-8`,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

const fail = (res, status, error) => send(res, status, { error });

// Calls done(text), or done(null) once the body is over the limit.
function readBody(req, done) {
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    if (size > MAX_BODY_BYTES) return; // keep draining, store nothing
    size += chunk.length;
    if (size > MAX_BODY_BYTES) done(null);
    else chunks.push(chunk);
  });
  req.on('end', () => {
    if (size <= MAX_BODY_BYTES) done(Buffer.concat(chunks).toString('utf8'));
  });
  req.on('error', () => {});
}

function createPhoneServer({ keys, getState, getHolder, onPollPossession, onStat, onPossession }) {
  const page = fs.readFileSync(PAGE_FILE, 'utf8');

  const roleOf = (key) => {
    if (!key) return null;
    const given = digest(key);
    return Object.keys(keys).find((role) => crypto.timingSafeEqual(given, digest(keys[role]))) || null;
  };

  const reply = (res) => {
    const state = getState();
    if (state === null) return fail(res, 409, 'use the dashboard first');
    send(res, 200, { ...state, holder: getHolder() });
  };

  const seenIds = new Set();
  const lastPossessionAt = new Map(); // per phone: their clocks differ

  // True for a repeated id, or a possession tap overtaken by a newer one.
  function isStale(op) {
    if (typeof op.id === 'string' && seenIds.has(op.id)) return true;
    return op.type === 'possession' && Number.isFinite(op.at) && op.at < lastPossessionAt.get(String(op.client));
  }

  function remember(op) {
    if (typeof op.id === 'string') {
      seenIds.add(op.id);
      if (seenIds.size > MAX_REMEMBERED_OPS) seenIds.delete(seenIds.values().next().value);
    }
    if (op.type === 'possession' && Number.isFinite(op.at)) lastPossessionAt.set(String(op.client), op.at);
  }

  function handleOp(res, role, text) {
    let op;
    try {
      op = JSON.parse(text);
    } catch (err) {
      return fail(res, 400, 'invalid JSON');
    }
    if (!op || !Object.hasOwn(ROLE_FOR_TYPE, op.type)) return fail(res, 400, 'unknown operation');
    if (ROLE_FOR_TYPE[op.type] !== role) return fail(res, 401, 'wrong key');
    const valid = op.type === 'stat'
      ? STATS.includes(op.stat) && [1, 2].includes(op.team) && [1, -1].includes(op.delta)
      : [0, 1, 2].includes(op.holder);
    if (!valid) return fail(res, 400, 'invalid operation');
    if (getState() === null) return fail(res, 409, 'use the dashboard first');
    if (isStale(op)) {
      if (op.type === 'possession') onPollPossession();
    } else {
      if (op.type === 'stat') onStat(op);
      else onPossession(op.holder);
      remember(op);
    }
    reply(res);
  }

  function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const role = roleOf(url.searchParams.get('key'));
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /possession' || route === 'GET /stats') {
      if (role !== url.pathname.slice(1)) return fail(res, 401, 'wrong key');
      return send(res, 200, page, 'text/html');
    }
    if (route === 'GET /api/state') {
      if (!role) return fail(res, 401, 'wrong key');
      if (role === 'possession') onPollPossession();
      return reply(res);
    }
    if (route === 'POST /api/op') {
      if (!role) return fail(res, 401, 'wrong key');
      return readBody(req, (text) => {
        try {
          if (text === null) fail(res, 413, 'body too large');
          else handleOp(res, role, text);
        } catch (err) {
          crashed(res, err);
        }
      });
    }
    fail(res, 404, 'not found');
  }

  function crashed(res, err) {
    console.error('Phone request failed:', err.message);
    if (!res.headersSent) fail(res, 500, 'server error');
    else res.end();
  }

  return http.createServer((req, res) => {
    try {
      handle(req, res);
    } catch (err) {
      crashed(res, err);
    }
  });
}

module.exports = { loadKeys, createPhoneServer };
