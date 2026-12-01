'use strict';

// A tiny service worker for the Christmas morning surprise. No caching.
// Pushes arrive with no payload, so the words are chosen here by the phone's own date.
// iPhone turns notifications off for a site that receives a push without showing one,
// so every push shows a notification.

const ICON = 'icons/icon-512.png';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  const now = new Date();
  const christmas = now.getMonth() === 11 && now.getDate() >= 25;
  const title = christmas ? '🎄 Merry Christmas, Evie!' : '✨ Notifications are working';
  const body = christmas
    ? 'Wishing the cosiest, happiest Christmas to my favourite person 💜'
    : 'See you on Christmas morning 💜';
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
