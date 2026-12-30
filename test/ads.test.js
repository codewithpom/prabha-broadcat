const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadPage } = require('./harness');
const { createMedia } = require('../media');

const items = [{ name: 'ad.png', tier: '', kind: 'image', src: 'sponsors/ad.png' }];

test('the dashboard puts an advert on screen for a set time, and a goal ends it', async () => {
  const p = await loadPage('dashboard.html');
  p.socket.open();
  p.socket.receive({ replay: true, empty: true });
  p.socket.receive({ type: 'media', items });
  p.el('ad-pick').value = 'ad.png';
  p.el('ad-length').value = '10';
  p.w.showAd();
  const msg = p.socket.sent.at(-1);
  assert.deepEqual([msg.showAd, msg.ad.src, msg.adEndsAt], [true, 'sponsors/ad.png', p.clock.now + 10000]);
  p.w.changeScore('score1', 1);
  assert.equal(p.state().showAd, false);
});

test('the overlay shows a live advert and ignores one that has run out', async () => {
  const p = await loadPage('overlay.html');
  const base = { team1: 'A', team2: 'B', score1: 0, score2: 0, showAd: true, ad: items[0] };
  p.socket.receive({ ...base, adEndsAt: p.clock.now - 1, replay: true });
  assert.ok(!p.el('ad-screen').classList.contains('show'));
  p.socket.receive({ ...base, adEndsAt: p.clock.now + 5000 });
  assert.ok(p.el('ad-screen').classList.contains('show'));
  p.runTimeouts();
  assert.ok(!p.el('ad-screen').classList.contains('show'));
});

test('adverts are your files plus website sponsors, with stored logos saved as files', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-'));
  fs.writeFileSync(path.join(dir, 'my ad.mp4'), 'x');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
  t.mock.method(global, 'fetch', async () => ({ ok: true, json: async () => ({ s1: { name: 'Acme', tier: 'Gold', logoUrl: 'data:image/png;base64,aGk=' } }) }));
  const list = await createMedia('https://db.test', dir, () => {})();
  assert.deepEqual(list.map((m) => [m.name, m.kind, m.src]), [['my ad.mp4', 'video', 'sponsors/my%20ad.mp4'], ['Acme', 'logo', 'sponsors/web-s1.png']]);
  assert.equal(fs.readFileSync(path.join(dir, 'web-s1.png'), 'utf8'), 'hi');
});
