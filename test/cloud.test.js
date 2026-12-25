const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { APP_DIR } = require('./harness');
const { createCloudSync } = require(path.join(APP_DIR, 'cloud.js'));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = () => {
  const lines = [];
  const add = (...a) => lines.push(a.join(' '));
  return { lines, log: add, warn: add, error: add, info: add };
};

// A stand-in for Firebase Auth + Realtime Database.
async function fakeFirebase(t, { match = { homeTeamId: '1' }, rejectOnce = false } = {}) {
  const calls = [];
  let signIns = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const send = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (url.pathname === '/auth') { signIns++; return send(200, { idToken: `token${signIns}` }); }
      calls.push({ method: req.method, path: url.pathname, body: body && JSON.parse(body) });
      if (req.method === 'PATCH' && rejectOnce) { rejectOnce = false; return send(401, { error: 'expired' }); }
      send(200, req.method === 'GET' ? match : {});
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const env = {
    FIREBASE_API_KEY: 'key', FIREBASE_DATABASE_URL: base, FIREBASE_EMAIL: 'a@example.test',
    FIREBASE_PASSWORD: 'hunter2-secret', FIREBASE_MATCH_ID: 'm1', FIREBASE_AUTH_URL: `${base}/auth`,
  };
  return { env, calls, patches: () => calls.filter((c) => c.method === 'PATCH'), signIns: () => signIns };
}

const state = {
  score1: 1, score2: 0, poss1: 60, poss2: 40, shotsTotal1: 3, shotsTotal2: 1, shots1: 2, shots2: 0,
  fouls1: 1, fouls2: 2, corners1: 4, corners2: 0, matchPhase: '1ST', clockRunning: false,
};

test('writes the match with update only, then only what changed', async (t) => {
  const fb = await fakeFirebase(t);
  const cloud = createCloudSync(fb.env, quiet());
  cloud.sync(state);
  await wait(400);
  assert.deepEqual(fb.patches()[0].body, {
    homeScore: 1, awayScore: 0, 'stats/possession': [60, 40], 'stats/shots': [3, 1],
    'stats/shotsOnTarget': [2, 0], 'stats/fouls': [1, 2], 'stats/corners': [4, 0],
  });
  assert.equal(fb.patches()[0].path, '/matches/m1.json');

  cloud.sync({ ...state, score1: 2 });
  cloud.sync({ ...state, score1: 3, clockRunning: true });
  await wait(1800);
  assert.deepEqual(fb.patches().at(-1).body, { homeScore: 3, status: 'LIVE' });
  assert.equal(fb.patches().length, 2, 'rapid changes are combined');
  assert.ok(fb.calls.every((c) => c.method === 'GET' || c.method === 'PATCH'));
});

test('signs in again when the token is rejected', async (t) => {
  const fb = await fakeFirebase(t, { rejectOnce: true });
  createCloudSync(fb.env, quiet()).sync(state);
  await wait(2500);
  assert.equal(fb.signIns(), 2);
  assert.equal(fb.patches().length, 2);
});

test('never creates a match that does not exist, and never logs the password', async (t) => {
  const fb = await fakeFirebase(t, { match: null });
  const log = quiet();
  const cloud = createCloudSync(fb.env, log);
  cloud.sync(state);
  await wait(400);
  cloud.sync({ ...state, score1: 9 });
  await wait(1500);
  assert.equal(fb.patches().length, 0);
  assert.ok(!log.lines.join('\n').includes('hunter2-secret'));
});

test('does nothing when not configured', () => {
  createCloudSync({}, quiet()).sync(state);
});

const blank = {
  ...state, score1: 0, score2: 0, poss1: 50, poss2: 50, shotsTotal1: 0, shotsTotal2: 0, shots1: 0,
  shots2: 0, fouls1: 0, fouls2: 0, corners1: 0, corners2: 0,
};

test('a blank dashboard never zeroes what the website already has', async (t) => {
  const fb = await fakeFirebase(t, { match: { homeScore: 2, awayScore: 1, status: 'LIVE' } });
  const cloud = createCloudSync(fb.env, quiet());
  cloud.sync(blank);
  await wait(500);
  assert.equal(fb.patches().length, 0);
});

test('a finished match is left alone', async (t) => {
  const fb = await fakeFirebase(t, { match: { status: 'FINISHED' } });
  createCloudSync(fb.env, quiet()).sync(state);
  await wait(500);
  assert.equal(fb.patches().length, 0);
});

test('a mis-tapped Full-Time is corrected', async (t) => {
  const fb = await fakeFirebase(t);
  const cloud = createCloudSync(fb.env, quiet());
  cloud.sync({ ...state, matchPhase: 'FT' });
  await wait(400);
  assert.equal(fb.patches()[0].body.status, 'FINISHED');
  cloud.sync({ ...state, matchPhase: '2ND' });
  await wait(1500);
  assert.deepEqual(fb.patches().at(-1).body, { status: 'LIVE' });
});

test('flush sends the last change without waiting', async (t) => {
  const fb = await fakeFirebase(t);
  const cloud = createCloudSync(fb.env, quiet());
  cloud.sync(state);
  await wait(400);
  cloud.sync({ ...state, score2: 4 });
  await cloud.flush();
  assert.equal(fb.patches().at(-1).body.awayScore, 4);
});
