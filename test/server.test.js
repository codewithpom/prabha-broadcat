const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');
const { APP_DIR } = require('./harness');

const fs = require('node:fs');
const os = require('node:os');

const EMPTY = '{"replay":true,"empty":true}';
const PORT = 18000 + Math.floor(Math.random() * 1000);

const isolated = () => ({ BROADCAST_PHONE_PORT: String(PORT + 2000), BROADCAST_KEYS_FILE: path.join(os.tmpdir(), `broadcast-keys-${PORT}.json`), BROADCAST_ENV_FILE: path.join(os.tmpdir(), 'no-such.env'), FIREBASE_MATCH_ID: '' });
const tempState = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'broadcast-')), 'state.json');

async function start(t, file = tempState(), args = []) {
  const proc = spawn(process.execPath, [path.join(APP_DIR, 'server.js'), ...args], { env: { ...process.env, ...isolated(), PORT: String(PORT), BROADCAST_PORT: String(PORT), BROADCAST_STATE_FILE: file } });
  const stop = async () => { if (proc.exitCode !== null || proc.signalCode) return; proc.kill(); await new Promise((r) => proc.once('exit', r)); };
  t.after(stop);
  start.stop = stop;
  // The server may log other lines first, so wait for the address line.
  return new Promise((resolve) => {
    let out = '';
    proc.stdout.on('data', (d) => {
      out += d;
      const found = out.match(/running on ws:\/\/[^:]+:(\d+)/);
      if (found) resolve(Number(found[1])); // the original server ignores PORT
    });
  });
}

function client(t, port, host = '127.0.0.1') {
  const ws = new WebSocket(`ws://${host}:${port}`);
  t.after(() => ws.terminate());
  ws.inbox = [];
  ws.on('message', (d) => ws.inbox.push(String(d)));
  return new Promise((resolve, reject) => { ws.once('open', () => resolve(ws)); ws.once('error', reject); });
}
const pause = () => new Promise((r) => setTimeout(r, 150));

test('relays live messages unchanged and replays the stored state with a flag', async (t) => {
  const port = await start(t);
  const sender = await client(t, port);
  const viewer = await client(t, port);
  await pause();
  assert.deepEqual(viewer.inbox, [EMPTY], 'nothing stored yet');

  sender.send('{"score1":1}');
  await pause();
  assert.deepEqual(viewer.inbox, [EMPTY, '{"score1":1}']);
  assert.deepEqual(sender.inbox, [EMPTY]);

  const late = await client(t, port);
  await pause();
  assert.deepEqual(JSON.parse(late.inbox[0]), { score1: 1, replay: true });
});

test('ignores a message that is not a JSON object', async (t) => {
  const port = await start(t);
  const sender = await client(t, port);
  const viewer = await client(t, port);
  sender.send('{"score1":2}');
  for (const bad of ['not json', 'null', '[1]']) sender.send(bad);
  await pause();
  assert.deepEqual(viewer.inbox, [EMPTY, '{"score1":2}']);
  const late = await client(t, port);
  await pause();
  assert.deepEqual(JSON.parse(late.inbox[0]), { score1: 2, replay: true });
});

test('exits with an error for a bad port or a port in use', async (t) => {
  const run = (value) => new Promise((resolve) => {
    const proc = spawn(process.execPath, [path.join(APP_DIR, 'server.js')], { env: { ...process.env, ...isolated(), BROADCAST_PORT: value, BROADCAST_STATE_FILE: tempState() } });
    const timer = setTimeout(() => proc.kill(), 5000);
    proc.once('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
  const port = await start(t);
  assert.equal(await run(String(port)), 1);
  assert.equal(await run('abc'), 1);
  assert.equal(await run('99999'), 1);
});

test('is not reachable on a non-loopback-IPv4 address', async (t) => {
  const port = await start(t);
  await assert.rejects(client(t, port, '[::1]'));
});

test('the match survives a restart, unless it is old or --fresh is given', async (t) => {
  const file = tempState();
  const greeting = async (args) => {
    const port = await start(t, file, args);
    const c = await client(t, port);
    await pause();
    return { c, first: JSON.parse(c.inbox[0]) };
  };

  let run = await greeting();
  run.c.send('{"score1":7}');
  await new Promise((r) => setTimeout(r, 900));
  await start.stop();

  run = await greeting();
  assert.deepEqual(run.first, { score1: 7, replay: true });
  await start.stop();

  const old = new Date(Date.now() - 7 * 3600_000);
  fs.utimesSync(file, old, old);
  run = await greeting();
  assert.equal(run.first.empty, true);
  assert.equal(run.first.fresh, true, 'expired');
  await start.stop();

  fs.writeFileSync(file, '{"score1":7}');
  run = await greeting(['--fresh']);
  assert.equal(run.first.empty, true);
  assert.equal(run.first.fresh, true);
  assert.ok(!fs.existsSync(file));
});
