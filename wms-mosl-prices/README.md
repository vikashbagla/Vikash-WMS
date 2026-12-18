# wms-mosl-prices — MOSL live-price stream

Started 16-Dec-2026 as a test; moving to production from 17-Dec-2026 (Live Prices Stream Plan v3).
An **independent** service that streams MOSL's live-price broadcast for every symbol the app prices.
Nothing in the app uses its prices yet (that is plan phase 4).

- **Not** the MOSL order service (`wms-live/wms-mosl.js`) — separate folder, unit and Edge Function.
- Runs by the market calendar: from 5 min before the first market opens to 5 min after the last closes
  (Edge Function op `hours`, read once a day). Fallback if the calendar can't be read: weekdays 08:55–23:35 IST.
- Uses the 08:01 morning MOSL session (no second login unless none exists).
- Prices are kept in memory only — never saved. No test results are kept.
- Push: sends changed prices every 2 s to the Cloudflare price store once `PRICE_STORE_URL` and
  `PRICE_STORE_KEY` are set in the Droplet `.env` (plan phase 3). Until then push is off.
- Heartbeat: every 60 s to `wms_live_heartbeat` row 5 (Edge Function op `heartbeat`); the
  `wms-live-heartbeat` checker alerts if it goes silent or the feed is down during market hours.
- New symbols at once (0.3.0, plan step 2.3): listens on the database signal `wms_price_symbols` (migration 214 —
  a new trade, Indian-watchlist add or book contract) with the listen-only login in the Droplet `.env` (`PG_*`, the
  same one the order services use), and registers the symbol on an open connection. Re-reads the list only at start
  and when its listening line reconnects. `lib/listen.js`.
- Health: `curl -s 127.0.0.1:3020`.
- Supabase side (private repo): migrations 210, 211, 214, Edge Function `wms-mosl-prices` (op `targets` reads `wms_live_price_symbols()`).
- Install once: `sudo bash /opt/Vikash-WMS/wms-mosl-prices/deploy/install.sh`. Later code updates: the
  auto-deploy pulls dev; the service restarts itself when its own files change. (A change to
  `package.json` needs the installer run again.)
- Feed protocol: `lib/feed.js` (copied from MOSL's own Python SDK, byte-checked in `tests/`).
  Price book: `lib/book.js`. Database signal: `lib/listen.js`.
