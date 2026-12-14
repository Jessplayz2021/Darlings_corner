// Shared test helpers: an in-memory KV (with list metadata, like Cloudflare's), throwaway VAPID keys and fake subscriptions.
import { ALLOWED_ORIGIN } from '../index.js';

export function memoryKV() {
  const store = new Map();
  const meta = new Map();
  return {
    store,
    meta,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value, options = {}) {
      store.set(key, String(value));
      if (options.metadata !== undefined) meta.set(key, JSON.parse(JSON.stringify(options.metadata)));
      else meta.delete(key);
    },
    async delete(key) {
      store.delete(key);
      meta.delete(key);
    },
    async list({ prefix = '' } = {}) {
      const keys = [...store.keys()].filter(k => k.startsWith(prefix)).sort().map(name => (meta.has(name) ? { name, metadata: meta.get(name) } : { name }));
      return { keys, list_complete: true };
    }
  };
}

// A fresh key pair made in the test run, never a real one.
export async function testVapid() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { kty, crv, x, y, d } = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return { privateJwk: JSON.stringify({ kty, crv, x, y, d }), publicKey: pair.publicKey };
}

const b64 = bytes => Buffer.from(bytes).toString('base64url');

export function fakeSubscription(endpoint = 'https://web.push.apple.com/QGx-example-token') {
  // A real P-256 point (the browser key from RFC 8291's example), so pushes can be encrypted to it.
  const p256dh = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
  return { endpoint, expirationTime: null, keys: { p256dh, auth: b64(new Uint8Array(16).fill(9)) } };
}

export function subscribeRequest(body, { origin = ALLOWED_ORIGIN, headers = {} } = {}) {
  const h = { 'Content-Type': 'application/json', ...headers };
  if (origin) h.Origin = origin;
  return new Request('https://darling-christmas.example.workers.dev/subscribe', {
    method: 'POST',
    headers: h,
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
}

export async function testEnv(overrides = {}) {
  const vapid = await testVapid();
  return {
    env: {
      SUBS: memoryKV(),
      VAPID_PRIVATE_KEY: vapid.privateJwk,
      VAPID_SUBJECT: 'mailto:owner@example.com',
      TEST_TOKEN: 'a-long-random-test-token-for-tests-only',
      ...overrides
    },
    vapid
  };
}
