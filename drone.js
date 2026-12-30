'use strict';
// The receiver for a drone's wireless live stream (MediaMTX). The drone app
// sends RTMP to this laptop; OBS reads it back over local RTSP.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const DIR = process.env.MEDIAMTX_DIR || path.join(process.env.LOCALAPPDATA || __dirname, 'prabha-broadcast', 'mediamtx');
const EXE = path.join(DIR, process.platform === 'win32' ? 'mediamtx.exe' : 'mediamtx');
const API = 'http://127.0.0.1:9997';

// Other devices on the network may only send the drone (on its secret path) and
// watch the test stream; everything else is for this laptop.
const receiverConfig = (dronePath) => `logLevel: warn
authInternalUsers:
  - user: any
    ips: ['127.0.0.1', '::1']
    permissions:
      - action: publish
      - action: read
      - action: api
  - user: any
    permissions:
      - action: publish
        path: ${dronePath}
      - action: read
        path: preview
api: yes
apiAddress: 127.0.0.1:9997
rtmp: yes
rtmpAddress: :1935
rtsp: yes
rtspAddress: :8554
rtspTransports: [tcp]
hls: yes
hlsAddress: :8888
hlsVariant: mpegts
hlsSegmentDuration: 1s
webrtc: no
srt: no
moq: no
paths:
  ${dronePath}:
  preview:
`;

function startReceiver(dronePath) {
  if (!fs.existsSync(EXE)) return null;
  const file = path.join(DIR, 'broadcast.yml');
  fs.writeFileSync(file, receiverConfig(dronePath));
  return spawn(EXE, [file], { cwd: DIR, stdio: 'inherit' });
}

// Is the drone sending right now?
const droneReady = (dronePath, api = API) => new Promise((resolve) => {
  if (!dronePath) return resolve(false);
  const request = http.get(`${api}/v3/paths/get/${dronePath}`, { timeout: 800 }, (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      try {
        resolve(res.statusCode === 200 && JSON.parse(body).ready === true);
      } catch {
        resolve(false);
      }
    });
  });
  request.on('timeout', () => request.destroy());
  request.on('error', () => resolve(false));
});

module.exports = { startReceiver, droneReady, receiverConfig, EXE };
