const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./harness');

const EMPTY = { replay: true, empty: true };

async function live() {
  const p = await loadPage('dashboard.html');
  p.socket.open();
  p.socket.receive(EMPTY);
  return p;
}

// A match in progress, produced by operating a real dashboard.
async function midMatch() {
  const p = await live();
  p.el('t1').value = 'ABC'; p.w.updateTeams();
  p.el('goal-scorer').value = 'Kim';
  p.w.changeScore('score1', 1);
  p.w.toggleTimer();
  p.advance(600);
  p.w.adj('shots2', 1);
  p.w.updatePoss('60');
  p.el('stoppageMins').value = '4'; p.w.applyStoppage();
  p.el('sponsor-text').value = 'Acme'; p.w.toggleSponsor(true);
  p.w.updateFader('scorebugOpacity', 'fade-scorebug-val', '0.5');
  p.w.issueCard();
  return p;
}

test('connects to 127.0.0.1', async () => {
  const p = await live();
  assert.equal(p.socket.url, 'ws://127.0.0.1:8080');
});

test('a fresh dashboard does not send its defaults', async () => {
  const p = await live();
  assert.equal(p.socket.sent.length, 0);
});

test('a reloaded dashboard restores the match', async () => {
  const before = await midMatch();
  const stored = { ...before.socket.sent.at(-1), replay: true };

  const p = await loadPage('dashboard.html');
  p.clock.now = before.clock.now + 5000; // 5s spent reloading
  p.socket.open();
  p.socket.receive(stored);

  assert.equal(p.el('t1').value, 'ABC');
  assert.equal(p.text('score1-disp'), '1');
  assert.equal(p.text('d-shots2'), '1');
  assert.equal(p.text('d-poss1'), '60%');
  assert.equal(p.el('stoppageMins').value, '4');
  assert.equal(p.el('sponsor-text').value, 'Acme');
  assert.equal(p.el('fade-scorebug').value, '0.5');
  assert.equal(p.text('fade-scorebug-val'), '50%');
  assert.match(p.text('card-tally-t1'), /ABC: 1Y 0R/);
  assert.equal(p.text('timer-btn'), 'Pause Match');
  p.advance(0);
  assert.equal(p.text('time-display'), '10:05');
  assert.equal(p.state().score1, 1);
  assert.ok(!('replay' in p.state()));
  assert.ok(p.socket.sent.every((m) => m.score1 === 1), 'never sends a wiped score');
});

test('a dashboard with its own state resends it as a replay and ignores stale state', async () => {
  const p = await live();
  p.w.changeScore('score1', 1);
  p.socket.close();
  p.w.changeScore('score1', 1); // edited while offline
  p.runTimeouts();
  p.socket.open();
  assert.equal(p.socket.sent.length, 0, 'waits for the greeting');
  p.socket.receive({ ...p.state(), score1: 1, editedAt: 1, replay: true });

  assert.equal(p.state().score1, 2);
  assert.equal(p.socket.sent[0].score1, 2);
  assert.equal(p.socket.sent[0].replay, true);
});

test('clock follows real time, not the number of ticks', async () => {
  const p = await live();
  p.w.toggleTimer();
  p.advance(90); // one tick after 90s
  assert.equal(p.text('time-display'), '01:30');
});

test('pause and resume keep the elapsed time', async () => {
  const p = await live();
  p.w.toggleTimer();
  p.advance(30);
  p.w.toggleTimer();
  p.advance(100);
  assert.equal(p.text('timer-btn'), 'Resume Match');
  p.w.toggleTimer();
  p.advance(5);
  assert.equal(p.text('time-display'), '00:35');
});

test('stoppage time clears on a period change and on reset', async () => {
  const p = await live();
  p.el('stoppageMins').value = '3';
  p.w.applyStoppage();
  p.w.setPhase('HT');
  assert.equal(p.state().showStoppage, false);
  assert.equal(p.state().stoppageMinutes, 0);
  p.w.setPhase('2ND');
  p.w.applyStoppage();
  p.w.resetTimer();
  assert.equal(p.socket.sent.at(-1).showStoppage, false);
});

test('only Reset Clock zeroes the clock', async () => {
  const p = await live();
  p.w.toggleTimer();
  p.advance(120);
  p.w.setPhase('1ST');
  p.advance(0);
  assert.equal(p.text('time-display'), '02:00');
  p.w.resetTimer();
  assert.equal(p.text('time-display'), '00:00');
  assert.equal(p.text('timer-btn'), 'Start Match');
});

test('re-clicking the active period does not rewind it', async () => {
  const p = await live();
  p.w.setPhase('2ND');
  p.w.toggleTimer();
  p.advance(60);
  p.w.setPhase('2ND');
  p.advance(0);
  assert.equal(p.text('time-display'), '46:00');
});

test('button label does not stay on Halftime', async () => {
  const p = await live();
  p.w.setPhase('HT');
  assert.equal(p.text('timer-btn'), 'Halftime');
  p.w.setPhase('2ND');
  assert.equal(p.text('timer-btn'), 'Resume Match');
});

test('scorer box empties after a goal and Replay keeps the name', async () => {
  const p = await live();
  p.el('goal-scorer').value = 'Kim';
  p.el('goal-scorer-pos').value = 'ST';
  p.w.changeScore('score1', 1);
  assert.equal(p.el('goal-scorer').value, '');
  assert.equal(p.el('goal-scorer-pos').value, '');
  p.clock.now += 1000;
  p.w.replayGoal();
  assert.equal(p.socket.sent.at(-1).goalScorer, 'Kim');
  assert.equal(p.socket.sent.at(-1).goalScorerPosition, 'ST');
  p.w.changeScore('score2', 1);
  assert.equal(p.socket.sent.at(-1).goalScorer, '');
});

test('a second tab follows the first instead of reverting it', async () => {
  const p = await live();
  p.w.adj('shots1', 1);
  const sent = p.socket.sent.length;
  p.socket.receive({ ...p.state(), score1: 3 });
  assert.equal(p.text('score1-disp'), '3');
  assert.equal(p.socket.sent.length, sent, 'adopting does not echo');
  p.w.changeScore('score1', 1);
  assert.equal(p.socket.sent.at(-1).score1, 4);
});

test('restoring past the half-time cap sends the corrected clock', async () => {
  const before = await live();
  before.w.toggleTimer();
  before.advance(2670);
  const stored = { ...before.socket.sent.at(-1), replay: true };

  const p = await loadPage('dashboard.html');
  p.clock.now = before.clock.now + 60_000;
  p.socket.open();
  p.socket.receive(stored);
  assert.equal(p.socket.sent.at(-1).matchTimer, '45:00');
  assert.ok(!p.socket.sent.at(-1).replay);
});

test('a goal entered while disconnected still plays its banner', async () => {
  const p = await live();
  p.socket.close();
  p.w.changeScore('score1', 1);
  p.runTimeouts();
  p.socket.open();
  p.socket.receive(EMPTY);
  const [first, second] = p.socket.sent;
  assert.equal(first.replay, true);
  assert.equal(first.goalTrigger, 0);
  assert.equal(second.replay, undefined);
  assert.equal(second.goalTrigger, p.state().goalTrigger);
});

test('Penalties does not jump past the period cap', async () => {
  const p = await live();
  p.w.setPhase('2ND');
  p.w.toggleTimer();
  p.advance(2952);
  p.w.setPhase('PEN');
  assert.equal(p.text('time-display'), '90:00');
});

test('a period change resets the stoppage select', async () => {
  const p = await live();
  p.el('stoppageMins').value = '3';
  p.w.applyStoppage();
  p.w.setPhase('HT');
  assert.equal(p.el('stoppageMins').value, '0');
});

test('an emptied sponsor text survives a reload', async () => {
  const before = await live();
  before.el('sponsor-text').value = '';
  before.w.toggleSponsor(true);
  const p = await loadPage('dashboard.html');
  p.socket.open();
  p.socket.receive({ ...before.socket.sent.at(-1), replay: true });
  assert.equal(p.el('sponsor-text').value, '');
});

test('controls stay disabled until the server answers', async () => {
  const p = await loadPage('dashboard.html');
  assert.ok(p.w.document.body.hasAttribute('inert'));
  p.socket.open();
  assert.ok(p.w.document.body.hasAttribute('inert'));
  p.socket.receive(EMPTY);
  assert.ok(!p.w.document.body.hasAttribute('inert'));
  p.socket.close();
  assert.ok(!p.w.document.body.hasAttribute('inert'));
});

test('a reconnecting tab takes a newer edit and drops its older one', async () => {
  const p = await live();
  p.w.changeScore('score1', 1);
  p.socket.close();
  p.runTimeouts();
  p.socket.open();
  const before = p.socket.sent.length;
  p.socket.receive({ ...p.state(), score1: 5, editedAt: p.clock.now + 1000, replay: true });
  assert.equal(p.text('score1-disp'), '5');
  assert.equal(p.socket.sent.length, before);
});

test('an open tab does not bring the old match back after a fresh start', async () => {
  const p = await live();
  p.w.changeScore('score1', 1);
  p.socket.close();
  p.runTimeouts();
  p.socket.open();
  p.socket.receive({ ...EMPTY, fresh: true }); // the page reloads itself here
  assert.equal(p.socket.sent.length, 0);
});
