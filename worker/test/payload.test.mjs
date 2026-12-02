import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encryptPayload, base64url, fromBase64url, sendToAll, handleScheduled, CRON_KINDS, DAILY_CRON, loveSlot, soonSlot } from '../index.js';

const { subtle } = globalThis.crypto;

// RFC 8291 Appendix A: the standard's own worked example, byte for byte.
const RFC = {
  plaintext: 'V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

async function importPair(pub, priv) {
  const p = fromBase64url(pub);
  const jwk = { kty: 'EC', crv: 'P-256', x: base64url(p.slice(1, 33)), y: base64url(p.slice(33, 65)), d: priv, ext: true };
  return {
    publicKey: await subtle.importKey('raw', p, { name: 'ECDH', namedCurve: 'P-256' }, true, []),
    privateKey: await subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']),
  };
}

// What a phone does: decrypt an aes128gcm body with its own private key and auth secret.
async function decrypt(body, uaPair, authSecret) {
  const salt = body.slice(0, 16);
  const idlen = body[20];
  const asPublic = body.slice(21, 21 + idlen);
  const sealed = body.slice(21 + idlen);
  const uaPublic = new Uint8Array(await subtle.exportKey('raw', uaPair.publicKey));
  const asKey = await subtle.importKey('raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: asKey }, uaPair.privateKey, 256));
  const te = new TextEncoder();
  const hk = async (s, ikm, info, n) => new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: s, info }, await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), n * 8));
  const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
  const ikm = await hk(authSecret, ecdh, cat(te.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const cek = await hk(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hk(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const plain = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: nonce }, await subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']), sealed));
  assert.equal(plain[plain.length - 1], 2, 'last-record delimiter');
  return plain.slice(0, -1);
}

test('encryptPayload matches the RFC 8291 worked example byte for byte', async () => {
  const body = await encryptPayload(fromBase64url(RFC.plaintext), { keys: { p256dh: RFC.uaPublic, auth: RFC.auth } },
    { salt: fromBase64url(RFC.salt), serverKeys: await importPair(RFC.asPublic, RFC.asPrivate) });
  assert.equal(base64url(body), RFC.body);
});

test('a phone can decrypt what the Worker sends, and it says which day it is', async () => {
  const ua = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const sub = { endpoint: 'https://web.push.apple.com/QAbc', keys: { p256dh: base64url(new Uint8Array(await subtle.exportKey('raw', ua.publicKey))), auth: base64url(auth) } };
  const sent = [];
  const kv = new Map([['sub:x', JSON.stringify(sub)]]);
  const env = {
    SUBS: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => kv.set(k, v), delete: async (k) => kv.delete(k), list: async ({ prefix = '' } = {}) => ({ keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }) },
    VAPID_PRIVATE_KEY: JSON.stringify(await (async () => { const p = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']); const { kty, crv, x, y, d } = await subtle.exportKey('jwk', p.privateKey); return { kty, crv, x, y, d }; })()),
    VAPID_SUBJECT: 'https://darling.jsspec.uk',
  };
  const fetch = async (url, init) => { sent.push(init); return new Response(null, { status: 201 }); };
  for (const [cron, kind] of [...Object.entries(CRON_KINDS), ['test', 'test']]) {
    sent.length = 0;
    const result = cron === 'test' ? await sendToAll(env, { fetch }) : await handleScheduled(env, { fetch }, cron);
    assert.deepEqual(result, { sent: 1, removed: 0, failed: 0 });
    assert.equal(sent[0].headers['Content-Encoding'], 'aes128gcm');
    assert.equal(sent[0].headers['Content-Length'], undefined);
    const plain = await decrypt(sent[0].body, ua, auth);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(plain)), { kind });
  }
  assert.deepEqual(CRON_KINDS, { '0 8 10 2 *': 'birthday', '0 8 22 2 *': 'anniversary', '0 8 25 12 *': 'christmas' });

  // The daily cron on a weekday (Wednesday 20 January 2027; January, so UTC = UK time): at each ping's own slot
  // the phone gets {"kind":"love"} and {"kind":"soon"}, one of each that day.
  const slots = { love: await loveSlot(env, '2027-01-20'), soon: await soonSlot(env, '2027-01-20') };
  const kinds = [];
  for (const slot of [...new Set(Object.values(slots))].sort((a, b) => a - b)) {
    sent.length = 0;
    const at = Date.UTC(2027, 0, 20, Math.floor(slot / 60), slot % 60);
    const result = await handleScheduled(env, { fetch, now: () => at }, DAILY_CRON);
    for (const kind of ['love', 'soon']) if (slots[kind] === slot) assert.deepEqual(result[kind], { kind, sent: 1, removed: 0, failed: 0 });
    for (const push of sent) kinds.push(JSON.parse(new TextDecoder().decode(await decrypt(push.body, ua, auth))).kind);
  }
  assert.deepEqual(kinds.sort(), ['love', 'soon']);
});
