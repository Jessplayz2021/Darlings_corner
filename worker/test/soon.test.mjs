// The weekday "See you soon" ping: once a UK weekday (not a bank holiday), at a secret slot between 06:30 and 14:45.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  DAILY_CRON, EXTRA_BANK_HOLIDAYS, LOVE_MARKER_PREFIX, MARKER_TTL_SECONDS, SOON_MARKER_PREFIX, bankHolidays, easterSunday,
  handleScheduled, isBankHoliday, isUkWeekday, loveSlot, sendDailyLove, sendWeekdaySoon, soonSlot, subscriptionKey, ukTime
} from '../index.js';
import { fakeSubscription, testEnv } from './helpers.mjs';

const PHONE = 'https://web.push.apple.com/darling';
const SEED = 'a-test-only-love-seed';

// A test env with one saved phone, a fixed LOVE_SEED and a KV that records each put's options.
async function soonEnv(overrides = {}) {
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

// Every run of DAILY_CRON ("*/15 5-20 * * *") on a UTC day: 05:00, 05:15 ... 20:45.
function cronRuns(utcDate) {
  const runs = [];
  for (let h = 5; h <= 20; h++) for (const m of [0, 15, 30, 45]) runs.push(Date.parse(`${utcDate}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`));
  return runs;
}

const hhmm = minutes => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const isoDay = (year, i) => new Date(Date.UTC(year, 0, 1 + i)).toISOString().slice(0, 10);

// A weekday (not a bank holiday) in the given month whose soon slot leaves runs before and after it.
async function midWeekday(env, yearMonth) {
  for (let d = 1; d <= 28; d++) {
    const date = `${yearMonth}-${String(d).padStart(2, '0')}`;
    if (!isUkWeekday(date) || isBankHoliday(date)) continue;
    const slot = await soonSlot(env, date);
    if (slot >= 7 * 60 && slot <= 14 * 60) return { date, slot };
  }
  throw new Error('no mid-window weekday found');
}

// ---------- weekdays ----------

test('weekdays are Monday to Friday by the UK date, including late at night around the weekend', async () => {
  assert.deepEqual(['2027-07-12', '2027-07-13', '2027-07-14', '2027-07-15', '2027-07-16', '2027-07-17', '2027-07-18'].map(isUkWeekday),
    [true, true, true, true, true, false, false]);
  const env = await soonEnv();
  const { fetch, calls } = pushes();
  const run = at => sendWeekdaySoon(env, { fetch, now: () => Date.parse(at) });
  // Friday 23:30 UTC in BST is already Saturday 00:30 in the UK: a weekend day.
  assert.equal(ukTime(Date.parse('2027-07-16T23:30:00Z')).date, '2027-07-17');
  assert.deepEqual(await run('2027-07-16T23:30:00Z'), { kind: 'soon', skipped: 'weekend' });
  // Friday 23:30 UTC in GMT is still Friday in the UK: a weekday, just outside the window.
  assert.deepEqual(await run('2027-01-15T23:30:00Z'), { kind: 'soon', skipped: 'outside 06:30-15 UK' });
  // Sunday 23:30 UTC in BST is Monday 00:30 in the UK: a weekday again (but far too early).
  assert.equal(ukTime(Date.parse('2027-07-18T23:30:00Z')).date, '2027-07-19');
  assert.deepEqual(await run('2027-07-18T23:30:00Z'), { kind: 'soon', skipped: 'outside 06:30-15 UK' });
  // Sunday 23:30 UTC in GMT, and Sunday 22:59 UTC in BST (23:59 UK), are still Sunday.
  assert.deepEqual(await run('2027-01-17T23:30:00Z'), { kind: 'soon', skipped: 'weekend' });
  assert.deepEqual(await run('2027-07-18T22:59:00Z'), { kind: 'soon', skipped: 'weekend' });
  assert.equal(calls.length, 0);
  assert.equal(env.SUBS.puts.length, 0);
});

test('a whole weekend of cron runs sends no "See you soon", but the love ping still goes each day', async () => {
  for (const [sat, sun] of [['2027-01-16', '2027-01-17'], ['2027-07-17', '2027-07-18']]) {
    const env = await soonEnv();
    const { fetch } = pushes();
    for (const day of [sat, sun]) {
      let loves = 0;
      for (const at of cronRuns(day)) {
        const { love, soon } = await handleScheduled(env, { fetch, now: () => at }, DAILY_CRON);
        assert.equal(soon.skipped, 'weekend', new Date(at).toISOString());
        if (love.sent) loves++;
      }
      assert.equal(loves, 1, `love on ${day}`);
    }
    assert.equal([...env.SUBS.store.keys()].filter(k => k.startsWith(SOON_MARKER_PREFIX)).length, 0);
  }
});

// ---------- the slot ----------

test('each date gets one fixed slot between 06:30 and 14:45 in 15-minute steps', async () => {
  const env = await soonEnv();
  const seen = new Set();
  for (let i = 0; i < 366; i++) {
    const date = isoDay(2028, i);
    const slot = await soonSlot(env, date);
    assert.ok(slot >= 6 * 60 + 30 && slot <= 14 * 60 + 45, `${date} -> ${hhmm(slot)}`);
    assert.equal(slot % 15, 0);
    assert.equal(await soonSlot(env, date), slot, 'same date, same slot');
    seen.add(slot);
  }
  assert.equal(seen.size, 34, 'every slot from 06:30 to 14:45 turns up');
});

test('the soon slot is its own: not the love slot, and it depends on the secret (LOVE_SEED, or the VAPID key)', async () => {
  const dates = Array.from({ length: 28 }, (_, i) => `2027-05-${String(i + 1).padStart(2, '0')}`);
  const env = await soonEnv();
  const soon = await Promise.all(dates.map(d => soonSlot(env, d)));
  // The same HMAC as the love ping, but over "soon-slot:<date>" instead of "love-slot:<date>".
  const slotFrom = label => dates.map(d => 390 + (createHmac('sha256', `seed:${SEED}`).update(`${label}:${d}`).digest().readUInt32BE(0) % 34) * 15);
  assert.deepEqual(soon, slotFrom('soon-slot'));
  assert.notDeepEqual(soon, slotFrom('love-slot'), 'independent of the love slot');
  const other = await Promise.all(dates.map(async d => soonSlot(await soonEnv({ LOVE_SEED: 'another-seed' }), d)));
  assert.notDeepEqual(soon, other);
  const vapidOnly = await soonEnv({ LOVE_SEED: undefined });
  const fallback = await Promise.all(dates.map(d => soonSlot(vapidOnly, d)));
  assert.notDeepEqual(soon, fallback);
  assert.deepEqual(await Promise.all(dates.map(d => soonSlot({ ...vapidOnly, LOVE_SEED: '' }, d))), fallback, 'an empty LOVE_SEED counts as not set');
});

test('a whole year of cron runs (GMT, BST and both clock changes): once on each working weekday, at its slot, inside 06:30-15:00 UK', async () => {
  const env = await soonEnv();
  const { fetch } = pushes();
  const holidays = bankHolidays(2027);
  let workdays = 0;
  for (let i = 0; i < 365; i++) {
    const day = isoDay(2027, i);
    const sentAt = [];
    for (const at of cronRuns(day)) {
      const result = await sendWeekdaySoon(env, { fetch, now: () => at });
      if (result.sent) sentAt.push(at);
    }
    const working = isUkWeekday(day) && !holidays.has(day);
    if (!working) {
      assert.equal(sentAt.length, 0, `nothing on ${day}`);
      continue;
    }
    workdays++;
    assert.equal(sentAt.length, 1, `once on ${day}`);
    const uk = ukTime(sentAt[0]);
    assert.equal(uk.date, day);
    assert.equal(uk.minutes, await soonSlot(env, day), `${day}: sent at ${hhmm(uk.minutes)} UK`);
    assert.ok(uk.minutes >= 6 * 60 + 30 && uk.minutes <= 14 * 60 + 45, `${day}: ${hhmm(uk.minutes)} UK`);
  }
  assert.equal(workdays, 261 - 8, '261 weekdays in 2027, less its 8 bank holidays');
});

// ---------- once a day ----------

for (const [season, month, ukOffsetHours] of [['GMT (January)', '2027-01', 0], ['BST (July)', '2027-07', 1]]) {
  test(`${season}: a weekday of cron runs sends "See you soon" once and "I love you" once, each in its own window`, async () => {
    const env = await soonEnv();
    const { date, slot } = await midWeekday(env, month);
    const { fetch, calls } = pushes();
    const sent = { love: [], soon: [] };
    for (const at of cronRuns(date)) {
      const results = await handleScheduled(env, { fetch, now: () => at }, DAILY_CRON);
      for (const kind of ['love', 'soon']) if (results[kind].sent) sent[kind].push(at);
    }
    const ukMinutes = at => (new Date(at).getUTCHours() + ukOffsetHours) * 60 + new Date(at).getUTCMinutes();
    assert.equal(sent.soon.length, 1);
    assert.equal(ukMinutes(sent.soon[0]), slot, `soon at ${hhmm(ukMinutes(sent.soon[0]))} UK, slot ${hhmm(slot)}`);
    assert.equal(sent.love.length, 1);
    assert.equal(ukMinutes(sent.love[0]), await loveSlot(env, date));
    assert.ok(ukMinutes(sent.love[0]) >= 9 * 60 && ukMinutes(sent.love[0]) < 21 * 60, 'love window unchanged');
    assert.equal(calls.length, 2);
    assert.deepEqual(env.SUBS.puts.map(p => p.key).sort(), [LOVE_MARKER_PREFIX + date, SOON_MARKER_PREFIX + date]);
    for (const put of env.SUBS.puts) assert.equal(put.options.expirationTtl, MARKER_TTL_SECONDS);
  });
}

test('no send before the slot, no KV read or write either', async () => {
  const env = await soonEnv();
  const { date, slot } = await midWeekday(env, '2027-01');
  let reads = 0;
  const get = env.SUBS.get;
  env.SUBS.get = async key => { reads++; return get(key); };
  const { fetch, calls } = pushes();
  const at = Date.parse(`${date}T${hhmm(slot - 15)}:00Z`); // GMT: UTC = UK
  assert.deepEqual(await sendWeekdaySoon(env, { fetch, now: () => at }), { kind: 'soon', skipped: 'not yet' });
  assert.equal(calls.length, 0);
  assert.equal(reads, 0);
  assert.equal(env.SUBS.puts.length, 0);
});

test('a missed run is made up by the next one, then the soon-sent marker stops a second send', async () => {
  const env = await soonEnv();
  const { date, slot } = await midWeekday(env, '2027-01');
  const { fetch, calls } = pushes();
  const late = Date.parse(`${date}T${hhmm(slot + 15)}:00Z`);
  assert.deepEqual(await sendWeekdaySoon(env, { fetch, now: () => late }), { kind: 'soon', sent: 1, removed: 0, failed: 0 });
  assert.ok(env.SUBS.store.has(SOON_MARKER_PREFIX + date));
  for (const extra of [15, 30, 60]) {
    assert.deepEqual(await sendWeekdaySoon(env, { fetch, now: () => late + extra * 60e3 }), { kind: 'soon', skipped: 'already sent today' });
  }
  assert.equal(calls.length, 1);
});

test('nothing goes out before 06:30 or from 15:00 UK time on a weekday, even with no marker', async () => {
  const env = await soonEnv();
  const { fetch, calls } = pushes();
  // GMT: UTC = UK. BST: UTC 05:15 is 06:15 UK, UTC 14:00 is 15:00 UK.
  for (const at of ['2027-01-12T05:00:00Z', '2027-01-12T06:15:00Z', '2027-01-12T15:00:00Z', '2027-01-12T20:45:00Z',
    '2027-07-13T05:00:00Z', '2027-07-13T05:15:00Z', '2027-07-13T14:00:00Z', '2027-07-13T20:45:00Z']) {
    assert.deepEqual(await sendWeekdaySoon(env, { fetch, now: () => Date.parse(at) }), { kind: 'soon', skipped: 'outside 06:30-15 UK' }, at);
  }
  assert.equal(calls.length, 0);
  assert.equal(env.SUBS.puts.length, 0);
});

test('the love and soon markers are separate: each ping sends even if the other has already gone today', async () => {
  const env = await soonEnv();
  const { date } = await midWeekday(env, '2027-01');
  const { fetch, calls } = pushes();
  await env.SUBS.put(LOVE_MARKER_PREFIX + date, 'earlier');
  const afternoon = Date.parse(`${date}T14:45:00Z`); // GMT: UTC = UK; every soon slot is at or before 14:45
  assert.equal((await sendWeekdaySoon(env, { fetch, now: () => afternoon })).sent, 1);
  const env2 = await soonEnv();
  await env2.SUBS.put(SOON_MARKER_PREFIX + date, 'earlier');
  assert.equal((await sendDailyLove(env2, { fetch, now: () => Date.parse(`${date}T20:45:00Z`) })).sent, 1);
  assert.equal(calls.length, 2);
});

test('if every phone failed, the next run tries again', async () => {
  const env = await soonEnv();
  const { date, slot } = await midWeekday(env, '2027-01');
  const at = Date.parse(`${date}T${hhmm(slot)}:00Z`);
  let down = true;
  const { fetch, calls } = pushes(() => (down ? 503 : 201));
  assert.deepEqual(await sendWeekdaySoon(env, { fetch, now: () => at }), { kind: 'soon', sent: 0, removed: 0, failed: 1 });
  assert.ok(!env.SUBS.store.has(SOON_MARKER_PREFIX + date), 'marker cleared for a retry');
  down = false;
  assert.deepEqual(await sendWeekdaySoon(env, { fetch, now: () => at + 15 * 60e3 }), { kind: 'soon', sent: 1, removed: 0, failed: 0 });
  assert.equal(calls.length, 2);
});

test('a send that throws clears its marker, the other ping still gets its turn, and the run reports the error', async () => {
  const env = await soonEnv({ VAPID_PRIVATE_KEY: 'not json' });
  // A January weekday (GMT: UTC = UK) whose love slot is at or before 14:45, so at 14:45 both pings are due.
  let date;
  for (let d = 4; !date; d++) {
    const day = `2027-01-${String(d).padStart(2, '0')}`;
    if (isUkWeekday(day) && (await loveSlot(env, day)) <= 14 * 60 + 45) date = day;
  }
  const seen = [];
  const get = env.SUBS.get;
  env.SUBS.get = async key => { seen.push(key); return get(key); };
  const { fetch } = pushes();
  await assert.rejects(handleScheduled(env, { fetch, now: () => Date.parse(`${date}T14:45:00Z`) }, DAILY_CRON), /VAPID_PRIVATE_KEY/);
  assert.ok(seen.includes(LOVE_MARKER_PREFIX + date) && seen.includes(SOON_MARKER_PREFIX + date), 'soon still ran after love threw');
  assert.ok(!env.SUBS.store.has(LOVE_MARKER_PREFIX + date));
  assert.ok(!env.SUBS.store.has(SOON_MARKER_PREFIX + date));
});

// ---------- bank holidays (England and Wales) ----------

test('bank holidays match the published England and Wales dates', () => {
  const published = {
    2021: ['2021-01-01', '2021-04-02', '2021-04-05', '2021-05-03', '2021-05-31', '2021-08-30', '2021-12-27', '2021-12-28'],
    2024: ['2024-01-01', '2024-03-29', '2024-04-01', '2024-05-06', '2024-05-27', '2024-08-26', '2024-12-25', '2024-12-26'],
    2025: ['2025-01-01', '2025-04-18', '2025-04-21', '2025-05-05', '2025-05-26', '2025-08-25', '2025-12-25', '2025-12-26'],
    2026: ['2026-01-01', '2026-04-03', '2026-04-06', '2026-05-04', '2026-05-25', '2026-08-31', '2026-12-25', '2026-12-28'],
    2027: ['2027-01-01', '2027-03-26', '2027-03-29', '2027-05-03', '2027-05-31', '2027-08-30', '2027-12-27', '2027-12-28']
  };
  for (const [year, dates] of Object.entries(published)) assert.deepEqual([...bankHolidays(Number(year))].sort(), dates, year);
  assert.deepEqual(EXTRA_BANK_HOLIDAYS, []);
});

test('substitute days: a weekend holiday moves to the next weekday that is not already a holiday', () => {
  // New Year's Day on a Saturday (2022) and a Sunday (2023).
  assert.ok(bankHolidays(2022).has('2022-01-03') && !bankHolidays(2022).has('2022-01-01'));
  assert.ok(bankHolidays(2023).has('2023-01-02'));
  // Christmas on a Sunday (2022): Boxing Day stays on Monday 26th, Christmas moves to Tuesday 27th.
  assert.ok(bankHolidays(2022).has('2022-12-26') && bankHolidays(2022).has('2022-12-27'));
  // Boxing Day on a Saturday (2026): Monday 28th.
  assert.ok(bankHolidays(2026).has('2026-12-25') && bankHolidays(2026).has('2026-12-28'));
  // Easter Sunday for a few known years.
  for (const [year, date] of [[2024, '2024-03-31'], [2025, '2025-04-20'], [2026, '2026-04-05'], [2027, '2027-03-28'], [2038, '2038-04-25']]) {
    assert.equal(easterSunday(year).toISOString().slice(0, 10), date);
  }
});

test('on a weekday bank holiday "See you soon" is skipped all day, and the love ping still goes', async () => {
  for (const day of ['2027-05-03', '2026-12-28', '2027-03-26']) { // Early May Monday, a Boxing Day substitute, Good Friday
    assert.ok(isUkWeekday(day) && isBankHoliday(day));
    const env = await soonEnv();
    const { fetch } = pushes();
    let loves = 0;
    for (const at of cronRuns(day)) {
      const { love, soon } = await handleScheduled(env, { fetch, now: () => at }, DAILY_CRON);
      assert.deepEqual(soon, { kind: 'soon', skipped: 'bank holiday' });
      if (love.sent) loves++;
    }
    assert.equal(loves, 1, `love on ${day}`);
    assert.ok(!env.SUBS.store.has(SOON_MARKER_PREFIX + day));
  }
});

// ---------- the cron ----------

test('the daily cron reaches 06:30 UK time in both GMT and BST, and 20:45 for the love ping', () => {
  assert.equal(DAILY_CRON, '*/15 5-20 * * *');
  const [, hours] = DAILY_CRON.split(' ');
  const [first, last] = hours.split('-').map(Number);
  // GMT: UK = UTC. BST: UK = UTC + 1. The first run must be at or before 06:30 UK, the last at or after 20:45 UK.
  for (const offset of [0, 1]) {
    assert.ok((first + offset) * 60 <= 6 * 60 + 30, `first run ${offset ? 'BST' : 'GMT'}`);
    assert.ok((last + offset) * 60 + 45 >= 20 * 60 + 45, `last run ${offset ? 'BST' : 'GMT'}`);
  }
});
