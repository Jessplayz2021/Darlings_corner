'use strict';

// A tiny service worker for the special-day surprises, the daily "I love you", the weekday "See you soon" and the
// daily drop. No caching.
// Each push says which kind it is ({"kind": ...}) and the words are chosen here; an older push with
// no payload falls back to the phone's own date.
// iPhone turns notifications off for a site that receives a push without showing one,
// so every push shows a notification.

const ICON = 'icons/icon-512.png';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

// The special days (month is 1-12). The Worker's crons fire at 8am UK time on each of them.
const DAYS = [
  { kind: 'birthday', month: 2, day: 10, title: '🎂 Happy birthday, darling!', body: 'The world got a little brighter on this day. Have the best one, my favourite person 💜' },
  { kind: 'anniversary', month: 2, day: 22, title: '💜 Happy anniversary!', body: 'Another year of us. Here\'s to all the adventures still to come ✨' },
  { kind: 'christmas', month: 12, day: 25, title: '🎄 Merry Christmas, darling!', body: 'Wishing the cosiest, happiest Christmas to my favourite person 💜' },
];

// Not tied to a date. "love" is the daily ping (once a day, sometime between 9am and 9pm UK time);
// "soon" is the weekday ping (once a weekday, sometime between 6:30am and 3pm UK time).
// "drop" says the day's surprise has unlocked (from 8am UK time); "rare" is the same, on a day something rarer turned up.
// Each has its own tag so it never replaces another notification she hasn't read yet.
const OTHER = {
  test: { title: '✨ Notifications are working', body: 'See you soon 💜', tag: 'for-darling' },
  love: { title: '💜 Just because, darling', body: 'I love you ❤️', tag: 'for-darling-love' },
  soon: { title: '💜 Hey darling', body: 'See you soon 💜', tag: 'for-darling-soon' },
  drop: { title: '🎁 Today\'s surprise is ready', body: 'Come and see 💜', tag: 'for-darling-drop', url: './#today' },
  rare: { title: '🌟 Ooh, something rare turned up', body: 'This one doesn\'t come along often… come and see 💜', tag: 'for-darling-drop', url: './#today' },
};

// Today's special day, or yesterday's if the push was held back overnight. Anything else is a test.
function messageFor(now) {
  for (const back of [0, 1]) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
    const hit = DAYS.find(x => x.month === d.getMonth() + 1 && x.day === d.getDate());
    if (hit) return hit;
  }
  return OTHER.test;
}

// The push says which day it is ({"kind": ...}); an older or empty push falls back to the date.
function kindOf(event) {
  try { return event.data ? event.data.json().kind : null; } catch { return null; }
}

self.addEventListener('push', event => {
  const kind = kindOf(event);
  const { title, body, tag = 'for-darling', url = './' } = DAYS.find(d => d.kind === kind)
    ?? (Object.hasOwn(OTHER, kind) ? OTHER[kind] : messageFor(new Date()));
  event.waitUntil(self.registration.showNotification(title, { body, icon: ICON, tag, data: { url } }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || './', self.registration.scope).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = windows.find(client => client.url.startsWith(self.registration.scope));
    if (open) return open.focus();
    return self.clients.openWindow(url);
  })());
});
