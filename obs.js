'use strict';
// Sets up portable OBS for a match and runs the broadcast: `npm run match`.
// The server also uses it for the dashboard's "Go live" button.
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const CONFIG_FILE = process.env.BROADCAST_OBS_FILE || path.join(__dirname, 'obs-local.json');
const OBS_DIR = process.env.OBS_DIR || path.join(process.env.LOCALAPPDATA || __dirname, 'prabha-broadcast', 'obs');
const SCENE = 'Match';
const sha = (text) => crypto.createHash('sha256').update(text).digest('base64');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readConfig(file = CONFIG_FILE) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// Minimal obs-websocket 5 client.
function connectObs({ port, password, requestTimeout = 10000 }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const pending = new Map();
    let nextId = 0;
    const closed = new Promise((done) => ws.on('close', () => done()));
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('OBS did not answer')); }, 4000);
    const failAll = () => { for (const p of pending.values()) p.reject(new Error('OBS closed the connection')); pending.clear(); };
    ws.on('error', (err) => { clearTimeout(timer); reject(err); failAll(); });
    ws.on('close', () => { clearTimeout(timer); reject(new Error('OBS refused the connection')); failAll(); });
    ws.on('message', (data) => {
      const { op, d } = JSON.parse(data);
      if (op === 0) {
        const auth = d.authentication && sha(sha(password + d.authentication.salt) + d.authentication.challenge);
        ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, authentication: auth, eventSubscriptions: 0 } }));
      } else if (op === 2) {
        clearTimeout(timer);
        resolve({
          request(requestType, requestData = {}) {
            return new Promise((ok, no) => {
              if (ws.readyState !== WebSocket.OPEN) return no(new Error('OBS closed the connection'));
              const requestId = String(++nextId);
              const expiry = setTimeout(() => {
                pending.delete(requestId);
                no(new Error(`${requestType}: OBS did not answer`));
              }, requestTimeout);
              pending.set(requestId, {
                resolve: (value) => { clearTimeout(expiry); ok(value); },
                reject: (err) => { clearTimeout(expiry); no(err); },
              });
              ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
            });
          },
          close: () => ws.close(),
          closed, // settles when the socket closes
        });
      } else if (op === 7) {
        const p = pending.get(d.requestId);
        pending.delete(d.requestId);
        if (!p) return;
        if (d.requestStatus.result) p.resolve(d.responseData || {});
        else p.reject(new Error(`${d.requestType}: ${d.requestStatus.comment || d.requestStatus.code}`));
      }
    });
  });
}

// Where "Go live" can send the stream. Keys and addresses come from .env.
const TARGETS = {
  youtube: { server: 'rtmps://a.rtmps.youtube.com:443/live2', key: 'YOUTUBE_STREAM_KEY' },
  facebook: { server: 'rtmps://live-api-s.facebook.com:443/rtmp/', key: 'FACEBOOK_STREAM_KEY' },
  twitch: { server: 'rtmp://live.twitch.tv/app', key: 'TWITCH_STREAM_KEY' },
  custom: {},
  test: {}, // the receiver on this laptop, for watching on the same network
};

// The stream settings for a destination, or what is missing from .env.
function streamTarget(name, env) {
  if (!Object.hasOwn(TARGETS, name)) return { error: 'Pick where to stream to.' };
  if (name === 'test') return { server: 'rtmp://127.0.0.1:1935', key: 'program' };
  if (name === 'custom') {
    const server = env.CUSTOM_RTMP_URL;
    if (!/^(rtmps?|srt):\/\//i.test(server || '')) return { error: 'Add CUSTOM_RTMP_URL (rtmp://…) to .env.' };
    return { server, key: env.CUSTOM_RTMP_KEY || '' };
  }
  const { server, key } = TARGETS[name];
  if (!env[key]) return { error: `Add ${key} to .env.` };
  return { server, key: env[key] };
}

// One destination is streamed to directly. For several (or the test stream), OBS
// sends one copy to the receiver on this laptop, which forwards it to each.
function streamPlan(names, env) {
  const chosen = [...new Set(Array.isArray(names) ? names : [])];
  if (!chosen.length) return { error: 'Pick where to stream to.' };
  const targets = chosen.map((name) => streamTarget(name, env));
  const missing = targets.find((t) => t.error);
  if (missing) return { error: missing.error };
  if (chosen.length === 1 && chosen[0] !== 'test') return targets[0];
  // MediaMTX takes an RTMP stream key after a "#".
  const forward = targets.filter((t, i) => chosen[i] !== 'test')
    .map(({ server, key }) => (key ? `${server.replace(/\/+$/, '')}#${key}` : server));
  return { ...streamTarget('test', env), relay: true, forward };
}

// status | start | stop, for the dashboard. Returns { streaming, error? }.
async function streamControl(action, config, target) {
  let obs;
  try {
    obs = await connectObs(config);
    let { outputActive: streaming } = await obs.request('GetStreamStatus');
    if (action === 'start' && !streaming && target) {
      if (target.error) return { streaming, error: target.error };
      await obs.request('SetStreamServiceSettings', {
        streamServiceType: 'rtmp_custom',
        streamServiceSettings: { server: target.server, key: target.key },
      });
      await obs.request('StartStream');
      streaming = true;
    } else if (action === 'stop' && streaming) {
      await obs.request('StopStream');
      streaming = false;
    }
    return { streaming };
  } catch (err) {
    return { streaming: false, error: obs ? err.message : 'OBS is not running' };
  } finally {
    if (obs) obs.close();
  }
}

// Portable-mode settings so OBS opens with no first-run questions and accepts this script.
function writeObsSettings(config) {
  const base = path.join(OBS_DIR, 'config', 'obs-studio');
  const socketDir = path.join(base, 'plugin_config', 'obs-websocket');
  fs.mkdirSync(socketDir, { recursive: true });
  for (const [name, text] of [
    ['global.ini', '[General]\nEnableAutoUpdates=false\nFirstRun=true\n'],
    ['user.ini', '[General]\nFirstRun=true\nConfirmOnExit=false\n'],
  ]) {
    const file = path.join(base, name);
    if (!fs.existsSync(file)) fs.writeFileSync(file, text);
  }
  fs.writeFileSync(path.join(socketDir, 'config.json'), JSON.stringify({
    alerts_enabled: false, auth_required: true, first_load: false, server_enabled: true,
    server_password: config.password, server_port: config.port,
  }));
}

function ensureConfig() {
  let config = readConfig();
  const random = () => crypto.randomBytes(18).toString('base64url');
  if (!config) config = { port: 4455, password: random(), token: random() };
  if (!config.dronePath) {
    config.dronePath = `drone-${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config), { mode: 0o600 });
  }
  // The dashboard is a local file, so it can read this; a web page cannot.
  fs.writeFileSync(path.join(__dirname, 'local-token.js'), `window.OBS_TOKEN = ${JSON.stringify(config.token)};\n`);
  return config;
}

// OBS accepts connections a little before it can do anything with them.
async function whenReady(obs, pause = 1000) {
  for (let tries = 1; ; tries += 1) {
    try {
      await obs.request('GetSceneList');
      return obs;
    } catch (err) {
      if (tries >= 60 || !/not ready/i.test(err.message)) throw err;
      await wait(pause);
    }
  }
}

async function openObs(config) {
  try {
    return await whenReady(await connectObs(config));
  } catch {
    // not running yet
  }
  const bin = path.join(OBS_DIR, 'bin', '64bit');
  const exe = path.join(bin, 'obs64.exe');
  if (!fs.existsSync(exe)) throw new Error(`OBS not found at ${exe}. See the README, or set OBS_DIR.`);
  writeObsSettings(config);
  spawn(exe, ['--portable', '--disable-shutdown-check'], { cwd: bin, detached: true, stdio: 'ignore' }).unref();
  for (let i = 0; i < 60; i += 1) {
    await wait(1000);
    try {
      return await whenReady(await connectObs(config));
    } catch {
      // still starting
    }
  }
  throw new Error('OBS started but did not accept the connection within a minute');
}

async function ensureInput(obs, name, kind, settings) {
  const { inputs } = await obs.request('GetInputList');
  if (inputs.some((i) => i.inputName === name)) {
    await obs.request('SetInputSettings', { inputName: name, inputSettings: settings });
  } else {
    await obs.request('CreateInput', { sceneName: SCENE, inputName: name, inputKind: kind, inputSettings: settings });
  }
  const { sceneItemId } = await obs.request('GetSceneItemId', { sceneName: SCENE, sourceName: name });
  return sceneItemId;
}

const fill = (obs, sceneItemId) => obs.request('SetSceneItemTransform', {
  sceneName: SCENE,
  sceneItemId,
  sceneItemTransform: { positionX: 0, positionY: 0, boundsType: 'OBS_BOUNDS_SCALE_OUTER', boundsAlignment: 0, boundsWidth: 1920, boundsHeight: 1080 },
});

// Picks the camera named by CAMERA in .env, else the first one that is not virtual.
function chooseCamera(items, wanted) {
  const real = items.filter((i) => i.itemValue && !/virtual/i.test(i.itemName));
  if (wanted) return real.find((i) => i.itemName.toLowerCase().includes(wanted.toLowerCase())) || null;
  return real[0] || null;
}

// Webcams differ, so ask for the biggest picture this one offers.
function largestMode(names) {
  const area = (n) => n.split('x').reduce((a, b) => a * Number(b), 1) || 0;
  return [...names].sort((a, b) => area(b) - area(a))[0] || '';
}

async function configure(obs, env, log) {
  // OBS refuses video changes while it is recording or streaming, so only make real ones.
  const video = { fpsNumerator: 30, fpsDenominator: 1, baseWidth: 1920, baseHeight: 1080, outputWidth: 1280, outputHeight: 720 };
  const now = await obs.request('GetVideoSettings');
  if (Object.entries(video).some(([key, value]) => now[key] !== value)) {
    if ((await obs.request('GetReplayBufferStatus').catch(() => ({}))).outputActive) await obs.request('StopReplayBuffer');
    await obs.request('SetVideoSettings', video);
  }
  // A keyframe every 2 seconds: YouTube asks for it, and a replay can only start on one.
  for (const [parameterName, parameterValue] of [['StreamEncoder', 'x264'], ['VBitrate', '4000'], ['RecFormat2', 'hybrid_mp4'], ['UseAdvanced', 'true'], ['x264Settings', 'keyint=60 min-keyint=60']]) {
    await obs.request('SetProfileParameter', { parameterCategory: 'SimpleOutput', parameterName, parameterValue });
  }

  const { scenes } = await obs.request('GetSceneList');
  if (!scenes.some((s) => s.sceneName === SCENE)) await obs.request('CreateScene', { sceneName: SCENE });
  await obs.request('SetCurrentProgramScene', { sceneName: SCENE });

  const cameraItem = await ensureInput(obs, 'Camera', 'dshow_input', {});
  const { propertyItems } = await obs.request('GetInputPropertiesListPropertyItems', { inputName: 'Camera', propertyName: 'video_device_id' });
  // A camera picked inside OBS stays picked; CAMERA in .env overrides it.
  const { inputSettings } = await obs.request('GetInputSettings', { inputName: 'Camera' });
  const current = inputSettings.video_device_id;
  const kept = !env.CAMERA && propertyItems.find((i) => i.itemValue === current && i.itemEnabled !== false);
  const camera = kept || chooseCamera(propertyItems, env.CAMERA);
  if (camera) {
    await obs.request('SetInputSettings', { inputName: 'Camera', inputSettings: { video_device_id: camera.itemValue } });
    const modes = await obs.request('GetInputPropertiesListPropertyItems', { inputName: 'Camera', propertyName: 'resolution' });
    const resolution = largestMode(modes.propertyItems.map((i) => i.itemName));
    if (resolution) await obs.request('SetInputSettings', { inputName: 'Camera', inputSettings: { res_type: 1, resolution } });
    // Only a new camera source is sized, so a crop or zoom made in OBS survives.
    if (!current) await fill(obs, cameraItem);
    log(`Camera: ${camera.itemName}`);
  } else {
    log(`No camera found. Cameras seen: ${propertyItems.map((i) => i.itemName).join(', ') || 'none'}`);
  }

  const overlayItem = await ensureInput(obs, 'Overlay', 'browser_source', {
    is_local_file: true, local_file: path.join(__dirname, 'overlay.html').replace(/\\/g, '/'),
    width: 1920, height: 1080, reroute_audio: true, shutdown: false, restart_when_active: false,
  });
  await fill(obs, overlayItem);
  const { sceneItems } = await obs.request('GetSceneItemList', { sceneName: SCENE });
  await obs.request('SetSceneItemIndex', { sceneName: SCENE, sceneItemId: overlayItem, sceneItemIndex: sceneItems.length - 1 });

  // Computer sounds (notifications and so on) must not reach the stream.
  const { desktop1 } = await obs.request('GetSpecialInputs');
  if (desktop1) await obs.request('SetInputMute', { inputName: desktop1, inputMuted: true });

}

const portBusy = (port) => new Promise((resolve) => {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('connect', () => { socket.destroy(); resolve(true); });
  socket.on('error', () => resolve(false));
});

async function main(args) {
  const envFile = process.env.BROADCAST_ENV_FILE || path.join(__dirname, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  // Required here: scenes.js itself builds on this file.
  const { setupScenes, startReplayBuffer, droneUrls } = require('./scenes');
  const { startReceiver, droneReady } = require('./drone');
  const config = ensureConfig();
  const obs = await openObs(config);
  try {
    await configure(obs, process.env, console.log);
    await setupScenes(obs, { dronePath: config.dronePath, badge: path.join(__dirname, 'replay-badge.html'), mic: process.env.MIC });
    await startReplayBuffer(obs).catch(() => console.log('Replay is not recording. Close OBS and run this again.'));
    fs.mkdirSync(path.join(__dirname, 'videos'), { recursive: true });
  } finally {
    obs.close();
  }
  console.log('OBS is ready.');
  if (args.includes('--setup-only')) return;

  if (await portBusy(1935)) console.log('The drone receiver is already running.');
  else if (!startReceiver(config.dronePath)) console.log('Drone over Wi-Fi is off: MediaMTX is not installed (see the README).');
  for (const url of droneUrls(config.dronePath)) console.log(`Drone app live stream address: ${url}`);

  if (await portBusy(Number(process.env.BROADCAST_PORT || 8080))) {
    console.log('The server is already running.');
  } else {
    spawn(process.execPath, [path.join(__dirname, 'server.js'), ...args.filter((a) => a === '--fresh')], { stdio: 'inherit' });
    await wait(800);
  }
  const dashboard = path.join(__dirname, 'dashboard.html');
  if (process.platform === 'win32') spawn('explorer.exe', [dashboard], { detached: true, stdio: 'ignore' }).unref();
  else console.log(`Open ${dashboard}`);
}

module.exports = { connectObs, whenReady, streamControl, streamTarget, streamPlan, configure, chooseCamera, largestMode, readConfig, CONFIG_FILE };

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
