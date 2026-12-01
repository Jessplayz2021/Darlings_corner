import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest, subscriptionKey, ALLOWED_ORIGIN, MAX_SUBSCRIPTIONS, isKnownPushHost } from '../index.js';
import { fakeSubscription, subscribeRequest, testEnv } from './helpers.mjs';

test('saves a valid subscription under a hash of its endpoint, with CORS for the site only', async () => {
  const { env } = await testEnv();
  const sub = fakeSubscription();
  const response = await handleRequest(subscribeRequest(sub), env);
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), ALLOWED_ORIGIN);

  const key = await subscriptionKey(sub.endpoint);
  assert.ok(!key.includes(sub.endpoint), 'endpoint is not used as the key');
  const saved = JSON.parse(env.SUBS.store.get(key));
  assert.equal(saved.endpoint, sub.endpoint);
  assert.deepEqual(saved.keys, sub.keys);
  assert.equal(env.SUBS.store.size, 1);

  // Saving the same phone again overwrites rather than adding a second entry.
  assert.equal((await handleRequest(subscribeRequest(sub), env)).status, 201);
  assert.equal(env.SUBS.store.size, 1);
});

test('answers the CORS preflight only for the site origin', async () => {
  const { env } = await testEnv();
  const preflight = origin => new Request('https://w.example/subscribe', {
    method: 'OPTIONS',
    headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' }
  });
  const ok = await handleRequest(preflight(ALLOWED_ORIGIN), env);
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), ALLOWED_ORIGIN);
  assert.match(ok.headers.get('Access-Control-Allow-Methods'), /POST/);
  assert.match(ok.headers.get('Access-Control-Allow-Headers'), /Content-Type/i);

  const bad = await handleRequest(preflight('https://evil.example'), env);
  assert.equal(bad.status, 403);
  assert.equal(bad.headers.get('Access-Control-Allow-Origin'), null);
});

test('refuses other origins and requests with no origin', async () => {
  const { env } = await testEnv();
  for (const origin of ['https://evil.example', 'http://darling.jsspec.uk', 'https://darling.jsspec.uk.evil.example', null]) {
    const response = await handleRequest(subscribeRequest(fakeSubscription(), { origin }), env);
    assert.equal(response.status, 403, `origin ${origin}`);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
  }
  assert.equal(env.SUBS.store.size, 0);
});

test('refuses endpoints that are not a known push service', async () => {
  const { env } = await testEnv();
  for (const endpoint of [
    'https://evil.example/push',
    'https://web.push.apple.com.evil.example/x',
    'https://notify.windows.com.evil.example/x',
    'https://evilpush.apple.com/x',
    'http://web.push.apple.com/x',
    'https://web.push.apple.com:8443/x',
    'https://user:pw@web.push.apple.com/x',
    'javascript:alert(1)',
    'not a url'
  ]) {
    const response = await handleRequest(subscribeRequest(fakeSubscription(endpoint)), env);
    assert.equal(response.status, 400, endpoint);
  }
  assert.equal(env.SUBS.store.size, 0);
  assert.ok(isKnownPushHost('wns2-par02p.notify.windows.com'));
  assert.ok(isKnownPushHost('api.push.apple.com'));
  assert.ok(isKnownPushHost('updates.push.services.mozilla.com'));
  assert.ok(!isKnownPushHost('notify.windows.com'));
});

test('refuses bad shapes and bad JSON', async () => {
  const { env } = await testEnv();
  const good = fakeSubscription();
  for (const body of [
    'not json',
    '[]',
    'null',
    { endpoint: good.endpoint },
    { endpoint: good.endpoint, keys: { p256dh: good.keys.p256dh } },
    { endpoint: good.endpoint, keys: { p256dh: 'short', auth: good.keys.auth } },
    { endpoint: good.endpoint, keys: { p256dh: good.keys.p256dh, auth: '<script>' } },
    { endpoint: 42, keys: good.keys }
  ]) {
    const response = await handleRequest(subscribeRequest(body), env);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  assert.equal(env.SUBS.store.size, 0);
});

test('refuses bodies over 4 KB, whether or not Content-Length says so', async () => {
  const { env } = await testEnv();
  const big = { ...fakeSubscription(), padding: 'x'.repeat(5000) };
  assert.equal((await handleRequest(subscribeRequest(big), env)).status, 413);

  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 10; i++) controller.enqueue(new TextEncoder().encode('x'.repeat(1000)));
      controller.close();
    }
  });
  const chunked = new Request('https://w.example/subscribe', { method: 'POST', headers: { Origin: ALLOWED_ORIGIN }, body: stream, duplex: 'half' });
  assert.equal((await handleRequest(chunked, env)).status, 413);
  assert.equal(env.SUBS.store.size, 0);
});

test(`stops accepting new phones after ${MAX_SUBSCRIPTIONS}, but still lets existing ones refresh`, async () => {
  const { env } = await testEnv();
  for (let i = 0; i < MAX_SUBSCRIPTIONS; i++) {
    const response = await handleRequest(subscribeRequest(fakeSubscription(`https://web.push.apple.com/phone-${i}`)), env);
    assert.equal(response.status, 201);
  }
  const extra = await handleRequest(subscribeRequest(fakeSubscription('https://web.push.apple.com/one-too-many')), env);
  assert.equal(extra.status, 507);
  assert.equal(env.SUBS.store.size, MAX_SUBSCRIPTIONS);

  const again = await handleRequest(subscribeRequest(fakeSubscription('https://web.push.apple.com/phone-3')), env);
  assert.equal(again.status, 201);
  assert.equal(env.SUBS.store.size, MAX_SUBSCRIPTIONS);
});

test('other paths and methods are not served', async () => {
  const { env } = await testEnv();
  assert.equal((await handleRequest(new Request('https://w.example/'), env)).status, 404);
  assert.equal((await handleRequest(new Request('https://w.example/subscribe'), env)).status, 405);
});
