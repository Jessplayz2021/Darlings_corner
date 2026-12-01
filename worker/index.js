// Christmas morning surprise: a tiny Cloudflare Worker with no npm dependencies.
//
//   POST /subscribe  the site saves a phone's push subscription (CORS: darling.jsspec.uk only)
//   POST /test       sends a test push to every saved phone (needs the X-Test-Token secret)
//   cron             sends the Christmas push (see wrangler.toml)
//
// Pushes are sent with an empty body, so no payload encryption is needed: the service
// worker on the phone picks the words by date. Only VAPID (RFC 8292) signing happens here.
//
// Bindings and secrets (see README, "Christmas surprise"):
//   SUBS               KV namespace holding the subscriptions
//   VAPID_PRIVATE_KEY  secret: the private JWK printed by `node worker/make-vapid.mjs`
//   VAPID_SUBJECT      secret: a contact, e.g. "mailto:you@example.com"
//   TEST_TOKEN         secret: any long random string, for POST /test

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

// Sends an empty push to every saved subscription; forgets the ones the push service says are gone.
export async function sendToAll(env, { fetch: doFetch = globalThis.fetch, now = Date.now } = {}) {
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
          'Content-Length': '0'
        }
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

export async function handleScheduled(env, deps = {}) {
  const result = await sendToAll(env, deps);
  console.log(`Christmas push: ${JSON.stringify(result)}`);
  return result;
}

export default {
  fetch: (request, env) => handleRequest(request, env),
  scheduled: (controller, env, ctx) => ctx.waitUntil(handleScheduled(env))
};
