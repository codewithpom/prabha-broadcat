'use strict';
// Team squads for the dashboard (read from the website's public database) and the tournament goal record.
const fs = require('fs');

const MAX_AGE = 60 * 1000;
const rows = (v) => (v && typeof v === 'object' ? Object.entries(v).filter(([, x]) => x && typeof x === 'object') : []);
const str = (v) => (typeof v === 'string' ? v : '');

function toTeams(raw) {
  return rows(raw).map(([key, t]) => ({
    id: str(t.id) || key,
    name: str(t.name) || key,
    logo: str(t.logo),
    players: rows(t.roster).map(([k, p]) => ({
      id: str(p.id) || `${key}/${k}`, name: str(p.name), position: str(p.position), photo: str(p.photo), bio: str(p.bio),
    })).filter((p) => p.name),
  }));
}

function createRoster(databaseUrl, log) {
  let teams = [];
  let loadedAt = 0;
  return async function load() {
    if (!databaseUrl || Date.now() - loadedAt < MAX_AGE) return teams;
    try {
      const res = await fetch(`${databaseUrl.replace(/\/+$/, '')}/teams.json`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      teams = toTeams(await res.json());
      loadedAt = Date.now();
    } catch (err) {
      log('[roster] could not load squads; keeping what was loaded before');
    }
    return teams;
  };
}

// One list of scorer ids per match, so undo and restarts never count a goal twice.
function createLedger(file) {
  let matches = {};
  try {
    matches = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Could not read the goal record:', err.message);
  }
  return {
    record(key, goals) {
      if (!key || !Array.isArray(goals)) return;
      const ids = goals.map((g) => g && g.playerId).filter(Boolean);
      if (JSON.stringify(ids) === JSON.stringify(matches[key] || [])) return;
      if (ids.length) matches[key] = ids;
      else delete matches[key];
      try {
        fs.writeFileSync(file, JSON.stringify(matches));
      } catch (err) {
        console.error('Could not save the goal record:', err.message);
      }
    },
    // Goals per player in every match except the current one.
    tally(exceptKey) {
      const out = {};
      for (const [key, ids] of Object.entries(matches)) {
        if (key === exceptKey) continue;
        for (const id of ids) out[id] = (out[id] || 0) + 1;
      }
      return out;
    },
  };
}

module.exports = { createRoster, createLedger };
