# wms-fyers — the Fyers order service

Built to the **Order Service Rulebook v5** (private docs). Order Services Build Plan v2.

## Mode
Live only (since 18-Dec-2026): works the LIVE queue (`wms_live_commands`) — **new-format rows only** — through the live gate `wms-fyers-gate` (migration 185); fills reported through the gate, 🔴 to the alert log + iPhone. Today's-format rows (MS007) stay with `wms-live` until MS007 moves. The shadow and the test mode were removed 18-Dec (Build Plan v2 2.6, 4.7).

## Files
- `lib/engine.js` — executes each row: LIMIT as written; MARKET as the managed market (stage 1, stage 2 chase, gap hold, fallback, two-leg, CARRY via GTT + takeover), status forward-only, reports, alerts once per event.
- `lib/chase.js` — the chase prices (pure). `lib/translate-fyers.js` — row → Fyers message (pure).
- `lib/pacer.js` — per-account budget, 5 / s and 100 / min (half of Fyers' limits); chase moves capped at 60% of it.
- `broker/fyers.js` — Fyers REST + order feed. `broker/fake.js` — the fake Fyers for the tests.
- `lib/prices.js` (price feed), `lib/contracts.js` (tick sizes from Fyers' public symbol master), `lib/gate.js` (signed gate calls), `lib/listen.js` (push + listen probe), `lib/scrub.js`.
- `service.js` — wiring, health page on `127.0.0.1:3010`, heartbeat log, graceful stop, restart on its own code change (never mid-chase).

## Tests
`npm test` — the conformance scenarios (Rulebook §6, service side) against the fake Fyers, plus adapter checks.

## Install (once, on the Droplet)
`sudo bash /opt/Vikash-WMS/wms-fyers/deploy/install.sh` — uses wms-live's existing `.env`. Code arrives by the auto-deploy; the service restarts itself on its own code change, never mid-chase.
Logs: `/var/log/wms-fyers/`.
