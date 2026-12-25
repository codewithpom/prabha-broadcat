const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./harness');

const base = {
  team1: 'AAA', team2: 'BBB', score1: 2, score2: 1, matchTimer: '12:34', matchPhase: '1ST',
  goalTrigger: 10, goalTeam: 'team1', goalScorer: 'Kim', subTrigger: 20, cardTrigger: 30,
  cardType: 'red', cardTeamTarget: 'team2', t1Cards: '', t2Cards: 'red', poss1: 50, poss2: 50,
};
const fired = (p) => ['goal', 'sub', 'card'].filter((n) => p.el(`${n}-banner`).classList.contains(`animate-${n}`));
const clear = (p) => ['goal', 'sub', 'card'].forEach((n) => p.el(`${n}-banner`).classList.remove(`animate-${n}`));

test('connects to 127.0.0.1', async () => {
  const p = await loadPage('overlay.html');
  assert.equal(p.socket.url, 'ws://127.0.0.1:8080');
});

test('replayed state renders without banners', async () => {
  const p = await loadPage('overlay.html');
  p.socket.receive({ ...base, replay: true });
  assert.deepEqual(fired(p), []);
  assert.equal(p.text('score1'), '2');
  assert.equal(p.text('timer'), '12:34');
  p.socket.receive(base); // same events again, live
  assert.deepEqual(fired(p), []);
});

test('new events after a replay still fire', async () => {
  const p = await loadPage('overlay.html');
  p.socket.receive({ ...base, replay: true });
  p.socket.receive({ ...base, score1: 3, goalTrigger: 11, subTrigger: 21, cardTrigger: 31 });
  assert.deepEqual(fired(p), ['goal', 'sub', 'card']);
});

test('a replay mid-session does not fire banners either', async () => {
  const p = await loadPage('overlay.html');
  p.socket.receive({ ...base, replay: true });
  clear(p);
  p.socket.receive({ ...base, score2: 4, goalTrigger: 99, replay: true });
  assert.deepEqual(fired(p), []);
});

test('a live first message still fires', async () => {
  const p = await loadPage('overlay.html');
  p.socket.receive(base);
  assert.deepEqual(fired(p), ['goal', 'sub', 'card']);
});

test('an empty greeting changes nothing', async () => {
  const p = await loadPage('overlay.html');
  p.socket.receive({ replay: true, empty: true });
  assert.equal(p.text('score1'), '0');
  assert.equal(p.text('team1-name'), 'SJC');
  assert.deepEqual(fired(p), []);
});

test('banners shown together never overlap, and free their spot when done', async () => {
  const p = await loadPage('overlay.html');
  p.socket.receive(base);
  const heights = { goal: 130, sub: 120, card: 110 };
  const lift = (n) => parseFloat(p.el(`${n}-banner`).style.getPropertyValue('--lift')) || 0;
  const spans = Object.entries(heights).map(([n, h]) => [lift(n), lift(n) + h]).sort((a, b) => a[0] - b[0]);
  assert.equal(spans[0][0], 0);
  assert.ok(spans[1][0] >= spans[0][1] && spans[2][0] >= spans[1][1], JSON.stringify(spans));

  const end = new p.w.Event('animationend', { bubbles: true });
  end.animationName = 'popGoal';
  p.el('goal-banner').dispatchEvent(end);
  assert.ok(!p.el('goal-banner').classList.contains('animate-goal'));
  p.socket.receive({ ...base, cardTrigger: 31 });
  assert.ok(lift('card') > 0, 'a running banner keeps its spot');
});
