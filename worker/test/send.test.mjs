import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { handleRequest, handleScheduled, subscriptionKey } from '../index.js';
import { fakeSubscription, testEnv } from './helpers.mjs';

async function seed(env, endpoints) {
  for (const endpoint of endpoints) {
    await env.SUBS.put(await subscriptionKey(endpoint), JSON.stringify(fakeSubscription(endpoint)));
  }
}

function mockFetch(statusFor) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const status = statusFor(url);
    if (status instanceof Error) throw status;
    return new Response(null, { status });
  };
  return { fetch, calls };
}

const KEPT = 'https://web.push.apple.com/kept';
const GONE = 'https://web.push.apple.com/gone';
const MISSING = 'https://fcm.googleapis.com/fcm/send/missing';
const FLAKY = 'https://updates.push.services.mozilla.com/wpush/v2/flaky';

test('scheduled send: a small encrypted VAPID push to everyone; 201 kept, 404/410 deleted, other errors kept', async () => {
  const { env } = await testEnv();
  await seed(env, [KEPT, GONE, MISSING, FLAKY]);
  const { fetch, calls } = mockFetch(url => ({ [KEPT]: 201, [GONE]: 410, [MISSING]: 404, [FLAKY]: 503 })[url]);

  const result = await handleScheduled(env, { fetch });
  assert.deepEqual(result, { sent: 1, removed: 2, failed: 1 });
  assert.equal(calls.length, 4);

  for (const { url, init } of calls) {
    assert.equal(init.method, 'POST');
    assert.ok(init.body instanceof Uint8Array && init.body.length > 86, 'an encrypted payload (salt, header, key, sealed kind)');
    assert.equal(init.headers.TTL, '86400');
    assert.equal(init.headers.Urgency, 'high');
    assert.equal(init.headers['Content-Encoding'], 'aes128gcm');
    assert.match(init.headers.Authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/);
    const claims = JSON.parse(Buffer.from(init.headers.Authorization.split('.')[1], 'base64url'));
    assert.equal(claims.aud, new URL(url).origin);
  }

  assert.ok(env.SUBS.store.has(await subscriptionKey(KEPT)));
  assert.ok(env.SUBS.store.has(await subscriptionKey(FLAKY)));
  assert.ok(!env.SUBS.store.has(await subscriptionKey(GONE)));
  assert.ok(!env.SUBS.store.has(await subscriptionKey(MISSING)));
});

test('a network error on one phone does not stop the others', async () => {
  const { env } = await testEnv();
  await seed(env, [KEPT, FLAKY]);
  const { fetch } = mockFetch(url => (url === FLAKY ? new Error('network down') : 201));
  assert.deepEqual(await handleScheduled(env, { fetch }), { sent: 1, removed: 0, failed: 1 });
  assert.equal(env.SUBS.store.size, 2);
});

test('the default export wires the cron to the same send', async () => {
  const { env } = await testEnv();
  const original = globalThis.fetch;
  const { fetch, calls } = mockFetch(() => 201);
  globalThis.fetch = fetch;
  try {
    await seed(env, [KEPT]);
    let pending;
    worker.scheduled({ cron: '0 8 25 12 *' }, env, { waitUntil: p => { pending = p; } });
    assert.deepEqual(await pending, { sent: 1, removed: 0, failed: 0 });
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = original;
  }
});

test('/test needs the right X-Test-Token', async () => {
  const { env } = await testEnv();
  await seed(env, [KEPT, GONE]);
  const { fetch, calls } = mockFetch(url => (url === GONE ? 410 : 201));
  const post = headers => new Request('https://w.example/test', { method: 'POST', headers });

  assert.equal((await handleRequest(post({}), env, { fetch })).status, 403);
  assert.equal((await handleRequest(post({ 'X-Test-Token': 'wrong' }), env, { fetch })).status, 403);
  assert.equal((await handleRequest(post({ 'X-Test-Token': `${env.TEST_TOKEN}x` }), env, { fetch })).status, 403);
  assert.equal((await handleRequest(new Request('https://w.example/test', { headers: { 'X-Test-Token': env.TEST_TOKEN } }), env, { fetch })).status, 405);
  assert.equal(calls.length, 0, 'nothing sent without the token');

  const ok = await handleRequest(post({ 'X-Test-Token': env.TEST_TOKEN }), env, { fetch });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { sent: 1, removed: 1, failed: 0 });
  assert.equal(calls.length, 2);
});

test('/test is closed when TEST_TOKEN is not set', async () => {
  const { env } = await testEnv({ TEST_TOKEN: undefined });
  const { fetch, calls } = mockFetch(() => 201);
  for (const token of [undefined, '', 'undefined']) {
    const headers = token === undefined ? {} : { 'X-Test-Token': token };
    const response = await handleRequest(new Request('https://w.example/test', { method: 'POST', headers }), env, { fetch });
    assert.equal(response.status, 403);
  }
  assert.equal(calls.length, 0);
});
