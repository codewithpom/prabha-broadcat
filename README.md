# UCL Broadcast Dashboard

A live football broadcast system: a control dashboard, a video overlay for OBS, two phone pages for a match tracker, and an optional sync to a match website's Firebase Realtime Database.

No build step. Plain HTML, CSS and JavaScript on Node.js, with one runtime dependency (`ws`).

## New computer

Windows x64 with [Node.js](https://nodejs.org) 22.13 or newer.

```bash
git clone https://github.com/codewithpom/prabha-broadcat
cd prabha-broadcat
npm install
npm run setup             # downloads OBS, MediaMTX and cloudflared, once
npm run match -- --fresh
```

`setup` checks each download against a known checksum, skips what is already there and creates `.env`. Secrets and videos are not in Git: fill in `.env` again (stream keys, the Firebase values and login) and copy your files into `videos/`. The drone address is new on each computer. If OBS does not start, install the [Microsoft Visual C++ runtime](https://aka.ms/vs/17/release/vc_redist.x64.exe).

## Quick start

Needs Node.js 22.13 or newer (developed on 24).

```bash
npm install
npm start -- --fresh   # start a new match
```

1. Open `dashboard.html` in a browser. Its controls stay disabled until it reaches the server.
2. Add `overlay.html` to OBS as a Browser Source, 1920 x 1080.
3. For phone tracking, run `npm run tunnel` in a second terminal (see below).

Leave out `--fresh` to resume a match after a server restart.

## OBS, set up for you

```bash
npm run match -- --fresh
```

This starts OBS, builds the `Match` scene (webcam with the overlay on top, advert sound routed into the stream, computer sounds muted), starts the server and opens the dashboard. Run `npm run tunnel` in a second terminal for the phones. Leave out `--fresh` to resume a match.

**Once per computer:** `npm run setup` installs portable OBS in `%LOCALAPPDATA%\prabha-broadcast\obs` (or `OBS_DIR`).

**To stream:** see Going live below. Keep stream keys secret: anyone with one can stream to your channel.

- `CAMERA=` in `.env` picks a camera by part of its name and overrides OBS. Without it, the camera picked in OBS is kept (the first real camera on a fresh setup), at its largest picture size.
- Output is 720p at 30 frames a second, 4000 kbps. The microphone is the Windows default.
- `npm run match -- --setup-only` prepares OBS without starting anything else.
- `obs-local.json` and `local-token.js` are generated passwords. They are not in Git.
- If Windows asks about network access for OBS, choose Cancel: the setup only needs this computer.

## Match-day checklist

1. Fill in `.env` (only needed for website sync), including this match's ID.
2. `npm run match -- --fresh`, then `npm run tunnel`.
3. On the dashboard, put the **home team on the left** (Home Team field).
4. Press any dashboard control. The phone pages refuse taps until then.
5. Send the two printed links to the tracker.
6. Press **Full-Time** when the match ends. This marks the match finished on the website.

## How it fits together

```
dashboard.html ──WebSocket 8080──▶ server.js ──WebSocket──▶ overlay.html
                                     ▲    │
phones ──Cloudflare tunnel──HTTP 8787┘    └──cloud.js──HTTPS──▶ Firebase ──▶ website
```

| File | What it does |
| --- | --- |
| `server.js` | Holds the match state, relays it, saves it, runs both ports, counts possession |
| `dashboard.html` | Operator controls: teams, score, clock, cards, subs, sponsor, stats |
| `overlay.html` | Scorebug, stats board, sponsor bar, goal / sub / card banners |
| `obs.js` | Sets up and controls OBS (`npm run match`) |
| `media.js` | Lists adverts: files in `sponsors/` and website sponsors |
| `roster.js` | Reads team squads from the website and keeps the tournament goal record |
| `phone.js`, `phone.html` | The two phone pages and their small HTTP API |
| `cloud.js` | Writes score, status and stats to Firebase |
| `tunnel.js` | Starts a Cloudflare Quick Tunnel and prints the phone links |
| `test/` | Tests (`npm test`) |
| `WEBSITE-STATS.md` | Changes the match website still needs |

## Goals and the scorer card

1. Pick each side's **Website team** on the dashboard. This loads its squad and crest, and sets the short name (edit it if you like).
2. Pick the scorer next to that team, then press **+1 Goal**. For someone not listed, type the name instead.

The overlay plays a full-screen "GOAL!" wipe, then a card with the scorer's photo (or initials), crest, name, minute, position, bio, goals this match and tournament goals. Anything the website does not have is left out, so add photos, positions and bios to the team rosters there.

- Squads need only `FIREBASE_DATABASE_URL` in `.env` (no login). They are re-read when the dashboard is opened.
- Tournament goals are counted by this app, in `goals.json`, only for goals entered on this computer. They are not sent to the website. **Delete `goals.json` after rehearsals**, or practice goals will count.
- **-1** also removes that team's latest goal from the count.
- Colors are red (`#c8102e`), dark red (`#7a0c1c`), gold (`#f5c542`) and cream (`#fff4d6`).

## Sponsors and adverts

- **Sponsor bar:** type the text, optionally pick a logo, then **Deploy Banner**. Goal, sub and card banners move up to clear it.
- **Full screen advert:** pick an advert and a length, then **Go Full Screen**. **End Advert** stops it, and so does scoring a goal.
- Adverts come from two places: the sponsors listed on the website (shown as a logo card), and your own files in `sponsors/` (shown edge to edge). Use 1920 x 1080 `png`, `jpg`, `webp`, `gif`, `svg`, `mp4` or `webm`.
- `sponsors/` is created when the dashboard first connects and is not in Git. Reload the dashboard after adding files.
- Videos loop until the advert ends. In OBS they play with sound; in a normal browser they may be muted.

## Going live

Tick one or more places under **Stream to**, then click **Go live** twice.

| Choice | Put in `.env` |
|---|---|
| Test on this network | nothing |
| YouTube | `YOUTUBE_STREAM_KEY` |
| Facebook | `FACEBOOK_STREAM_KEY` |
| Twitch | `TWITCH_STREAM_KEY` |
| Custom RTMP | `CUSTOM_RTMP_URL`, `CUSTOM_RTMP_KEY` |

`.env` is read again on every Go live. The test stream is served by MediaMTX (below): the dashboard shows an `http://…:8888/program` link for a browser and an `rtsp://…:8554/program` link for VLC or ffplay, for any device on the same network.

**Several places at once:** OBS encodes once and sends it to MediaMTX, which forwards a copy to each destination. Each one needs about 4.5 Mbps of upload, so three need about 14 Mbps. A destination that fails (wrong key, say) does not stop the others and is **not reported on the dashboard**: check each service's own live page. A single YouTube, Facebook, Twitch or custom destination is streamed to directly, without MediaMTX.

**Smoothness:** the browser test stream is deliberately 15 to 20 seconds behind so it does not break up; the `rtsp://` link in VLC is quicker.

**Sound:** `npm run match` adds a microphone to every scene: the first real one, never Bluetooth hands-free (`MIC=` in `.env` picks by name, and a choice made in OBS is kept). The laptop plays videos, adverts and replays with sound, but never the microphone, so use headphones to avoid echo.

**Trying the drone with a phone:** install a live streaming app that accepts a custom RTMP address (for example Larix Broadcaster), enter the drone address from the dashboard, start streaming, wait for "Wi-Fi signal: receiving" and press **Drone**.

## Replay, video and drone

The four buttons at the top of the dashboard decide what viewers see.

| Button | What happens |
|---|---|
| **Match** | The camera with the graphics. |
| **Replay** | The last 5 to 20 seconds at normal speed (with or without sound) or half speed, then back to Match by itself. |
| **Video** | A file from the `videos/` folder with the score on top, then back to Match. |
| **Drone** | The drone with the score on top, until you press Match. |

- **Replay** can start up to 2 seconds earlier than asked. The clip contains the graphics that were on screen then, and its sound is muted so the live microphone carries on. Every replay is kept as an MP4 in your Videos folder, with the score and minute in its name, ready to edit and upload. **All replays** on the dashboard opens a screen (`replays.html`) to watch them and show one on air again.
- **Drone over Wi-Fi:** any drone app that can live stream to a custom RTMP address. Put the laptop and the phone or controller on the same Wi-Fi or hotspot, enter the address shown on the dashboard, and wait for "Wi-Fi signal: receiving". When Windows asks about network access for `mediamtx`, choose **Allow**. Expect a few seconds of delay.
- **Drone by cable:** HDMI from the controller into a USB capture card; pick it in the list under the Drone button.

**Once per computer:** `npm run setup` installs MediaMTX in `%LOCALAPPDATA%\prabha-broadcast\mediamtx` (or `MEDIAMTX_DIR`).

`npm run match` creates the `Replay`, `Video` and `Drone` scenes (`scenes.js`), writes the receiver's settings (`drone.js`; only the secret drone path can be published to) and keeps the replay recorder running. The dashboard sends `{type:'onair', action, token}` over its WebSocket and the server pushes back what is on air every 3 seconds.

## Phone links

`npm run tunnel` starts a Cloudflare Quick Tunnel, which needs no account. The server must already be running.

It needs `cloudflared` ([download](https://github.com/cloudflare/cloudflared/releases/latest)). The script uses `CLOUDFLARED_PATH`, else `bin/cloudflared.exe` (or `bin/cloudflared`), else the one on `PATH`. `bin/` is not in Git; `npm run setup` puts it there.

- **Possession link:** "home has ball", "away has ball", "ball out". Time counts only while the match clock runs. A quiet phone is credited for about 4 seconds, and its choice is released after 2 minutes.
- **Stats link:** shot, shot on target, foul and corner for each team, with -1 to undo.
- Each link has its own secret key. **Anyone holding a link can change those stats.** `--fresh` makes new keys.
- The web address is new every time the tunnel starts.
- Quick Tunnels have no uptime guarantee. If a link drops, enter stats on the dashboard.
- A file at `~/.cloudflared/config.yaml` blocks Quick Tunnels; rename it while you use this.
- Only the phone port is tunneled. Never tunnel 8080: it has no password.

## Website sync

Optional. Without it, everything else still works.

Copy `.env.example` to `.env` and fill in:

| Variable | Where to get it |
| --- | --- |
| `FIREBASE_API_KEY` | Firebase console, Project settings (web app config) |
| `FIREBASE_DATABASE_URL` | Firebase console, Realtime Database |
| `FIREBASE_EMAIL`, `FIREBASE_PASSWORD` | A Firebase Authentication user made only for this app |
| `FIREBASE_MATCH_ID` | The key under `matches/` for the match being broadcast |

It writes to `matches/<id>`: `homeScore`, `awayScore`, `status` (`LIVE` once the clock runs, `FINISHED` at Full-Time) and `stats/` (`possession`, `shots`, `shotsOnTarget`, `fouls`, `corners`, each `[home, away]`). Goal and card events are not written.

Safety rules in `cloud.js`:

- It never creates or deletes a match.
- It writes nothing to a match that is already `FINISHED` when the server first reads it.
- Untouched values (0-0, zero counts, 50-50) do not overwrite what the website already has.
- Changing `FIREBASE_MATCH_ID` starts a clean match instead of carrying the old one over.

For a rehearsal, create a throwaway match on the website and use its ID.

## Behaviour worth knowing

- A reloaded dashboard restores the match, including a running clock. A second dashboard follows the first. After a disconnect, the latest edit wins.
- A reloaded overlay does not replay old banners. A goal, sub or card made while disconnected plays on reconnect.
- The match is saved to `state.json` and restored after a restart if under 6 hours old.
- Changing period clears stoppage time. Only **Reset Clock** zeroes the clock.
- Banners that fire together stack instead of covering each other.

## Settings

| Variable | Default | Notes |
| --- | --- | --- |
| `BROADCAST_PORT` | 8080 | The HTML pages expect 8080, so change them too |
| `BROADCAST_PHONE_PORT` | 8787 | Set it in the shell for both `npm start` and `npm run tunnel` (the tunnel does not read `.env`) |
| `BROADCAST_STATE_FILE` | `state.json` | Saved match |
| `BROADCAST_GOALS_FILE` | `goals.json` | Tournament goal record |
| `BROADCAST_SPONSORS_DIR` | `sponsors/` | The overlay only loads files from `sponsors/` |
| `BROADCAST_KEYS_FILE` | `phone-keys.json` | Phone link keys |
| `BROADCAST_KEY_POSSESSION`, `BROADCAST_KEY_STATS` | random | Fixed keys, must differ |
| `BROADCAST_ENV_FILE` | `.env` | Settings file read by the server |
| `CLOUDFLARED_PATH` | none | Path to `cloudflared` |

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Dashboard controls are greyed out or do nothing | The server is not running: `npm start` |
| Phone says "use the dashboard first" | Press any dashboard control |
| Phone says "wrong key" | The link is old. Send the current one |
| Old match appears | Restart with `npm start -- --fresh` |
| Server exits on start | The port is in use. Close the other program or change the port |
| `[cloud] cloud sync off` | `.env` is missing or incomplete; the message lists what is missing |
| `[cloud] match does not exist` | Check `FIREBASE_MATCH_ID`, then restart |
| `[cloud] match is already FINISHED` | Set it back on the website, then restart |

## For AI agents and contributors

- Run `npm test` before and after a change. Tests use temporary files and a stand-in Firebase. When spawning the server in a test, set every `BROADCAST_*` path and port and `FIREBASE_MATCH_ID`, so a real `.env` is never used.
- **Never commit** `.env`, `phone-keys.json` or `state.json`, and never put their values in code, docs or commit messages. This repository is public.
- State is one flat JSON object. The dashboard owns most of it; the server owns the stats fields once phones have changed them (`statsRev`).
- Message flags: `replay` means restored state (fire no banners), `empty` means nothing is stored, `fresh` means a saved match was discarded.
- `goalTrigger`, `subTrigger` and `cardTrigger` are timestamps; a new value fires a banner.
- `shots1` / `shots2` are shots **on target**. `shotsTotal1` / `shotsTotal2` are all shots.
- A client that connects with the WebSocket subprotocol `dashboard` also receives one `{"type":"roster"}` message (squads and earlier goals). It is not part of the match state.
- To add a field: add it to `state` in `dashboard.html`, restore it in the dashboard UI, render it in `overlay.html`. If a phone can change it, add it to `STAT_FIELDS` in `server.js`; for the website, add it in `cloud.js`.
- WebSocket connections from web pages are refused, except `http://absolute`, which is how OBS loads a local file. Do not remove that exception.
- The server must stay bound to `127.0.0.1`. The phone port must expose nothing beyond its two pages and API.

## Open work

- The match website does not yet show shots on target or corners, or stats in its live section. See `WEBSITE-STATS.md`.
- Not yet rehearsed with a live YouTube stream, a real phone on mobile data, or the real Firebase project.
- The local WebSocket port has no password, so any program on the computer can connect.
- Goal and card events are not sent to the website.
- The website team rosters have no photos or bios yet, and few positions.

## License

ISC
