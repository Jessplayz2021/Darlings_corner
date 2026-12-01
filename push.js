'use strict';

// ✦ Christmas morning surprise ✦
// Paste these two values in after deploying the Worker (see README, "Christmas surprise").
// While they are still placeholders the surprise panel stays hidden, so nothing breaks.
const PUSH_WORKER_URL = 'https://darling-christmas.jsspec.workers.dev';       // e.g. 'https://darling-christmas.<you>.workers.dev'
const VAPID_PUBLIC_KEY = 'BBwmBa8tIUsiTlJeFvJSL4LbS2jh9ZdENkvZXpiHCR3ph8YBXVy8J3isQeLSV_wzvHL-Lrg7U107V6xQI2W6274'; // printed by `node worker/make-vapid.mjs`

(() => {
  const panel = document.getElementById('surprise');
  if (!panel) return;
  const configured = /^https:\/\//.test(PUSH_WORKER_URL) && /^[A-Za-z0-9_-]{80,}$/.test(VAPID_PUBLIC_KEY);
  if (!configured) return;

  const steps = panel.querySelector('[data-surprise="steps"]');
  const button = panel.querySelector('[data-surprise="button"]');
  const status = panel.querySelector('[data-surprise="status"]');
  const say = text => { status.textContent = text; };

  const isApple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  const canPush = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  // iPhone only allows web notifications once the site is on the Home Screen.
  if (isApple && !standalone) {
    steps.hidden = false;
    panel.hidden = false;
    return;
  }
  if (!canPush) return;

  const toBytes = base64url => {
    const base64 = (base64url + '='.repeat((4 - base64url.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/');
    return Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  };
  const save = subscription => fetch(`${PUSH_WORKER_URL.replace(/\/$/, '')}/subscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(subscription)
  }).then(response => { if (!response.ok) throw new Error(`subscribe failed (${response.status})`); });

  const allSet = () => {
    button.hidden = true;
    say('All set ✨ Keep an eye on your phone on Christmas morning 💜');
  };

  const registered = navigator.serviceWorker.register('sw.js');
  registered.catch(() => {});

  button.addEventListener('click', async () => {
    button.disabled = true;
    say('');
    try {
      // Must be asked straight from the tap, or iPhone ignores it.
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        say('No worries 💜 If you change your mind, allow notifications for this site in Settings and tap again.');
        button.disabled = false;
        return;
      }
      await registered;
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription()
        || await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toBytes(VAPID_PUBLIC_KEY) });
      await save(subscription);
      allSet();
    } catch (error) {
      console.warn(error);
      say('Hmm, that didn\'t quite work. Give it another little tap in a moment? 💜');
      button.disabled = false;
    }
  });

  button.hidden = false;
  panel.hidden = false;

  // Already subscribed on this device? Say so, and quietly re-send it in case the first save missed.
  if (Notification.permission === 'granted') {
    registered
      .then(() => navigator.serviceWorker.ready)
      .then(registration => registration.pushManager.getSubscription())
      .then(subscription => { if (subscription) { allSet(); return save(subscription); } })
      .catch(() => {});
  }
})();
