'use strict';

// A tiny service worker for the special-day surprises. No caching.
// Pushes arrive with no payload, so the words are chosen here by the phone's own date.
// iPhone turns notifications off for a site that receives a push without showing one,
// so every push shows a notification.

const ICON = 'icons/icon-512.png';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

// The special days (month is 1-12). The Worker's crons fire at 8am UK time on each of them.
const DAYS = [
  { kind: 'birthday', month: 2, day: 10, title: '🎂 Happy birthday, Evie!', body: 'The world got a little brighter on this day. Have the best one, my favourite person 💜' },
  { kind: 'anniversary', month: 2, day: 22, title: '💜 Happy anniversary!', body: 'Another year of us. Here\'s to all the adventures still to come ✨' },
  { kind: 'christmas', month: 12, day: 25, title: '🎄 Merry Christmas, Evie!', body: 'Wishing the cosiest, happiest Christmas to my favourite person 💜' },
];

// Today's special day, or yesterday's if the push was held back overnight. Anything else is a test.
function messageFor(now) {
  for (const back of [0, 1]) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
    const hit = DAYS.find(x => x.month === d.getMonth() + 1 && x.day === d.getDate());
    if (hit) return hit;
  }
  return { title: '✨ Notifications are working', body: 'See you soon 💜' };
}

// The push says which day it is ({"kind": ...}); an older or empty push falls back to the date.
function kindOf(event) {
  try { return event.data ? event.data.json().kind : null; } catch { return null; }
}

self.addEventListener('push', event => {
  const kind = kindOf(event);
  const { title, body } = DAYS.find(d => d.kind === kind)
    ?? (kind === 'test' ? { title: '✨ Notifications are working', body: 'See you soon 💜' } : messageFor(new Date()));
  event.waitUntil(self.registration.showNotification(title, { body, icon: ICON, tag: 'for-evie', data: { url: './' } }));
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
