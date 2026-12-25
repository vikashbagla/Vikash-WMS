// wms-mosl — the MOSL order service (Order Service Rulebook v4; MOSL Order Build Plan v3).
//
// MODES (env WMS_MOSL_MODE, set in the service unit):
//   idle (default) — standby: no orders (deploy/back-to-idle.sh); the weekly MOSL code refresh still runs.
//   live           — works the LIVE queue (`wms_live_commands`, MOSL rows only) through the live gate `wms-fyers-gate`
//                    (B5), with REAL MOSL calls (MOSL Plan 3.3.6). Writes heartbeat row 4 (B6, migration 224).
//
// 0.9.4 (25-Dec-2026, owner): a restart between 08:00 and 23:55 IST logs in once at start and loads the contract lists
//   then, so the first order after a daytime restart no longer waits for them (Live Services Tracker 6.2).
// 0.9.3 (25-Dec-2026): the day's first NSE order waited 7–8 s inside the service while MOSL's NSE F&O list (~87,000
//   contracts) downloaded — the MCX and NSE F&O lists now load in the background as soon as a MOSL session exists (the
//   08:00 login, or the first order after a restart); only the fields used are kept; the wait shows as `setup_ms`.
// 0.9.2 (24-Dec-2026, owner OK): MOSL reports NSE / BSE F&O quantities in units (we send lots) — read back ÷ the lot, so
//   a 2-lot RELIANCE order is 2 lots filled, not 1000 (it was refused at booking and flagged "changed outside"). Restart
//   recovery uses MOSL's own lot. Positions read: NSE / BSE F&O unit 'units' (MOSL Plan 4.4 answered).
// 0.9.1 (24-Dec-2026): the 08:00 daily login always logs in afresh; a read answered "Invalid Token" logs in again once
//   and retries. A login made after midnight was ended by MOSL overnight but kept as today's — 08:00/08:05 failed.
// 0.9.0 (23-Dec-2026, owner — Rulebook v6 R13): positions answer carries the standard fields (key, key_type, qty, unit).
// 0.8.3 (23-Dec-2026, owner): read kind `orders` — MOSL's order book on request (first use: MOSL's GOLDM quantity unit).
// 0.8.2 (23-Dec-2026, owner — MOSL Rollover, MOSL Plan 4.2.4): positions read gives the contract code as `code` (was
//   `token`, blanked by the scrubber), so wms-broker-order can match each MOSL position to the master.
// 0.8.1 (23-Dec-2026): MOSL's public contract code `symboltoken` no longer blanked by the scrubber — the trade import
//   could not match the first MOSL-app trade (GOLDPETAL, 23-Dec 10:08).
// 0.8.0 (22-Dec-2026, owner; MOSL Plan 3.8): an order placed in the MOSL app (no WMS tag) nudges the MOSL trade import
// after 20 s (Rulebook R7.13) — the gate sends it to mosl-tradebook-import. (`foreignOrders` was 'ignore', copied from
// wms-fyers' parallel run with wms-live; nothing else places MOSL orders.)
//
// 0.7.0 (21-Dec-2026, owner; MOSL Plan 4.2.3 / 4.2.4 / 3.8 / 4.5): MOSL reads on request — the window's balance, positions and
// trade book — and the 08:00 daily MOSL login (was the relay's). MOSL answers only this Droplet (M1): a request row's notice (channel wms_mosl_read, migration 228) is heard on
// the listen line, MOSL is read with the account's day login, the answer goes back through the gate (op read_result).
//
// 0.6.0 (18-Dec-2026, owner): test mode (test queue osr_test, gate osr-test-gate) and the no-order test runs
// (probes/, run.json) removed — the test area is dropped; its records are in the saved test-area workbook.
//
// 0.5.0 (18-Dec-2026, MOSL Plan 3.3.5–3.3.6): live mode; timing on every row (Rulebook R7.12.2, C108 — level with
// wms-fyers 0.1.2); a 60-s safety poll as wms-fyers; the account's own MOSL login key from the gate (claim, working).
//
// 0.4.0 (17-Dec-2026, MOSL Plan 3.4 / §5.2, B4): CARRY orders held by the service — sent at once when the market is open
// (D12), held and sent at the session's open otherwise, carried after a drop at the close, rebuilt on restart; the
// calendar comes from the gate (op `market`, migration 217).
// 0.3.1 (17-Dec-2026, MOSL Plan 3.2.3 / §5.1): the weekly MOSL code refresh (lib/codes-sync.js) — Saturday 10:30 IST and the
// Master Data "MOSL Sync" button; read-only towards MOSL; changes written only through securities-mosl-sync.
// 0.3.0 (10-Dec-2026, MOSL Plan 2.1.1): the order part — engine, chase, pacing, the MOSL adapter (orders, books, order +
// trade feed), MOSL's own price feed (D1), contract lists — proven on the fake MOSL (tests/). Nothing is sent to MOSL
// unless the mode is live. Each service keeps its own code (D3).
//
// Packages: the same exact versions as wms-fyers (installed once by deploy/install.sh); no new package in this version.
// Secrets: read from wms-live's existing .env (WMS_ENV_FILE) — nothing new to set up; never logged (R11.2).

'use strict';

const path = require('node:path');
require('dotenv').config({ path: process.env.WMS_ENV_FILE || path.join(__dirname, '..', 'wms-live', '.env') });

const http = require('node:http');
const fs = require('node:fs');
const crypto = require('node:crypto');

const VERSION = 'wms-mosl/' + require('./package.json').version;
const MODE = (process.env.WMS_MOSL_MODE || 'idle').toLowerCase();
const PORT = Number(process.env.WMS_MOSL_PORT) || 3011;
const STARTED = Date.now();
const LOG_DIR = process.env.WMS_MOSL_LOG_DIR || path.join(__dirname, 'logs');
const CFG = { supabaseUrl: process.env.SUPABASE_URL, anonKey: process.env.SUPABASE_ANON_KEY, hmacSecret: process.env.WMS_LIVE_HMAC_SECRET };

const { scrub } = require('./lib/scrub');
function log(event, data) { console.log(JSON.stringify({ at: new Date().toISOString(), service: 'wms-mosl', mode: MODE, event, ...scrub(data || {}) })); }

if (!['idle', 'live'].includes(MODE)) { log('bad_mode', { MODE }); process.exit(2); }

let engine = null; let listener = null; let prices = null; let healthGate = null;
const feeds = new Map();          // account → order + trade feed
const sessions = new Map();       // account → MOSL login (memory only)

// health page (R9.2): no secrets
function health() {
  return {
    service: 'wms-mosl', version: VERSION, mode: MODE, uptime_s: Math.round((Date.now() - STARTED) / 1000), code: BOOT_PRINT && BOOT_PRINT.slice(0, 12),
    listening: listener ? listener.state : null,
    price_feed: prices ? { connected: prices.connected, ticks: prices.ticks, symbols: [...prices.symbols.keys()] } : null,
    order_feeds: Object.fromEntries([...feeds].map(([a, f]) => [a.slice(0, 8), { state: f.state, events: f.events }])),
    engine: engine ? engine.health() : null,
    mosl_codes: (typeof codes !== 'undefined' && codes) ? { running: codes.running, last: codes.last, done_day: codes.doneDay } : null,
  };
}
const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(health())); });

// ───────────────────────── live mode (real MOSL, the live queue through wms-fyers-gate) ─────────────────────────
async function runOrders() {
  for (const k of ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'WMS_LIVE_HMAC_SECRET', 'PG_HOST', 'PG_USER', 'PG_PASSWORD']) {
    if (!process.env[k]) { log('missing_env', { name: k }); process.exit(2); }
  }
  const pg = require('pg');
  const WebSocket = require('ws');
  const mosl = require('./lib/mosl');
  const { Engine } = require('./lib/engine');
  const { Pacer } = require('./lib/pacer');
  const { Gate } = require('./lib/gate');
  const { startListening } = require('./lib/listen');
  const { MoslContracts, startWarmDue } = require('./lib/contracts-mosl');
  const { MoslPrices } = require('./lib/prices-mosl');
  const { MoslBroker, MoslOrderFeed } = require('./broker/mosl');

  mosl.allowOrders(MODE);
  const realClock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
  const gate = new Gate({ url: `${CFG.supabaseUrl}/functions/v1/wms-fyers-gate`, anonKey: CFG.anonKey, secret: CFG.hmacSecret, log });
  healthGate = gate;
  const broker = new MoslBroker({ log });
  const istDay = (ms = Date.now()) => new Date(ms + 5.5 * 3600e3).toISOString().slice(0, 10);
  const defaultKey = process.env.WMS_MOSL_LOGIN_KEY || 'VEINS';
  let anyCtx = null;

  // the day's MOSL session per account (MOSL ends a session between 06:13 and 06:43 IST — T3; R10.4: a new one each day)
  async function session(account, loginKey, opts = {}) {      // 0.9.1: { fresh: true } = always a new MOSL login
    const have = sessions.get(account);
    if (have && !opts.fresh && istDay(Date.parse(have.loggedInAt)) === istDay()) return have;
    if (have) mosl.forget(have);
    const ctx = await mosl.login(CFG, loginKey || defaultKey);
    sessions.set(account, ctx); anyCtx = ctx;
    broker.setSession(account, ctx);
    const f = feeds.get(account); if (f) f.stop();        // the order socket moves to the new session
    const feed = new MoslOrderFeed({ account, ctx, broker, WebSocket, log,
      onOrder: (a, u) => engine.onOrderUpdate(a, u),
      onStale: (a) => gapFill(a), onReconnect: (a) => gapFill(a) });
    feeds.set(account, feed); feed.start();
    if (!prices) prices = new MoslPrices({ clientCode: ctx.clientId, log, onQuote: (s, q) => engine.onQuote(s, q), onState: (s) => log('price_feed', { state: s }) });
    log('mosl_session', { account: account.slice(0, 8) });
    contracts.warm();                                     // 0.9.3: MCX + NSE F&O lists loaded now, not on the day's first order
    return ctx;
  }
  async function gapFill(account) {                       // R7.4: read the books, bring every order up to date
    try { const book = await broker.orderBook(account); if (book.ok) for (const o of book.orders) engine.onOrderUpdate(account, o); }
    catch (e) { log('gap_fill_failed', { err: e.message }); }
  }
  const contracts = new MoslContracts({ post: mosl.post, log, ctx: async () => { if (!anyCtx) throw new Error('no MOSL session yet'); return anyCtx; } });
  const lazyPrices = { subscribe: (s) => prices && prices.subscribe(s), unsubscribe: (s) => prices && prices.unsubscribe(s) };
  const opens = new Map();
  // B4 (17-Dec, MOSL Plan §5.2): the market calendar from the gate (op `market`, migration 217) — when a held CARRY
  // order's session opens, and whether a dropped order ended with the market closed (R7.17.3). Cached per exchange +
  // segment, refreshed every minute; unknown (no answer yet, or a stale one) → null, and the engine then holds / alerts.
  const market = new Map();                                // 'MCX|COMM' → { at, v }
  async function refreshMarket(exchange, segment) {
    const k = `${exchange}|${segment}`;
    try {
      // 20-Dec: read on the listen line (no function call, no log line); the gate only if the line is down
      let v;
      try { v = (await listener.query('select public.wms_gate_market($1, $2) as v', [exchange, segment])).rows[0].v; }
      catch (_) { v = await gate.call('market', { exchange, segment }); }
      market.set(k, { at: Date.now(), v });
      if (v && v.open_at) opens.set(exchange, Date.parse(v.open_at));
    } catch (e) { log('market_read_failed', { k, err: e.message }); }
  }
  setInterval(() => { for (const k of market.keys()) { const [e, g] = k.split('|'); refreshMarket(e, g); } }, 60000);
  const sessionsHours = {
    openAt(exchange, nowMs) {
      const k = opens.get(exchange); if (k && istDay(k) === istDay(nowMs)) return k;
      return Date.parse(`${istDay(nowMs)}T${exchange === 'MCX' ? '09:00' : '09:15'}:00+05:30`);
    },
    isOpen(exchange, segment, nowMs) {
      const k = `${exchange}|${segment}`;
      const c = market.get(k);
      if (!c) { market.set(k, { at: 0, v: null }); refreshMarket(exchange, segment); return null; }
      const v = c.v;
      if (!v || !v.known || v.day !== istDay(nowMs) || nowMs - c.at > 5 * 60000) return null;
      if (!v.trading_day) return false;
      return nowMs >= Date.parse(v.open_at) && nowMs <= Date.parse(v.close_at);
    },
  };

  engine = new Engine({ clock: realClock, broker, reporter: gate.reporter(), prices: lazyPrices, sessions: sessionsHours,
    priceFeedUp: () => !!(prices && prices.connected), foreignOrders: 'nudge', bandWaitMs: 2000, log,   // 0.8.0: nothing else places MOSL orders — an order of yours from the MOSL app nudges mosl-tradebook-import (R7.13, MOSL Plan 3.8)
    ensureSession: (account) => session(account),           // B4: a held order is sent on the day's MOSL login (R10.4)
    pacer: new Pacer({ clock: realClock, perSec: 4, perMin: 100,
      onHigh: (a, k) => gate.call('alert', { event: { code: 'RATE_HIGH', account: a, text: `MOSL order calls above 80% of the budget (${k.sec}/s, ${k.min}/min)` } }).catch(() => {}) }) });

  let draining = false; let again = false;
  async function drainQueue(why, heardAt = null) {   // heardAt: when the database's notice arrived (timing, R7.12.2)
    if (draining) { again = true; return; }
    draining = true;
    try {
      do {
        again = false;
        for (;;) {
          const askedAt = Date.now();
          const r = await gate.claim('mosl', 'wms-mosl');
          const backAt = Date.now();
          if (r.kill_switch || !r.command) break;
          const c = r.command;
          if (r.session && r.session.open_at) opens.set(r.contract.exchange, Date.parse(r.session.open_at));
          const base = { ...c, account_id: c.iba_id, rule_set: r.rule_set };
          let k = null; const setupAt = Date.now();
          try { await session(c.iba_id, r.broker && r.broker.login_key); k = await contracts.get(c.broker_symbol); }
          catch (e) { log('claim_setup_failed', { id: c.id, err: e.message }); }
          const setupMs = Date.now() - setupAt;              // 0.9.3: login + contract lookup, shown in the row's timing
          log('claimed', { id: c.id, why, action: c.action, kind: c.order_kind, validity: c.validity, symbol: c.broker_symbol, tag: c.broker_tag });
          if (!k) { await gate.reporter().result(base, { status: 'REJECTED', error: 'NO_CONTRACT: no MOSL session or contract not in MOSL\'s list — not sent' }); continue; }
          engine.handle({ ...base, contract: { exchange: k.exchange, segment: k.segment, wireExchange: k.wireExchange, token: k.token,
            lot_size: (r.contract && r.contract.lot_size) || 1, tick: k.tick },
            // timing (Rulebook R7.12.2, C108): where the row's time goes — one 'timing' entry on its step log
            timing: { heard_at: heardAt ? new Date(heardAt).toISOString() : null, why, asked_gate_at: new Date(askedAt).toISOString(),
              gate_back_at: new Date(backAt).toISOString(), gate_ms: r._t ? r._t.gate_ms : null, gate_db_ms: r._t ? r._t.db_ms : null,
              gate_up_ms: r._t ? r._t.up_ms : null, setup_ms: setupMs } });
        }
      } while (again);
    } catch (e) { log('drain_failed', { err: e.message }); }
    finally { draining = false; }
  }

  // restart recovery (R9.3): working orders rebuilt from the live queue + MOSL's book
  try {
    const w = await gate.working('mosl');
    const bySet = new Map(((w && w.rule_sets) || []).map((x) => [`${x.name}#${x.version}`, x]));   // B4: rule sets for MARKET rows
    const byAcct = new Map();
    for (const r of (Array.isArray(w) ? w : (w.rows || []))) { if (!byAcct.has(r.iba_id)) byAcct.set(r.iba_id, []); byAcct.get(r.iba_id).push(r); }
    for (const [account, list] of byAcct) {
      await session(account, (list[0] && list[0].login_key) || undefined);   // 0.5.0: the account's own login (gate 'working')
      const rows = [];
      for (const r of list) {
        const k = await contracts.get(r.broker_symbol);
        if (k) rows.push({ ...r, account_id: account, rule_set: r.chase_rule_set ? bySet.get(`${r.chase_rule_set}#${r.chase_rule_version}`) || null : null,
          contract: { exchange: k.exchange, segment: k.segment, wireExchange: k.wireExchange, token: k.token, lot_size: k.moslLot || 1, tick: k.tick } });   // 0.9.2: MOSL's own lot (= the exchange lot for NSE / BSE; MCX quantities are lots, lot unused)
      }
      await engine.recover(rows, account);
      log('recovered', { account: account.slice(0, 8), orders: rows.length });
    }
  } catch (e) { log('recover_failed', { err: e.message }); }

  // 0.9.4 (25-Dec-2026, owner — Live Services Tracker 6.2): a daytime restart loads the contract lists now, not on the
  // next order. Skipped when recovery already opened a session (it warmed them) and at night (startWarmDue).
  if (!anyCtx && startWarmDue()) {
    try { anyCtx = await mosl.login(CFG, defaultKey); log('start_login', {}); contracts.warm(); }
    catch (e) { log('start_warm_failed', { err: e.message }); }
  }

  const pgConfig = { host: process.env.PG_HOST, port: Number(process.env.PG_PORT) || 5432, database: process.env.PG_DATABASE || 'postgres', user: process.env.PG_USER, password: process.env.PG_PASSWORD };
  // 0.7.0 (21-Dec): window reads (balance, positions, trade book) come on channel wms_mosl_read (migration 228, lib/reads.js)
  const { handleRead } = require('./lib/reads');
  const { callFn } = require('./lib/signed');
  listener = startListening({ Client: pg.Client, pgConfig, channels: ['wms_live_commands_new', 'wms_mosl_read'],
    probeChannel: 'wms_probe_mosl_live',
    onNotify: (channel, payload) => (channel === 'wms_mosl_read'
      ? handleRead(payload, { session, post: mosl.post, gate, log,
          // 4.5: the daily login keeps today's session in the account's record, as the relay did (mosl-probe relay_session)
          saveSession: async (loginKey, token) => { const r = await callFn(CFG, 'mosl-probe', { mode: 'relay_session', login_key: loginKey, session: token });
            return r.status === 200 && r.json ? r.json : { ok: false, error: `http ${r.status}` }; } })
      : drainQueue('notify', Date.now())),
    onConnect: () => drainQueue('gap-fill-on-connect'), log });
  {
    // as wms-fyers: a missed notice waits at most 60 s; 20-Dec: checked on the listen line, the gate only when a row waits
    setInterval(() => { minuteCheck({ listener, broker: 'mosl', drain: drainQueue, log }); }, 60000);
    // B6 (Rulebook R9.1.1, migration 224): heartbeat row 4 every minute on the listen line (a test copy never writes)
    // same shape as wms-fyers' row 3 (Rulebook R9.1.1): an account's feeds open on its first order — none yet = idle
    const beat = () => {
      if (!listener || typeof listener.query !== 'function') return;
      const h = health(); const st = listener.state || {};
      const okAt = st.probe && st.probe.okAt;
      const listen = { ok: !!(st.connected && okAt && Date.now() - okAt < 180000), ok_at: okAt ? new Date(okAt).toISOString() : null,
        checks: st.probe ? st.probe.checks : 0, reconnects: st.reconnects || 0, last_fail: st.lastFail || null };
      const feeds = Object.values(h.order_feeds);
      const idle = feeds.length === 0;
      // 0.7.3 (21-Dec): the price feed opens only while an order watches prices (lib/prices-mosl.js) — an open order feed
      // with no price watched (e.g. after a window balance read logged in for the day) is not "down"
      const pricesNeeded = !!(prices && prices.symbols && prices.symbols.size);
      const up = idle || ((!pricesNeeded || !!(prices && prices.connected)) && feeds.every((f) => f.state === 'open'));
      listener.query('select public.wms_mosl_beat($1::jsonb)', [JSON.stringify({ service: 'wms-mosl', mode: MODE, version: VERSION,
        ws_subscribed: up, ws_status: up ? 'subscribed' : (h.uptime_s < 120 ? 'starting' : 'down'), uptime_seconds: h.uptime_s, listen,
        order_feeds_idle: idle, order_feeds: h.order_feeds, engine: h.engine })])
        .catch((e) => log('beat_failed', { err: e.message }));
    };
    setTimeout(() => { beat(); setInterval(beat, 60000); }, 20000);
  }
  const loop = async () => { try { await engine.tick(); } catch (e) { log('tick_failed', { err: e.message }); } setTimeout(loop, 200); };
  loop();
  setInterval(() => log('heartbeat', health()), 60000);
}

// ───────────────────────── deploys, stop ─────────────────────────
// Every minute fingerprint the service's own code; on a change, stop cleanly (never mid-chase, R9.5) and systemd
// (Restart=always) starts the new code.
function codePrint() {
  const h = crypto.createHash('sha256');
  const walk = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (['node_modules', 'logs', 'tests', 'deploy', '.git'].includes(f.name)) continue;
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p); else if (/\.(js|json)$/.test(f.name)) h.update(f.name).update(fs.readFileSync(p));
    }
  };
  try { walk(__dirname); } catch (_) { return null; }
  return h.digest('hex');
}
const BOOT_PRINT = codePrint();
const chasingNow = () => !!engine && [...engine.orders.values()].some((o) => ['stage1', 'stage2', 'gap'].includes(o.phase)
  && !['FILLED', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(o.status));

async function stop(reason) {
  log('stopping', { reason });
  if (engine) await engine.drain(20000);                 // R9.4: a chase in progress finishes first
  if (listener) listener.stop();
  for (const f of feeds.values()) f.stop();
  if (prices) prices.stop();
  server.close(); process.exit(0);
}
setInterval(() => {
  const now = codePrint();
  if (!now || now === BOOT_PRINT) return;
  if (chasingNow()) return log('code_changed_waiting', {});
  stop('code-changed');
}, 60000);
// Health check and self-heal (R9.3, C105 — brought across from wms-fyers 50c4ad7, tracker 3.3.4). On Fyers (14-Dec) a
// restart before the 08:00 login left the service following 0 orders while 7 rested at the broker. Here the service logs
// in to MOSL itself, but a failed login or contract read at start leaves the same gap. Every 5 minutes: if the queue has
// working orders and this process follows none, stop cleanly so systemd restarts it — the start rebuilds them. The
// rules (never mid-chase, not in the first 4 minutes, one alert) are in lib/self-heal.js (0.5.1, test C105).
const { checkFollowed } = require('./lib/self-heal');
const { minuteCheck, workingCount } = require('./lib/queue-check');
setInterval(() => {
  if (!engine || !healthGate) return;
  checkFollowed({ mode: MODE, startedAt: STARTED, now: Date.now, followed: () => engine.orders.size,
    readWorking: async () => { const n = await workingCount(listener, 'mosl', false); return n == null ? healthGate.working('mosl') : n; },   // 20-Dec: listen line first chasing: chasingNow,
    alert: (event) => healthGate.call('alert', { event }), stop, log }).catch(() => {});
}, 5 * 60000);
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));

server.listen(PORT, '127.0.0.1', () => log('started', { version: VERSION, port: PORT }));

if (MODE === 'live') runOrders().catch((e) => { log('fatal', { err: e.message }); process.exit(1); });

// ───────────────────────── weekly MOSL code refresh (MOSL Plan §5.1, Rulebook R3.2.3) ─────────────────────────
// Runs in both modes (idle and live): Saturday 10:30 IST and on the Master Data button. Read-only towards MOSL; the
// changes go to the master only through the signed function securities-mosl-sync. Skipped without settings (e.g. the
// unit test), so the starter build still makes no call.
let codes = null;
// A second copy started by hand for the order tests sets WMS_MOSL_CODES=off, so the refresh runs only in the installed service.
if (CFG.supabaseUrl && CFG.hmacSecret && process.env.PG_HOST && process.env.WMS_MOSL_CODES !== 'off') {
  const mosl = require('./lib/mosl');
  const { callFn } = require('./lib/signed');
  const { CodesSync } = require('./lib/codes-sync');
  const loginKey = process.env.WMS_MOSL_LOGIN_KEY || 'VEINS';
  codes = new CodesSync({
    call: async (op, args) => { const r = await callFn(CFG, 'securities-mosl-sync', { op, ...args }, 60000); if (r.status !== 200) throw new Error(`securities-mosl-sync ${op}: http ${r.status}`); return r.json; },
    login: () => mosl.login(CFG, loginKey), forget: mosl.forget, post: mosl.post, log });
  setInterval(() => { codes.tick().catch((e) => log('mosl_codes_tick_failed', { err: e.message })); }, 60000);
  // the Master Data button: a notice on channel wms_mosl_codes (the listen-only role — R11)
  const pg = require('pg');
  const { startListening } = require('./lib/listen');
  startListening({ Client: pg.Client, channels: ['wms_mosl_codes'], probeChannel: 'wms_probe_mosl_codes',
    pgConfig: { host: process.env.PG_HOST, port: Number(process.env.PG_PORT) || 5432, database: process.env.PG_DATABASE || 'postgres', user: process.env.PG_USER, password: process.env.PG_PASSWORD },
    onNotify: () => { log('mosl_codes_requested', {}); codes.request(); codes.tick().catch(() => {}); }, onConnect: () => {}, log });
}

