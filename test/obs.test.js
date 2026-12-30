const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');
const { streamControl, streamTarget, chooseCamera, largestMode, configure } = require('../obs');
const { loadPage } = require('./harness');

const sha = (t) => crypto.createHash('sha256').update(t).digest('base64');

async function fakeObs(t, key) {
  const calls = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.on('listening', r));
  t.after(() => wss.close());
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ op: 0, d: { authentication: { salt: 's', challenge: 'c' } } }));
    ws.on('message', (m) => {
      const { op, d } = JSON.parse(m);
      if (op === 1) return d.authentication === sha(sha('pw' + 's') + 'c') ? ws.send(JSON.stringify({ op: 2, d: {} })) : ws.close();
      calls.push(d.requestType);
      const responseData = d.requestType === 'GetStreamStatus' ? { outputActive: false } : { streamServiceSettings: { key } };
      ws.send(JSON.stringify({ op: 7, d: { requestType: d.requestType, requestId: d.requestId, requestStatus: { result: true }, responseData } }));
    });
  });
  return { calls, config: { port: wss.address().port, password: 'pw' } };
}

test('going live starts the stream only when the destination is set up', async (t) => {
  const bare = await fakeObs(t, '');
  assert.match((await streamControl('start', bare.config, streamTarget('youtube', {}))).error, /YOUTUBE_STREAM_KEY/);
  assert.ok(!bare.calls.includes('StartStream'));
  const ready = await fakeObs(t, '');
  assert.deepEqual(await streamControl('start', ready.config, streamTarget('test', {})), { streaming: true });
  assert.deepEqual(ready.calls.slice(-2), ['SetStreamServiceSettings', 'StartStream']);
  assert.equal((await streamControl('status', { port: 1, password: '' })).error, 'OBS is not running');
});

test('each destination takes its address and key from .env', () => {
  const env = { YOUTUBE_STREAM_KEY: 'y', FACEBOOK_STREAM_KEY: 'f', TWITCH_STREAM_KEY: 't', CUSTOM_RTMP_URL: 'rtmp://example.test/app', CUSTOM_RTMP_KEY: 'c' };
  assert.deepEqual(['youtube', 'facebook', 'twitch', 'custom'].map((n) => streamTarget(n, env).key), ['y', 'f', 't', 'c']);
  assert.match(streamTarget('facebook', {}).error, /FACEBOOK_STREAM_KEY/);
  assert.match(streamTarget('custom', { CUSTOM_RTMP_URL: 'http://x' }).error, /CUSTOM_RTMP_URL/);
  assert.match(streamTarget('constructor', env).error, /Pick/);
});

test('the camera choice skips virtual cameras and honours CAMERA', () => {
  const items = [{ itemName: 'OBS Virtual Camera', itemValue: 'v' }, { itemName: 'Webcam C170', itemValue: 'a' }, { itemName: 'Camcorder', itemValue: 'b' }];
  assert.equal(chooseCamera(items).itemValue, 'a');
  assert.equal(chooseCamera(items, 'camc').itemValue, 'b');
  assert.equal(chooseCamera(items, 'missing'), null);
  assert.equal(largestMode(['640x360', '1024x768', '800x480']), '1024x768');
});

test('the Go live button needs two clicks', async () => {
  const p = await loadPage('dashboard.html');
  p.w.OBS_TOKEN = 'tok';
  p.socket.open();
  p.socket.receive({ replay: true, empty: true });
  p.w.toggleLive();
  assert.equal(p.socket.sent.length, 0);
  p.w.toggleLive();
  assert.deepEqual(p.socket.sent, [{ type: 'obs', action: 'start', token: 'tok', target: 'test' }]);
});

test('a camera picked inside OBS is kept on the next launch', async () => {
  const items = [{ itemName: 'Webcam C170', itemValue: 'a' }, { itemName: 'Camcorder', itemValue: 'b' }];
  const run = async (current, env) => {
    const sent = [];
    const obs = {
      request: async (type, data) => {
        sent.push([type, data]);
        if (type === 'GetSceneList') return { scenes: [{ sceneName: 'Match' }] };
        if (type === 'GetInputList') return { inputs: [{ inputName: 'Camera' }, { inputName: 'Overlay' }] };
        if (type === 'GetSceneItemId') return { sceneItemId: data.sourceName === 'Camera' ? 1 : 2 };
        if (type === 'GetInputSettings') return { inputSettings: { video_device_id: current } };
        if (type === 'GetInputPropertiesListPropertyItems') return { propertyItems: data.propertyName === 'video_device_id' ? items : [] };
        if (type === 'GetSceneItemList') return { sceneItems: [{}, {}] };
        return {};
      },
    };
    await configure(obs, env, () => {});
    return {
      device: sent.map(([, d]) => d && d.inputSettings && d.inputSettings.video_device_id).filter(Boolean).pop(),
      resized: sent.some(([type, d]) => type === 'SetSceneItemTransform' && d.sceneItemId === 1),
    };
  };
  assert.deepEqual(await run('b', {}), { device: 'b', resized: false });
  assert.deepEqual(await run('gone', {}), { device: 'a', resized: false });
  assert.deepEqual(await run(undefined, {}), { device: 'a', resized: true });
  assert.equal((await run('b', { CAMERA: 'C170' })).device, 'a');
});
