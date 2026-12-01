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
