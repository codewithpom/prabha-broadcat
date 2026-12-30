const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { WebSocketServer } = require('ws');
const { connectObs } = require('../obs');
const { createDirector, setupScenes } = require('../scenes');
const { createRoster } = require('../roster');
const { loadPage } = require('./harness');

const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// A stand-in for obs-websocket. `answer(type, data)` returns the response, or undefined for silence.
async function fakeObs(t, answer = () => ({})) {
  const calls = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.on('listening', r));
  const drop = () => wss.clients.forEach((c) => c.terminate());
  t.after(() => { drop(); wss.close(); });
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ op: 0, d: {} }));
    ws.on('message', (m) => {
      const { op, d } = JSON.parse(m);
      if (op === 1) return ws.send(JSON.stringify({ op: 2, d: {} }));
      calls.push([d.requestType, d.requestData]);
      const responseData = answer(d.requestType, d.requestData);
      if (responseData === undefined) return;
      ws.send(JSON.stringify({ op: 7, d: { requestType: d.requestType, requestId: d.requestId, requestStatus: { result: true }, responseData } }));
    });
  });
  return { calls, drop, config: { port: wss.address().port, password: '' } };
}

const within = (ms, promise) => Promise.race([promise, new Promise((_, no) => setTimeout(() => no(new Error('hung')), ms).unref())]);

test('a request to an OBS that has gone away fails instead of hanging', async (t) => {
  const obs = await fakeObs(t);
  const connection = await connectObs(obs.config);
  obs.drop();
  await new Promise((r) => setTimeout(r, 100));
  await assert.rejects(within(1000, connection.request('GetStats')), (err) => err.message !== 'hung');
});

test('a request OBS never answers times out', async (t) => {
  const obs = await fakeObs(t, () => undefined);
  const connection = await connectObs({ ...obs.config, requestTimeout: 100 });
  await assert.rejects(within(1000, connection.request('GetStats')), (err) => err.message !== 'hung');
  connection.close();
});

const sceneAnswers = (type) => ({
  GetCurrentProgramScene: { currentProgramSceneName: 'Match' },
  GetInputPropertiesListPropertyItems: { propertyItems: [{ itemName: 'Capture card', itemValue: 'card' }] },
  GetInputSettings: { inputSettings: { video_device_id: 'cam' } },
}[type] || {});
const director = (obs, videosDir) => createDirector({ readConfig: () => obs.config, videosDir, droneReady: async () => false, poll: 1 });
const listings = (obs) => obs.calls.filter(([type]) => type === 'GetInputPropertiesListPropertyItems').length;

test('buttons work again after OBS restarts', async (t) => {
  const obs = await fakeObs(t, sceneAnswers);
  const d = director(obs, temp(t));
  assert.equal((await d.run()).scene, 'Match');
  obs.drop();
  await new Promise((r) => setTimeout(r, 100));
  const after = await within(1000, d.run('match'));
  assert.equal(after.scene, 'Match');
  assert.equal(after.error, undefined);
});

test('capture devices are listed once, and again only when asked', async (t) => {
  const obs = await fakeObs(t, sceneAnswers);
  const d = director(obs, temp(t));
  for (let i = 0; i < 4; i += 1) assert.equal((await d.run()).cables.length, 1);
  assert.equal(listings(obs), 1);
  await d.run('devices');
  assert.equal(listings(obs), 2);
});

test('every replay is kept, named after the score, and can be shown again', async (t) => {
  const dir = temp(t);
  let saved = 0;
  let cursor = 0;
  let last;
  const obs = await fakeObs(t, (type) => {
    if (type === 'SaveReplayBuffer') {
      saved += 1;
      last = path.join(dir, `Replay ${saved}.mp4`).replace(/\\/g, '/');
      fs.writeFileSync(last, '');
      return {};
    }
    if (type === 'GetLastReplayBufferReplay') return saved ? { savedReplayPath: last } : {};
    if (type === 'GetReplayBufferStatus') return { outputActive: true };
    if (type === 'GetRecordDirectory') return { recordDirectory: dir };
    if (type === 'GetMediaInputStatus') { cursor += 10; return { mediaState: 'OBS_MEDIA_STATE_PLAYING', mediaDuration: 30000, mediaCursor: 25000 + cursor }; }
    return sceneAnswers(type);
  });
  fs.writeFileSync(path.join(dir, 'holiday.mp4'), '');
  const d = createDirector({ readConfig: () => obs.config, videosDir: temp(t), droneReady: async () => false, label: () => 'AAA 1-0 B/B: 23min', poll: 1 });
  for (let i = 0; i < 7; i += 1) assert.equal((await d.run('replay', { seconds: 8, speed: 100 })).error, undefined);
  const { folder, files } = await d.replays();
  assert.equal(folder, dir);
  assert.equal(files.length, 7);
  assert.ok(files.every((f) => /^Replay \d AAA 1-0 BB 23min\.mp4$/.test(f.name) && f.url.startsWith('file:')));

  assert.equal((await d.run('clip', { file: files[3].name, speed: 50 })).error, undefined);
  const shown = obs.calls.filter(([type, data]) => type === 'SetInputSettings' && data.inputSettings.local_file).pop()[1].inputSettings;
  assert.ok(shown.local_file.endsWith(files[3].name));
  assert.equal(shown.speed_percent, 50);
  assert.match((await d.run('clip', { file: '../holiday.mp4' })).error, /no longer there/);
  await d.run('match');
});

test('the replays screen lists files and asks to show the chosen one', async () => {
  const p = await loadPage('replays.html');
  p.w.OBS_TOKEN = 'tok';
  p.socket.open();
  p.socket.receive({ type: 'replays', folder: 'X', files: [{ name: 'Replay new.mp4', url: 'file:///n.mp4', size: 1048576 }, { name: 'Replay old.mp4', url: 'file:///o.mp4', size: 1048576 }] });
  assert.equal(p.el('list').children.length, 2);
  p.el('list').children[1].querySelector('button').click();
  p.el('play-air').click();
  assert.deepEqual(p.socket.sent.at(-1), { type: 'replays', action: 'play', token: 'tok', file: 'Replay old.mp4', speed: 100, sound: false });
});

test('the idle drone source retries every ten seconds, not two', async () => {
  let delay;
  await setupScenes({
    request: async (type, data) => {
      if (data && data.inputName === 'Drone wireless' && data.inputSettings) delay = data.inputSettings.reconnect_delay_sec;
      if (type === 'GetSceneList') return { scenes: [] };
      if (type === 'GetInputList') return { inputs: [] };
      return { sceneItemId: 1, propertyItems: [] };
    },
  }, { dronePath: 'drone-x', badge: 'badge.html' });
  assert.equal(delay, 10);
});

test('pictures stored inside the database become files', async (t) => {
  const dir = temp(t);
  const data = `data:image/png;base64,${Buffer.from('not really a png').toString('base64')}`;
  const server = http.createServer((req, res) => res.end(JSON.stringify({
    t1: { name: 'One', logo: data, roster: { p1: { name: 'Kim', photo: data }, p2: { name: 'Lee', photo: 'https://example.test/l.jpg' } } },
  })));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const [team] = await createRoster(`http://127.0.0.1:${server.address().port}`, () => {}, dir)();
  for (const src of [team.logo, team.players[0].photo]) {
    assert.match(src, /^sponsors\/web-[\w-]+\.png$/);
    assert.equal(fs.readFileSync(path.join(dir, src.slice('sponsors/'.length)), 'utf8'), 'not really a png');
  }
  assert.notEqual(team.logo, team.players[0].photo);
  assert.equal(team.players[1].photo, 'https://example.test/l.jpg');
});

const running = { team1: 'AAA', team2: 'BBB', score1: 0, score2: 0, matchPhase: '1ST', clockRunning: true, t1Cards: '', t2Cards: '', poss1: 50, poss2: 50 };

test('the on-air clock keeps running when the dashboard sends nothing', async () => {
  const p = await loadPage('overlay.html');
  p.socket.open();
  p.socket.receive({ ...running, matchTimer: '10:00', clockSeconds: 600, clockUpdatedAt: p.clock.now, replay: true });
  p.advance(65);
  assert.equal(p.text('timer'), '11:05');
});

test('the on-air clock stops at the end of each half and when paused', async () => {
  const p = await loadPage('overlay.html');
  p.socket.open();
  const show = (extra) => p.socket.receive({ ...running, matchTimer: '00:00', clockUpdatedAt: p.clock.now, ...extra });
  show({ clockSeconds: 2699 });
  p.advance(10);
  assert.equal(p.text('timer'), '45:00');
  show({ matchPhase: '2ND', clockSeconds: 5399 });
  p.advance(10);
  assert.equal(p.text('timer'), '90:00');
  show({ matchPhase: '1ST', clockRunning: false, clockSeconds: 125 });
  p.advance(30);
  assert.equal(p.text('timer'), '02:05');
  show({ matchPhase: 'HT', clockRunning: false, clockSeconds: 2700 });
  assert.equal(p.text('timer'), '45:00');
});

test('opening the drone list asks for the devices again', async () => {
  const p = await loadPage('dashboard.html');
  p.w.OBS_TOKEN = 'tok';
  p.socket.open();
  p.socket.receive({ replay: true, empty: true });
  p.el('drone-feed').dispatchEvent(new p.w.Event('focus'));
  assert.deepEqual(p.socket.sent, [{ type: 'onair', action: 'devices', token: 'tok' }]);
});

test('the microphone stays off Bluetooth earbuds unless asked for', async () => {
  const devices = [
    { itemName: 'Default', itemValue: 'default' },
    { itemName: 'Headset (Buds Hands-Free AG Audio)', itemValue: 'buds' },
    { itemName: 'Microphone (Webcam)', itemValue: 'cam' },
  ];
  const chosen = async (current, mic) => {
    let picked;
    await setupScenes({
      request: async (type, data) => {
        if (type === 'SetInputSettings' && data.inputName === 'Microphone') picked = data.inputSettings.device_id;
        if (type === 'GetSceneList') return { scenes: [] };
        if (type === 'GetInputList') return { inputs: [] };
        if (type === 'GetInputSettings') return { inputSettings: current ? { device_id: current } : {} };
        return { sceneItemId: 1, propertyItems: devices };
      },
    }, { dronePath: 'drone-x', badge: 'badge.html', mic });
    return picked;
  };
  assert.equal(await chosen(), 'cam');
  assert.equal(await chosen('default'), 'cam');
  assert.equal(await chosen('usb-mic'), undefined);
  assert.equal(await chosen('usb-mic', 'buds'), 'buds');
});

test('the browser stream is built with plenty of buffer', () => {
  const config = require('../drone').receiverConfig('drone-x');
  assert.match(config, /^hlsAlwaysRemux: yes$/m);
  assert.match(config, /^hlsSegmentDuration: 4s$/m);
  assert.match(config, /^hlsSegmentCount: 10$/m);
});
