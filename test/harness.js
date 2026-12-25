const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

// APP_DIR lets the same tests run against another copy of the app (e.g. the original commit).
const APP_DIR = process.env.APP_DIR || path.join(__dirname, '..');

async function loadPage(file) {
  const sockets = [];
  const clock = { now: 1_000_000 };
  const intervals = new Map();
  const timeouts = [];
  let nextId = 1;

  class FakeSocket {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    open() { this.readyState = 1; this.onopen?.(); }
    receive(obj) { this.onmessage?.({ data: JSON.stringify(obj) }); }
    close() { this.readyState = 3; this.onclose?.(); }
  }

  const dom = new JSDOM(fs.readFileSync(path.join(APP_DIR, file), 'utf8'), {
    runScripts: 'dangerously',
    beforeParse(w) {
      w.WebSocket = FakeSocket;
      w.Date.now = () => clock.now;
      w.setInterval = (fn) => { intervals.set(nextId, fn); return nextId++; };
      w.clearInterval = (id) => { intervals.delete(id); };
      w.setTimeout = (fn) => { timeouts.push(fn); return nextId++; };
    },
  });
  const w = dom.window;
  await new Promise((resolve) => w.addEventListener('load', resolve));

  return {
    w,
    sockets,
    get socket() { return sockets.at(-1); },
    el: (id) => w.document.getElementById(id),
    text: (id) => w.document.getElementById(id).textContent,
    state: () => JSON.parse(w.eval('JSON.stringify(state)')),
    // Move time forward and fire each running interval once (as a throttled tab would).
    advance(secs) { clock.now += secs * 1000; [...intervals.values()].forEach((fn) => fn()); },
    runTimeouts() { timeouts.splice(0).forEach((fn) => fn()); },
    clock,
  };
}

module.exports = { loadPage, APP_DIR };
