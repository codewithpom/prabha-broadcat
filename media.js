'use strict';
// Adverts for the dashboard: your own files in sponsors/, plus the sponsors listed on the website.
const fs = require('fs');
const path = require('path');

const VIDEO = /\.(mp4|webm)$/i;
const MEDIA = /\.(png|jpe?g|webp|gif|svg|mp4|webm)$/i;
const EMBEDDED = /^data:image\/(png|jpeg|webp|gif);base64,(.+)$/;
const WEB_PREFIX = 'web-'; // files this module writes itself, not listed as your own ads
const MAX_AGE = 60 * 1000;
const fileUrl = (name) => `sponsors/${encodeURIComponent(name)}`;

function createMedia(databaseUrl, dir, log) {
  let website = [];
  let loadedAt = 0;

  // Logos stored inside the database are saved as files, so match messages stay small.
  function toSrc(logo, id) {
    if (/^https?:\/\//i.test(logo)) return logo;
    const found = EMBEDDED.exec(logo);
    if (!found) return '';
    const name = `${WEB_PREFIX}${id.replace(/[^\w-]/g, '_')}.${found[1] === 'jpeg' ? 'jpg' : found[1]}`;
    fs.writeFileSync(path.join(dir, name), Buffer.from(found[2], 'base64'));
    return fileUrl(name);
  }

  async function loadWebsite() {
    if (!databaseUrl || Date.now() - loadedAt < MAX_AGE) return;
    try {
      const res = await fetch(`${databaseUrl.replace(/\/+$/, '')}/sponsors.json`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      website = Object.entries((await res.json()) || {})
        .filter(([, s]) => s && typeof s === 'object' && s.name)
        .map(([key, s]) => ({
          name: String(s.name), tier: String(s.tier || ''), kind: 'logo',
          src: toSrc(String(s.logoUrl || ''), String(s.id || key)),
        }));
      loadedAt = Date.now();
    } catch (err) {
      log('[media] could not load website sponsors; keeping what was loaded before');
    }
  }

  return async function list() {
    fs.mkdirSync(dir, { recursive: true });
    await loadWebsite();
    const own = fs.readdirSync(dir)
      .filter((f) => MEDIA.test(f) && !f.startsWith(WEB_PREFIX))
      .sort()
      .map((f) => ({ name: f, tier: '', kind: VIDEO.test(f) ? 'video' : 'image', src: fileUrl(f) }));
    return [...own, ...website];
  };
}

module.exports = { createMedia };
