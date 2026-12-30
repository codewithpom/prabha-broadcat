const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createDirector, listVideos, droneUrls, startReplayBuffer } = require('../scenes');
const { configure } = require('../obs');
const { droneReady, receiverConfig } = require('../drone');
const { loadPage } = require('./harness');

const videos = fs.mkdtempSync(path.join(os.tmpdir(), 'videos-'));
fs.writeFileSync(path.join(videos, 'intro.mp4'), '');
fs.writeFileSync(path.join(videos, 'notes.txt'), '');
test.after(() => fs.rmSync(videos, { recursive: true, force: true }));

test('only video files are offered', () => {
  assert.deepEqual(listVideos(videos), ['intro.mp4']);
  assert.deepEqual(listVideos(path.join(videos, 'missing')), []);
});

test('drone addresses list Wi-Fi first and skip virtual adapters', () => {
  const ip = (address, internal = false) => [{ family: 'IPv4', address, internal }];
  const urls = droneUrls('drone-x', { Ethernet: ip('10.0.0.2'), 'vEthernet (WSL)': ip('172.1.1.1'), 'Wi-Fi': ip('192.168.1.5'), lo: ip('127.0.0.1', true) });
  assert.deepEqual(urls, ['rtmp://192.168.1.5:1935/drone-x', 'rtmp://10.0.0.2:1935/drone-x']);
});

test('the receiver accepts only the secret path and keeps its control port local', () => {
  const config = receiverConfig('drone-abc');
  // Anyone on the network: send the drone, watch the test stream, nothing else.
  assert.match(config, /- user: any\n {4}permissions:\n {6}- action: publish\n {8}path: drone-abc\n {6}- action: read\n {8}path: program\napi:/);
  assert.match(config, /apiAddress: 127\.0\.0\.1:9997/);
});

test('the drone signal is true only while something is publishing', async (t) => {
  const server = http.createServer((req, res) => {
    res.statusCode = req.url.endsWith('/live') || req.url.endsWith('/idle') ? 200 : 404;
    res.end(JSON.stringify({ ready: req.url.endsWith('/live') }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const api = `http://127.0.0.1:${server.address().port}`;
  assert.equal(await droneReady('live', api), true);
  assert.equal(await droneReady('idle', api), false);
  assert.equal(await droneReady('nothing', api), false);
  assert.equal(await droneReady('', api), false);
});

test('a missing replay recorder is created by reloading the profile', async () => {
  const calls = [];
  let loaded = false;
  await startReplayBuffer({
    request: async (type) => {
      calls.push(type);
      if (type === 'GetReplayBufferStatus' && !loaded) throw new Error('not available');
      if (type === 'RemoveProfile') return {};
      if (type === 'CreateProfile') loaded = true;
      return { currentProfileName: 'Untitled', outputActive: false };
    },
  }, 0);
  assert.deepEqual(calls.slice(-5), ['CreateProfile', 'SetCurrentProfile', 'RemoveProfile', 'GetReplayBufferStatus', 'StartReplayBuffer']);
});

test('relaunching while OBS is recording does not touch unchanged video settings', async () => {
  const calls = [];
  await configure({
    request: async (type, data) => {
      calls.push(type);
      if (type === 'GetVideoSettings') return { fpsNumerator: 30, fpsDenominator: 1, baseWidth: 1920, baseHeight: 1080, outputWidth: 1280, outputHeight: 720 };
      if (type === 'GetSceneList') return { scenes: [] };
      if (type === 'GetInputList') return { inputs: [] };
      if (type === 'GetInputSettings') return { inputSettings: {} };
      if (type === 'GetInputPropertiesListPropertyItems') return { propertyItems: [] };
      if (type === 'GetSceneItemList') return { sceneItems: [{}] };
      return {};
    },
  }, {}, () => {});
  assert.ok(!calls.includes('SetVideoSettings'));
});

// Just enough of OBS to run a button press.
function director({ drone = false, buffer = true } = {}) {
  const obs = require('../obs');
  const scene = { now: 'Match' };
  const calls = [];
  const { WebSocketServer } = require('ws');
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ op: 0, d: {} }));
    ws.on('message', (m) => {
      const { op, d } = JSON.parse(m);
      if (op === 1) return ws.send(JSON.stringify({ op: 2, d: {} }));
      calls.push(d.requestType);
      if (d.requestType === 'SetCurrentProgramScene') scene.now = d.requestData.sceneName;
      const responseData = {
        GetCurrentProgramScene: { currentProgramSceneName: scene.now },
        GetReplayBufferStatus: { outputActive: buffer },
        GetInputPropertiesListPropertyItems: { propertyItems: [{ itemName: 'Webcam', itemValue: 'cam' }, { itemName: 'Capture card', itemValue: 'card' }] },
        GetInputSettings: { inputSettings: { video_device_id: 'cam' } },
        GetSceneItemId: { sceneItemId: 1 },
      }[d.requestType];
      ws.send(JSON.stringify({ op: 7, d: { requestType: d.requestType, requestId: d.requestId, requestStatus: { result: true }, responseData } }));
    });
  });
  const ready = new Promise((r) => wss.on('listening', r));
  let made;
  const run = async (...args) => {
    await ready;
    made ||= createDirector({ readConfig: () => ({ port: wss.address().port, password: '' }), videosDir: videos, droneReady: async () => drone, poll: 1 });
    return made.run(...args);
  };
  return { run, calls, scene, close: () => { wss.clients.forEach((c) => c.terminate()); wss.close(); }, obs };
}

test('the drone is not put on air without a signal', async (t) => {
  const d = director();
  t.after(d.close);
  const report = await d.run('drone', { feed: 'wireless' });
  assert.match(report.error, /No drone signal/);
  assert.equal(report.scene, 'Match');
  assert.deepEqual(report.cables, [{ name: 'Capture card', value: 'card' }]);
});

test('a drone feed with a signal, or on a cable, goes on air', async (t) => {
  const wireless = director({ drone: true });
  const cable = director();
  t.after(() => { wireless.close(); cable.close(); });
  assert.equal((await wireless.run('drone', { feed: 'wireless' })).scene, 'Drone');
  assert.equal((await cable.run('drone', { feed: 'card' })).scene, 'Drone');
});

test('a stopped replay recorder is restarted and reported, not played', async (t) => {
  const d = director({ buffer: false });
  t.after(d.close);
  const report = await d.run('replay', { seconds: 8, speed: 50 });
  assert.match(report.error, /try in a few seconds/);
  assert.ok(d.calls.includes('StartReplayBuffer'));
  assert.equal(report.scene, 'Match');
});

test('only a file from the videos folder can be played', async (t) => {
  const d = director();
  t.after(d.close);
  for (const file of ['../secret.mp4', 'notes.txt', '', undefined]) {
    assert.match((await d.run('video', { file })).error, /videos folder/);
  }
  assert.equal(d.scene.now, 'Match');
});

test('the on-air buttons send the token and the chosen options', async () => {
  const p = await loadPage('dashboard.html');
  p.w.OBS_TOKEN = 'tok';
  p.socket.open();
  p.socket.receive({ replay: true, empty: true });
  p.w.onAir('replay');
  assert.deepEqual(p.socket.sent, [{ type: 'onair', action: 'replay', token: 'tok', seconds: 8, speed: 100, sound: false, file: '', feed: 'wireless' }]);
});

test('the dashboard marks what is on air and keeps a refusal visible', async () => {
  const p = await loadPage('dashboard.html');
  p.socket.open();
  const status = { type: 'onair', scene: 'Drone', videos: ['a.mp4'], cables: [], droneUrls: ['rtmp://x'], droneSignal: true };
  p.socket.receive(status);
  assert.ok(p.el('air-drone').classList.contains('on'));
  assert.ok(!p.el('air-match').classList.contains('on'));
  assert.equal(p.el('video-file').value, 'a.mp4');
  p.socket.receive({ ...status, error: 'No drone signal yet.' });
  p.socket.receive(status);
  assert.equal(p.text('air-note'), 'No drone signal yet.');
});

test('the header repeats the score', async () => {
  const p = await loadPage('dashboard.html');
  p.socket.open();
  p.socket.receive({ replay: true, empty: true });
  p.w.changeScore('score1', 1);
  await new Promise((r) => setImmediate(r));
  assert.equal(p.text('sum-score'), 'SJC 1 – 0 DPS');
});
