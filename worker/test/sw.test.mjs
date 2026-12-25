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
  assert.equal(shown.title, '💜 Just because, darling');
  assert.equal(shown.tag, 'for-darling-love', 'never replaces an unread special-day notification');
});

test('a soon push shows "See you soon" with its own tag', async () => {
  const push = loadServiceWorker();
  const shown = await push('soon');
  assert.equal(shown.title, '💜 Hey darling');
  assert.equal(shown.body, 'See you soon 💜');
  assert.equal(shown.tag, 'for-darling-soon', 'never replaces an unread love or special-day notification');
  assert.notEqual(shown.tag, (await push('love')).tag);
  const testPush = await push('test');
  assert.deepEqual([testPush.title, testPush.body, testPush.tag], ['✨ Notifications are working', 'See you soon 💜', 'for-darling'], 'the test push is unchanged');
});

test('the special days and the test push show the same words as before', async () => {
  const push = loadServiceWorker();
  assert.deepEqual(
    [await push('birthday'), await push('anniversary'), await push('christmas'), await push('test')].map(n => [n.title, n.tag]),
    [['🎂 Happy birthday, darling!', 'for-darling'], ['💜 Happy anniversary!', 'for-darling'], ['🎄 Merry Christmas, darling!', 'for-darling'], ['✨ Notifications are working', 'for-darling']]
  );
});

test('a drop push says the day\'s surprise is ready, and a rare one sounds more exciting without saying what it is', async () => {
  const push = loadServiceWorker();
  const drop = await push('drop');
  assert.deepEqual([drop.title, drop.body, drop.tag], ['🎁 Today\'s surprise is ready', 'Come and see 💜', 'for-darling-drop']);
  assert.equal(drop.data.url, './#today', 'opens at the surprise');
  const rare = await push('rare');
  assert.equal(rare.tag, 'for-darling-drop', 'one drop notification a day');
  assert.notEqual(rare.title, drop.title);
  assert.doesNotMatch(`${rare.title} ${rare.body}`, /voucher|good for/i);
  for (const other of ['love', 'soon', 'test', 'christmas']) assert.notEqual((await push(other)).tag, 'for-darling-drop', other);
  assert.equal((await push('love')).data.url, './', 'the other pings open the page as before');
});
