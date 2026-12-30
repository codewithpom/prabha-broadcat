'use strict';
// What is on air: the match camera, a replay, a recorded video or a drone.
// obs.js builds the scenes; the dashboard switches between them through server.js.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { connectObs, largestMode } = require('./obs');
const { pathToFileURL } = require('url');

const VIDEO_FILE = /\.(mp4|mov|mkv|webm|avi|m4v)$/i;
const WIRELESS = 'wireless';
const REPLAY_BUFFER_SECONDS = 30;
const REPLAY_FILE = /^Replay .*\.(mp4|mkv)$/i;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fit = { positionX: 0, positionY: 0, boundsType: 'OBS_BOUNDS_SCALE_INNER', boundsAlignment: 0, boundsWidth: 1920, boundsHeight: 1080 };

const listVideos = (dir) => {
  try {
    return fs.readdirSync(dir).filter((name) => VIDEO_FILE.test(name)).sort();
  } catch {
    return [];
  }
};

// Every saved replay in OBS's recording folder, newest first.
const listReplays = (dir) => fs.readdirSync(dir).filter((name) => REPLAY_FILE.test(name))
  .map((name) => {
    const { mtimeMs, size } = fs.statSync(path.join(dir, name));
    return { name, time: mtimeMs, size, url: pathToFileURL(path.join(dir, name)).href };
  })
  .sort((a, b) => b.time - a.time);

// Adds the score and minute to a new replay's file name, so it can be found later.
function labelled(file, label) {
  const words = String(label || '').replace(/[^\p{L}\p{N} _-]+/gu, '').trim();
  if (!words) return file;
  const { dir, name, ext } = path.parse(file);
  const renamed = path.join(dir, `${name} ${words}${ext}`).replace(/\\/g, '/');
  try {
    fs.renameSync(file, renamed);
    return renamed;
  } catch {
    return file; // still in use: keep OBS's name
  }
}

// This laptop's addresses on the network, Wi-Fi first.
function lanAddresses(interfaces = os.networkInterfaces()) {
  const wifiFirst = ([name]) => (/wi-?fi|wlan|wireless/i.test(name) ? 0 : 1);
  return Object.entries(interfaces)
    .filter(([name]) => !/vethernet|virtual|vmware|wsl|loopback|tailscale/i.test(name))
    .sort((a, b) => wifiFirst(a) - wifiFirst(b))
    .flatMap(([, addresses]) => addresses)
    .filter((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))
    .map((a) => a.address);
}

const droneUrls = (dronePath, interfaces) => lanAddresses(interfaces).map((ip) => `rtmp://${ip}:1935/${dronePath}`);

// Where to watch the test stream: a browser link, and one for VLC or ffplay.
const watchUrls = (interfaces) => lanAddresses(interfaces).slice(0, 1)
  .flatMap((ip) => [`http://${ip}:8888/program`, `rtsp://${ip}:8554/program`]);

async function itemId(obs, sceneName, sourceName) {
  return (await obs.request('GetSceneItemId', { sceneName, sourceName })).sceneItemId;
}

// Creates the scenes and their sources. Safe to run on every launch.
async function setupScenes(obs, { dronePath, badge, mic }) {
  const names = async (type, list, key) => (await obs.request(type))[list].map((x) => x[key]);
  const scenes = await names('GetSceneList', 'scenes', 'sceneName');
  for (const sceneName of ['Replay', 'Video', 'Drone']) {
    if (!scenes.includes(sceneName)) await obs.request('CreateScene', { sceneName });
  }
  const inputs = await names('GetInputList', 'inputs', 'inputName');
  const ensure = async (sceneName, inputName, inputKind, inputSettings) => {
    if (inputs.includes(inputName)) await obs.request('SetInputSettings', { inputName, inputSettings });
    else {
      await obs.request('CreateInput', { sceneName, inputName, inputKind, inputSettings });
      await obs.request('SetSceneItemTransform', { sceneName, sceneItemId: await itemId(obs, sceneName, inputName), sceneItemTransform: fit });
    }
  };
  const media = { is_local_file: true, restart_on_activate: false, close_when_inactive: false, looping: false };
  await ensure('Replay', 'Replay clip', 'ffmpeg_source', media);
  await ensure('Replay', 'Replay badge', 'browser_source', { is_local_file: true, local_file: badge.replace(/\\/g, '/'), width: 1920, height: 1080 });
  await ensure('Video', 'Video clip', 'ffmpeg_source', media);
  await ensure('Drone', 'Drone wireless', 'ffmpeg_source', {
    is_local_file: false, input: `rtsp://127.0.0.1:8554/${dronePath}`, ffmpeg_options: 'rtsp_transport=tcp',
    reconnect_delay_sec: 10, restart_on_activate: false, close_when_inactive: false, buffering_mb: 1,
  });
  await ensure('Drone', 'Drone cable', 'dshow_input', {});
  await ensureMicrophone(obs, inputs, mic);
  // Videos are also played on the laptop, so the operator hears them.
  await obs.request('SetInputAudioMonitorType', { inputName: 'Video clip', monitorType: 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT' });
  // The same score graphics sit on top of the video and the drone.
  for (const sceneName of ['Video', 'Drone']) {
    try {
      await itemId(obs, sceneName, 'Overlay');
    } catch {
      await obs.request('CreateSceneItem', { sceneName, sourceName: 'Overlay' });
      await obs.request('SetSceneItemTransform', { sceneName, sceneItemId: await itemId(obs, sceneName, 'Overlay'), sceneItemTransform: fit });
    }
  }
  for (const [parameterName, parameterValue] of [['RecRB', 'true'], ['RecRBTime', String(REPLAY_BUFFER_SECONDS)]]) {
    await obs.request('SetProfileParameter', { parameterCategory: 'SimpleOutput', parameterName, parameterValue });
  }
}

// The commentary microphone, heard in every scene. MIC in .env picks one by name;
// otherwise a microphone chosen in OBS is kept, and a new setup uses the Windows default.
async function ensureMicrophone(obs, inputs, wanted) {
  const inputName = 'Microphone';
  if (!inputs.includes(inputName)) {
    await obs.request('CreateInput', { sceneName: 'Match', inputName, inputKind: 'wasapi_input_capture', inputSettings: {} });
  }
  const { inputSettings } = await obs.request('GetInputSettings', { inputName });
  const onDefault = !inputSettings?.device_id || inputSettings.device_id === 'default';
  if (wanted || onDefault) {
    const { propertyItems } = await obs.request('GetInputPropertiesListPropertyItems', { inputName, propertyName: 'device_id' });
    // The Windows default moves to Bluetooth earbuds when they connect, and their
    // hands-free mic sounds like a bad phone call. So settle on a real device.
    const found = wanted
      ? propertyItems.find((i) => i.itemName.toLowerCase().includes(wanted.toLowerCase()))
      : propertyItems.find((i) => i.itemValue !== 'default' && !/hands-?free|bluetooth/i.test(i.itemName));
    if (found) await obs.request('SetInputSettings', { inputName, inputSettings: { device_id: found.itemValue } });
  }
  for (const sceneName of ['Match', 'Replay', 'Video', 'Drone']) {
    try {
      await itemId(obs, sceneName, inputName);
    } catch {
      await obs.request('CreateSceneItem', { sceneName, sourceName: inputName });
    }
  }
}

// Keeps the last few seconds recording, ready for the Replay button.
async function startReplayBuffer(obs, pause = 1500) {
  const start = async () => {
    if ((await obs.request('GetReplayBufferStatus')).outputActive) return;
    await obs.request('StartReplayBuffer');
  };
  try {
    await start();
  } catch {
    // The first time, OBS only creates the replay recorder when a profile is loaded.
    const { currentProfileName } = await obs.request('GetProfileList');
    await obs.request('CreateProfile', { profileName: 'Reload' });
    await wait(pause);
    await obs.request('SetCurrentProfile', { profileName: currentProfileName });
    await wait(pause);
    await obs.request('RemoveProfile', { profileName: 'Reload' });
    await start();
  }
}

function createDirector({ readConfig, videosDir, droneReady, label = () => '', poll = 250 }) {
  let connection = null;
  let turn = 0; // a newer button press cancels the automatic return of an older one
  const feeds = new WeakMap(); // capture devices, listed once per connection

  async function connect() {
    const config = readConfig();
    if (!config) throw new Error('Run npm run match first.');
    if (!connection) {
      const opening = connectObs(config).then((obs) => {
        // Forget a dead connection, so the next call opens a new one.
        obs.closed.then(() => { if (connection === opening) connection = null; });
        return obs;
      }, () => {
        connection = null;
        throw new Error('OBS is not running');
      });
      connection = opening;
    }
    return connection;
  }

  const show = (obs, sceneName) => obs.request('SetCurrentProgramScene', { sceneName });
  const media = (obs, inputName) => obs.request('GetMediaInputStatus', { inputName });
  const control = (obs, inputName, action) => obs.request('TriggerMediaInputAction', { inputName, mediaAction: `OBS_WEBSOCKET_MEDIA_INPUT_ACTION_${action}` });

  // Waits until the file is really moving: seeking any earlier can freeze it.
  async function opened(obs, inputName) {
    let before = null;
    for (let i = 0; i < 40; i += 1) {
      await wait(poll);
      const status = await media(obs, inputName);
      if (status.mediaState !== 'OBS_MEDIA_STATE_PLAYING' || !(status.mediaDuration > 0)) continue;
      if (before !== null && status.mediaCursor > before) return status;
      before = status.mediaCursor;
    }
    throw new Error('OBS could not play that file');
  }

  // A jump lands a moment later, on the keyframe before it (up to 2 seconds early).
  async function seek(obs, inputName, target) {
    await obs.request('SetMediaInputCursor', { inputName, mediaCursor: target });
    for (let i = 0; i < 20; i += 1) {
      await wait(poll);
      if ((await media(obs, inputName)).mediaCursor >= target - 2500) return;
    }
  }

  // Cuts back to the match when the clip ends, unless somebody switched first.
  async function returnAfter(obs, inputName, sceneName, mine) {
    while (mine === turn) {
      await wait(poll);
      const { mediaState } = await media(obs, inputName);
      const { currentProgramSceneName } = await obs.request('GetCurrentProgramScene');
      if (mine !== turn || currentProgramSceneName !== sceneName) return;
      if (/ENDED|STOPPED|ERROR/.test(mediaState)) return show(obs, 'Match');
    }
  }

  async function play(obs, mine, sceneName, inputName, inputSettings, from) {
    // Clearing first makes OBS load it afresh; restarting a hidden source can freeze it.
    await obs.request('SetInputSettings', { inputName, inputSettings: { local_file: '' } });
    await wait(poll);
    await obs.request('SetInputSettings', { inputName, inputSettings });
    const { mediaDuration } = await opened(obs, inputName);
    if (from) await seek(obs, inputName, Math.max(0, mediaDuration - from));
    if (mine !== turn) return;
    await show(obs, sceneName);
    returnAfter(obs, inputName, sceneName, mine).catch(() => {});
  }

  // Puts a saved replay on air; `from` is how much of its end to show, in milliseconds.
  async function playReplay(obs, mine, file, { speed, sound }, from) {
    const half = Number(speed) === 50;
    // Recorded sound is off unless asked for: the live microphone is still on.
    const audible = sound === true && !half;
    await obs.request('SetInputMute', { inputName: 'Replay clip', inputMuted: !audible });
    await obs.request('SetInputAudioMonitorType', { inputName: 'Replay clip', monitorType: audible ? 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT' : 'OBS_MONITORING_TYPE_NONE' });
    await play(obs, mine, 'Replay', 'Replay clip', { local_file: file, speed_percent: half ? 50 : 100 }, from);
  }

  const actions = {
    // A saved replay, picked on the replays screen.
    async clip(obs, mine, { file, ...options }) {
      const { recordDirectory } = await obs.request('GetRecordDirectory');
      if (!listReplays(recordDirectory).some((r) => r.name === file)) throw new Error('That replay is no longer there.');
      await playReplay(obs, mine, path.join(recordDirectory, file).replace(/\\/g, '/'), options);
    },

    match: (obs) => show(obs, 'Match'),

    async replay(obs, mine, { seconds, speed, sound }) {
      if (!(await obs.request('GetReplayBufferStatus')).outputActive) {
        await obs.request('StartReplayBuffer');
        throw new Error('Replay had stopped recording. It has started again; try in a few seconds.');
      }
      const last = async () => (await obs.request('GetLastReplayBufferReplay').catch(() => ({}))).savedReplayPath;
      const before = await last();
      await obs.request('SaveReplayBuffer');
      let file = before;
      for (let i = 0; i < 40 && (!file || file === before); i += 1) {
        // OBS now and then ignores a save, so ask once more.
        if (i === 12) await obs.request('SaveReplayBuffer');
        await wait(poll);
        file = await last();
      }
      if (!file || file === before) throw new Error('OBS did not save the replay');
      const length = Math.min(Math.max(Number(seconds) || 8, 3), REPLAY_BUFFER_SECONDS);
      await playReplay(obs, mine, labelled(file, label()), { speed, sound }, length * 1000);
    },

    async video(obs, mine, { file }) {
      if (!listVideos(videosDir).includes(file)) throw new Error('Put a video in the videos folder and pick it.');
      await play(obs, mine, 'Video', 'Video clip', { local_file: path.join(videosDir, file).replace(/\\/g, '/') });
    },

    async drone(obs, mine, { feed }) {
      const wireless = !feed || feed === WIRELESS;
      if (wireless && !(await droneReady())) throw new Error('No drone signal yet. Start the live stream in the drone app.');
      if (!wireless) {
        await obs.request('SetInputSettings', { inputName: 'Drone cable', inputSettings: { video_device_id: feed } });
        const modes = await obs.request('GetInputPropertiesListPropertyItems', { inputName: 'Drone cable', propertyName: 'resolution' });
        const resolution = largestMode(modes.propertyItems.map((i) => i.itemName));
        if (resolution) await obs.request('SetInputSettings', { inputName: 'Drone cable', inputSettings: { res_type: 1, resolution } });
      }
      for (const [sourceName, on] of [['Drone wireless', wireless], ['Drone cable', !wireless]]) {
        await obs.request('SetSceneItemEnabled', { sceneName: 'Drone', sceneItemId: await itemId(obs, 'Drone', sourceName), sceneItemEnabled: on });
      }
      if (wireless) await control(obs, 'Drone wireless', 'RESTART');
      await show(obs, 'Drone');
    },
  };

  // Capture devices other than the match camera: a capture card shows up here.
  async function cableFeeds(obs) {
    if (feeds.has(obs)) return feeds.get(obs);
    const { propertyItems } = await obs.request('GetInputPropertiesListPropertyItems', { inputName: 'Drone cable', propertyName: 'video_device_id' });
    const { inputSettings } = await obs.request('GetInputSettings', { inputName: 'Camera' });
    const found = propertyItems
      .filter((i) => i.itemValue && i.itemValue !== inputSettings.video_device_id)
      .map((i) => ({ name: i.itemName, value: i.itemValue }));
    feeds.set(obs, found);
    return found;
  }

  // Runs a button press (if any) and reports what is on air now.
  async function run(action, options = {}) {
    const report = { videos: listVideos(videosDir), droneSignal: await droneReady() };
    try {
      const obs = await connect();
      try {
        // Lists the capture devices again; nothing on air changes.
        if (action === 'devices') feeds.delete(obs);
        if (Object.hasOwn(actions, action)) {
          turn += 1;
          await actions[action](obs, turn, options);
        }
      } catch (err) {
        report.error = err.message;
      }
      report.scene = (await obs.request('GetCurrentProgramScene')).currentProgramSceneName;
      report.cables = await cableFeeds(obs).catch(() => []);
    } catch (err) {
      connection?.then((obs) => obs.close(), () => {});
      connection = null;
      report.error = report.error || err.message;
    }
    return report;
  }

  // Where OBS saves replays, and what is in there.
  async function replays() {
    const obs = await connect();
    const { recordDirectory } = await obs.request('GetRecordDirectory');
    return { folder: recordDirectory, files: listReplays(recordDirectory) };
  }

  return { run, replays };
}

module.exports = { createDirector, setupScenes, startReplayBuffer, listVideos, listReplays, droneUrls, watchUrls, WIRELESS };
