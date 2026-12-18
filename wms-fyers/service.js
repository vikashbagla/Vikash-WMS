// wms-fyers — the Fyers order service (Order Service Rulebook v2; Build Plan v1 phase 2).
//
// MODES (env WMS_FYERS_MODE):
//   shadow (default) — watch and log only: replays every live Fyers MARKET / stop order on a paper
//                      book with live prices, logs to disk. Never sends to Fyers, never writes the DB.
//   test             — works the TEST queue (osr_test) through the TEST gate, with REAL Fyers calls.
//                      Used only for the small Fyers live tests you run (Build Plan 2.7–2.11).
//   live             — works the LIVE queue (wms_live_commands), NEW-FORMAT rows only, through the live
//                      gate `wms-fyers-gate` (migration 185). Today's-format rows stay with wms-live.
//                      Switched on only at Scalp's go-live (Build Plan 3.8), with the owner's OK.
//
// Secrets: read from wms-live's existing .env on the Droplet (WMS_ENV_FILE) — nothing new to set up.
// Broker sessions arrive in signed gate replies, stay in memory, are never logged (R11.2).

'use strict';

const path = require('node:path');
require('dotenv').config({ path: process.env.WMS_ENV_FILE || path.join(__dirname, '..', 'wms-live', '.env') });
require('dotenv').config({ path: path.join(__dirname, '.env') });   // optional overrides

const http = require('node:http');
const fs = require('node:fs');
const pg = require('pg');
const WebSocket = require('ws');
const fyers = require('fyers-api-v3');

const { Engine } = require('./lib/engine');
const { Pacer } = require('./lib/pacer');
const { Gate } = require('./lib/gate');
const { Contracts } = require('./lib/contracts');
const { FyersPrices } = require('./lib/prices');
const { startListening } = require('./lib/listen');
const { Shadow, realClock } = require('./lib/shadow');
const { FyersBroker, FyersOrderFeed } = require('./broker/fyers');
const { scrub } = require('./lib/scrub');

const MODE = (process.env.WMS_FYERS_MODE || 'shadow').toLowerCase();
const PORT = Number(process.env.WMS_FYERS_PORT) || 3010;
const LOG_DIR = process.env.WMS_FYERS_LOG_DIR || path.join(__dirname, 'logs');
const APP_ID = process.env.FYERS_APP_ID;
const GATE_NAME = MODE === 'live' ? 'wms-fyers-gate' : 'osr-test-gate';
const GATE_URL = `${process.env.SUPABASE_URL}/functions/v1/${GATE_NAME}`;
const CLAIMED_BY = MODE === 'live' ? 'wms-fyers' : 'wms-fyers-test';
const START = Date.now();

fs.mkdirSync(LOG_DIR, { recursive: true });
function log(event, data = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), mode: MODE, event, ...scrub(data) });
  console.log(line);
  fs.appendFile(path.join(LOG_DIR, `service-${line.slice(7, 17)}.jsonl`), line + '\n', () => {});
}

if (!['shadow', 'test', 'live'].includes(MODE)) { log('bad_mode', { MODE }); process.exit(2); }
for (const k of ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'WMS_LIVE_HMAC_SECRET', 'FYERS_APP_ID', 'PG_HOST', 'PG_USER', 'PG_PASSWORD']) {
  if (!process.env[k]) { log('missing_env', { name: k }); process.exit(2); }
}

const pgConfig = { host: process.env.PG_HOST, port: Number(process.env.PG_PORT) || 5432, database: process.env.PG_DATABASE || 'postgres',
  user: process.env.PG_USER, password: process.env.PG_PASSWORD };
const pool = new pg.Pool({ ...pgConfig, max: 1, ssl: { rejectUnauthorized: false } });
const gate = new Gate({ url: GATE_URL, anonKey: process.env.SUPABASE_ANON_KEY, secret: process.env.WMS_LIVE_HMAC_SECRET, log });
const contracts = new Contracts({ log });

// opening time per exchange: from the gate's claim (market_hours, special sessions included);
// before any claim, the usual times (MCX 09:00, NSE / BSE 09:15 IST)
const opens = new Map();
const sessions = {
  openAt(exchange, nowMs) {
    const known = opens.get(exchange);
    if (known && new Date(known).toISOString().slice(0, 10) === new Date(nowMs + 5.5 * 3600e3).toISOString().slice(0, 10)) return known;
    const ist = new Date(nowMs + 5.5 * 3600e3); const d = ist.toISOString().slice(0, 10);
    return Date.parse(`${d}T${exchange === 'MCX' ? '09:00' : '09:15'}:00+05:30`);
  },
};

// today's Fyers session for the price feed — same source as wms-scalp-ws (listen-only role may run it)
async function priceSession() {
  const { rows } = await pool.query('select public.at2_scalp_ws_universe() as u');
  return rows[0]?.u?.token || null;
}

let engine; let shadow; let prices; let listener;
const feeds = new Map();
const broker = new FyersBroker({ appId: APP_ID, log });

async function startPrices(onQuote) {
  for (;;) {
    let token = null;
    try { token = await priceSession(); } catch (e) { log('price_session_failed', { err: e.message }); }
    if (token) {
      prices = new FyersPrices({ appId: APP_ID, token, fyersDataSocket: fyers.fyersDataSocket, logPath: LOG_DIR, onQuote,
        onState: (s) => log('price_feed', { state: s }), log });
      for (const [sym, n] of priceUsers) if (n > 0) prices.subscribe(sym);   // asked for before the socket existed
      prices.start();
      return;
    }
    log('no_price_session_yet', {}); await realClock.sleep(60000);
  }
}
// one price socket for the whole process (socket budget, Build Plan §2.3.1); counted per symbol, because in
// live mode the live engine and the shadow share it and must not drop each other's contracts
const priceUsers = new Map();
const lazyPrices = {
  subscribe: (s) => { const n = priceUsers.get(s) || 0; priceUsers.set(s, n + 1); if (n === 0 && prices) prices.subscribe(s); },
  unsubscribe: (s) => { const n = (priceUsers.get(s) || 1) - 1; priceUsers.set(s, n); if (n === 0 && prices) prices.unsubscribe(s); },
};

// ───────────────────────── shadow ─────────────────────────
async function runShadow() {
  shadow = new Shadow({ gate, contracts, prices: lazyPrices, sessions, dir: path.join(LOG_DIR, 'shadow'), log });
  startPrices((s, q) => shadow.onQuote(s, q));            // in the background: listening never waits for prices
  listener = startListening({ Client: pg.Client, pgConfig, channels: ['wms_live_commands_new'], probeChannel: 'wms_probe_fyers',
    onNotify: (_ch, id) => shadow.onLiveRow(id).catch((e) => log('shadow_row_failed', { id, err: e.message })),
    onConnect: () => log('listening', { channel: 'wms_live_commands_new' }), log });
  setInterval(() => shadow.tick().catch((e) => log('tick_failed', { err: e.message })), 200);
}

// ───────────────────────── test (real Fyers, test queue) ─────────────────────────
let draining = false; let again = false;
async function drainQueue(why, heardAt = null) {   // heardAt: when the database's notice arrived (timing, 3.8.30)
  if (draining) { again = true; return; }
  draining = true;
  try {
    do {
      again = false;
      for (;;) {
        const askedAt = Date.now();
        const r = await gate.claim('fyers', CLAIMED_BY);
        const backAt = Date.now();
        if (r.kill_switch || !r.command) break;
        const c = r.command;
        broker.setSession(c.iba_id, r.broker.api_access_token);
        ensureFeed(c.iba_id, r.broker.api_access_token);
        if (r.session && r.session.open_at) opens.set(r.contract.exchange, Date.parse(r.session.open_at));
        const k = await contracts.get(c.broker_symbol);
        const row = { ...c, account_id: c.iba_id, rule_set: r.rule_set,
          contract: { exchange: r.contract.exchange, lot_size: r.contract.lot_size || (k && k.lot) || 1, tick: k ? k.tick : 0 },
          // timing (Build Plan 3.8.30): where an order's time goes, on its row (chase_log 'timing' entry)
          timing: { heard_at: heardAt ? new Date(heardAt).toISOString() : null, why, asked_gate_at: new Date(askedAt).toISOString(),
            gate_back_at: new Date(backAt).toISOString(), gate_ms: r._t ? r._t.gate_ms : null, gate_db_ms: r._t ? r._t.db_ms : null,
            gate_up_ms: r._t ? r._t.up_ms : null } };
        log('claimed', { id: c.id, why, action: c.action, kind: c.order_kind, validity: c.validity, symbol: c.broker_symbol, tag: c.broker_tag });
        if (!k) { await gate.reporter().result(row, { status: 'REJECTED', error: 'NO_TICK: contract not in the Fyers symbol master' }); continue; }
        engine.handle(row);
      }
    } while (again);
  } catch (e) { log('drain_failed', { err: e.message }); }
  finally { draining = false; }
}

function ensureFeed(account, token) {
  const f = feeds.get(account);
  if (f && f.token === token) return;
  if (f) f.stop();
  const feed = new FyersOrderFeed({ appId: APP_ID, account, token, WebSocket,
    onOrder: (a, u) => engine.onOrderUpdate(a, u),
    onStale: (a) => { log('order_feed_stale', { account: a }); gapFill(a); },
    onReconnect: (a) => gapFill(a), log });
  feeds.set(account, feed); feed.start();
}

async function gapFill(account) {                         // R7.4: read the book, bring every order up to date
  const book = await broker.orderBook(account);
  if (!book.ok) return;
  for (const o of book.orders) engine.onOrderUpdate(account, { ...o, source: 'rest' });
}

function makeEngine() {
  return new Engine({ clock: realClock, broker, reporter: gate.reporter(), prices: lazyPrices, sessions,
    priceFeedUp: () => !!(prices && prices.connected),
    foreignOrders: process.env.WMS_FYERS_FOREIGN === 'nudge' ? 'nudge' : 'ignore',   // parallel run with wms-live
    bandWaitMs: 0,      // 18-Dec (owner): Fyers' price feed never sends the day's band (9 of 9 orders waited 2 s for nothing) — no band check before sending; Fyers refuses an out-of-band price itself (Rulebook F15)
    pacer: new Pacer({ clock: realClock, onHigh: (a, k) => gate.call('alert', { event: { code: 'RATE_HIGH', account: a, text: `Order calls above 80% of the budget (${k.sec}/s, ${k.min}/min)` } }).catch(() => {}) }),
    log });
}

async function runTest() {
  engine = makeEngine();
  startPrices((s, q) => engine.onQuote(s, q));
  // restart recovery (R9.3): working test orders rebuilt from the test queue + Fyers' book
  try {
    const w = await gate.working('fyers');
    const byAcct = new Map();
    for (const r of (w.rows || [])) { if (!byAcct.has(r.iba_id)) byAcct.set(r.iba_id, []); byAcct.get(r.iba_id).push(r); }
    if (byAcct.size) log('recovering', { orders: (w.rows || []).length });
    // sessions for recovery come with the next claim; orders are rebuilt when a session is known
  } catch (e) { log('recover_failed', { err: e.message }); }
  listener = startListening({ Client: pg.Client, pgConfig, channels: ['osr_test_commands_new'], probeChannel: 'wms_probe_fyers',
    onNotify: () => drainQueue('notify'), onConnect: () => drainQueue('gap-fill-on-connect'), log });
  const loop = async () => { try { await engine.tick(); } catch (e) { log('tick_failed', { err: e.message }); } setTimeout(loop, 200); };
  loop();
}

// ───────────────────────── live (real Fyers, live queue, new-format rows only) ─────────────────────────
/** Restart recovery (R9.3): every working new-format order rebuilt from the live queue + Fyers' book,
 *  before any new row is claimed. Each row gets its contract (Fyers symbol master) and its rule set. */
async function recoverLive() {
  const w = await gate.working('fyers');
  const rows = w.rows || [];
  if (!rows.length) return 0;
  const bySet = new Map((w.rule_sets || []).map((r) => [`${r.name}#${r.version}`, r]));
  const byAcct = new Map();
  for (const r of rows) {
    const k = await contracts.get(r.broker_symbol);
    const exchange = String(r.broker_symbol || '').split(':')[0] || 'NSE';
    const row = { ...r, account_id: r.iba_id,
      rule_set: r.chase_rule_set ? bySet.get(`${r.chase_rule_set}#${r.chase_rule_version}`) || null : null,
      contract: { exchange, lot_size: (k && k.lot) || 1, tick: k ? k.tick : 0 } };
    if (!byAcct.has(r.iba_id)) byAcct.set(r.iba_id, []);
    byAcct.get(r.iba_id).push(row);
  }
  let n = 0;
  for (const [account, list] of byAcct) {
    const token = (w.sessions || {})[account];
    if (!token) { log('recover_no_session', { account: account.slice(0, 8), orders: list.length }); continue; }
    broker.setSession(account, token);
    ensureFeed(account, token);
    await engine.recover(list, account);
    n += list.length;
  }
  return n;
}

async function runLive() {
  engine = makeEngine();
  // the shadow keeps watching today's-format MS007 orders beside live mode (proof for MS007's move, Build Plan 4.5);
  // it reads them through the TEST gate's read-only peek and shares this process's one price socket
  const shadowOn = process.env.WMS_FYERS_SHADOW !== 'off';
  if (shadowOn) {
    const testGate = new Gate({ url: `${process.env.SUPABASE_URL}/functions/v1/osr-test-gate`, anonKey: process.env.SUPABASE_ANON_KEY, secret: process.env.WMS_LIVE_HMAC_SECRET, log });
    shadow = new Shadow({ gate: testGate, contracts, prices: lazyPrices, sessions, dir: path.join(LOG_DIR, 'shadow'), log });
    setInterval(() => shadow.tick().catch((e) => log('tick_failed', { err: e.message })), 200);
  }
  startPrices((s, q) => { engine.onQuote(s, q); if (shadow) shadow.onQuote(s, q); });
  try { const n = await recoverLive(); log('recovered', { orders: n }); }
  catch (e) { log('recover_failed', { err: e.message }); }
  // the live queue's existing NOTIFY channel (the shadow listens on it too); the claim hands out new-format rows only
  listener = startListening({ Client: pg.Client, pgConfig, channels: ['wms_live_commands_new'], probeChannel: 'wms_probe_fyers_live',
    onNotify: (_ch, id) => { drainQueue('notify', Date.now()); if (shadow) shadow.onLiveRow(id).catch((e) => log('shadow_row_failed', { id, err: e.message })); },
    onConnect: () => drainQueue('gap-fill-on-connect'), log });
  setInterval(() => drainQueue('safety-poll'), 60000);   // belt and braces: a missed notice waits at most 60 s (~1,440 gate calls a day)
  const loop = async () => { try { await engine.tick(); } catch (e) { log('tick_failed', { err: e.message }); } setTimeout(loop, 200); };
  loop();
}

// ───────────────────────── health, heartbeat, stop ─────────────────────────
function health() {
  return {
    service: 'wms-fyers', mode: MODE, up_s: Math.round((Date.now() - START) / 1000),
    listening: listener ? listener.state : null,
    price_feed: prices ? { connected: prices.connected, ticks: prices.ticks, symbols: [...prices.symbols] } : null,
    order_feeds: Object.fromEntries([...feeds].map(([a, f]) => [a.slice(0, 8), { state: f.state, events: f.events }])),
    engine: engine ? engine.health() : null,
    shadow: shadow ? { ...shadow.stats, engine: shadow.engine.health() } : null,
  };
}
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(health(), null, 1));
}).listen(PORT, '127.0.0.1');
setInterval(() => log('heartbeat', health()), 60000);

// Database heartbeat (Rulebook R9.1.1, owner 07-Dec): every minute, row 3 of wms_live_heartbeat — the same shape as
// wms-live's row 1 — written on the listen line (public.wms_fyers_beat, migration 196). The 15-minute checker
// (wms-live-heartbeat) alerts email + iPhone when the row goes stale, the feeds are down or the line is deaf.
// Not in test mode: the test copy runs beside the installed service and must not overwrite its row.
function beatState() {
  const h = health();
  const st = listener ? listener.state : null;
  const okAt = st && st.probe && st.probe.okAt;
  const listen = { ok: !!(st && st.connected && okAt && Date.now() - okAt < 180000), ok_at: okAt ? new Date(okAt).toISOString() : null,
    checks: st && st.probe ? st.probe.checks : 0, reconnects: st ? st.reconnects : 0, last_fail: st ? st.lastFail : null };
  // a reconnect of a few seconds is not an outage (fix 09-Dec: Fyers drops a price socket with no data every ~2 min
  // and it is back in ~5 s); 'down' only after 30 s down without a break
  const priceUp = !!(prices && (prices.connected || (prices.downSince && Date.now() - prices.downSince < 30000)));
  const feeds = Object.values(h.order_feeds);
  // an account's order feed opens on its first claim (ensureFeed); live with no account yet = idle, not down
  // (owner 07-Dec, go-live night). Once any feed exists, every feed must be open.
  const feedsUp = feeds.every((f) => f.state === 'open');
  const up = MODE === 'live' ? priceUp && feedsUp : priceUp;          // shadow has no order feed (R9.1.1)
  const status = up ? 'subscribed' : (h.up_s < 120 ? 'starting' : 'down');
  return { service: 'wms-fyers', mode: MODE, ws_subscribed: up, ws_status: status, uptime_seconds: h.up_s, listen,
    order_feeds_idle: MODE === 'live' && feeds.length === 0,
    price_feed: h.price_feed && { connected: priceUp, ticks: h.price_feed.ticks, symbols: h.price_feed.symbols.length },
    order_feeds: h.order_feeds, engine: h.engine && { working: h.engine.working, chasing: h.engine.chasing },
    shadow: h.shadow && { seen: h.shadow.seen, replayed: h.shadow.replayed, compared: h.shadow.compared } };
}
let beatFailLogged = false;
function dbBeat() {
  if (MODE === 'test' || !listener || typeof listener.query !== 'function') return;
  listener.query('select public.wms_fyers_beat($1::jsonb)', [JSON.stringify(beatState())])
    .then(() => { beatFailLogged = false; })
    .catch((e) => { if (!beatFailLogged) { beatFailLogged = true; log('db_beat_failed', { err: e.message }); } });
}
setTimeout(() => { dbBeat(); setInterval(dbBeat, 60000); }, 20000);

async function stop(sig) {
  log('stopping', { sig });
  if (engine) await engine.drain(20000);                 // R9.4: a chase in progress finishes first
  if (listener) listener.stop();
  for (const f of feeds.values()) f.stop();
  process.exit(0);
}
// Deploys (R9.5): the Droplet's auto-deploy pulls this folder but does not restart it. Every minute
// the service fingerprints its own code; if it changed and no chase is running, it stops cleanly and
// systemd (Restart=always) starts the new code. Never restarts mid-chase.
const crypto = require('node:crypto');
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
function chasingNow() {
  const e = engine || (shadow && shadow.engine);
  return !!e && [...e.orders.values()].some((o) => ['stage1', 'stage2', 'gap'].includes(o.phase) && !['FILLED', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(o.status));
}
setInterval(() => {
  const now = codePrint();
  if (!now || now === BOOT_PRINT) return;
  if (chasingNow()) return log('code_changed_waiting', {});
  stop('code-changed');
}, 60000);

// 14-Dec: a restart before the morning login left no orders followed after the login — fixed by the health check below.
// Daily Fyers session (fix 08-Dec: the price socket kept last night's session, Fyers expired it in the morning,
// the feed died and a Scalp MARKET entry was refused NO_PRICE at 09:15). Every minute: if the session in the
// database is newer than the one the price socket was opened with, stop cleanly (never mid-chase) and systemd
// restarts the service — the start reads the new session for the price socket and restart recovery (R9.3)
// reopens each account's order feed with it. Same approach as wms-scalp-ws ("token rotated — restarting").
setInterval(async () => {
  if (MODE === 'test' || !prices) return;
  let token = null;
  try { token = await priceSession(); } catch (_) { return; }
  if (!token || token === prices.token) return;
  if (chasingNow()) return log('session_rotated_waiting', {});
  log('session_rotated', {});
  stop('session-rotated');
}, 60000);

// Health check and self-heal (14-Dec, your rule): the Droplet rebooted at 07:30, before the 08:00 Fyers login. Recovery
// found no session, so no order was rebuilt, and the session check above never fired (it only reacts to a session
// that CHANGES). The service then followed 0 orders while 7 rested at Fyers, until a restart at 08:58.
// Every 5 minutes: if the live queue has working orders, a session exists for their account, and this process is
// following none of them, stop cleanly so systemd restarts it — the start rebuilds the orders (R9.3). Never mid-chase;
// not in the first 4 minutes after a start (recovery may still be running). Each self-heal raises one alert.
const STARTED_AT = Date.now();
setInterval(async () => {
  if (MODE !== 'live' || !engine) return;
  if (Date.now() - STARTED_AT < 4 * 60000) return;
  if (engine.orders.size > 0) return;
  let w;
  try { w = await gate.working('fyers'); } catch (e) { return log('health_check_failed', { err: e.message }); }
  const rows = w.rows || [];
  const withSession = rows.filter((r) => (w.sessions || {})[r.iba_id]);
  if (!withSession.length) return;
  if (chasingNow()) return log('health_waiting', {});
  log('health_orders_not_followed', { working_in_queue: rows.length, followed: 0 });
  try { await gate.call('alert', { event: { code: 'ORDERS_NOT_FOLLOWED', text: `wms-fyers was following 0 of ${withSession.length} working orders — restarting itself to rebuild them (R9.3)` } }); } catch (_) {}
  stop('health-orders-not-followed');
}, 5 * 60000);

process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));

log('starting', { port: PORT, gate: GATE_NAME });

// shadow heartbeat into the test event log (code 'shadow_heartbeat'): one a minute after start, then every
// 30 minutes — so "is the shadow running, and what has it seen" can be answered from the database
function shadowBeat() { if (shadow) shadow.write('heartbeat', { mode: MODE, ...shadow.stats }); }
setTimeout(() => { shadowBeat(); setInterval(shadowBeat, 30 * 60000); }, 60000);
(MODE === 'shadow' ? runShadow() : MODE === 'live' ? runLive() : runTest()).catch((e) => { log('fatal', { err: e.message }); process.exit(1); });
