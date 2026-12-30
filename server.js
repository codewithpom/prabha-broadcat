const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { loadKeys, createPhoneServer } = require('./phone');
const { createRoster, createLedger } = require('./roster');
const { createMedia } = require('./media');
const obs = require('./obs');
const { createDirector, droneUrls, watchUrls } = require('./scenes');
const { parseEnv } = require('util');
const { droneReady, setForwarding } = require('./drone');

// Optional env file; variables already set in the environment win.
const ENV_FILE = process.env.BROADCAST_ENV_FILE || path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE)) {
  try {
    process.loadEnvFile(ENV_FILE);
  } catch (err) {
    console.error('Could not load env file:', err.message);
  }
}

const HOST = '127.0.0.1';
function readPort(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < 1 || n > 65535) {
    console.error(`Invalid ${name} "${raw}": must be an integer between 1 and 65535.`);
    process.exit(1);
  }
  return n;
}
const PORT = readPort('BROADCAST_PORT', 8080);
const PHONE_PORT = readPort('BROADCAST_PHONE_PORT', 8787);
const KEYS_FILE = process.env.BROADCAST_KEYS_FILE || path.join(__dirname, 'phone-keys.json');

const STATE_FILE = process.env.BROADCAST_STATE_FILE || path.join(__dirname, 'state.json');
const GOALS_FILE = process.env.BROADCAST_GOALS_FILE || path.join(path.dirname(STATE_FILE), 'goals.json');
const SPONSORS_DIR = process.env.BROADCAST_SPONSORS_DIR || path.join(__dirname, 'sponsors');
const loadSquads = createRoster(process.env.FIREBASE_DATABASE_URL, (msg) => console.log(msg), SPONSORS_DIR);
const ledger = createLedger(GOALS_FILE);
const VIDEOS_DIR = process.env.BROADCAST_VIDEOS_DIR || path.join(__dirname, 'videos');
const listMedia = createMedia(process.env.FIREBASE_DATABASE_URL, SPONSORS_DIR, (msg) => console.log(msg));
const POSSESSION_TICK_MS = 1000;
// Time is credited up to this long after the possession phone was last heard.
const POSSESSION_CREDIT_MS = 4 * 1000;
const POSSESSION_RELEASE_MS = 2 * 60 * 1000;
const SHUTDOWN_FLUSH_MS = 3 * 1000;
// The database match a saved state belongs to.
const MATCH_ID = process.env.FIREBASE_MATCH_ID || '';
// Fields the server owns once it has a newer statsRev than an incoming message.
const STAT_FIELDS = [
  'shots1', 'shots2', 'shotsTotal1', 'shotsTotal2', 'fouls1', 'fouls2', 'corners1', 'corners2',
  'poss1', 'poss2', 'possMs1', 'possMs2', 'statsRev',
];
const STATE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const PERSIST_DEBOUNCE_MS = 500;
const EMPTY_GREETING = '{"replay":true,"empty":true}';
const FRESH_EMPTY_GREETING = '{"replay":true,"empty":true,"fresh":true}';
// True when this run discarded a saved match (--fresh, older than 6 hours, or
// saved for another database match).
let discardedSavedState = false;

// Only JSON objects (not null, not arrays) are accepted as state.
function isJsonObject(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch (err) {
    return false;
  }
}

// Loads stored state only when --fresh is not given, the file was modified
// within the last 6 hours, and it holds a JSON object. Otherwise starts empty.
function loadState() {
  if (process.argv.slice(2).includes('--fresh')) {
    try {
      fs.unlinkSync(STATE_FILE);
      discardedSavedState = true;
    } catch (err) {
      if (err.code !== 'ENOENT') console.error('Could not delete state file:', err.message);
    }
    console.log('--fresh: starting with empty state.');
    return null;
  }
  try {
    const stat = fs.statSync(STATE_FILE);
    if (Date.now() - stat.mtimeMs > STATE_MAX_AGE_MS) {
      discardedSavedState = true;
      console.log('Stored state is older than 6 hours; starting empty.');
      return null;
    }
    const text = fs.readFileSync(STATE_FILE, 'utf8');
    if (!isJsonObject(text)) {
      console.log('Stored state is not a JSON object; starting empty.');
      return null;
    }
    const savedId = JSON.parse(text).cloudMatchId;
    if (MATCH_ID && savedId && savedId !== MATCH_ID) {
      discardedSavedState = true;
      console.log('Stored state belongs to another match; starting empty.');
      return null;
    }
    return text;
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Could not load state file:', err.message);
  }
  return null;
}

let latestState = loadState();

// Atomic write: write a temp file, then rename it over the state file.
async function writeStateFile(text) {
  const tmp = `${STATE_FILE}.tmp`;
  await fs.promises.writeFile(tmp, text, 'utf8');
  await fs.promises.rename(tmp, STATE_FILE);
}

function writeStateFileSync(text) {
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, STATE_FILE);
}

let writeChain = Promise.resolve();
let persistTimer = null;

function persistNow() {
  const snapshot = latestState;
  if (snapshot === null) return;
  writeChain = writeChain
    .then(() => writeStateFile(snapshot))
    .catch((err) => console.error('Failed to persist state:', err.message));
}

function schedulePersist() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistNow();
  }, PERSIST_DEBOUNCE_MS);
}

let exiting = false;

async function flushAndExit() {
  if (exiting) return; // a repeated signal must not cut the flush short
  exiting = true;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (latestState !== null) {
    try {
      writeStateFileSync(latestState);
    } catch (err) {
      console.error('Failed to persist state on shutdown:', err.message);
    }
  }
  if (typeof cloud.flush === 'function') {
    let timer;
    try {
      await Promise.race([
        cloud.flush(),
        new Promise((resolve) => { timer = setTimeout(resolve, SHUTDOWN_FLUSH_MS); }),
      ]);
    } catch (err) {
      console.error('Cloud flush failed:', err.message);
    }
    clearTimeout(timer);
  }
  process.exit(0);
}

process.on('SIGINT', flushAndExit);
process.on('SIGTERM', flushAndExit);

// Web pages may not connect; file pages ("null" or file://) and tools may.
const wss = new WebSocket.Server({
  host: HOST,
  port: PORT,
  // http://absolute is how OBS serves a local file to its browser source.
  verifyClient: ({ origin }) => origin === 'http://absolute' || !/^https?:\/\//i.test(origin || ''),
});

wss.on('listening', () => {
  const addr = wss.address();
  console.log(`Broadcast server running on ws://${addr.address}:${addr.port}`);
});

// Returns the stored state with replay:true added when it is a JSON object;
// otherwise returns the stored state unchanged. Never throws.
function buildReplayMessage(state) {
  try {
    const parsed = JSON.parse(state);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      parsed.replay = true;
      return JSON.stringify(parsed);
    }
  } catch (err) {
    // not JSON: fall through and send unchanged
  }
  return state;
}

// ─── Stats ───────────────────────────────────────────────────────
const count = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const currentState = () => (latestState === null ? null : JSON.parse(latestState));

let cloud = { sync() {} };
try {
  cloud = require('./cloud').createCloudSync(process.env, (...args) => console.log(...args));
} catch (err) {
  console.error('Cloud sync unavailable:', err.message);
}

function syncCloud() {
  if (latestState === null) return;
  const failed = (err) => console.error('Cloud sync failed:', err.message);
  try {
    Promise.resolve(cloud.sync(JSON.parse(latestState))).catch(failed);
  } catch (err) {
    failed(err);
  }
}

function broadcast(text, except) {
  wss.clients.forEach((client) => {
    if (client !== except && client.readyState === WebSocket.OPEN) client.send(text);
  });
}

function store(text) {
  const state = JSON.parse(text);
  latestState = MATCH_ID ? JSON.stringify({ ...state, cloudMatchId: MATCH_ID }) : text;
  clockRunning = !!state.clockRunning;
  ledger.record(MATCH_ID || state.matchKey, state.goals);
  schedulePersist();
  syncCloud();
}

// Possession time is collected here and written into the state by publish().
let holder = 0;
let pendingMs = [0, 0, 0];
let accruedAt = Date.now();
let lastPollAt = 0;
let clockRunning = latestState !== null && !!JSON.parse(latestState).clockRunning;

function accrue() {
  const now = Date.now();
  const until = Math.min(now, lastPollAt + POSSESSION_CREDIT_MS);
  if (holder && clockRunning) pendingMs[holder] += Math.max(0, until - accruedAt);
  accruedAt = now;
}

function applyPossession(state) {
  if (!pendingMs[1] && !pendingMs[2]) return;
  state.possMs1 = count(state.possMs1) + pendingMs[1];
  state.possMs2 = count(state.possMs2) + pendingMs[2];
  pendingMs = [0, 0, 0];
  state.poss1 = Math.round((100 * state.possMs1) / (state.possMs1 + state.possMs2));
  state.poss2 = 100 - state.poss1;
}

// A server-side change: bump statsRev, store and send the whole state live.
function publish(change) {
  const state = currentState();
  if (state === null) return;
  delete state.replay;
  delete state.empty;
  delete state.fresh;
  change(state);
  applyPossession(state);
  state.statsRev = count(state.statsRev) + 1;
  store(JSON.stringify(state));
  broadcast(latestState);
}

// Returns false when the tap changes nothing (e.g. -1 at zero).
function applyStat(state, stat, team, delta) {
  const onTargetKey = `shots${team}`;
  const totalKey = `shotsTotal${team}`;
  const onTarget = count(state[onTargetKey]);
  const total = Math.max(count(state[totalKey]), onTarget);
  if (stat === 'shot') {
    const next = Math.max(onTarget, total + delta);
    if (next === total) return false;
    state[totalKey] = next;
  } else if (stat === 'onTarget') {
    if (onTarget + delta < 0) return false;
    state[onTargetKey] = onTarget + delta;
    state[totalKey] = total + delta;
  } else {
    const key = `${stat}s${team}`;
    if (count(state[key]) + delta < 0) return false;
    state[key] = count(state[key]) + delta;
  }
  return true;
}

function onStat({ stat, team, delta }) {
  if (applyStat(currentState(), stat, team, delta)) {
    accrue();
    publish((state) => applyStat(state, stat, team, delta));
  }
}

// The possession phone was heard: credit what is due, then count from now on.
function onPollPossession() {
  accrue();
  lastPollAt = Date.now();
}

function onPossession(next) {
  onPollPossession();
  if (next === holder) return;
  holder = next;
  publish(() => {});
}

setInterval(() => {
  accrue();
  if (holder && Date.now() - lastPollAt > POSSESSION_RELEASE_MS) holder = 0;
  if (pendingMs[1] || pendingMs[2]) publish(() => {});
}, POSSESSION_TICK_MS);

// Squads and earlier goals, sent only to the client that asked.
async function sendRoster(ws) {
  const teams = await loadSquads();
  const current = currentState();
  const tally = ledger.tally(MATCH_ID || (current && current.matchKey) || '');
  if (teams.length && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'roster', teams, tally }));
}

async function sendMedia(ws) {
  const items = await listMedia();
  if (items.length && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'media', items }));
}

// Replay, recorded video and drone buttons, and what is on air now.
const director = createDirector({
  readConfig: obs.readConfig,
  videosDir: VIDEOS_DIR,
  droneReady: () => droneReady(obs.readConfig()?.dronePath),
  label: () => replayLabel(),
});

// The score and minute, for the name of a saved replay.
function replayLabel() {
  let s;
  try {
    s = JSON.parse(latestState);
  } catch {
    return '';
  }
  if (!s?.team1) return '';
  const running = s.clockRunning ? (Date.now() - s.clockUpdatedAt) / 1000 : 0;
  const end = { '1ST': 45 * 60, '2ND': 90 * 60 }[s.matchPhase]; // the clock stops there on screen too
  const minute = Math.floor(Math.min(s.clockSeconds + running, end ?? Infinity) / 60);
  return `${s.team1} ${s.score1}-${s.score2} ${s.team2}${Number.isFinite(minute) ? ` ${minute}min` : ''}`;
}

// The replays screen: list them, show one on air again, or open the folder.
async function handleReplays(ws, message) {
  const config = obs.readConfig();
  if (!config || message.token !== config.token) return;
  const report = {};
  try {
    if (message.action === 'play') report.error = (await director.run('clip', message)).error;
    Object.assign(report, await director.replays());
    if (message.action === 'folder' && process.platform === 'win32') {
      spawn('explorer.exe', [path.normalize(report.folder)], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (err) {
    report.error = err.message;
  }
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'replays', ...report }));
}

async function handleOnAir(ws, message) {
  const config = obs.readConfig();
  if (!config) return;
  const action = message.token === config.token ? message.action : undefined;
  const report = await director.run(action, message);
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'onair', ...report, droneUrls: droneUrls(config.dronePath || '') }));
  }
}

// The dashboard's "Go live" button. The token proves it can read local files.
let liveTargets = [];

// .env is read again on each "Go live", so a new key needs no restart.
function streamEnv() {
  try {
    return { ...process.env, ...parseEnv(fs.readFileSync(ENV_FILE, 'utf8')) };
  } catch {
    return process.env;
  }
}

async function handleObs(ws, message) {
  const config = obs.readConfig();
  if (!config) return;
  const action = ['start', 'stop'].includes(message.action) && message.token === config.token ? message.action : 'status';
  let plan;
  if (action === 'start' && !(await obs.streamControl('status', config)).streaming) {
    liveTargets = Array.isArray(message.targets) ? message.targets : [];
    plan = obs.streamPlan(liveTargets, streamEnv());
    if (plan.relay) {
      try {
        await setForwarding(plan.forward);
      } catch {
        plan = { error: 'The receiver (MediaMTX) is not running. Run npm run setup, then npm run match.' };
      }
    }
  }
  const result = await obs.streamControl(action, config, plan);
  if (action === 'stop') await setForwarding([]).catch(() => {});
  if (result.streaming && liveTargets.includes('test')) result.watch = watchUrls();
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'obs', ...result }));
}

// Merges a dashboard message with the server's stats. Returns the original text
// when nothing has to change.
function mergeIncoming(text) {
  const incoming = JSON.parse(text);
  const stored = currentState();
  let changed = false;
  if (stored !== null && count(incoming.statsRev) < count(stored.statsRev)) {
    for (const key of STAT_FIELDS) {
      if (stored[key] !== undefined) incoming[key] = stored[key];
    }
    changed = true;
  }
  for (const team of [1, 2]) {
    if (incoming[`shotsTotal${team}`] !== undefined && count(incoming[`shotsTotal${team}`]) < count(incoming[`shots${team}`])) {
      incoming[`shotsTotal${team}`] = count(incoming[`shots${team}`]);
      changed = true;
    }
  }
  return changed ? JSON.stringify(incoming) : text;
}

wss.on('connection', (ws) => {
  // Greeting: stored state (with replay:true), or an empty marker when nothing is stored.
  try {
    if (latestState !== null) {
      ws.send(buildReplayMessage(latestState));
    } else {
      ws.send(discardedSavedState ? FRESH_EMPTY_GREETING : EMPTY_GREETING);
    }
  } catch (err) {
    console.error('Greeting send failed:', err.message);
  }

  ws.on('message', (message) => {
    const text = message.toString();
    if (!isJsonObject(text)) {
      return; // ignore non-object messages: not stored, not relayed
    }
    if (ws.protocol === 'dashboard') {
      const request = JSON.parse(text);
      if (request.type === 'obs') {
        handleObs(ws, request).catch((err) => console.error('OBS control failed:', err.message));
        return;
      }
      if (request.type === 'replays') {
        handleReplays(ws, request).catch((err) => console.error('Replay list failed:', err.message));
        return;
      }
      if (request.type === 'onair') {
        handleOnAir(ws, request).catch((err) => console.error('OBS control failed:', err.message));
        return;
      }
    }
    accrue(); // under the clock state that applied until now
    const merged = mergeIncoming(text);
    store(merged);
    broadcast(merged, ws);
    if (merged !== text) {
      // The sender's copy is stale: give it the merged result as a live message.
      const corrected = JSON.parse(merged);
      delete corrected.replay;
      ws.send(JSON.stringify(corrected));
    }
  });

  ws.on('error', () => {});

  if (ws.protocol === 'dashboard') {
    sendRoster(ws).catch((err) => console.error('Roster send failed:', err.message));
    sendMedia(ws).catch((err) => console.error('Sponsor list failed:', err.message));
    handleObs(ws, {}).catch((err) => console.error('OBS status failed:', err.message));
    let polling = false; // a slow OBS must not pile up status polls
    const report = () => {
      if (polling) return;
      polling = true;
      handleOnAir(ws, {})
        .catch((err) => console.error('OBS status failed:', err.message))
        .finally(() => { polling = false; });
    };
    report();
    const reporting = setInterval(report, 3000);
    ws.on('close', () => clearInterval(reporting));
  }
});

wss.on('error', (err) => {
  console.error('Server error:', err.message);
  process.exit(1);
});

const keys = loadKeys(KEYS_FILE, process.argv.slice(2).includes('--fresh'));
const phoneServer = createPhoneServer({
  keys,
  getState: currentState,
  getHolder: () => holder,
  onPollPossession,
  onStat,
  onPossession,
});

phoneServer.on('error', (err) => {
  console.error('Phone server error:', err.message);
  process.exit(1);
});

phoneServer.listen(PHONE_PORT, HOST, () => {
  const base = `http://${HOST}:${PHONE_PORT}`;
  console.log(`Possession page: ${base}/possession?key=${encodeURIComponent(keys.possession)}`);
  console.log(`Stats page:      ${base}/stats?key=${encodeURIComponent(keys.stats)}`);
});

syncCloud(); // the loaded state, if any
