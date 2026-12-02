// The site's service worker (sw.js), run in a sandbox with a fake `self`: which words each push kind shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../../sw.js', import.meta.url), 'utf8');

function loadServiceWorker() {
  const handlers = {};
  const shown = [];
  const self = {
    addEventListener: (type, fn) => { handlers[type] = fn; },
    skipWaiting: () => {},
    clients: { claim: async () => {} },
    registration: { scope: 'https://darling.jsspec.uk/', showNotification: async (title, options) => { shown.push({ title, ...options }); } }
  };
  vm.runInNewContext(source, { self, URL, console });
  return async kind => {
    let pending;
    handlers.push({ data: { json: () => ({ kind }) }, waitUntil: p => { pending = p; } });
    await pending;
    return shown.pop();
  };
}

test('a love push shows "I love you" with its own tag', async () => {
  const push = loadServiceWorker();
  const shown = await push('love');
  assert.equal(shown.body, 'I love you ❤️');
  assert.equal(shown.title, '💜 Just because, Evie');
  assert.equal(shown.tag, 'for-evie-love', 'never replaces an unread special-day notification');
});

test('the special days and the test push show the same words as before', async () => {
  const push = loadServiceWorker();
  assert.deepEqual(
    [await push('birthday'), await push('anniversary'), await push('christmas'), await push('test')].map(n => [n.title, n.tag]),
    [['🎂 Happy birthday, Evie!', 'for-evie'], ['💜 Happy anniversary!', 'for-evie'], ['🎄 Merry Christmas, Evie!', 'for-evie'], ['✨ Notifications are working', 'for-evie']]
  );
});
