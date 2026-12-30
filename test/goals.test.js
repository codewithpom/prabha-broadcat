const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadPage } = require('./harness');
const { createLedger } = require('../roster');

const roster = {
  type: 'roster', tally: { p1: 2 },
  teams: [{ id: 't', name: 'RKM Testpur', logo: 'https://x.test/l.png', players: [{ id: 'p1', name: 'Arun Das', position: 'Forward', photo: '', bio: 'Captain' }] }],
};

async function dashboard() {
  const p = await loadPage('dashboard.html');
  p.socket.open();
  p.socket.receive({ replay: true, empty: true });
  p.socket.receive(roster);
  p.el('squad1').value = 't';
  p.w.pickSquad(1);
  return p;
}
const score = (p) => { p.el('scorer1').value = 'p1'; p.w.changeScore('score1', 1); return p.socket.sent.at(-1); };

test('picking a scorer sends their details and both goal counts', async () => {
  const p = await dashboard();
  const msg = score(p);
  assert.equal(msg.team1, 'TESTP');
  assert.deepEqual([msg.goalScorer, msg.goalScorerPosition, msg.goalScorerBio, msg.goalMatchCount, msg.goalTournamentCount], ['Arun Das', 'Forward', 'Captain', 1, 3]);
  assert.deepEqual([score(p).goalMatchCount, p.state().goalTournamentCount], [2, 4]);
});

test('taking a goal off also takes it off the record', async () => {
  const p = await dashboard();
  score(p);
  score(p);
  p.w.changeScore('score1', -1);
  assert.equal(p.state().goals.length, 1);
  assert.equal(score(p).goalMatchCount, 2);
});

test('the overlay shows the scorer card, hides what it lacks, and clears the sponsor', async () => {
  const p = await loadPage('overlay.html');
  p.socket.receive({ team1: 'AAA', team2: 'BBB', score1: 1, score2: 0, goalTrigger: 5, goalTeam: 'team1', goalScorer: 'Arun Das', goalMatchCount: 1, goalMinute: 12 });
  assert.equal(p.text('goal-team-name'), 'Arun Das');
  assert.equal(p.text('goal-monogram'), 'AD');
  assert.match(p.text('goal-kicker'), /AAA.*12'/);
  assert.equal(p.el('goal-match-box').style.display, 'flex');
  assert.equal(p.el('goal-total-box').style.display, 'none');
  assert.ok(p.w.document.body.classList.contains('goal-live'));
});

test('the goal record counts other matches once and survives a restart', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'goals-')), 'goals.json');
  const ledger = createLedger(file);
  ledger.record('m1', [{ playerId: 'p1' }, { playerId: 'p1' }, { playerId: '' }]);
  ledger.record('m1', [{ playerId: 'p1' }, { playerId: 'p1' }]);
  ledger.record('m2', [{ playerId: 'p1' }]);
  assert.deepEqual(createLedger(file).tally('m2'), { p1: 2 });
  ledger.record('m1', []);
  assert.deepEqual(createLedger(file).tally(''), { p1: 1 });
});
