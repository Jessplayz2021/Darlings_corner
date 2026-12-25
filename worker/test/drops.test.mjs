// Daily drops: picking each day's drop, the rare ones, the 08:00 unlock, the ping and the /drops endpoints.
// Only the obviously fake sample bank (sample-bank.json) and made-up banks of "Sample note N" are used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  ALLOWED_ORIGIN, DAILY_CRON, DROP_AVOID_RECENT, DROP_BANK_KEY, DROP_MARKER_PREFIX, DROP_PREFIX, LOVE_MARKER_PREFIX, MARKER_TTL_SECONDS,
  MAX_COLLECTION, dropForDay, handleRequest, handleScheduled, pickDrop, rareIsDue, rareRoll, rollIsRare, sendDailyDrop, subscriptionKey,
  unlockTime
} from '../index.js';
import { fakeSubscription, testEnv } from './helpers.mjs';

const PHONE = 'https://web.push.apple.com/darling';
const SEED = 'a-test-only-drops-seed';
const NEVER = 2 ** 32 - 1; // a roll that is never rare
const sample = JSON.parse(await readFile(new URL('./sample-bank.json', import.meta.url), 'utf8'));
const notes = (count, extra = {}) => ({
  version: 1, rareOdds: 1_000_000, rares: [],
  drops: Array.from({ length: count }, (_, i) => ({ id: `sample-note-${i + 1}`, type: 'note', title: `Sample note ${i + 1}`, body: 'Sample body.' })),
  ...extra
});
const isoDay = (start, i) => new Date(Date.parse(`${start}T00:00:00Z`) + i * 86400e3).toISOString().slice(0, 10);

// A test env with one saved phone, a fixed LOVE_SEED, the bank (unless null) and a KV that records puts and counts reads.
async function dropsEnv(bank = sample, overrides = {}) {
  const { env } = await testEnv({ LOVE_SEED: SEED, ...overrides });
  await env.SUBS.put(await subscriptionKey(PHONE), JSON.stringify(fakeSubscription(PHONE)));
  if (bank) await env.SUBS.put(DROP_BANK_KEY, typeof bank === 'string' ? bank : JSON.stringify(bank));
  const { put, get, list } = env.SUBS;
  Object.assign(env.SUBS, { puts: [], reads: [], lists: 0 });
  env.SUBS.put = async (key, value, options) => { env.SUBS.puts.push({ key, value, options }); return put(key, value, options); };
  env.SUBS.get = async key => { env.SUBS.reads.push(key); return get(key); };
  env.SUBS.list = async options => { if (options?.prefix === DROP_PREFIX) env.SUBS.lists++; return list(options); }; // drop lists only
  return env;
}
const resetCounts = env => Object.assign(env.SUBS, { puts: [], reads: [], lists: 0 });

function pushes(statusFor = () => 201) {
  const calls = [];
  return { calls, fetch: async url => { calls.push(url); const s = statusFor(url); return new Response(null, { status: s }); } };
}

function dropsRequest(path, { origin = ALLOWED_ORIGIN, method = 'GET', word } = {}) {
  const headers = {};
  if (origin) headers.Origin = origin;
  if (word !== undefined) headers['X-Our-Word'] = word;
  return new Request(`https://darling-christmas.example.workers.dev${path}`, { method, headers });
}
async function call(env, path, at, options) {
  const response = await handleRequest(dropsRequest(path, options), env, { now: () => Date.parse(at) });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

// Picks the drops for `count` days in a row from `start`, as the first visit after 08:00 each day would.
async function pickDays(env, bank, start, count) {
  const days = [];
  for (let i = 0; i < count; i++) days.push({ date: isoDay(start, i), ...(await dropForDay(env, isoDay(start, i), bank)) });
  return days;
}

// Every run of DAILY_CRON ("*/15 5-20 * * *") on a UTC day.
function cronRuns(utcDate) {
  const runs = [];
  for (let h = 5; h <= 20; h++) for (const m of [0, 15, 30, 45]) runs.push(Date.parse(`${utcDate}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`));
  return runs;
}

// ---------- unlocking at 08:00 UK ----------

for (const [season, date, utc0759, utc0800] of [
  ['GMT (January)', '2027-01-15', '2027-01-15T07:59:00Z', '2027-01-15T08:00:00Z'],
  ['BST (July)', '2027-07-15', '2027-07-15T06:59:00Z', '2027-07-15T07:00:00Z'],
  ['the day the clocks go forward', '2027-03-28', '2027-03-28T06:59:00Z', '2027-03-28T07:00:00Z'],
  ['the day the clocks go back', '2027-10-31', '2027-10-31T07:59:00Z', '2027-10-31T08:00:00Z']
]) {
  test(`${season}: today's drop is locked until 08:00 UK and opens at 08:00`, async () => {
    const env = await dropsEnv();
    resetCounts(env);
    const early = await call(env, '/drops/today', utc0759);
    assert.equal(early.status, 200);
    assert.deepEqual(early.body, { date, locked: true, unlocksAt: new Date(utc0800).toISOString(), now: new Date(utc0759).toISOString() });
    assert.equal(env.SUBS.puts.length, 0, 'nothing is picked before it unlocks');
    assert.equal(env.SUBS.lists, 0);
    assert.equal(unlockTime(date), new Date(utc0800).toISOString());
    const open = await call(env, '/drops/today', utc0800);
    assert.equal(open.body.date, date);
    assert.equal(open.body.day.date, date);
    assert.ok(sample.drops.some(d => d.id === open.body.day.drop.id));
    assert.deepEqual(env.SUBS.puts.map(p => p.key), [DROP_PREFIX + date]);
  });
}

test('just after UK midnight it is already the new day, locked until 08:00', async () => {
  const env = await dropsEnv();
  const { body } = await call(env, '/drops/today', '2027-07-15T23:30:00Z'); // 00:30 on 16 July in the UK
  assert.equal(body.date, '2027-07-16');
  assert.equal(body.locked, true);
});

// ---------- picking each day's drop ----------

test('no drop repeats until every drop has had a turn, then each round avoids the last 30 days', async () => {
  const bank = notes(80);
  const env = await dropsEnv(bank);
  const days = await pickDays(env, bank, '2027-01-01', 240);
  const ids = days.map(d => d.id);
  for (let round = 0; round < 3; round++) {
    assert.equal(new Set(ids.slice(round * 80, round * 80 + 80)).size, 80, `round ${round + 1} uses every drop once`);
  }
  for (let i = DROP_AVOID_RECENT; i < ids.length; i++) {
    assert.ok(!ids.slice(i - DROP_AVOID_RECENT, i).includes(ids[i]), `day ${i}: not one of the last ${DROP_AVOID_RECENT}`);
  }
});

test('a small bank still goes round fully, and never repeats the day before', async () => {
  const env = await dropsEnv(sample);
  const ids = (await pickDays(env, sample, '2027-01-01', 45)).map(d => d.id);
  for (let round = 0; round < 5; round++) assert.equal(new Set(ids.slice(round * 9, round * 9 + 9)).size, 9);
  for (let i = 1; i < ids.length; i++) assert.notEqual(ids[i], ids[i - 1]);
});

test('drops added to the bank later go first, and a one-drop bank still works', async () => {
  const env = await dropsEnv(notes(3));
  await pickDays(env, notes(3), '2027-01-01', 3);
  const bigger = notes(5);
  const next = await pickDays(env, bigger, '2027-01-04', 2);
  assert.deepEqual(next.map(d => d.id).sort(), ['sample-note-4', 'sample-note-5']);
  assert.equal(pickDrop(notes(1), [{ id: 'sample-note-1' }, { id: 'sample-note-1' }], 12345), 'sample-note-1');
});

test('the same secret and dates give the same drops; another secret gives different ones', async () => {
  const run = async overrides => (await pickDays(await dropsEnv(sample, overrides), sample, '2027-01-01', 9)).map(d => d.id);
  const a = await run();
  assert.deepEqual(await run(), a);
  assert.notDeepEqual(await run({ LOVE_SEED: 'another-test-seed' }), a);
  const vapidOnly = await dropsEnv(sample, { LOVE_SEED: undefined });
  assert.equal((await dropForDay(vapidOnly, '2027-01-01', sample)).id.startsWith('sample-'), true, 'falls back to the VAPID key');
});

test('a day keeps its drop for good: asking again, or editing the bank, never changes it', async () => {
  const env = await dropsEnv();
  const first = await dropForDay(env, '2027-01-10', sample);
  resetCounts(env);
  assert.deepEqual(await dropForDay(env, '2027-01-10', sample), first);
  assert.equal(env.SUBS.puts.length, 0);
  assert.equal(env.SUBS.lists, 0, 'a saved day is one read');
  const edited = { ...sample, rareOdds: 2, drops: sample.drops.filter(d => d.id !== first.id).reverse() };
  assert.deepEqual(await dropForDay(env, '2027-01-10', edited), first);
  assert.equal(env.SUBS.meta.get(DROP_PREFIX + '2027-01-10').id, first.id, 'kept in the key metadata too');
  assert.equal(env.SUBS.puts.every(p => p.options?.expirationTtl === undefined), true, 'no expiry');
});

test('a drop taken out of the bank shows as gone; the rest of the collection is fine', async () => {
  const env = await dropsEnv();
  await env.SUBS.put(DROP_PREFIX + '2027-01-09', JSON.stringify({ id: 'sample-note-1' }), { metadata: { id: 'sample-note-1' } });
  await env.SUBS.put(DROP_PREFIX + '2027-01-08', JSON.stringify({ id: 'sample-old-one', rareId: 'sample-old-rare' }),
    { metadata: { id: 'sample-old-one', rareId: 'sample-old-rare' } });
  const { body } = await call(env, '/drops', '2027-01-10T07:00:00Z'); // before 08:00: today not yet
  assert.deepEqual(body.days.map(d => d.date), ['2027-01-09', '2027-01-08']);
  assert.equal(body.days[0].drop.title, 'Sample note 1');
  assert.deepEqual(body.days[1], { date: '2027-01-08', drop: { id: 'sample-old-one', gone: true }, rare: { id: 'sample-old-rare', gone: true } });
});

// ---------- rare days ----------

test('the rare roll is HMAC(seed, "rare:<date>") as a uint32, below 2^32 / rareOdds', async () => {
  const env = { LOVE_SEED: SEED };
  for (const date of ['2027-01-01', '2027-06-30', '2031-12-25']) {
    const mac = createHmac('sha256', `seed:${SEED}`).update(`rare:${date}`).digest();
    assert.equal(await rareRoll(env, date), mac.readUInt32BE(0), date);
  }
  assert.equal(rollIsRare(Math.floor(2 ** 32 / 50) - 1, 50), true);
  assert.equal(rollIsRare(Math.floor(2 ** 32 / 50), 50), false);
});

test('over 100,000 days, about 1 day in rareOdds rolls a rare', async () => {
  const env = { LOVE_SEED: SEED };
  const odds = 50;
  let rare = 0;
  for (let i = 0; i < 100_000; i++) if (rollIsRare(await rareRoll(env, isoDay('2027-01-01', i)), odds)) rare++;
  const expected = 100_000 / odds;
  const sd = Math.sqrt(100_000 * (1 / odds) * (1 - 1 / odds));
  assert.ok(Math.abs(rare - expected) < 5 * sd, `${rare} rare days, expected about ${expected}`);
});

test('a rare day gets a rare too, and the rares take turns in the bank\'s order', async () => {
  const bank = { ...sample, rareOdds: 2 };
  delete bank.rareCapDays;
  const env = await dropsEnv(bank);
  const days = await pickDays(env, bank, '2027-01-01', 60);
  const rares = days.filter(d => d.rareId);
  assert.ok(rares.length > 15 && rares.length < 45, `${rares.length} rare days in 60 at 1 in 2`);
  rares.forEach((d, i) => assert.equal(d.rareId, bank.rares[i % 2].id));
  for (const d of days) assert.equal(Boolean(d.rareId), rollIsRare(await rareRoll(env, d.date), 2), `${d.date} follows its roll`);
  const { body } = await call(env, '/drops/today', `${rares[0].date}T12:00:00Z`);
  assert.deepEqual(body.day.rare, bank.rares[0]);
});

test('a rare day can\'t be re-rolled: asking again, or changing the odds afterwards, keeps it', async () => {
  const bank = { ...sample, rareOdds: 2 };
  const env = await dropsEnv(bank);
  const days = await pickDays(env, bank, '2027-02-01', 20);
  const rareDay = days.find(d => d.rareId);
  const plainDay = days.find(d => !d.rareId);
  for (let i = 0; i < 5; i++) {
    assert.equal((await dropForDay(env, rareDay.date, { ...bank, rareOdds: 1_000_000 })).rareId, rareDay.rareId);
    assert.equal((await dropForDay(env, plainDay.date, { ...bank, rareOdds: 2, rareCapDays: 2 })).rareId, undefined);
  }
});

test('no rares in the bank: never a rare day, whatever the roll', () => {
  assert.equal(rareIsDue({ ...sample, rares: [] }, [], '2027-01-01', 0), false);
});

test('the cap: with rolls that never hit, a rare comes exactly rareCapDays days after the last one', () => {
  const bank = { ...sample, rareCapDays: 10 };
  const history = [{ date: '2027-01-01', id: 'a', rareId: 'sample-rare-1' }];
  for (let i = 1; i < 10; i++) assert.equal(rareIsDue(bank, history, isoDay('2027-01-01', i), NEVER), false, `day ${i}`);
  assert.equal(rareIsDue(bank, history, '2027-01-11', NEVER), true, 'day 10');
  // Counting UK calendar days, across the clocks going forward on 28 March.
  assert.equal(rareIsDue(bank, [{ date: '2027-03-20', id: 'a', rareId: 'r' }], '2027-03-30', NEVER), true);
  assert.equal(rareIsDue(bank, [{ date: '2027-03-20', id: 'a', rareId: 'r' }], '2027-03-29', NEVER), false);
});

test('the cap: with no rare yet, it counts from the first drop; and the roll still wins sooner', () => {
  const bank = { ...sample, rareCapDays: 10 };
  const history = [{ date: '2027-01-01', id: 'a' }, { date: '2027-01-02', id: 'b' }];
  assert.equal(rareIsDue(bank, history, '2027-01-10', NEVER), false);
  assert.equal(rareIsDue(bank, history, '2027-01-11', NEVER), true);
  assert.equal(rareIsDue(bank, [], '2027-01-11', NEVER), false, 'the very first day is never forced');
  assert.equal(rareIsDue(bank, history, '2027-01-03', 0), true, 'a lucky roll is a rare day');
});

test('the cap resets after any rare, rolled or forced, and without rareCapDays it is the odds alone', () => {
  const bank = { ...sample, rareCapDays: 7 };
  const lucky = new Set([3, 20]); // days whose roll hits
  const history = [];
  for (let i = 0; i < 40; i++) {
    const date = isoDay('2027-01-01', i);
    const day = { date, id: 'a' };
    if (rareIsDue(bank, history, date, lucky.has(i) ? 0 : NEVER)) day.rareId = 'r';
    history.push(day);
  }
  const rareDays = history.flatMap((d, i) => (d.rareId ? [i] : []));
  assert.deepEqual(rareDays, [3, 10, 17, 20, 27, 34]);
  const uncapped = { ...sample };
  delete uncapped.rareCapDays;
  assert.equal(rareIsDue(uncapped, [{ date: '2027-01-01', id: 'a' }], '2030-01-01', NEVER), false, 'no cap: years without a rare is possible');
});

test('the cap through the real Worker: near-impossible odds still give a rare every rareCapDays days', async () => {
  const bank = { ...sample, rareOdds: 1_000_000, rareCapDays: 5 };
  const env = await dropsEnv(bank);
  const days = await pickDays(env, bank, '2027-01-01', 16);
  assert.deepEqual(days.flatMap((d, i) => (d.rareId ? [i] : [])), [5, 10, 15]);
});

test('with the cap, the long-run rate is a little above 1 in rareOdds and no gap is longer than the cap', async () => {
  const env = { LOVE_SEED: SEED };
  const bank = { ...sample, rareOdds: 50, rareCapDays: 60 };
  const history = [];
  let last = 0;
  let longest = 0;
  const count = 20_000;
  for (let i = 0; i < count; i++) {
    const date = isoDay('2027-01-01', i);
    const day = { date, id: 'a' };
    if (rareIsDue(bank, history, date, await rareRoll(env, date))) {
      day.rareId = 'r';
      longest = Math.max(longest, i - last);
      last = i;
    }
    history.push(day);
  }
  const rate = history.filter(d => d.rareId).length / count;
  assert.ok(longest <= 60, `longest gap ${longest}`);
  assert.ok(rate > 1 / 50 && rate < 1.5 / 50, `rate 1 in ${(1 / rate).toFixed(1)}`);
});

// ---------- the drop ping ----------

for (const [season, date, firstRunAfter8] of [['GMT (January)', '2027-01-12', '2027-01-12T08:00:00Z'], ['BST (July)', '2027-07-13', '2027-07-13T07:00:00Z']]) {
  test(`${season}: a whole day of cron runs sends the drop ping once, at the first run from 08:00 UK`, async () => {
    const env = await dropsEnv();
    const { fetch } = pushes();
    const sentAt = [];
    for (const at of cronRuns(date)) {
      const { drop } = await handleScheduled(env, { fetch, now: () => at }, DAILY_CRON);
      if (drop.sent) sentAt.push({ at, kind: drop.kind });
    }
    assert.equal(sentAt.length, 1);
    assert.equal(sentAt[0].at, Date.parse(firstRunAfter8));
    const record = JSON.parse(env.SUBS.store.get(DROP_PREFIX + date));
    assert.equal(sentAt[0].kind, record.rareId ? 'rare' : 'drop');
    const markers = env.SUBS.puts.filter(p => p.key.startsWith(DROP_MARKER_PREFIX));
    assert.deepEqual(markers.map(p => p.key), [DROP_MARKER_PREFIX + date]);
    assert.equal(markers[0].options.expirationTtl, MARKER_TTL_SECONDS);
    const dropReads = env.SUBS.reads.filter(k => k.startsWith('drop'));
    assert.ok(dropReads.length <= 56, `${dropReads.length} drop-related KV reads that day`);
    assert.equal(env.SUBS.lists, 1, 'one KV list, to pick the day');
  });
}

test('on a rare day the ping says "rare"', async () => {
  const bank = { ...sample, rareOdds: 2 };
  const env = await dropsEnv(bank);
  let date;
  for (let i = 0; !date; i++) if (rollIsRare(await rareRoll(env, isoDay('2027-01-01', i)), 2)) date = isoDay('2027-01-01', i);
  const { fetch, calls } = pushes();
  const result = await sendDailyDrop(env, { fetch, now: () => Date.parse(`${date}T08:00:00Z`) });
  assert.deepEqual(result, { kind: 'rare', sent: 1, removed: 0, failed: 0 });
  assert.equal(calls.length, 1);
});

test('before 08:00 UK no drop ping and no KV at all; a missed run is made up later the same day', async () => {
  const env = await dropsEnv();
  const { fetch, calls } = pushes();
  resetCounts(env);
  for (const at of ['2027-01-12T05:00:00Z', '2027-01-12T07:45:00Z', '2027-07-13T06:45:00Z']) {
    assert.deepEqual(await sendDailyDrop(env, { fetch, now: () => Date.parse(at) }), { kind: 'drop', skipped: 'outside 8-21 UK' });
  }
  assert.deepEqual([env.SUBS.reads.length, env.SUBS.puts.length, calls.length], [0, 0, 0]);
  assert.equal((await sendDailyDrop(env, { fetch, now: () => Date.parse('2027-01-12T13:15:00Z') })).sent, 1);
  assert.deepEqual(await sendDailyDrop(env, { fetch, now: () => Date.parse('2027-01-12T13:30:00Z') }), { kind: 'drop', skipped: 'already sent today' });
  assert.equal(calls.length, 1);
});

test('no bank (or a broken one): no drop ping, nothing written, and the other pings carry on', async t => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});
  for (const bank of [null, '{"version":1,"drops":[]}', 'not json']) {
    const env = await dropsEnv(bank);
    const { fetch, calls } = pushes();
    let loves = 0;
    for (const at of cronRuns('2027-01-12')) {
      const { love, drop } = await handleScheduled(env, { fetch, now: () => at }, DAILY_CRON);
      if (love.sent) loves++;
      assert.ok(drop.skipped, JSON.stringify(drop));
    }
    assert.equal(loves, 1);
    assert.equal(calls.length, 2, 'love and "See you soon" (a Tuesday), no drop');
    assert.deepEqual(env.SUBS.puts.map(p => p.key).sort(), ['love-sent:2027-01-12', 'soon-sent:2027-01-12']);
    const today = await call(env, '/drops/today', '2027-01-12T12:00:00Z');
    assert.deepEqual(today.body, { date: '2027-01-12', empty: true });
  }
});

test('if every phone failed, the next run tries the drop ping again, with the same drop', async () => {
  const env = await dropsEnv();
  let down = true;
  const { fetch, calls } = pushes(() => (down ? 503 : 201));
  assert.equal((await sendDailyDrop(env, { fetch, now: () => Date.parse('2027-01-12T08:00:00Z') })).failed, 1);
  assert.ok(!env.SUBS.store.has(DROP_MARKER_PREFIX + '2027-01-12'));
  const picked = env.SUBS.store.get(DROP_PREFIX + '2027-01-12');
  down = false;
  assert.equal((await sendDailyDrop(env, { fetch, now: () => Date.parse('2027-01-12T08:15:00Z') })).sent, 1);
  assert.equal(env.SUBS.store.get(DROP_PREFIX + '2027-01-12'), picked);
  assert.equal(calls.length, 2);
});

test('the drop ping has its own marker: the love marker doesn\'t stop it, and it doesn\'t stop love', async () => {
  const env = await dropsEnv();
  await env.SUBS.put(LOVE_MARKER_PREFIX + '2027-01-12', 'earlier');
  const { fetch } = pushes();
  assert.equal((await sendDailyDrop(env, { fetch, now: () => Date.parse('2027-01-12T09:00:00Z') })).sent, 1);
  assert.ok(!env.SUBS.store.has(DROP_MARKER_PREFIX + '2027-01-13'));
});

// ---------- the endpoints ----------

test('CORS: the preflight is answered for the site only, with GET and the X-Our-Word header', async () => {
  const env = await dropsEnv();
  for (const path of ['/drops', '/drops/today']) {
    const ok = await call(env, path, '2027-01-12T12:00:00Z', { method: 'OPTIONS' });
    assert.equal(ok.status, 204);
    assert.equal(ok.headers.get('Access-Control-Allow-Origin'), ALLOWED_ORIGIN);
    assert.match(ok.headers.get('Access-Control-Allow-Methods'), /GET/);
    assert.match(ok.headers.get('Access-Control-Allow-Headers'), /X-Our-Word/);
    const bad = await call(env, path, '2027-01-12T12:00:00Z', { method: 'OPTIONS', origin: 'https://evil.example' });
    assert.equal(bad.status, 403);
    assert.equal(bad.headers.get('Access-Control-Allow-Origin'), null);
  }
});

test('only GET from the site: other origins, no origin and other methods are refused, and nothing is picked', async () => {
  const env = await dropsEnv();
  resetCounts(env);
  for (const origin of ['https://evil.example', 'http://darling.jsspec.uk', 'https://darling.jsspec.uk.evil.example', null]) {
    const r = await call(env, '/drops/today', '2027-01-12T12:00:00Z', { origin });
    assert.equal(r.status, 403, String(origin));
    assert.equal(r.headers.get('Access-Control-Allow-Origin'), null);
  }
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const r = await call(env, '/drops', '2027-01-12T12:00:00Z', { method });
    assert.equal(r.status, 405, method);
    assert.equal(r.headers.get('Allow'), 'GET, OPTIONS');
  }
  assert.deepEqual([env.SUBS.reads.length, env.SUBS.puts.length], [0, 0]);
  const ok = await call(env, '/drops/today', '2027-01-12T12:00:00Z');
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), ALLOWED_ORIGIN);
  assert.equal(ok.headers.get('Cache-Control'), 'no-store');
});

test('with DROPS_WORD set, both need our word (capitals and spaces don\'t matter); without it, no word is needed', async () => {
  const env = await dropsEnv(sample, { DROPS_WORD: 'Sample Word 💜' });
  resetCounts(env);
  for (const word of [undefined, '', 'wrong', encodeURIComponent('Sample Word'), '%E0%A4%A']) {
    for (const path of ['/drops', '/drops/today']) {
      const r = await call(env, path, '2027-01-12T12:00:00Z', { word });
      assert.equal(r.status, 401, `${path} ${word}`);
      assert.equal(r.headers.get('Access-Control-Allow-Origin'), ALLOWED_ORIGIN, 'the site can read the 401');
    }
  }
  assert.deepEqual([env.SUBS.reads.length, env.SUBS.puts.length], [0, 0], 'a wrong word costs no KV');
  for (const word of ['Sample Word 💜', '  sample   word 💜 ', 'SAMPLE WORD 💜']) {
    assert.equal((await call(env, '/drops/today', '2027-01-12T12:00:00Z', { word: encodeURIComponent(word) })).status, 200, word);
  }
  const open = await dropsEnv(sample, { DROPS_WORD: '' });
  assert.equal((await call(open, '/drops', '2027-01-12T12:00:00Z')).status, 200, 'an empty DROPS_WORD counts as not set');
});

test('the collection: newest first, today once it has unlocked, never a later day, at most 400 days', async () => {
  const env = await dropsEnv();
  for (let i = 1; i <= 450; i++) {
    const date = isoDay('2027-01-12', -i);
    const record = { id: sample.drops[i % sample.drops.length].id, ...(i === 3 ? { rareId: 'sample-rare-2' } : {}) };
    await env.SUBS.put(DROP_PREFIX + date, JSON.stringify(record), { metadata: record });
  }
  await env.SUBS.put(DROP_PREFIX + '2027-01-13', JSON.stringify({ id: 'sample-note-1' }), { metadata: { id: 'sample-note-1' } });
  await env.SUBS.put(DROP_PREFIX + '2099-01-01', JSON.stringify({ id: 'sample-note-1' }), { metadata: { id: 'sample-note-1' } });

  const early = await call(env, '/drops', '2027-01-12T07:59:00Z');
  assert.equal(early.body.days[0].date, '2027-01-11', 'today is not in it before 08:00');
  assert.ok(!env.SUBS.store.has(DROP_PREFIX + '2027-01-12'));

  const later = await call(env, '/drops', '2027-01-12T08:00:00Z');
  const dates = later.body.days.map(d => d.date);
  assert.equal(dates.length, MAX_COLLECTION);
  assert.equal(dates[0], '2027-01-12');
  assert.deepEqual(dates, [...dates].sort().reverse(), 'newest first');
  assert.ok(dates.every(d => d <= '2027-01-12'), 'never tomorrow or later');
  assert.deepEqual(later.body.days[3].rare, sample.rares[1]);
  assert.equal(later.body.days[1].rare, undefined);
  const today = await call(env, '/drops/today', '2027-01-12T09:00:00Z');
  assert.deepEqual(today.body.day, later.body.days[0], 'the same day in both');
});

test('KV cost: once today is picked, /drops/today is 2 reads and /drops is 2 reads and 1 list; before 08:00, 1 read', async () => {
  const env = await dropsEnv();
  await call(env, '/drops/today', '2027-01-12T09:00:00Z');
  resetCounts(env);
  await call(env, '/drops/today', '2027-01-12T10:00:00Z');
  assert.deepEqual([env.SUBS.reads.length, env.SUBS.lists, env.SUBS.puts.length], [2, 0, 0]);
  resetCounts(env);
  await call(env, '/drops', '2027-01-12T10:00:00Z');
  assert.deepEqual([env.SUBS.reads.length, env.SUBS.lists, env.SUBS.puts.length], [2, 1, 0]);
  resetCounts(env);
  await call(env, '/drops/today', '2027-01-13T07:00:00Z');
  assert.deepEqual([env.SUBS.reads.length, env.SUBS.lists, env.SUBS.puts.length], [1, 0, 0]);
});

test('the content goes out exactly as in the bank, for every type', async () => {
  const env = await dropsEnv();
  const seen = new Map();
  for (let i = 0; i < 9; i++) {
    const { body } = await call(env, '/drops/today', `${isoDay('2027-01-01', i)}T12:00:00Z`);
    seen.set(body.day.drop.id, body.day.drop);
  }
  assert.deepEqual([...seen.values()].sort((a, b) => a.id.localeCompare(b.id)), [...sample.drops].sort((a, b) => a.id.localeCompare(b.id)));
});
