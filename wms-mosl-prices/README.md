# wms-mosl-prices — MOSL live-price stream (TEST phase)

Started 16-Dec-2026 at the owner's request: an **independent** service that streams MOSL's live-price
broadcast for every symbol the app prices (+60 extra large-cap NSE shares, to test past 150), and records
how well it works. Nothing in the app uses its prices yet.

- **Not** the MOSL order service (`wms-live/wms-mosl.js`) — separate folder, unit, Edge Function and table.
- Runs Mon–Fri 08:55–23:35 IST. Uses the 08:01 morning MOSL session (no second login unless none exists).
- Results: table `mosl_price_runs` (one row at start, every 15 min, 09:17, and at day end). Health: `curl 127.0.0.1:3020`.
- Supabase side (private repo): migration `210-mosl-price-stream.sql`, Edge Function `wms-mosl-prices`.
- Install once: `sudo bash /opt/Vikash-WMS/wms-mosl-prices/deploy/install.sh`. Later code updates: the
  auto-deploy pulls dev; the service restarts itself when its own files change. (A change to
  `package.json` needs the installer run again.)
- Feed protocol: `lib/feed.js` (copied from MOSL's own Python SDK, byte-checked in `tests/`).
