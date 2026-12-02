// Christmas morning surprise: a tiny Cloudflare Worker with no npm dependencies.
//
//   POST /subscribe  the site saves a phone's push subscription (CORS: darling.jsspec.uk only)
//   POST /test       sends a test push to every saved phone (needs the X-Test-Token secret)
//   cron             sends the special-day pushes, and one "I love you" a day (see wrangler.toml)
//
// Each push carries a tiny encrypted message (RFC 8291, aes128gcm) saying which day it is,
// e.g. {"kind":"birthday"}; the service worker on the phone picks the words. VAPID (RFC 8292) signs it.
//
// Bindings and secrets (see README, "Christmas surprise"):
//   SUBS               KV namespace holding the subscriptions
//   VAPID_PRIVATE_KEY  secret: the private JWK printed by `node worker/make-vapid.mjs`
//   VAPID_SUBJECT      secret: a contact, e.g. "mailto:you@example.com"
//   TEST_TOKEN         secret: any long random string, for POST /test
//   LOVE_SEED          optional secret: any long random string; picks each day's time for the love ping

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

// ---------- the daily "I love you" ----------
// One push a day at a time between 09:00 and 21:00 UK time that nobody can work out from this (public) code.
// The cron runs every 15 minutes from 08:00 to 20:45 UTC, which covers 09:00-20:45 UK time in both GMT and BST.
// Each UK day gets a secret 15-minute slot (09:00, 09:15 ... 20:45) from an HMAC of the date. The first run at or
// after the slot writes a "sent" marker for that date and sends; a missed run is picked up by the next one, and the
// marker stops a second send. Nothing goes out before 09:00 or from 21:00 UK time.
export const LOVE_CRON = '*/15 8-20 * * *';
export const LOVE_WINDOW = Object.freeze({ start: 9 * 60, end: 21 * 60, step: 15 }); // minutes after UK midnight
export const LOVE_MARKER_PREFIX = 'love-sent:';
export const LOVE_MARKER_TTL_SECONDS = 3 * 24 * 60 * 60;
const LOVE_SLOTS = (LOVE_WINDOW.end - LOVE_WINDOW.start) / LOVE_WINDOW.step; // 48

const ukClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

// UK local date ("2026-07-15") and minutes after UK midnight, for a moment in time. Handles GMT and BST.
export function ukTime(ms) {
  const part = Object.fromEntries(ukClock.formatToParts(new Date(ms)).map(p => [p.type, p.value]));
  return { date: `${part.year}-${part.month}-${part.day}`, minutes: Number(part.hour) * 60 + Number(part.minute) };
}

// The secret behind each day's slot: LOVE_SEED if set, otherwise derived from the VAPID private key (also secret).
function loveSecret(env) {
  if (typeof env.LOVE_SEED === 'string' && env.LOVE_SEED.length > 0) return `seed:${env.LOVE_SEED}`;
  if (typeof env.VAPID_PRIVATE_KEY === 'string' && env.VAPID_PRIVATE_KEY.length > 0) return `vapid:${env.VAPID_PRIVATE_KEY}`;
  throw new Error('set LOVE_SEED or VAPID_PRIVATE_KEY');
}

// Minutes after UK midnight for the given UK date's love ping: 540 (09:00) to 1245 (20:45), in 15-minute steps.
export async function loveSlot(env, ukDate) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(loveSecret(env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`love-slot:${ukDate}`)));
  const n = ((mac[0] << 24) | (mac[1] << 16) | (mac[2] << 8) | mac[3]) >>> 0;
  return LOVE_WINDOW.start + (n % LOVE_SLOTS) * LOVE_WINDOW.step;
}

// Called by the every-15-minutes cron. Sends at most one love push per UK day, inside the 9-21 window.
export async function sendDailyLove(env, deps = {}) {
  const { now = Date.now } = deps;
  const { date, minutes } = ukTime(now());
  if (minutes < LOVE_WINDOW.start || minutes >= LOVE_WINDOW.end) return { kind: 'love', skipped: 'outside 9-21 UK' };
  if (minutes < (await loveSlot(env, date))) return { kind: 'love', skipped: 'not yet' };
  const marker = LOVE_MARKER_PREFIX + date;
  if ((await env.SUBS.get(marker)) !== null) return { kind: 'love', skipped: 'already sent today' };
  // Mark first, so an overlapping run can't send twice.
  await env.SUBS.put(marker, new Date(now()).toISOString(), { expirationTtl: LOVE_MARKER_TTL_SECONDS });
  let result;
  try {
    result = await sendToAll(env, deps, 'love');
  } catch (error) {
    await env.SUBS.delete(marker); // nothing went out: let the next run try again
    throw error;
  }
  // Every phone failed (none reached): let the next run try again. Phones that got it are never sent a second one.
  if (result.sent === 0 && result.failed > 0) await env.SUBS.delete(marker);
  return { kind: 'love', ...result };
}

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

// The love cron, or any cron that runs every day (day of month and month both "*"), even if Cloudflare hands the
// string back written differently. Such a cron must never reach the special-day send below, which would send on every run.
export function isLoveCron(cron) {
  if (cron === LOVE_CRON) return true;
  const fields = String(cron).trim().split(/\s+/);
  return fields.length === 5 && fields[2] === '*' && fields[3] === '*';
}

export async function handleScheduled(env, deps = {}, cron = '') {
  if (!Object.hasOwn(CRON_KINDS, cron) && isLoveCron(cron)) {
    const result = await sendDailyLove(env, deps);
    if (!result.skipped) console.log(`love push: ${JSON.stringify(result)}`);
    return result;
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
