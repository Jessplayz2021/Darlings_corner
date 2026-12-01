import test from 'node:test';
import assert from 'node:assert/strict';
import { importVapidKey, vapidAuthorization, JWT_LIFETIME_SECONDS } from '../index.js';
import { testVapid } from './helpers.mjs';

const decode = part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

test('builds a VAPID header whose ES256 JWT verifies with the public key', async () => {
  const { privateJwk, publicKey } = await testVapid();
  const vapid = await importVapidKey(privateJwk);
  const now = Date.UTC(2026, 11, 25, 8, 0, 0);
  const header = await vapidAuthorization('https://web.push.apple.com/QGx-abc?x=1', vapid, 'mailto:owner@example.com', now);

  const match = /^vapid t=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+), k=([A-Za-z0-9_-]+)$/.exec(header);
  assert.ok(match, `unexpected header shape: ${header}`);
  const [, h, p, s, k] = match;

  assert.deepEqual(decode(h), { typ: 'JWT', alg: 'ES256' });
  const claims = decode(p);
  assert.equal(claims.aud, 'https://web.push.apple.com');
  assert.equal(claims.sub, 'mailto:owner@example.com');
  assert.ok(claims.exp > now / 1000, 'exp is in the future');
  assert.ok(claims.exp - now / 1000 <= 12 * 3600, 'exp is at most 12 hours away');
  assert.equal(claims.exp, Math.floor(now / 1000) + JWT_LIFETIME_SECONDS);

  // k is the uncompressed public point and matches the generated key.
  const expectedRaw = Buffer.from(await crypto.subtle.exportKey('raw', publicKey));
  const k1 = Buffer.from(k, 'base64url');
  assert.equal(k1.length, 65);
  assert.equal(k1[0], 4);
  assert.ok(k1.equals(expectedRaw));

  // The signature verifies with the public key taken from the header itself.
  const verifyKey = await crypto.subtle.importKey('raw', k1, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const signature = Buffer.from(s, 'base64url');
  assert.equal(signature.length, 64, 'raw r||s signature');
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, verifyKey, signature, new TextEncoder().encode(`${h}.${p}`));
  assert.ok(ok, 'signature verifies');

  // ...and fails if the claims are tampered with.
  const forged = Buffer.from(JSON.stringify({ ...claims, aud: 'https://evil.example' })).toString('base64url');
  assert.equal(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, verifyKey, signature, new TextEncoder().encode(`${h}.${forged}`)), false);
});

test('audience is the push service origin, including for FCM and Windows hosts', async () => {
  const vapid = await importVapidKey((await testVapid()).privateJwk);
  for (const [endpoint, aud] of [
    ['https://fcm.googleapis.com/fcm/send/abc', 'https://fcm.googleapis.com'],
    ['https://wns2-par02p.notify.windows.com/w/?token=abc', 'https://wns2-par02p.notify.windows.com']
  ]) {
    const header = await vapidAuthorization(endpoint, vapid, 'https://darling.jsspec.uk');
    assert.equal(decode(header.split('t=')[1].split('.')[1]).aud, aud);
  }
});

test('refuses a missing or malformed subject and a malformed private key', async () => {
  const vapid = await importVapidKey((await testVapid()).privateJwk);
  await assert.rejects(vapidAuthorization('https://web.push.apple.com/x', vapid, undefined), /VAPID_SUBJECT/);
  await assert.rejects(vapidAuthorization('https://web.push.apple.com/x', vapid, 'owner@example.com'), /VAPID_SUBJECT/);
  await assert.rejects(importVapidKey('not json'), /VAPID_PRIVATE_KEY/);
  await assert.rejects(importVapidKey('{"kty":"EC","crv":"P-256"}'), /VAPID_PRIVATE_KEY/);
});
