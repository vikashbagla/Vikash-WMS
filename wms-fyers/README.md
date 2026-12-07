# wms-fyers — the Fyers order service

Built to the **Order Service Rulebook v2** (private docs). Order Services Build Plan v2, phases 2–3.

## Modes
| Mode | What it does | Sends to Fyers? | Writes the database? |
|---|---|---|---|
| `shadow` (default) | Replays every live Fyers MARKET / stop order on a paper book with live prices; logs what it would have done next to the real fill | Never | Only its own log lines, to the test event log `osr_test.gate_events` (since 07-Dec) — never the live queue or the books |
| `test` | Works the TEST queue (`osr_test`) through the TEST gate `osr-test-gate` — for the small Fyers live tests you run | Yes — only rows you write into the test queue | Only the test area |
| `live` | Works the LIVE queue (`wms_live_commands`) — **new-format rows only** (Scalp first) — through the live gate `wms-fyers-gate` (migration 185); fills handed to the engine for booking, 🔴 to the alert log + iPhone. The shadow keeps running inside it for today's-format MS007 orders (`WMS_FYERS_SHADOW=off` to stop it) | Yes | Through the live gate only |

Live mode is switched on only at Scalp's go-live (Build Plan v2 3.8): `sudo bash deploy/go-live.sh`; undo: `sudo bash deploy/back-to-shadow.sh`.

## Files
- `lib/engine.js` — executes each row: LIMIT as written; MARKET as the managed market (stage 1, stage 2 chase, gap hold, fallback, two-leg, CARRY via GTT + takeover), status forward-only, reports, alerts once per event.
- `lib/chase.js` — the chase prices (pure). `lib/translate-fyers.js` — row → Fyers message (pure).
- `lib/pacer.js` — per-account budget, 5 / s and 100 / min (half of Fyers' limits); chase moves capped at 60% of it.
- `broker/fyers.js` — Fyers REST + order feed. `broker/fake.js` — the fake Fyers for the tests and the shadow's paper book.
- `lib/prices.js` (price feed), `lib/contracts.js` (tick sizes from Fyers' public symbol master), `lib/gate.js` (signed gate calls), `lib/listen.js` (push + listen probe), `lib/shadow.js`, `lib/scrub.js`.
- `service.js` — wiring, health page on `127.0.0.1:3010`, heartbeat log, graceful stop, restart on its own code change (never mid-chase).

## Tests
`npm test` — 62 conformance scenarios (Rulebook §6, service side) against the fake Fyers + 5 adapter checks.
Gate-side scenarios and database checks run in the database: `select * from osr_test.run_gate_checks();` and `select * from osr_test.run_db_checks();`.

## Install (once, on the Droplet)
`sudo bash /opt/Vikash-WMS/wms-fyers/deploy/install.sh` — uses wms-live's existing `.env`; starts in shadow mode.
Logs: `/var/log/wms-fyers/` (shadow decisions in `shadow/shadow-YYYY-MM-DD.jsonl`). Since 07-Dec each shadow line is also copied to the test event log `osr_test.gate_events` (kind `alert`, code `shadow_…`, through the test gate — record only, no push), plus a `shadow_heartbeat` row 1 min after start and every 30 min, so it can be read from the database: `select at, code, body from osr_test.gate_events where code like 'shadow_%' order by at desc`.
