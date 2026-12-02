# For Evie 💜

A purple, responsive countdown website for Evie's birthday (10 February) and anniversary (22 February).

## Run
Open `index.html` in a browser. No build tools, accounts, database or API keys needed.

## Deploy at evie.jsspec.uk
1. Create a GitHub repository and upload `index.html`, `style.css`, `script.js`.
2. In repository Settings → Pages, deploy from `main` / root.
3. In Pages → Custom domain, enter `evie.jsspec.uk` and save.
4. At the DNS provider for `jsspec.uk`, create a CNAME with host `evie` and target `jessplayz2021.github.io`.
5. Once DNS and certificate provisioning complete, enable Enforce HTTPS.

## Notes
- Dates recur every year, using the visitor's device-local time zone.
- On the exact calendar day, the countdown switches to a celebration message with purple confetti.
- To preview a celebration before the date, temporarily change the `month` and `day` for an event in `script.js` to today's date, then change them back before publishing.
- The anniversary countdown measures time until the next 22 February, not years together (no starting year was supplied).
- Google Fonts require internet; system font fallbacks work offline.

## Christmas surprise 🎄
A third countdown card for 25 December, plus an optional push notification that lands on Evie's iPhone at 8:00 on Christmas morning.

How it fits together: `push.js` shows the "Want a little surprise on Christmas morning?" panel and saves her phone's push subscription to a tiny Cloudflare Worker (`worker/`). On 25 December at 08:00 UTC the Worker sends an empty push to every saved phone, and `sw.js` on the phone shows "🎄 Merry Christmas, Evie!". Before Christmas the same push shows a test message instead. The panel stays hidden until the two constants at the top of `push.js` are filled in, so the site works without the Worker.

### Deploy the Worker (once)
Use a free **personal** Cloudflare account, not any company account. Run everything from the `worker` folder.
1. `cd worker`, then `npx wrangler login`.
2. `npx wrangler kv namespace create SUBS`, then paste the printed `id` into `worker/wrangler.toml`.
3. `node make-vapid.mjs` prints a public key and a private key. The private key is a secret: never save it in this repository (it is public).
4. Set the three secrets (each command asks for the value):
   - `npx wrangler secret put VAPID_PRIVATE_KEY`: paste the whole `{"kty":"EC",...}` line from step 3.
   - `npx wrangler secret put VAPID_SUBJECT`: `mailto:` followed by an email you're happy for Apple/Google to see, e.g. `mailto:you@example.com`.
   - `npx wrangler secret put TEST_TOKEN`: any long random string, e.g. from `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`. Keep it somewhere safe.
5. `npx wrangler deploy`, and note the `https://….workers.dev` URL it prints.
6. In `push.js`, set `PUSH_WORKER_URL` to that URL and `VAPID_PUBLIC_KEY` to the public key from step 3. Commit and publish the site.

### Test it on your own iPhone first
1. Open https://darling.jsspec.uk in Safari, tap **Share → Add to Home Screen**, then open it from the Home Screen icon.
2. Tap the surprise button and allow notifications. It should say "All set ✨".
3. Send a test push (on Windows use `curl.exe`, not PowerShell's `curl`):
   ```
   curl.exe -X POST -H "X-Test-Token: YOUR_TEST_TOKEN" https://YOUR-WORKER.workers.dev/test
   ```
   Your phone should show "✨ Notifications are working". The reply counts the phones it reached.
4. `/test` sends to **every** saved phone, so do your testing before Evie signs up (or expect her to get the test message too).

### What Evie does
iPhone (iOS 16.4 or newer) only allows notifications from a site added to the Home Screen:
1. Open https://darling.jsspec.uk in Safari, tap **Share → Add to Home Screen**.
2. Open "For Evie" from the Home Screen.
3. Tap the surprise button and allow notifications.

### When it fires
The crons in `worker/wrangler.toml` run at 08:00 UTC on 10 February (birthday), 22 February (anniversary) and 25 December (Christmas), which is 8am in the UK (GMT in winter). `sw.js` picks the birthday, anniversary or Christmas words by the phone's date (or the day before, if the push was held overnight). It runs every year until the cron is removed. If she has a Focus mode or Notification Summary on, iOS may hold the notification back until it ends. Each phone's text is chosen by that phone's own date, so a test push before Christmas never spoils it.

### Developing
- `node --test worker/test/` runs the Worker tests (Node 22 or newer, no installs).
- `node tools/make-icons.mjs` redraws `icons/icon-180.png` and `icons/icon-512.png`.

## Daily "I love you" 💜
Once a day, at a random time between 9am and 9pm UK time, every subscribed phone gets "💜 Just because, Evie / I love you ❤️".

How it works: the fourth cron in `worker/wrangler.toml`, `*/15 5-20 * * *`, runs every 15 minutes from 05:00 to 20:45 UTC (it is shared with "See you soon", below). That covers 09:00 to 20:45 UK time in both GMT (winter) and BST (summer), and nothing for this ping goes out before 09:00 or from 21:00; the Worker works out UK time itself (`Europe/London`), so the clock changes need nothing from you. Each UK day gets one secret 15-minute slot (09:00, 09:15 … 20:45) from an HMAC of the date. The first run at or after the slot saves a `love-sent:<date>` marker in KV (it expires after 3 days) and sends; if a run is missed, the next one sends instead, and the marker means it never sends twice. If every phone failed, the marker is cleared so the next run tries again. It still goes out on the birthday, anniversary and Christmas, alongside the 8am message, with its own notification tag so it never replaces that one.

Cost on the free plan (both daily pings together): 4 of the account's 5 free cron triggers, 64 short Worker runs a day, at most 2 KV writes a day, and at most 82 KV reads a day for the markers (48 for love, 34 for "See you soon"; runs before a slot don't touch KV), plus the usual one list and one read per phone for each send. Free limits are 100,000 requests, 100,000 KV reads and 1,000 KV writes a day. If other Workers on the same Cloudflare account use cron triggers, check the total is still 5 or fewer.

### The optional `LOVE_SEED` secret
The slot is worked out from a secret so nobody can tell the time from this public code. Without `LOVE_SEED` it uses the VAPID private key, which is already secret, so nothing has to be set. To use a separate secret (for example so you can change the times without changing the push keys), from the `worker` folder:
1. `npx wrangler secret put LOVE_SEED`, and paste any long random string, e.g. from `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`.
2. `npx wrangler deploy`.

Changing or adding `LOVE_SEED` moves the rest of today's slots (it is used by "See you soon" too), but the markers still stop a second ping that day.

### Turning it on, or off
- The phone shows the words from `sw.js`, so publish the site first and open it once from the Home Screen (that picks up the new `sw.js`); then `cd worker` and `npx wrangler deploy`. A phone still on the old `sw.js` would show the "Notifications are working" message instead.
- `/test` still sends the test message, not the love one.
- To stop both daily pings, remove `"*/15 5-20 * * *"` from `crons` in `worker/wrangler.toml` and deploy again. To stop just one, take it out of the list in `handleScheduled` in `worker/index.js`.

## Weekday "See you soon" 💜
Once each weekday (Monday to Friday by the UK date), at a random time between 6:30am and 3pm UK time, every subscribed phone gets "💜 Hey darling / See you soon 💜". Never on a Saturday or Sunday, and never on an England and Wales bank holiday. The "I love you" ping is not affected and still goes every day.

How it works: the same `*/15 5-20 * * *` cron as "I love you" (no extra trigger). 05:00 UTC is 05:00 UK in winter and 06:00 UK in summer, so 06:30 UK is always covered. Each UK weekday gets its own secret 15-minute slot (06:30, 06:45 … 14:45, so it arrives by 15:00) from the same kind of HMAC as the love ping but a different label, so the two times are unrelated, using `LOVE_SEED` (or the VAPID key if that isn't set; no new secret). The first run at or after the slot saves a `soon-sent:<date>` marker in KV (3 days) and sends, exactly like the love ping. It has its own notification tag (`for-evie-soon`), so it never replaces an unread love or special-day notification.

Bank holidays are worked out in the Worker with no network call: New Year's Day, Good Friday, Easter Monday, the early May, spring and summer Mondays, Christmas Day and Boxing Day, with the usual substitute weekdays when one falls on a weekend. A one-off extra bank holiday (a coronation, say) isn't known in advance: add its date to `EXTRA_BANK_HOLIDAYS` in `worker/index.js` and deploy. If a regular one is ever moved for a year (as the early May one was in 2020), its usual date would need taking out by hand too. Scottish and Northern Irish bank holidays aren't included.

Turning it on: publish the site first and open it once from the Home Screen (to pick up the new `sw.js`), then `cd worker` and `npx wrangler deploy`. A phone still on the old `sw.js` would show "✨ Notifications are working / See you soon 💜" instead.
