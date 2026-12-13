[DROP-RADAR-README.md](https://github.com/user-attachments/files/36294676/DROP-RADAR-README.md)
# Drop Radar update (includes the duplicate-alert fix)

## What's new
1. **Drop Radar** – the worker now logs every real server drop (servers under 30 min old) per mode,
   learns the typical gap between drops from the last 7 days, and predicts the next drop.
   Status per mode: Learning / On track / Overdue / Imminent / Quiet, plus high/medium/low confidence.
2. **`/nextdrop`** – new PUBLIC slash command (everyone can use it, not admin-only):
   live predictions per mode, last drop, drops in the last hour / 24h, busiest hours,
   and an "Open Live Tracker" button.
3. **Status board** – new "🎯 Drop Radar" field with the ETA for each mode.
4. **"Drop Incoming" alerts** – now include the radar ETA, and check the 5 NEWEST servers
   (sorted by start time) instead of the last 5 in the API's order.
5. **FULL marking** – alerts stay live-edited for 2 hours; when a server fills up,
   the alert turns grey and becomes "🔴 FULL — name", so the channel shows what's still joinable.
6. **Website** – new Drop Radar panel: live countdown per mode + a 24h chart of when
   servers usually drop (in the visitor's local time). Works on mobile.
7. **Duplicate fix** (from the previous patch) – stable key per server + age-based forgetting.

## How to deploy
1. Replace `worker/worker.js` with the new `worker.js` and deploy (`wrangler deploy`).
2. Replace `docs/index.html` with the new `index.html` (and the Cloudflare Pages copy, if separate).
3. **Re-register slash commands** so `/nextdrop` appears: call `/register-commands` once,
   the same way as before (Authorization header with the bot token).
4. The first scan after deploying is silent (no alerts) so the key-format change doesn't re-alert.
   The radar shows "Learning" until it has logged 3 drops per mode, which usually takes a few minutes in busy modes.

## Notes
- Drop history is stored inside the existing `seen` KV value (about 6 KB for 3h of drops in one mode),
  so it adds no extra KV writes.
- Settings are at the top of worker.js (`DROP_*` constants).
- Tested with a 3-hour simulation: 26 new servers produced 26 alerts and no duplicates,
  even with 30% of servers sliding out of the 25-server list and back. The predicted gap
  (~7 min) matched the simulated 5–9 min gaps.

## Bug-fix round 2 (also included)
**worker.js**
1. FULL marking now also applies when a server is already full on its first alert.
2. `/testdrop` uses the same "5 newest servers by start time" as the predictor (shared `newestFive()` helper).
3. All MetaForge calls go through `mfFetch()`: unique `?t=` on every request, `Cache-Control: no-cache`, `cache: "no-store"`.
4. Cron overlap guard: no scan starts after 47s into the minute (normal starts are 0/15/30/45s).
5. Extra: every Discord/ntfy call now has a 5s timeout (`notify()`), so one hung request can't
   stretch a scan into the next minute's run. Before this, those calls had no timeout at all.

**index.html**
1. Restored the missing `footer` selector, so the footer spacing and centering work again.
2. Discord button: **replace `YOUR-INVITE-CODE` with the real invite** (marked with a ⚠️ comment).
3. Removed the static "Next drop (17:00 UTC)" clock, since Drop Radar replaces it.
   If 17:00 UTC was a real daily game event and not server drops, bring it back with a clearer label.
