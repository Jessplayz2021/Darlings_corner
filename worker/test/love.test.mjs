import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import worker, {
  CRON_KINDS, DAILY_CRON, LOVE_MARKER_PREFIX, MARKER_TTL_SECONDS, handleScheduled, isDailyCron, loveSlot, sendDailyLove, subscriptionKey, ukTime
} from '../index.js';
import { fakeSubscription, testEnv } from './helpers.mjs';

const PHONE = 'https://web.push.apple.com/darling';
const SEED = 'a-test-only-love-seed';

// A test env with one saved phone, a fixed LOVE_SEED and a KV that records each put's options.
async function loveEnv(overrides = {}) {
  const { env } = await testEnv({ LOVE_SEED: SEED, ...overrides });
  await env.SUBS.put(await subscriptionKey(PHONE), JSON.stringify(fakeSubscription(PHONE)));
  const put = env.SUBS.put;
  env.SUBS.puts = [];
  env.SUBS.put = async (key, value, options) => { env.SUBS.puts.push({ key, value, options }); return put(key, value); };
  return env;
}

function pushes(statusFor = () => 201) {
  const calls = [];
  return { calls, fetch: async url => { calls.push(url); const s = statusFor(url); if (s instanceof Error) throw s; return new Response(null, { status: s }); } };
}

// Every run of "*/15 5-20 * * *" on a UTC day: 05:00, 05:15 ... 20:45.
function cronRuns(utcDate) {
  const runs = [];
  for (let h = 5; h <= 20; h++) for (const m of [0, 15, 30, 45]) runs.push(Date.parse(`${utcDate}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`));
  return runs;
}

// A day in the given month whose slot is well inside the window, so there are runs before and after it.
async function midDay(env, yearMonth) {
  for (let d = 1; d <= 28; d++) {
    const date = `${yearMonth}-${String(d).padStart(2, '0')}`;
    const slot = await loveSlot(env, date);
    if (slot >= 10 * 60 && slot <= 20 * 60) return { date, slot };
  }
  throw new Error('no mid-window day found');
}

const hhmm = minutes => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

test('ukTime gives UK local date and time in GMT and BST', () => {
  assert.deepEqual(ukTime(Date.parse('2027-01-15T12:00:00Z')), { date: '2027-01-15', minutes: 12 * 60 });
  assert.deepEqual(ukTime(Date.parse('2027-07-15T12:00:00Z')), { date: '2027-07-15', minutes: 13 * 60 });
  assert.deepEqual(ukTime(Date.parse('2027-07-15T23:30:00Z')), { date: '2027-07-16', minutes: 30 });
  assert.deepEqual(ukTime(Date.parse('2027-01-15T00:00:00Z')), { date: '2027-01-15', minutes: 0 });
  // Clocks change on the last Sunday of March and October at 01:00 UTC.
  assert.deepEqual(ukTime(Date.parse('2027-03-28T08:00:00Z')), { date: '2027-03-28', minutes: 9 * 60 });
  assert.deepEqual(ukTime(Date.parse('2027-10-31T08:00:00Z')), { date: '2027-10-31', minutes: 8 * 60 });
});

test('each day gets one fixed slot between 09:00 and 20:45 in 15-minute steps', async () => {
  const env = await loveEnv();
  const seen = new Set();
  for (let i = 0; i < 366; i++) {
    const date = new Date(Date.UTC(2028, 0, 1 + i)).toISOString().slice(0, 10);
    const slot = await loveSlot(env, date);
    assert.ok(slot >= 9 * 60 && slot <= 20 * 60 + 45, `${date} -> ${hhmm(slot)}`);
    assert.equal(slot % 15, 0);
    assert.equal(await loveSlot(env, date), slot, 'same date, same slot');
    seen.add(slot);
  }
  assert.ok(seen.size > 30, `slots vary from day to day (${seen.size} different)`);
});

test('the slot depends on the secret: LOVE_SEED, or the VAPID key when no seed is set', async () => {
  const dates = Array.from({ length: 20 }, (_, i) => `2027-05-${String(i + 1).padStart(2, '0')}`);
  const slots = async env => Promise.all(dates.map(d => loveSlot(env, d)));
  const a = await slots(await loveEnv());
  const b = await slots(await loveEnv({ LOVE_SEED: 'another-seed' }));
  const vapidOnly = await loveEnv({ LOVE_SEED: undefined });
  const c = await slots(vapidOnly);
  assert.notDeepEqual(a, b);
  assert.notDeepEqual(a, c);
  assert.deepEqual(await slots(vapidOnly), c, 'the VAPID fallback is stable too');
  const vapidOnlyEmptySeed = { ...vapidOnly, LOVE_SEED: '' };
  assert.deepEqual(await slots(vapidOnlyEmptySeed), c, 'an empty LOVE_SEED counts as not set');
});

for (const [season, month, ukOffsetHours] of [['GMT (January)', '2027-01', 0], ['BST (July)', '2027-07', 1]]) {
  test(`${season}: a whole day of cron runs sends exactly once, at the slot, inside 9-21 UK time`, async () => {
    const env = await loveEnv();
    const { date, slot } = await midDay(env, month);
    const { fetch, calls } = pushes();
    const sentAt = [];
    for (const at of cronRuns(date)) {
      const { love } = await handleScheduled(env, { fetch, now: () => at }, DAILY_CRON);
      assert.equal(love.kind, 'love');
      if (love.sent) sentAt.push(at);
    }
    assert.equal(sentAt.length, 1, 'one push that day');
    const ukHours = new Date(sentAt[0]).getUTCHours() + ukOffsetHours;
    const ukMinutes = ukHours * 60 + new Date(sentAt[0]).getUTCMinutes();
    assert.equal(ukMinutes, slot, `sent at ${hhmm(ukMinutes)} UK, slot ${hhmm(slot)}`);
    assert.ok(ukMinutes >= 9 * 60 && ukMinutes < 21 * 60);
    assert.ok(env.SUBS.store.has(LOVE_MARKER_PREFIX + date));
    const lovePuts = env.SUBS.puts.filter(p => p.key.startsWith(LOVE_MARKER_PREFIX));
    assert.deepEqual(lovePuts.map(p => p.key), [LOVE_MARKER_PREFIX + date], 'one love KV write that day');
    assert.equal(lovePuts[0].options.expirationTtl, MARKER_TTL_SECONDS);
  });
}

test('no send before the slot, no KV read or write either', async () => {
  const env = await loveEnv();
  const { date, slot } = await midDay(env, '2027-01');
  let reads = 0;
  const get = env.SUBS.get;
  env.SUBS.get = async key => { reads++; return get(key); };
  const { fetch, calls } = pushes();
  const at = Date.parse(`${date}T${hhmm(slot - 15)}:00Z`); // GMT: UTC = UK
  assert.deepEqual(await sendDailyLove(env, { fetch, now: () => at }), { kind: 'love', skipped: 'not yet' });
  assert.equal(calls.length, 0);
  assert.equal(reads, 0);
  assert.equal(env.SUBS.puts.length, 0);
});

test('a missed run is made up by the next one, and then nothing more that day', async () => {
  const env = await loveEnv();
  const { date, slot } = await midDay(env, '2027-01');
  const { fetch, calls } = pushes();
  const late = Date.parse(`${date}T${hhmm(slot + 30)}:00Z`);
  assert.deepEqual(await sendDailyLove(env, { fetch, now: () => late }), { kind: 'love', sent: 1, removed: 0, failed: 0 });
  assert.deepEqual(await sendDailyLove(env, { fetch, now: () => late + 15 * 60e3 }), { kind: 'love', skipped: 'already sent today' });
  assert.equal(calls.length, 1);
});

test('nothing goes out before 09:00 or from 21:00 UK time, even with no marker', async () => {
  const env = await loveEnv();
  const { fetch, calls } = pushes();
  // GMT: UTC 08:45 is 08:45 UK. BST: UTC 20:00 is 21:00 UK, UTC 20:45 is 21:45 UK, UTC 07:45 is 08:45 UK.
  // The cron now starts at 05:00 UTC (for "See you soon"), so its early runs are checked too.
  for (const at of ['2027-01-12T05:00:00Z', '2027-01-12T06:30:00Z', '2027-01-12T08:45:00Z', '2027-01-12T08:00:00Z',
    '2027-07-12T05:00:00Z', '2027-07-12T07:45:00Z', '2027-07-12T20:00:00Z', '2027-07-12T20:45:00Z', '2027-07-12T07:59:00Z']) {
    const result = await sendDailyLove(env, { fetch, now: () => Date.parse(at) });
    assert.deepEqual(result, { kind: 'love', skipped: 'outside 9-21 UK' }, at);
  }
  assert.equal(calls.length, 0);
  assert.equal(env.SUBS.puts.length, 0);
});

test('if every phone failed, the next run tries again; phones that got it are not sent another', async () => {
  const env = await loveEnv();
  const { date, slot } = await midDay(env, '2027-01');
  const at = Date.parse(`${date}T${hhmm(slot)}:00Z`);
  let down = true;
  const { fetch, calls } = pushes(() => (down ? 503 : 201));
  assert.deepEqual(await sendDailyLove(env, { fetch, now: () => at }), { kind: 'love', sent: 0, removed: 0, failed: 1 });
  assert.ok(!env.SUBS.store.has(LOVE_MARKER_PREFIX + date), 'marker cleared for a retry');
  down = false;
  assert.deepEqual(await sendDailyLove(env, { fetch, now: () => at + 15 * 60e3 }), { kind: 'love', sent: 1, removed: 0, failed: 0 });
  assert.deepEqual(await sendDailyLove(env, { fetch, now: () => at + 30 * 60e3 }), { kind: 'love', skipped: 'already sent today' });
  assert.equal(calls.length, 2);
});

test('a send that throws (e.g. a broken VAPID key) clears the marker so a fixed deploy can still send today', async () => {
  const env = await loveEnv({ VAPID_PRIVATE_KEY: 'not json' });
  const { date, slot } = await midDay(env, '2027-01');
  const { fetch } = pushes();
  await assert.rejects(sendDailyLove(env, { fetch, now: () => Date.parse(`${date}T${hhmm(slot)}:00Z`) }), /VAPID_PRIVATE_KEY/);
  assert.ok(!env.SUBS.store.has(LOVE_MARKER_PREFIX + date));
});

test('the special-day crons are unchanged and never touch the love marker', async () => {
  assert.deepEqual(CRON_KINDS, { '0 8 10 2 *': 'birthday', '0 8 22 2 *': 'anniversary', '0 8 25 12 *': 'christmas' });
  assert.ok(!(DAILY_CRON in CRON_KINDS));
  const env = await loveEnv();
  const { fetch, calls } = pushes();
  for (const [cron, at] of [['0 8 10 2 *', '2027-02-10T08:00:00Z'], ['0 8 22 2 *', '2027-02-22T08:00:00Z'], ['0 8 25 12 *', '2027-12-25T08:00:00Z']]) {
    assert.deepEqual(await handleScheduled(env, { fetch, now: () => Date.parse(at) }, cron), { sent: 1, removed: 0, failed: 0 });
  }
  assert.equal(calls.length, 3);
  assert.equal(env.SUBS.puts.length, 0);
  assert.equal([...env.SUBS.store.keys()].filter(k => k.startsWith(LOVE_MARKER_PREFIX)).length, 0);
});

test('on a special day the love ping still goes once, alongside the special one', async () => {
  const env = await loveEnv();
  const { fetch, calls } = pushes();
  await handleScheduled(env, { fetch, now: () => Date.parse('2027-12-25T08:00:00Z') }, '0 8 25 12 *');
  // 25 December 2027 is a Saturday, so there is no "See you soon" that day.
  for (const at of cronRuns('2027-12-25')) await handleScheduled(env, { fetch, now: () => at }, DAILY_CRON);
  assert.equal(calls.length, 2);
});

test('an every-day cron written differently still goes through the once-a-day guard, never the special-day send', async () => {
  for (const cron of [DAILY_CRON, '0/15 5-20 * * *', ' */15  5-20 * * * ', '*/15 8-20 * * *', '*/5 * * * *']) assert.ok(isDailyCron(cron), cron);
  for (const cron of [...Object.keys(CRON_KINDS), '', '0 8 1 1 *']) assert.ok(!isDailyCron(cron), cron);
  const env = await loveEnv();
  const { fetch, calls } = pushes();
  let loves = 0;
  for (const at of cronRuns('2027-01-12')) {
    const { love } = await handleScheduled(env, { fetch, now: () => at }, '0/15 5-20 * * *');
    if (love.sent) loves++;
  }
  assert.equal(loves, 1);
  assert.equal(calls.length, 2, 'one love and one "See you soon" (a Tuesday): never the special-day send on every run');
});

test('the default export routes the daily cron to both daily pings', async () => {
  const env = await loveEnv();
  const original = globalThis.fetch;
  const { fetch, calls } = pushes();
  globalThis.fetch = fetch; // it runs on the real clock, so it may send: never to a real push service
  try {
    const result = await new Promise(resolve => worker.scheduled({ cron: DAILY_CRON }, env, { waitUntil: p => resolve(p) }));
    assert.equal(result.love.kind, 'love');
    assert.equal(result.soon.kind, 'soon');
    assert.equal(calls.length, (result.love.sent ?? 0) + (result.soon.sent ?? 0));
  } finally {
    globalThis.fetch = original;
  }
});

test('wrangler.toml schedules the daily cron (DAILY_CRON) next to the three special days', async () => {
  const toml = await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const line = toml.split(/\r?\n/).find(l => l.startsWith('crons'));
  const crons = JSON.parse(line.slice(line.indexOf('[')));
  assert.deepEqual(crons, [...Object.keys(CRON_KINDS), DAILY_CRON]);
  assert.equal(crons.length, 4, 'still 4 cron triggers: the free plan allows 5');
});
