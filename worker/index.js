// Christmas morning surprise: a tiny Cloudflare Worker with no npm dependencies.
//
//   POST /subscribe  the site saves a phone's push subscription (CORS: darling.jsspec.uk only)
//   POST /test       sends a test push to every saved phone (needs the X-Test-Token secret)
//   cron             sends the special-day pushes, one "I love you" a day and a weekday "See you soon" (see wrangler.toml)
//
// Each push carries a tiny encrypted message (RFC 8291, aes128gcm) saying which day it is,
// e.g. {"kind":"birthday"}; the service worker on the phone picks the words. VAPID (RFC 8292) signs it.
//
// Bindings and secrets (see README, "Christmas surprise"):
//   SUBS               KV namespace holding the subscriptions
//   VAPID_PRIVATE_KEY  secret: the private JWK printed by `node worker/make-vapid.mjs`
//   VAPID_SUBJECT      secret: a contact, e.g. "mailto:you@example.com"
//   TEST_TOKEN         secret: any long random string, for POST /test
//   LOVE_SEED          optional secret: any long random string; picks each day's time for the love and soon pings

export const ALLOWED_ORIGIN = 'https://darling.jsspec.uk';
export const MAX_BODY_BYTES = 4096;
export const MAX_SUBSCRIPTIONS = 20;
export const JWT_LIFETIME_SECONDS = 60 * 60; // 1 hour (push services accept up to 24h)
const KEY_PREFIX = 'sub:';

const PUSH_HOSTS = ['web.push.apple.com', 'fcm.googleapis.com', 'updates.push.services.mozilla.com'];
const PUSH_HOST_SUFFIXES = ['.notify.windows.com', '.push.apple.com'];

const encoder = new TextEncoder();

// ---------- small helpers ----------

export function base64url(bytes) {
  let binary = '';
  for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64url(text) {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  return Uint8Array.from(atob(base64), c => c.charCodeAt(0));
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

// Compares two strings without leaking where they differ (or their lengths) through timing.
export async function safeEqual(a, b) {
  const [x, y] = await Promise.all([sha256(String(a)), sha256(String(b))]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

const corsHeaders = () => ({
  'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
  Vary: 'Origin'
});

async function readBodyCapped(request, limit) {
  const declared = Number(request.headers.get('Content-Length'));
  if (declared > limit) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

// ---------- subscriptions ----------

export function isKnownPushHost(host) {
  const h = host.toLowerCase();
  return PUSH_HOSTS.includes(h) || PUSH_HOST_SUFFIXES.some(suffix => h.endsWith(suffix) && h.length > suffix.length);
}

// Returns a clean { endpoint, keys: { p256dh, auth } } or a string explaining what is wrong.
export function validateSubscription(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'not an object';
  const { endpoint, keys } = value;
  if (typeof endpoint !== 'string' || endpoint.length > 1024) return 'bad endpoint';
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return 'bad endpoint';
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return 'endpoint must be plain https';
  if (!isKnownPushHost(url.hostname)) return 'unknown push service';
  if (!keys || typeof keys !== 'object') return 'missing keys';
  const { p256dh, auth } = keys;
  const b64 = /^[A-Za-z0-9_-]+={0,2}$/;
  if (typeof p256dh !== 'string' || !b64.test(p256dh) || typeof auth !== 'string' || !b64.test(auth)) return 'bad keys';
  try {
    if (fromBase64url(p256dh.replace(/=+$/, '')).length !== 65) return 'bad keys';
    if (fromBase64url(auth.replace(/=+$/, '')).length !== 16) return 'bad keys';
  } catch {
    return 'bad keys';
  }
  return { endpoint, keys: { p256dh, auth } };
}

export async function subscriptionKey(endpoint) {
  return KEY_PREFIX + base64url(await sha256(endpoint));
}

async function listKeys(kv) {
  const names = [];
  let cursor;
  do {
    const page = await kv.list({ prefix: KEY_PREFIX, cursor });
    names.push(...page.keys.map(k => k.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return names;
}

async function handleSubscribe(request, env) {
  if (request.headers.get('Origin') !== ALLOWED_ORIGIN) return json(403, { error: 'origin not allowed' });
  const cors = corsHeaders();
  const text = await readBodyCapped(request, MAX_BODY_BYTES);
  if (text === null) return json(413, { error: 'too large' }, cors);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return json(400, { error: 'invalid JSON' }, cors);
  }
  const subscription = validateSubscription(parsed);
  if (typeof subscription === 'string') return json(400, { error: subscription }, cors);

  const key = await subscriptionKey(subscription.endpoint);
  const existing = await env.SUBS.get(key);
  if (existing === null && (await listKeys(env.SUBS)).length >= MAX_SUBSCRIPTIONS) {
    return json(507, { error: 'full' }, cors);
  }
  await env.SUBS.put(key, JSON.stringify({ ...subscription, savedAt: new Date().toISOString() }));
  return json(201, { ok: true }, cors);
}

// ---------- VAPID (RFC 8292) ----------

export async function importVapidKey(privateJwkText) {
  let jwk;
  try {
    jwk = typeof privateJwkText === 'string' ? JSON.parse(privateJwkText) : privateJwkText;
  } catch {
    throw new Error('VAPID_PRIVATE_KEY must be the JSON printed by make-vapid.mjs');
  }
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.d || !jwk.x || !jwk.y) {
    throw new Error('VAPID_PRIVATE_KEY must be a P-256 private JWK (kty, crv, x, y, d)');
  }
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  const publicKey = base64url(new Uint8Array([4, ...fromBase64url(jwk.x), ...fromBase64url(jwk.y)]));
  return { privateKey, publicKey };
}

export async function vapidAuthorization(endpoint, vapid, subject, nowMs = Date.now()) {
  if (typeof subject !== 'string' || !/^(mailto:|https:\/\/)/.test(subject)) {
    throw new Error('VAPID_SUBJECT must start with mailto: or https://');
  }
  const header = base64url(encoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = {
    aud: new URL(endpoint).origin,
    exp: Math.floor(nowMs / 1000) + JWT_LIFETIME_SECONDS,
    sub: subject
  };
  const payload = base64url(encoder.encode(JSON.stringify(claims)));
  const unsigned = `${header}.${payload}`;
  // WebCrypto ECDSA returns the raw r||s signature, which is exactly what JWS ES256 wants.
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, vapid.privateKey, encoder.encode(unsigned));
  return `vapid t=${unsigned}.${base64url(signature)}, k=${vapid.publicKey}`;
}

// ---------- payload encryption (RFC 8291, aes128gcm) ----------
// iPhones can drop pushes that carry no data, so every push carries a tiny encrypted message:
// just which day it is ({"kind":"birthday"} etc.). The words themselves live in sw.js.

const concat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let i = 0; for (const p of parts) { out.set(p, i); i += p.length; } return out; };

async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}

export async function encryptPayload(plaintext, subscription, { salt = crypto.getRandomValues(new Uint8Array(16)), serverKeys } = {}) {
  const uaPublic = fromBase64url(subscription.keys.p256dh);
  const authSecret = fromBase64url(subscription.keys.auth);
  const pair = serverKeys ?? await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, pair.privateKey, 256));
  const te = new TextEncoder();
  const ikm = await hkdf(authSecret, ecdh, concat(te.encode('WebPush: info '), uaPublic, asPublic), 32);
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm '), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce '), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(plaintext, new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // record size 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, sealed);
}

// Which day a cron is for. The words for each live in sw.js.
export const CRON_KINDS = Object.freeze({ '0 8 10 2 *': 'birthday', '0 8 22 2 *': 'anniversary', '0 8 25 12 *': 'christmas' });

// ---------- England and Wales bank holidays (no network call) ----------
// One-off extra bank holidays announced by the government (a coronation, a jubilee...), as 'YYYY-MM-DD'. Empty
// normally; add a date here and deploy if one is announced. (A regular holiday that is moved for a year, as in 2020
// and 2022, would also need its usual date taken out in bankHolidays below.)
export const EXTRA_BANK_HOLIDAYS = Object.freeze([]);

const utcDate = (y, m, d) => new Date(Date.UTC(y, m - 1, d));
const isoDate = date => date.toISOString().slice(0, 10);
const addDays = (date, n) => new Date(date.getTime() + n * 86400e3);
const isWeekend = date => date.getUTCDay() === 0 || date.getUTCDay() === 6;

// Easter Sunday (anonymous Gregorian algorithm).
export function easterSunday(year) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return utcDate(year, month, day);
}

const firstMonday = (year, month) => { const d = utcDate(year, month, 1); return addDays(d, (8 - d.getUTCDay()) % 7); };
const lastMonday = (year, month) => { const d = utcDate(year, month + 1, 0); return addDays(d, -((d.getUTCDay() + 6) % 7)); };

// The year's England and Wales bank holidays, as a Set of 'YYYY-MM-DD'. A holiday on a Saturday or Sunday moves to
// the next weekday that is not already a holiday (so Christmas on a Sunday moves to the Tuesday, after Boxing Day).
export function bankHolidays(year) {
  const easter = easterSunday(year);
  const usual = [
    utcDate(year, 1, 1),        // New Year's Day
    addDays(easter, -2),        // Good Friday
    addDays(easter, 1),         // Easter Monday
    firstMonday(year, 5),       // Early May
    lastMonday(year, 5),        // Spring
    lastMonday(year, 8),        // Summer
    utcDate(year, 12, 25),      // Christmas Day
    utcDate(year, 12, 26)       // Boxing Day
  ];
  const days = new Set(usual.filter(d => !isWeekend(d)).map(isoDate));
  for (const d of usual.filter(isWeekend)) {
    let sub = addDays(d, 1);
    while (isWeekend(sub) || days.has(isoDate(sub))) sub = addDays(sub, 1);
    days.add(isoDate(sub));
  }
  for (const extra of EXTRA_BANK_HOLIDAYS) if (extra.startsWith(`${year}-`)) days.add(extra);
  return days;
}

export const isBankHoliday = ukDate => bankHolidays(Number(ukDate.slice(0, 4))).has(ukDate);

// ---------- the daily pings: "I love you" every day, "See you soon" on weekdays ----------
// Each ping goes out at most once a UK day, at a time nobody can work out from this (public) code:
//   love  every day        09:00-21:00 UK time (slots 09:00, 09:15 ... 20:45)
//   soon  Monday-Friday    06:30-15:00 UK time (slots 06:30, 06:45 ... 14:45); never on a Saturday, Sunday or an
//                          England and Wales bank holiday
// One cron, DAILY_CRON, runs every 15 minutes from 05:00 to 20:45 UTC. That is 05:00-20:45 UK time in GMT and
// 06:00-21:45 in BST, so both windows are covered all year; the Worker works out UK time and which ping is due.
// Each ping gets its own secret 15-minute slot per UK day from an HMAC of the date (a different label per ping, so the
// two slots are independent). The first run at or after the slot writes that ping's "sent" marker for the date and
// sends; a missed run is picked up by the next one inside the window, and the marker stops a second send.
// Nothing goes out outside a ping's window.
export const DAILY_CRON = '*/15 5-20 * * *';
export const LOVE_WINDOW = Object.freeze({ start: 9 * 60, end: 21 * 60, step: 15 }); // minutes after UK midnight
export const SOON_WINDOW = Object.freeze({ start: 6 * 60 + 30, end: 15 * 60, step: 15 });
export const LOVE_MARKER_PREFIX = 'love-sent:';
export const SOON_MARKER_PREFIX = 'soon-sent:';
export const MARKER_TTL_SECONDS = 3 * 24 * 60 * 60;

const PINGS = Object.freeze({
  love: { window: LOVE_WINDOW, label: 'love-slot', markerPrefix: LOVE_MARKER_PREFIX, workdaysOnly: false, outside: 'outside 9-21 UK' },
  soon: { window: SOON_WINDOW, label: 'soon-slot', markerPrefix: SOON_MARKER_PREFIX, workdaysOnly: true, outside: 'outside 06:30-15 UK' }
});

const ukClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

// UK local date ("2026-07-15") and minutes after UK midnight, for a moment in time. Handles GMT and BST.
export function ukTime(ms) {
  const part = Object.fromEntries(ukClock.formatToParts(new Date(ms)).map(p => [p.type, p.value]));
  return { date: `${part.year}-${part.month}-${part.day}`, minutes: Number(part.hour) * 60 + Number(part.minute) };
}

// Monday to Friday, for a UK local date from ukTime ("2026-07-15").
export function isUkWeekday(ukDate) {
  const day = new Date(`${ukDate}T12:00:00Z`).getUTCDay(); // the calendar date's weekday; 0 = Sunday, 6 = Saturday
  return day >= 1 && day <= 5;
}

// The secret behind each day's slots: LOVE_SEED if set, otherwise derived from the VAPID private key (also secret).
function slotSecret(env) {
  if (typeof env.LOVE_SEED === 'string' && env.LOVE_SEED.length > 0) return `seed:${env.LOVE_SEED}`;
  if (typeof env.VAPID_PRIVATE_KEY === 'string' && env.VAPID_PRIVATE_KEY.length > 0) return `vapid:${env.VAPID_PRIVATE_KEY}`;
  throw new Error('set LOVE_SEED or VAPID_PRIVATE_KEY');
}

// Minutes after UK midnight for the given UK date's ping, in 15-minute steps inside that ping's window.
async function pingSlot(env, ukDate, kind) {
  const { window, label } = PINGS[kind];
  const key = await crypto.subtle.importKey('raw', encoder.encode(slotSecret(env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${label}:${ukDate}`)));
  const n = ((mac[0] << 24) | (mac[1] << 16) | (mac[2] << 8) | mac[3]) >>> 0;
  return window.start + (n % ((window.end - window.start) / window.step)) * window.step;
}

// 540 (09:00) to 1245 (20:45).
export const loveSlot = (env, ukDate) => pingSlot(env, ukDate, 'love');
// 390 (06:30) to 885 (14:45).
export const soonSlot = (env, ukDate) => pingSlot(env, ukDate, 'soon');

// Sends at most one push of this kind per UK day, at or after its slot and inside its window.
async function sendDailyPing(env, deps, kind) {
  const { window, markerPrefix, workdaysOnly, outside } = PINGS[kind];
  const { now = Date.now } = deps;
  const { date, minutes } = ukTime(now());
  if (workdaysOnly && !isUkWeekday(date)) return { kind, skipped: 'weekend' };
  if (workdaysOnly && isBankHoliday(date)) return { kind, skipped: 'bank holiday' };
  if (minutes < window.start || minutes >= window.end) return { kind, skipped: outside };
  if (minutes < (await pingSlot(env, date, kind))) return { kind, skipped: 'not yet' };
  const marker = markerPrefix + date;
  if ((await env.SUBS.get(marker)) !== null) return { kind, skipped: 'already sent today' };
  // Mark first, so an overlapping run can't send twice.
  await env.SUBS.put(marker, new Date(now()).toISOString(), { expirationTtl: MARKER_TTL_SECONDS });
  let result;
  try {
    result = await sendToAll(env, deps, kind);
  } catch (error) {
    await env.SUBS.delete(marker); // nothing went out: let the next run try again
    throw error;
  }
  // Every phone failed (none reached): let the next run try again. Phones that got it are never sent a second one.
  if (result.sent === 0 && result.failed > 0) await env.SUBS.delete(marker);
  return { kind, ...result };
}

// "I love you": once a UK day, inside 09:00-21:00.
export const sendDailyLove = (env, deps = {}) => sendDailyPing(env, deps, 'love');
// "See you soon": once a UK weekday that is not a bank holiday, inside 06:30-15:00.
export const sendWeekdaySoon = (env, deps = {}) => sendDailyPing(env, deps, 'soon');

// Sends a small encrypted push ({"kind": ...}) to every saved subscription; forgets the ones the push service says are gone.
export async function sendToAll(env, { fetch: doFetch = globalThis.fetch, now = Date.now } = {}, kind = 'test') {
  const vapid = await importVapidKey(env.VAPID_PRIVATE_KEY);
  const result = { sent: 0, removed: 0, failed: 0 };
  const keys = await listKeys(env.SUBS);
  await Promise.all(keys.map(async key => {
    const raw = await env.SUBS.get(key);
    let subscription;
    try {
      subscription = JSON.parse(raw);
    } catch {
      subscription = null;
    }
    if (!subscription || typeof validateSubscription(subscription) === 'string') {
      await env.SUBS.delete(key);
      result.removed++;
      return;
    }
    try {
      const response = await doFetch(subscription.endpoint, {
        method: 'POST',
        headers: {
          Authorization: await vapidAuthorization(subscription.endpoint, vapid, env.VAPID_SUBJECT, now()),
          TTL: '86400',
          Urgency: 'high',
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream'
        },
        body: await encryptPayload(new TextEncoder().encode(JSON.stringify({ kind })), subscription)
      });
      if (response.status === 404 || response.status === 410) {
        await env.SUBS.delete(key);
        result.removed++;
      } else if (response.ok) {
        result.sent++;
      } else {
        result.failed++;
        console.warn(`push to ${new URL(subscription.endpoint).hostname} failed: ${response.status}`);
      }
    } catch (error) {
      result.failed++;
      console.warn(`push failed: ${error.message}`);
    }
  }));
  return result;
}

// ---------- entry points ----------

export async function handleRequest(request, env, deps = {}) {
  const url = new URL(request.url);

  if (url.pathname === '/subscribe') {
    if (request.method === 'OPTIONS') {
      if (request.headers.get('Origin') !== ALLOWED_ORIGIN) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    if (request.method === 'POST') return handleSubscribe(request, env);
    return json(405, { error: 'method not allowed' }, { Allow: 'POST, OPTIONS' });
  }

  if (url.pathname === '/test') {
    if (request.method !== 'POST') return json(405, { error: 'method not allowed' }, { Allow: 'POST' });
    const token = request.headers.get('X-Test-Token');
    if (!env.TEST_TOKEN || !token || !(await safeEqual(token, env.TEST_TOKEN))) return json(403, { error: 'forbidden' });
    return json(200, await sendToAll(env, deps));
  }

  return json(404, { error: 'not found' });
}

// The daily cron, or any cron that runs every day (day of month and month both "*"), even if Cloudflare hands the
// string back written differently. Such a cron must never reach the special-day send below, which would send on every run.
export function isDailyCron(cron) {
  if (cron === DAILY_CRON) return true;
  const fields = String(cron).trim().split(/\s+/);
  return fields.length === 5 && fields[2] === '*' && fields[3] === '*';
}

// Every run of the daily cron checks both pings; each one sends only when it is due (usually neither is).
// If one ping throws, the other still gets its turn, then the error is rethrown so the run shows as failed.
export async function handleScheduled(env, deps = {}, cron = '') {
  if (!Object.hasOwn(CRON_KINDS, cron) && isDailyCron(cron)) {
    const results = {};
    let failure;
    for (const [kind, send] of [['love', sendDailyLove], ['soon', sendWeekdaySoon]]) {
      try {
        results[kind] = await send(env, deps);
        if (!results[kind].skipped) console.log(`${kind} push: ${JSON.stringify(results[kind])}`);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
    return results;
  }
  const kind = CRON_KINDS[cron] ?? 'special';
  const result = await sendToAll(env, deps, kind);
  console.log(`${kind} push: ${JSON.stringify(result)}`);
  return result;
}

export default {
  fetch: (request, env) => handleRequest(request, env),
  scheduled: (controller, env, ctx) => ctx.waitUntil(handleScheduled(env, {}, controller.cron))
};
