# For darling 💜

A purple, responsive countdown website for darling's birthday (10 February) and anniversary (22 February).

## Run
Open `index.html` in a browser. No build tools, accounts, database or API keys needed.

## Deploy at darling.jsspec.uk
1. Create a GitHub repository and upload `index.html`, `style.css`, `script.js`.
2. In repository Settings → Pages, deploy from `main` / root.
3. In Pages → Custom domain, enter `darling.jsspec.uk` and save.
4. At the DNS provider for `jsspec.uk`, create a CNAME with host `darling` and target `jessplayz2021.github.io`.
5. Once DNS and certificate provisioning complete, enable Enforce HTTPS.

## Notes
- Dates recur every year, using the visitor's device-local time zone.
- On the exact calendar day, the countdown switches to a celebration message with purple confetti.
- To preview a celebration before the date, temporarily change the `month` and `day` for an event in `script.js` to today's date, then change them back before publishing.
- The anniversary countdown measures time until the next 22 February, not years together (no starting year was supplied).
- Google Fonts require internet; system font fallbacks work offline.

## Christmas surprise 🎄
A third countdown card for 25 December, plus an optional push notification that lands on darling's iPhone at 8:00 on Christmas morning.

How it fits together: `push.js` shows the "Want a little surprise on Christmas morning?" panel and saves her phone's push subscription to a tiny Cloudflare Worker (`worker/`). On 25 December at 08:00 UTC the Worker sends an empty push to every saved phone, and `sw.js` on the phone shows "🎄 Merry Christmas, darling!". Before Christmas the same push shows a test message instead. The panel stays hidden until the two constants at the top of `push.js` are filled in, so the site works without the Worker.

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
4. `/test` sends to **every** saved phone, so do your testing before darling signs up (or expect her to get the test message too).

### What darling does
iPhone (iOS 16.4 or newer) only allows notifications from a site added to the Home Screen:
1. Open https://darling.jsspec.uk in Safari, tap **Share → Add to Home Screen**.
2. Open "For darling" from the Home Screen.
3. Tap the surprise button and allow notifications.

### When it fires
The crons in `worker/wrangler.toml` run at 08:00 UTC on 10 February (birthday), 22 February (anniversary) and 25 December (Christmas), which is 8am in the UK (GMT in winter). `sw.js` picks the birthday, anniversary or Christmas words by the phone's date (or the day before, if the push was held overnight). It runs every year until the cron is removed. If she has a Focus mode or Notification Summary on, iOS may hold the notification back until it ends. Each phone's text is chosen by that phone's own date, so a test push before Christmas never spoils it.

### Developing
- `node --test worker/test/` runs the Worker tests (Node 22 or newer, no installs), including the daily drops with a made-up sample bank.
- `node tools/make-icons.mjs` redraws `icons/icon-180.png` and `icons/icon-512.png`.

## Daily "I love you" 💜
Once a day, at a random time between 9am and 9pm UK time, every subscribed phone gets "💜 Just because, darling / I love you ❤️".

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
- To stop the daily pings (this also stops the daily drop ping), remove `"*/15 5-20 * * *"` from `crons` in `worker/wrangler.toml` and deploy again. To stop just one, take it out of the list in `handleScheduled` in `worker/index.js`.

## Weekday "See you soon" 💜
Once each weekday (Monday to Friday by the UK date), at a random time between 6:30am and 3pm UK time, every subscribed phone gets "💜 Hey darling / See you soon 💜". Never on a Saturday or Sunday, and never on an England and Wales bank holiday. The "I love you" ping is not affected and still goes every day.

How it works: the same `*/15 5-20 * * *` cron as "I love you" (no extra trigger). 05:00 UTC is 05:00 UK in winter and 06:00 UK in summer, so 06:30 UK is always covered. Each UK weekday gets its own secret 15-minute slot (06:30, 06:45 … 14:45, so it arrives by 15:00) from the same kind of HMAC as the love ping but a different label, so the two times are unrelated, using `LOVE_SEED` (or the VAPID key if that isn't set; no new secret). The first run at or after the slot saves a `soon-sent:<date>` marker in KV (3 days) and sends, exactly like the love ping. It has its own notification tag (`for-darling-soon`), so it never replaces an unread love or special-day notification.

Bank holidays are worked out in the Worker with no network call: New Year's Day, Good Friday, Easter Monday, the early May, spring and summer Mondays, Christmas Day and Boxing Day, with the usual substitute weekdays when one falls on a weekend. A one-off extra bank holiday (a coronation, say) isn't known in advance: add its date to `EXTRA_BANK_HOLIDAYS` in `worker/index.js` and deploy. If a regular one is ever moved for a year (as the early May one was in 2020), its usual date would need taking out by hand too. Scottish and Northern Irish bank holidays aren't included.

Turning it on: publish the site first and open it once from the Home Screen (to pick up the new `sw.js`), then `cd worker` and `npx wrangler deploy`. A phone still on the old `sw.js` would show "✨ Notifications are working / See you soon 💜" instead.

## Daily drops 🎁
One little surprise a day: a note, an "open when…" letter, a scratch card, a word game, a riddle, a memory game, a would-you-rather, a quiz or a song. Each day's drop unwraps itself at 8am UK time, her phone gets "🎁 Today's surprise is ready", and it appears in the "Today's surprise" section near the top of the page. Everything she has unwrapped so far stays in the **Collection** tab, newest first. And now and then, by chance rather than on a schedule, something rarer turns up alongside the day's drop.

How it fits together: the drops themselves never go in this repository (it is public, and darling can read it). They live in a private file that only you keep, which you upload to the Worker's KV under the key `drops:bank`. When a UK day's drop is first needed after 08:00 (by the ping, or by the page asking), the Worker picks one and saves it as `drop:<date>` in KV for good. It picks from the drops used the fewest times, so nothing repeats until every drop has had its turn; then it starts again, keeping away from the last month's drops (or the last half of the bank, if it is small). Which one is picked, and whether that day is a rare one, comes from an HMAC of the date with the same secret as the love ping (`LOVE_SEED`, or the VAPID key), so nobody can work it out from this code, and reloading the page or changing the phone's clock can't re-roll it. A day never changes once it is picked, even if you edit the bank later; a drop you take out of the bank shows as a gentle "this one's gone" card. The Worker only ever hands out today's drop (from 08:00) and earlier ones, never a later day.

The page (`drops.js`) asks the Worker for `GET /drops/today` and, when she opens the Collection, `GET /drops`. Both answer only the site's own address (like `/subscribe`). The games run on her phone, and her progress (letters opened, guesses, solved, vouchers marked as used) is saved on that phone only; the one exception is her would-you-rather pick (below). If the Worker can't be reached, the section says so with a "Try again" button and the rest of the site carries on as normal. If no bank has been uploaded, the section stays hidden and no drop ping goes out.

### Writing the bank
Copy the shape of `worker/test/sample-bank.json` (obviously made-up content) into a file **outside this folder**, for example `Documents\darling-drops.json`, and fill it with the real thing. `worker/bank.js` lists every field and its limits. In short, every drop has an `id` (lowercase letters, numbers and dashes, never reused), a `type` and a `title`, plus:

| type | fields |
| --- | --- |
| `note` | `body` |
| `openwhen` | `when` (e.g. "it's a Monday"), `body` |
| `scratch` | `prize`, optional `body` shown after scratching |
| `word` | `answer` (5 letters A-Z), optional `hint`. Six guesses; any five letters count as a guess |
| `riddle` | `question`, `answer`, optional `accept` (other answers that count) and `hint`. Capitals, spaces, punctuation and a leading "the" don't matter |
| `memory` | `symbols`: 6 to 8 different emoji, matched in pairs |
| `wyr` | `a`, `b`, `replyA`, `replyB` |
| `quiz` | `question`, `options` (2 to 4), `correct` (the right option's number, counting from 0), `reply` |
| `song` | `song`, `artist`, `why` (no links) |

The rare ones go in `rares`, each with an `id`, `title`, `body` and `fine` (the small print), and they take turns in the order you list them. The bank also says how rare they are; that lives only in your private file, so keep it out of here. Line breaks in a body are kept. A bank that breaks any rule is refused as a whole (nothing changes for her), so check it first.

### Uploading it
From the `worker` folder:
1. `node tools/drops.mjs validate C:\path\to\darling-drops.json` checks it exactly as the Worker will and prints a count of each kind (never the content).
2. `node tools/drops.mjs upload C:\path\to\darling-drops.json` checks it again, shows the `npx wrangler kv key put` command it will run and asks before uploading (`--yes` skips the question). It needs the same `npx wrangler login` as a deploy.

To add more drops later, edit your file and upload it again: days already picked keep their drop, and new drops go first. If you ever put the bank file inside this folder, name it `*.private.json` so Git ignores it.

### Her would-you-rather picks
When she picks an option in a would-you-rather (or changes her mind), the page sends just that pick to the Worker (`POST /drops/answer` with the date, the drop's `id` and `a` or `b`), and the card tells her: "Your pick gets saved so I can see which one you chose 💜". Nothing else she does leaves her phone. The Worker only accepts it for a day that has unlocked whose drop really is that would-you-rather, and saves it in KV as `answer:<date>` with both options and the one she picked (a change of mind replaces it). If her phone is offline, it tries again the next time the card shows.

The Worker never hands answers back: there is no route that reads them. Only you can, with your Cloudflare login (the same `npx wrangler login` as a deploy). From the `worker` folder:

`node tools/drops.mjs answers C:\path\to\her-picks.md`

It lists the `answer:` keys with wrangler, reads each one, writes them to that file as Markdown (newest first: the date, both options and which she picked) and prints how many. The file holds the surprises' text, so it has to go **outside this folder**; the tool refuses a path inside it.

### The optional `DROPS_WORD` secret
Anyone who finds the Worker's address in `push.js` could ask it for past drops. To stop that, set a word only you two know: `npx wrangler secret put DROPS_WORD` from the `worker` folder, then `npx wrangler deploy`. The page then asks "What's our word?" once on each phone and remembers it there (capitals and spaces at the ends don't matter). It's a light lock, not a safe: there is no limit on guesses, so pick something that isn't a single common word. Without it, no word is asked.

### Turning it on
1. Upload the bank (above). Optionally set `DROPS_WORD`.
2. Publish the site (`drops.js`, `index.html`, `style.css`, `sw.js`), then open it once from the Home Screen so the phone picks up the new `sw.js` (an old one would show "✨ Notifications are working" for the drop ping).
3. `cd worker` and `npx wrangler deploy`.

The drop ping uses the same `*/15 5-20 * * *` cron as the other daily pings (no extra trigger): the first run at or after 08:00 UK saves a `drop-sent:<date>` marker (3 days) and sends, once a day, with its own notification tag (`for-darling-drop`) so it never replaces an unread love, "See you soon" or special-day notification. If a run is missed the next one sends; if every phone failed, the next run tries again. On a rare day the ping says something a bit more exciting, without giving away what it is. To stop just the drop ping, take `['drop', sendDailyDrop]` out of the list in `handleScheduled` in `worker/index.js`; to hide the section, delete the `drops:bank` key (`npx wrangler kv key delete --binding SUBS drops:bank --remote`).

### Cost on the free plan
- The ping: from 08:00 UK each cron run reads the marker (at most 52 reads a day). The run that sends also reads the bank and that day's drop, lists the `drop:` keys once to pick it, and writes 2 keys: the day's drop (kept for good, about 60 bytes, so about 22 KB a year) and the marker. Before 08:00 it doesn't touch KV. With no bank uploaded it reads the marker and the bank on each run after 08:00 (at most 104 reads a day) and writes nothing.
- The page: each visit makes 1 Worker request and 2 KV reads (1 read before 8am); opening the Collection makes 1 more request, 2 reads and 1 list. If `DROPS_WORD` is set, the phone may also send a small preflight request first. A would-you-rather pick is 1 more request (plus a preflight), 3 KV reads and 1 write; picking the same option again writes nothing.
- All three daily pings together: at most 136 marker reads and 4 writes a day, plus a few reads per visit. Free limits are 100,000 requests, 100,000 KV reads, 1,000 KV writes and 1,000 KV lists a day.
