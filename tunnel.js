'use strict';
// Exposes the phone port (never 8080) through a Cloudflare Quick Tunnel and prints the two phone links.
// Requires the server to be running already (npm start) and the cloudflared binary. No account needed.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const PHONE_PORT_RAW = process.env.BROADCAST_PHONE_PORT || '8787';
const PHONE_PORT = Number(PHONE_PORT_RAW);
const READY_TIMEOUT_MS = 40000;
const LOG_TAIL_LINES = 15;
const DOWNLOAD_URL = 'https://github.com/cloudflare/cloudflared/releases/latest';
// api.trycloudflare.com is the service cloudflared calls, not the tunnel's address.
const PUBLIC_URL = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/i;

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

if (!Number.isInteger(PHONE_PORT) || PHONE_PORT < 1 || PHONE_PORT > 65535) {
  fail(`Invalid BROADCAST_PHONE_PORT "${PHONE_PORT_RAW}": must be an integer between 1 and 65535.`);
}
if (PHONE_PORT === 8080) {
  fail('Refusing to tunnel port 8080. Set BROADCAST_PHONE_PORT to the phone port (default 8787).');
}

function loadKeys() {
  const keysFile = process.env.BROADCAST_KEYS_FILE || path.join(__dirname, 'phone-keys.json');
  let fileKeys = {};
  if (fs.existsSync(keysFile)) {
    try {
      fileKeys = JSON.parse(fs.readFileSync(keysFile, 'utf8')) || {};
    } catch (err) {
      fail(`Could not read ${keysFile}: ${err.message}`);
    }
  }
  const possession = process.env.BROADCAST_KEY_POSSESSION || fileKeys.possession;
  const stats = process.env.BROADCAST_KEY_STATS || fileKeys.stats;
  if (!possession || !stats) {
    fail(
      `Missing phone keys. Provide "possession" and "stats" in ${keysFile}, ` +
      'or set BROADCAST_KEY_POSSESSION and BROADCAST_KEY_STATS. Start the server once to create them.'
    );
  }
  return { possession, stats };
}

// CLOUDFLARED_PATH, else a copy in bin/ beside this file, else whatever is on PATH.
function findCloudflared() {
  if (process.env.CLOUDFLARED_PATH) return process.env.CLOUDFLARED_PATH;
  const name = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const local = path.join(__dirname, 'bin', name);
  return fs.existsSync(local) ? local : name;
}

let stopping = false;
let tunnelProcess = null;
const logTail = [];

function killTunnel() {
  if (tunnelProcess && !tunnelProcess.killed) {
    try { tunnelProcess.kill(); } catch (_) { /* already gone */ }
  }
}

function stopAndExit(code) {
  if (stopping) return;
  stopping = true;
  killTunnel();
  process.exit(code);
}

function failWithLog(msg) {
  fail([msg, ...logTail].join('\n'));
}

function startTunnel(onReady) {
  const binary = findCloudflared();
  const startFailed = (err) => fail(
    err.code === 'ENOENT'
      ? `cloudflared was not found (${binary}). Download it from ${DOWNLOAD_URL} ` +
        'and put it in bin/ or on PATH, or set CLOUDFLARED_PATH.'
      : `cloudflared failed to start: ${err.message}`
  );

  let child;
  try {
    // No shell: killing the child must kill cloudflared itself, not a wrapper.
    child = spawn(binary, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${PHONE_PORT}`], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    startFailed(err);
  }
  child.on('error', startFailed);
  // 'close' rather than 'exit', so the last log lines have been read.
  child.on('close', (code) => {
    if (!stopping) failWithLog(`cloudflared exited unexpectedly (code ${code}).`);
  });

  let publicUrl = null;
  let ready = false;
  readline.createInterface({ input: child.stderr }).on('line', (line) => {
    logTail.push(line);
    if (logTail.length > LOG_TAIL_LINES) logTail.shift();
    if (ready) return;
    const match = PUBLIC_URL.exec(line);
    if (match) publicUrl = match[0];
    if (publicUrl && /Registered tunnel connection/i.test(line)) {
      ready = true;
      onReady(publicUrl);
    }
  });
  return child;
}

function main() {
  const keys = loadKeys();

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stopAndExit(0));
  process.on('exit', killTunnel);

  console.log(`Starting a Cloudflare Quick Tunnel to port ${PHONE_PORT}...`);
  const timeout = setTimeout(() => {
    failWithLog(`Timed out after ${READY_TIMEOUT_MS / 1000}s waiting for cloudflared. Last log lines:`);
  }, READY_TIMEOUT_MS);

  tunnelProcess = startTunnel((publicUrl) => {
    clearTimeout(timeout);
    console.log('\nHand these two links to the match tracker:\n');
    console.log(`  Ball possession: ${publicUrl}/possession?key=${encodeURIComponent(keys.possession)}`);
    console.log(`  Match stats:     ${publicUrl}/stats?key=${encodeURIComponent(keys.stats)}`);
    console.log('\nAnyone with a link can edit those stats. Press Ctrl+C to stop the tunnel.');
  });
}

try {
  main();
} catch (err) {
  fail(`Tunnel failed: ${err.message}`);
}
