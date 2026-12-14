// POST /drops/answer: her would-you-rather pick, saved as "answer:<date>" and never served back.
// Only the obviously fake sample bank (sample-bank.json) is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ALLOWED_ORIGIN, ANSWER_PREFIX, DROP_BANK_KEY, DROP_PREFIX, MAX_ANSWER_BYTES, handleRequest } from '../index.js';
import { testEnv } from './helpers.mjs';

const sample = JSON.parse(await readFile(new URL('./sample-bank.json', import.meta.url), 'utf8'));
const WYR = sample.drops.find(d => d.type === 'wyr');
const DAY = '2027-01-12'; // January: UK time is UTC
const NOON = `${DAY}T12:00:00Z`;

// A test env with the sample bank, a would-you-rather on DAY (and a note the day before), counting KV puts.
async function answerEnv(overrides = {}) {
  const { env } = await testEnv({ LOVE_SEED: 'a-test-only-drops-seed', ...overrides });
  await env.SUBS.put(DROP_BANK_KEY, JSON.stringify(sample));
  await env.SUBS.put(DROP_PREFIX + DAY, JSON.stringify({ id: WYR.id }), { metadata: { id: WYR.id } });
  await env.SUBS.put(DROP_PREFIX + '2027-01-11', JSON.stringify({ id: 'sample-note-1' }), { metadata: { id: 'sample-note-1' } });
  const { put } = env.SUBS;
  env.SUBS.puts = [];
  env.SUBS.put = async (key, value, options) => { env.SUBS.puts.push(key); return put(key, value, options); };
  return env;
}

function answerRequest(body, { origin = ALLOWED_ORIGIN, method = 'POST', word, type = 'application/json', path = '/drops/answer' } = {}) {
  const headers = {};
  if (origin) headers.Origin = origin;
  if (word !== undefined) headers['X-Our-Word'] = word;
  if (type && method === 'POST') headers['Content-Type'] = type;
  const init = { method, headers };
  if (method === 'POST' && body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
  return new Request(`https://darling-christmas.example.workers.dev${path}`, init);
}
async function post(env, body, at = NOON, options) {
  const response = await handleRequest(answerRequest(body, options), env, { now: () => Date.parse(at) });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}
const saved = (env, date = DAY) => { const raw = env.SUBS.store.get(ANSWER_PREFIX + date); return raw === undefined ? undefined : JSON.parse(raw); };

test('a pick is saved as answer:<date> with both options and the picked text, so it reads on its own', async () => {
  const env = await answerEnv();
  const r = await post(env, { date: DAY, id: WYR.id, choice: 'b' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true });
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), ALLOWED_ORIGIN);
  assert.equal(r.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(saved(env), { date: DAY, id: WYR.id, choice: 'b', a: WYR.a, b: WYR.b, picked: WYR.b, at: new Date(NOON).toISOString() });
  assert.deepEqual(r.body, { ok: true }, 'the answer itself is never sent back');
});

test('changing her mind overwrites the answer; the same pick again writes nothing', async () => {
  const env = await answerEnv();
  assert.equal((await post(env, { date: DAY, id: WYR.id, choice: 'a' })).status, 200);
  assert.equal(saved(env).picked, WYR.a);
  assert.equal((await post(env, { date: DAY, id: WYR.id, choice: 'b' }, `${DAY}T13:00:00Z`)).status, 200);
  assert.deepEqual([saved(env).choice, saved(env).picked, saved(env).at], ['b', WYR.b, `${DAY}T13:00:00.000Z`]);
  env.SUBS.puts.length = 0;
  assert.equal((await post(env, { date: DAY, id: WYR.id, choice: 'b' }, `${DAY}T14:00:00Z`)).status, 200);
  assert.deepEqual(env.SUBS.puts, []);
  assert.equal(saved(env).at, `${DAY}T13:00:00.000Z`);
});

test('a past day\'s would-you-rather can still be answered', async () => {
  const env = await answerEnv();
  await env.SUBS.put(DROP_PREFIX + '2027-01-01', JSON.stringify({ id: WYR.id }), { metadata: { id: WYR.id } });
  assert.equal((await post(env, { date: '2027-01-01', id: WYR.id, choice: 'a' })).status, 200);
  assert.equal(saved(env, '2027-01-01').choice, 'a');
});

test('the wrong id, a day with no drop, a drop that isn\'t a would-you-rather or has gone: refused, nothing saved', async () => {
  const env = await answerEnv();
  const wrong = await post(env, { date: DAY, id: 'sample-quiz-1', choice: 'a' });
  assert.deepEqual([wrong.status, wrong.body.error], [400, 'that isn\'t that day\'s drop']);
  const none = await post(env, { date: '2027-01-05', id: WYR.id, choice: 'a' });
  assert.deepEqual([none.status, none.body.error], [404, 'no drop that day']);
  const note = await post(env, { date: '2027-01-11', id: 'sample-note-1', choice: 'a' });
  assert.deepEqual([note.status, note.body.error], [400, 'that drop isn\'t a would-you-rather']);
  await env.SUBS.put(DROP_BANK_KEY, JSON.stringify({ ...sample, drops: sample.drops.filter(d => d.type !== 'wyr') }));
  const gone = await post(env, { date: DAY, id: WYR.id, choice: 'a' });
  assert.deepEqual([gone.status, gone.body.error], [404, 'that drop has gone']);
  await env.SUBS.delete(DROP_BANK_KEY);
  assert.equal((await post(env, { date: DAY, id: WYR.id, choice: 'a' })).status, 404, 'no bank');
  assert.equal([...env.SUBS.store.keys()].filter(k => k.startsWith(ANSWER_PREFIX)).length, 0);
});

test('a later day, or today before 08:00 UK, is refused; today from 08:00 is fine (GMT and BST)', async () => {
  const env = await answerEnv();
  await env.SUBS.put(DROP_PREFIX + '2027-01-13', JSON.stringify({ id: WYR.id }), { metadata: { id: WYR.id } });
  const future = await post(env, { date: '2027-01-13', id: WYR.id, choice: 'a' });
  assert.deepEqual([future.status, future.body.error], [400, 'that day hasn\'t unlocked yet']);
  assert.equal((await post(env, { date: '2099-01-01', id: WYR.id, choice: 'a' })).status, 400);
  assert.equal((await post(env, { date: DAY, id: WYR.id, choice: 'a' }, `${DAY}T07:59:00Z`)).status, 400);
  assert.equal(saved(env), undefined);
  assert.equal((await post(env, { date: DAY, id: WYR.id, choice: 'a' }, `${DAY}T08:00:00Z`)).status, 200);

  await env.SUBS.put(DROP_PREFIX + '2027-07-15', JSON.stringify({ id: WYR.id }), { metadata: { id: WYR.id } });
  assert.equal((await post(env, { date: '2027-07-15', id: WYR.id, choice: 'a' }, '2027-07-15T06:59:00Z')).status, 400, '07:59 BST');
  assert.equal((await post(env, { date: '2027-07-15', id: WYR.id, choice: 'a' }, '2027-07-15T07:00:00Z')).status, 200, '08:00 BST');
});

test('a bad choice, date or id is refused before any KV is touched', async () => {
  const env = await answerEnv();
  let reads = 0;
  const { get } = env.SUBS;
  env.SUBS.get = async key => { reads++; return get(key); };
  for (const choice of ['c', 'A', '', 1, null, undefined, ['a']]) {
    const r = await post(env, { date: DAY, id: WYR.id, choice });
    assert.deepEqual([r.status, r.body.error], [400, 'choice must be a or b'], String(choice));
  }
  for (const date of ['2027-1-12', '12-01-2027', '2027-02-30', '2027-13-01', 20270112, '', undefined]) {
    assert.equal((await post(env, { date, id: WYR.id, choice: 'a' })).body.error, 'bad date', String(date));
  }
  for (const id of ['Sample-WYR', '../drops:bank', '', 7, 'x'.repeat(41)]) {
    assert.equal((await post(env, { date: DAY, id, choice: 'a' })).body.error, 'bad id', String(id));
  }
  assert.equal(reads, 0);
  assert.deepEqual(env.SUBS.puts, []);
});

test('the body must be small JSON: too big, not JSON, not an object or the wrong type are refused', async () => {
  const env = await answerEnv();
  const big = await post(env, JSON.stringify({ date: DAY, id: WYR.id, choice: 'a', pad: 'x'.repeat(MAX_ANSWER_BYTES) }));
  assert.equal(big.status, 413);
  assert.equal(big.headers.get('Access-Control-Allow-Origin'), ALLOWED_ORIGIN);
  assert.equal((await post(env, 'not json')).status, 400);
  assert.equal((await post(env, '')).status, 400);
  assert.equal((await post(env, [DAY, WYR.id, 'a'])).body.error, 'not an object');
  assert.equal((await post(env, 'null')).body.error, 'not an object');
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'application/jsonp', null]) {
    assert.equal((await post(env, { date: DAY, id: WYR.id, choice: 'a' }, NOON, { type })).status, 415, String(type));
  }
  assert.equal((await post(env, { date: DAY, id: WYR.id, choice: 'a' }, NOON, { type: 'application/json; charset=utf-8' })).status, 200);
});

test('with DROPS_WORD set it needs our word; without it, no word is needed', async () => {
  const env = await answerEnv({ DROPS_WORD: 'Sample Word 💜' });
  for (const word of [undefined, '', 'wrong', '%E0%A4%A']) {
    const r = await post(env, { date: DAY, id: WYR.id, choice: 'a' }, NOON, { word });
    assert.equal(r.status, 401, String(word));
    assert.equal(r.headers.get('Access-Control-Allow-Origin'), ALLOWED_ORIGIN, 'the site can read the 401');
  }
  assert.equal(saved(env), undefined);
  assert.equal((await post(env, { date: DAY, id: WYR.id, choice: 'a' }, NOON, { word: encodeURIComponent(' sample word 💜') })).status, 200);
  const open = await answerEnv({ DROPS_WORD: '' });
  assert.equal((await post(open, { date: DAY, id: WYR.id, choice: 'a' })).status, 200);
});

test('only POST from the site: other origins and methods are refused, and answers can\'t be read back', async () => {
  const env = await answerEnv();
  for (const origin of ['https://evil.example', 'http://darling.jsspec.uk', 'https://darling.jsspec.uk.evil.example', null]) {
    const r = await post(env, { date: DAY, id: WYR.id, choice: 'a' }, NOON, { origin });
    assert.equal(r.status, 403, String(origin));
    assert.equal(r.headers.get('Access-Control-Allow-Origin'), null);
  }
  assert.equal(saved(env), undefined);
  assert.equal((await post(env, { date: DAY, id: WYR.id, choice: 'a' })).status, 200);
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const r = await post(env, undefined, NOON, { method });
    assert.equal(r.status, 405, method);
    assert.equal(r.headers.get('Allow'), 'POST, OPTIONS');
    assert.ok(!JSON.stringify(r.body).includes(WYR.a));
  }
  for (const path of ['/answers', '/drops/answers', `/drops/answer/${DAY}`, `/answer:${DAY}`]) {
    assert.equal((await post(env, undefined, NOON, { method: 'GET', path })).status, 404, path);
  }
  for (const path of ['/drops', '/drops/today']) {
    const r = await post(env, undefined, NOON, { method: 'GET', path });
    assert.equal(r.status, 200);
    assert.ok(!JSON.stringify(r.body).includes('picked'), `${path} never carries the answer`);
  }
});

test('CORS: the preflight allows POST with Content-Type and X-Our-Word, for the site only', async () => {
  const env = await answerEnv();
  const ok = await post(env, undefined, NOON, { method: 'OPTIONS' });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), ALLOWED_ORIGIN);
  assert.match(ok.headers.get('Access-Control-Allow-Methods'), /\bPOST\b/);
  assert.match(ok.headers.get('Access-Control-Allow-Headers'), /Content-Type/);
  assert.match(ok.headers.get('Access-Control-Allow-Headers'), /X-Our-Word/);
  for (const origin of ['https://evil.example', null]) {
    const bad = await post(env, undefined, NOON, { method: 'OPTIONS', origin });
    assert.equal(bad.status, 403, String(origin));
    assert.equal(bad.headers.get('Access-Control-Allow-Origin'), null);
  }
  const drops = await post(env, undefined, NOON, { method: 'OPTIONS', path: '/drops' });
  assert.doesNotMatch(drops.headers.get('Access-Control-Allow-Methods'), /POST/, 'GET /drops still allows only GET');
});
