'use strict';
// One-time setup of a new computer: `npm run setup`. Downloads the portable
// programs that are too big for Git, checks each one, and puts it where the
// other scripts look. Anything already there is left alone. Windows x64 only.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const HOME = path.join(process.env.LOCALAPPDATA || __dirname, 'prabha-broadcast');
const OBS_DIR = process.env.OBS_DIR || path.join(HOME, 'obs');
const MEDIAMTX_DIR = process.env.MEDIAMTX_DIR || path.join(HOME, 'mediamtx');
const CLOUDFLARED = process.env.CLOUDFLARED_PATH || path.join(__dirname, 'bin', 'cloudflared.exe');

const PROGRAMS = [
  {
    name: 'OBS Studio 33.1.0',
    url: 'https://github.com/obsproject/obs-studio/releases/download/33.1.0/OBS-Studio-33.1.0-Windows-x64.zip',
    sha256: '1b2d33a68e3177683ea16e317952d6174628b396e4470c2ecbec28ba7bd87824',
    dir: OBS_DIR,
    installed: path.join(OBS_DIR, 'bin', '64bit', 'obs64.exe'),
    // Keeps OBS settings inside its own folder.
    after: () => fs.writeFileSync(path.join(OBS_DIR, 'portable_mode.txt'), ''),
  },
  {
    name: 'MediaMTX 1.23.0 (Wi-Fi drone and test stream)',
    url: 'https://github.com/bluenviron/mediamtx/releases/download/v1.23.0/mediamtx_v1.23.0_windows_amd64.zip',
    sha256: '4bd2a2d5347c9644faa1479aacfb6bd7d376870f4b27a60de829ac8d3c5a1534',
    dir: MEDIAMTX_DIR,
    installed: path.join(MEDIAMTX_DIR, 'mediamtx.exe'),
  },
  {
    name: 'cloudflared 2026.12.2 (phone links)',
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-windows-amd64.exe',
    sha256: '6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264',
    installed: CLOUDFLARED,
  },
];

async function download({ url, sha256 }, file) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`download failed (HTTP ${response.status})`);
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(file));
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  const actual = hash.digest('hex');
  if (actual !== sha256) throw new Error('the downloaded file does not match its checksum, so it was not used');
}

async function install(program) {
  if (fs.existsSync(program.installed)) return console.log(`Already there: ${program.name}`);
  console.log(`Downloading ${program.name}...`);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'prabha-setup-'));
  try {
    const file = path.join(temp, path.basename(program.url));
    await download(program, file);
    if (program.dir) {
      fs.mkdirSync(program.dir, { recursive: true });
      // The tar that ships with Windows also opens zip files.
      execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', file, '-C', program.dir]);
    } else {
      fs.mkdirSync(path.dirname(program.installed), { recursive: true });
      fs.copyFileSync(file, program.installed);
    }
    program.after?.();
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function main() {
  if (process.platform !== 'win32') throw new Error('This setup is for Windows. See the README for the programs needed.');
  for (const program of PROGRAMS) await install(program);
  const env = path.join(__dirname, '.env');
  if (!fs.existsSync(env)) {
    fs.copyFileSync(path.join(__dirname, '.env.example'), env);
    console.log('Created .env: add your stream keys and website login there.');
  }
  console.log('Setup is done. Start a match with: npm run match -- --fresh');
}

module.exports = { PROGRAMS };

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
