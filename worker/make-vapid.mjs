// Makes a fresh VAPID key pair for the Christmas surprise and prints it. Nothing is written to disk.
// Run: node worker/make-vapid.mjs (or `node make-vapid.mjs` inside worker/)
//
// The public key goes into push.js. The private key is a SECRET: this repository is public,
// so never paste it into any file here. Store it only with `npx wrangler secret put`.
const { subtle } = globalThis.crypto;

const base64url = bytes => Buffer.from(bytes).toString('base64url');

const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const publicKey = base64url(new Uint8Array(await subtle.exportKey('raw', pair.publicKey)));
const { kty, crv, x, y, d } = await subtle.exportKey('jwk', pair.privateKey);
const privateJwk = JSON.stringify({ kty, crv, x, y, d });

console.log(`
1) Public key: paste into VAPID_PUBLIC_KEY at the top of push.js (safe to publish)

${publicKey}

2) Private key: a SECRET. Do not save it in this repository.
   In the worker folder (cd worker), run:

   npx wrangler secret put VAPID_PRIVATE_KEY

   and when it asks for the value, paste this whole line (including the braces):

${privateJwk}

If you lose the private key, run this script again, set the new secret, update push.js,
and ask each phone to tap the surprise button again (old subscriptions stop working).
`);
