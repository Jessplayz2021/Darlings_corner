// The page's drops.js, run in a sandbox with a tiny fake DOM (like sw.test.mjs does for sw.js): her would-you-rather
// pick is sent to POST /drops/answer, kept for a retry if it doesn't get through, and the card says it is saved.
// Only the obviously fake sample bank is used, and fetch is always a fake: nothing leaves the test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../../drops.js', import.meta.url), 'utf8');
const sample = JSON.parse(await readFile(new URL('./sample-bank.json', import.meta.url), 'utf8'));
const WYR = sample.drops.find(d => d.type === 'wyr');
const WORKER = 'https://darling-christmas.example.workers.dev';
const DAY = '2027-01-12';
const DISCLOSURE = 'Your pick gets saved so I can see which one you chose 💜';

// Just enough of a DOM for drops.js: elements with children, classes, attributes, text and click listeners.
class FakeElement {
  constructor(tag) {
    Object.assign(this, { tagName: tag.toUpperCase(), children: [], attributes: {}, listeners: {}, className: '', ownText: '', hidden: false, parent: null });
    this.style = { setProperty() {} };
  }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    const set = list => { this.className = list.join(' '); };
    return {
      add: (...c) => set([...new Set([...names(), ...c])]),
      remove: (...c) => set(names().filter(n => !c.includes(n))),
      toggle: (c, on = !names().includes(c)) => { if (on) set([...new Set([...names(), c])]); else set(names().filter(n => n !== c)); return on; },
      contains: c => names().includes(c)
    };
  }
  get firstChild() { return this.children[0] ?? null; }
  get isConnected() { return true; }
  get textContent() { return this.ownText + this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''); }
  set textContent(value) { this.children = []; this.ownText = String(value); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  append(...nodes) { for (const n of nodes) { if (typeof n !== 'string') n.parent = this; this.children.push(n); } }
  replaceChildren(...nodes) { this.children = []; this.ownText = ''; this.append(...nodes); }
  contains(node) { for (let n = node; n; n = n.parent) if (n === this) return true; return false; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  focus() {}
  remove() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { top: 0, width: 0, height: 0 }; }
  click() { for (const fn of this.listeners.click || []) fn({ preventDefault() {} }); }
  all(className) {
    const found = [];
    for (const c of this.children) if (typeof c !== 'string') { if (c.classList.contains(className)) found.push(c); found.push(...c.all(className)); }
    return found;
  }
}

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); };

// Loads drops.js on a page whose localStorage is `saved` (shared between loads, like a phone). answer(body) decides
// what POST /drops/answer does: return a status, or throw to act offline.
async function loadPage(saved, answer = () => 200) {
  const calls = [];
  const panels = { today: new FakeElement('section'), 'drops-today': new FakeElement('div'), 'drops-all': new FakeElement('div') };
  const document = {
    getElementById: id => panels[id] ?? null,
    createElement: tag => new FakeElement(tag),
    addEventListener() {},
    activeElement: null,
    visibilityState: 'visible'
  };
  const fetch = async (url, options = {}) => {
    calls.push({ url, ...options });
    if (url === `${WORKER}/drops/today`) {
      return { status: 200, ok: true, json: async () => ({ date: DAY, day: { date: DAY, drop: WYR } }) };
    }
    if (url === `${WORKER}/drops/answer`) {
      const status = await answer(JSON.parse(options.body));
      return { status, ok: status >= 200 && status < 300, json: async () => ({}) };
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const localStorage = {
    getItem: key => (saved.has(key) ? saved.get(key) : null),
    setItem: (key, value) => saved.set(key, String(value)),
    removeItem: key => saved.delete(key)
  };
  vm.runInNewContext(source, {
    document, fetch, localStorage, console: { warn() {}, log() {} }, setTimeout, setInterval, clearInterval, requestAnimationFrame: () => {},
    PUSH_WORKER_URL: WORKER, location: { hash: '' },
    window: { matchMedia: () => ({ matches: true }), scrollY: 0, scrollTo() {}, devicePixelRatio: 1 }
  });
  await settle();
  const panel = panels['drops-today'];
  return {
    calls,
    answers: () => calls.filter(c => c.url === `${WORKER}/drops/answer`),
    option: letter => panel.all('wyr-option')[letter === 'a' ? 0 : 1],
    panel,
    progress: () => JSON.parse(saved.get('drops-progress'))[`${DAY}:${WYR.id}`]
  };
}

test('the card says her pick gets saved, before and after she picks', async () => {
  const page = await loadPage(new Map());
  assert.equal(page.panel.all('wyr-note').length, 1);
  assert.equal(page.panel.all('wyr-note')[0].textContent, DISCLOSURE);
  assert.deepEqual(page.answers(), [], 'nothing is sent before she picks');
  page.option('a').click();
  await settle();
  assert.equal(page.panel.all('wyr-note')[0].textContent, DISCLOSURE);
  assert.doesNotMatch(source, /\.(innerHTML|outerHTML)\b|insertAdjacentHTML/, 'the page builds DOM with el(), never HTML');
});

test('a pick is sent as JSON with the date, id and choice, and our word if there is one', async () => {
  const saved = new Map([['drops-word', 'Sample Word 💜']]);
  const page = await loadPage(saved);
  page.option('b').click();
  await settle();
  const [sent] = page.answers();
  assert.equal(page.answers().length, 1);
  assert.equal(sent.method, 'POST');
  assert.deepEqual(JSON.parse(sent.body), { date: DAY, id: WYR.id, choice: 'b' });
  assert.equal(sent.headers['Content-Type'], 'application/json');
  assert.equal(sent.headers['X-Our-Word'], encodeURIComponent('Sample Word 💜'));
  assert.deepEqual([page.progress().choice, page.progress().sent], ['b', 'b']);
  assert.equal(page.option('b').getAttribute('aria-pressed'), 'true');

  const again = await loadPage(saved);
  assert.deepEqual(again.answers(), [], 'once it got through, it isn\'t sent again');
});

test('offline: the pick still shows, is kept as not sent, and goes the next time the card is drawn', async () => {
  const saved = new Map();
  const offline = await loadPage(saved, () => { throw new TypeError('Failed to fetch'); });
  offline.option('a').click();
  await settle();
  assert.equal(offline.answers().length, 1);
  assert.equal(offline.option('a').getAttribute('aria-pressed'), 'true', 'the UI doesn\'t wait for it');
  assert.equal(offline.panel.all('drop-reply')[0].textContent, WYR.replyA);
  assert.deepEqual([offline.progress().choice, offline.progress().sent], ['a', undefined]);

  const server = await loadPage(saved, () => 503);
  assert.equal(server.answers().length, 1, 'tried again on the next visit');
  assert.equal(server.progress().sent, undefined, 'a 503 is tried again too');

  const back = await loadPage(saved);
  assert.deepEqual(back.answers().map(c => JSON.parse(c.body)), [{ date: DAY, id: WYR.id, choice: 'a' }]);
  assert.equal(back.progress().sent, 'a');
  assert.deepEqual((await loadPage(saved)).answers(), []);
});

test('changing her mind sends the new pick, after the one already on its way', async () => {
  const saved = new Map();
  let release;
  const slow = new Promise(r => { release = r; });
  const bodies = [];
  const page = await loadPage(saved, async body => { bodies.push(body.choice); if (bodies.length === 1) await slow; return 200; });
  page.option('a').click();
  await settle();
  page.option('b').click();
  await settle();
  assert.deepEqual(bodies, ['a'], 'one at a time');
  release();
  await settle();
  assert.deepEqual(bodies, ['a', 'b'], 'then the newer pick, so it lands last');
  assert.deepEqual([page.progress().choice, page.progress().sent], ['b', 'b']);
});

test('a pick the Worker turns down for good (400, 404) isn\'t retried forever', async () => {
  const saved = new Map();
  const page = await loadPage(saved, () => 404);
  page.option('a').click();
  await settle();
  assert.equal(page.answers().length, 1);
  assert.deepEqual((await loadPage(saved)).answers(), []);
});
