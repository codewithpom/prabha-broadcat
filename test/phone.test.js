const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');
const { APP_DIR } = require('./harness');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let next = 19000 + Math.floor(Math.random() * 500) * 2;

// The server with its own ports, files and keys, and no real database.
async function start(t, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broadcast-phone-'));
  const port = next++;
  const phonePort = next++;
  const env = {
    ...process.env, BROADCAST_PORT: String(port), BROADCAST_PHONE_PORT: String(phonePort),
    BROADCAST_STATE_FILE: path.join(dir, 'state.json'), BROADCAST_KEYS_FILE: path.join(dir, 'keys.json'),
    BROADCAST_ENV_FILE: path.join(dir, 'none.env'), BROADCAST_KEY_POSSESSION: 'poss-key',
    BROADCAST_KEY_STATS: 'stats-key', FIREBASE_MATCH_ID: '', ...extraEnv,
  };
  const proc = spawn(process.execPath, [path.join(APP_DIR, 'server.js')], { env });
  t.after(async () => { proc.kill(); await new Promise((r) => proc.once('exit', r)); });
  await new Promise((resolve) => {
    let out = '';
    proc.stdout.on('data', (d) => { out += d; if (/stats\?key=/.test(out) && /running on/.test(out)) resolve(); });
  });

  const base = `http://127.0.0.1:${phonePort}`;
  const get = (url) => fetch(base + url);
  const op = async (key, body) => {
    const res = await fetch(`${base}/api/op?key=${key}`, { method: 'POST', body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const stat = (name, team, delta = 1) => op('stats-key', { type: 'stat', stat: name, team, delta });
  const dashboard = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.inbox = [];
    ws.on('message', (d) => ws.inbox.push(JSON.parse(String(d))));
    t.after(() => ws.terminate());
    await new Promise((r) => ws.once('open', r));
    await wait(100);
    return ws;
  };
  return { base, phonePort, get, op, stat, dashboard };
}

const match = {
  team1: 'AAA', team2: 'BBB', score1: 0, score2: 0, matchPhase: '1ST', clockRunning: false,
  shots1: 0, shots2: 0, fouls1: 0, fouls2: 0, corners1: 0, corners2: 0, poss1: 50, poss2: 50, editedAt: 5,
};
async function withMatch(t, over = {}) {
  const app = await start(t);
  const dash = await app.dashboard();
  dash.send(JSON.stringify({ ...match, ...over }));
  await wait(200);
  return { ...app, dash };
}

test('each link opens only its own page and controls', async (t) => {
  const app = await withMatch(t);
  assert.equal((await app.get('/stats?key=stats-key')).status, 200);
  assert.equal((await app.get('/possession?key=poss-key')).status, 200);
  assert.equal((await app.get('/stats?key=poss-key')).status, 401);
  assert.equal((await app.get('/stats')).status, 401);
  assert.equal((await app.get('/api/state?key=wrong')).status, 401);
  assert.equal((await app.get('/dashboard.html?key=stats-key')).status, 404);
  assert.equal((await app.get('/state.json?key=stats-key')).status, 404);
  assert.equal((await app.op('poss-key', { type: 'stat', stat: 'foul', team: 1, delta: 1 })).status, 401);
  assert.equal((await app.op('stats-key', { type: 'possession', holder: 1 })).status, 401);
  assert.equal((await app.op('stats-key', { type: 'stat', stat: 'score1', team: 1, delta: 1 })).status, 400);
  assert.equal((await app.op('stats-key', { type: 'stat', stat: 'foul', team: 1, delta: 50 })).status, 400);
});

test('the phone port is not a way into the dashboard socket', async (t) => {
  const app = await withMatch(t);
  const ws = new WebSocket(`ws://127.0.0.1:${app.phonePort}`);
  await assert.rejects(new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); }));
});

test('before the dashboard is used, taps are refused', async (t) => {
  const app = await start(t);
  assert.equal((await app.stat('foul', 1)).status, 409);
});

test('taps reach the dashboard and overlay live', async (t) => {
  const app = await withMatch(t);
  const screen = await app.dashboard();
  await app.stat('onTarget', 1);
  await app.stat('shot', 1);
  await app.stat('corner', 2);
  await app.stat('foul', 2);
  await app.stat('foul', 2, -1);
  await app.stat('foul', 2, -1); // never below zero
  await wait(200);
  const now = screen.inbox.at(-1);
  assert.deepEqual([now.shots1, now.shotsTotal1, now.corners2, now.fouls2], [1, 2, 1, 0]);
  assert.equal(now.replay, undefined);
  assert.equal(now.editedAt, 5);
});

test('a dashboard that has not seen a tap yet cannot undo it', async (t) => {
  const app = await withMatch(t);
  await app.stat('corner', 1);
  app.dash.send(JSON.stringify({ ...match, score1: 1, editedAt: 9 })); // stale stats, new goal
  await wait(200);
  const screen = await app.dashboard();
  assert.equal(screen.inbox[0].corners1, 1);
  assert.equal(screen.inbox[0].score1, 1);
});

test('possession counts only while the match clock runs', async (t) => {
  const app = await withMatch(t);
  const hold = (holder) => app.op('poss-key', { type: 'possession', holder });
  await hold(1);
  await wait(1200);
  await hold(0);
  let now = (await (await app.get('/api/state?key=poss-key')).json());
  assert.deepEqual([now.poss1, now.poss2], [50, 50], 'clock stopped');

  app.dash.send(JSON.stringify({ ...now, clockRunning: true }));
  await wait(200);
  await hold(1);
  await wait(3000);
  await hold(2);
  await wait(1000);
  await hold(0);
  now = await (await app.get('/api/state?key=poss-key')).json();
  assert.equal(now.poss1 + now.poss2, 100);
  assert.ok(now.poss1 >= 65 && now.poss1 <= 85, `expected about 75, got ${now.poss1}`);
});

test('a quiet phone keeps its choice but is not credited with the silence', async (t) => {
  const app = await withMatch(t, { clockRunning: true });
  await app.op('poss-key', { type: 'possession', holder: 1 });
  await wait(1200);
  await app.op('poss-key', { type: 'possession', holder: 2 });
  await wait(11_000);
  const now = await (await app.get('/api/state?key=stats-key')).json();
  assert.equal(now.holder, 2);
  assert.ok(now.possMs2 >= 3000 && now.possMs2 <= 5500, `credited ${now.possMs2}ms`);
});

test('a repeated tap is counted once', async (t) => {
  const app = await withMatch(t);
  const tap = { type: 'stat', stat: 'foul', team: 1, delta: 1, id: 'tap-1' };
  await app.op('stats-key', tap);
  const again = await app.op('stats-key', tap);
  assert.equal(again.status, 200);
  assert.equal(again.body.fouls1, 1);
});

test('a web page cannot open the dashboard socket', async (t) => {
  const app = await withMatch(t);
  const port = app.dash.url.match(/:(\d+)/)[1];
  const open = (origin) => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, origin ? { origin } : {});
    ws.once('open', () => { ws.terminate(); resolve(true); });
    ws.once('error', () => resolve(false));
  });
  assert.equal(await open('https://evil.example'), false);
  assert.equal(await open('http://localhost:3000'), false);
  assert.equal(await open('null'), true);
  assert.equal(await open('file://'), true);
});

test('changing the match ID does not carry the old match over', async (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'broadcast-id-')), 'state.json');
  const first = async (id) => {
    const app = await start(t, { BROADCAST_STATE_FILE: file, FIREBASE_MATCH_ID: id });
    return { app, dash: await app.dashboard() };
  };
  const a = await first('m1');
  a.dash.send(JSON.stringify({ ...match, score1: 3 }));
  await wait(900);
  assert.equal((await first('m1')).dash.inbox[0].score1, 3);
  const other = (await first('m2')).dash.inbox[0];
  assert.deepEqual([other.empty, other.fresh], [true, true]);
});

test('a phone tap reaches the database', async (t) => {
  const patches = [];
  const db = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (req.method === 'PATCH') patches.push(JSON.parse(body));
      res.end(JSON.stringify(req.url.startsWith('/auth') ? { idToken: 'x' } : { homeTeamId: '1' }));
    });
  });
  await new Promise((r) => db.listen(0, '127.0.0.1', r));
  t.after(() => { db.closeAllConnections(); db.close(); });
  const url = `http://127.0.0.1:${db.address().port}`;
  const app = await start(t, {
    FIREBASE_API_KEY: 'k', FIREBASE_DATABASE_URL: url, FIREBASE_AUTH_URL: `${url}/auth`,
    FIREBASE_EMAIL: 'a@example.test', FIREBASE_PASSWORD: 'p', FIREBASE_MATCH_ID: 'm1',
  });
  const dash = await app.dashboard();
  dash.send(JSON.stringify(match));
  await wait(1300);
  await app.stat('corner', 1);
  await wait(1500);
  assert.deepEqual(patches.at(-1), { 'stats/corners': [1, 0] });
});
