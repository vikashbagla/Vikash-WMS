// wms-fyers — the Fyers order service (Order Service Rulebook v2; Build Plan v1 phase 2).
//
// MODES (env WMS_FYERS_MODE):
//   shadow (default) — watch and log only: replays every live Fyers MARKET / stop order on a paper
//                      book with live prices, logs to disk. Never sends to Fyers, never writes the DB.
//   test             — works the TEST queue (osr_test) through the TEST gate, with REAL Fyers calls.
//                      Used only for the small Fyers live tests you run (Build Plan 2.7–2.11).
// There is no "live" mode yet: going live is Build Plan phase 4 (real gates, real queue).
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
const GATE_URL = `${process.env.SUPABASE_URL}/functions/v1/osr-test-gate`;
const START = Date.now();

fs.mkdirSync(LOG_DIR, { recursive: true });
function log(event, data = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), mode: MODE, event, ...scrub(data) });
  console.log(line);
  fs.appendFile(path.join(LOG_DIR, `service-${line.slice(7, 17)}.jsonl`), line + '\n', () => {});
}

if (!['shadow', 'test'].includes(MODE)) { log('bad_mode', { MODE }); process.exit(2); }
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
      prices.start();
      return;
    }
    log('no_price_session_yet', {}); await realClock.sleep(60000);
  }
}
const lazyPrices = { subscribe: (s) => prices && prices.subscribe(s), unsubscribe: (s) => prices && prices.unsubscribe(s) };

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
async function drainQueue(why) {
  if (draining) { again = true; return; }
  draining = true;
  try {
    do {
      again = false;
      for (;;) {
        const r = await gate.claim('fyers', 'wms-fyers-test');
        if (r.kill_switch || !r.command) break;
        const c = r.command;
        broker.setSession(c.iba_id, r.broker.api_access_token);
        ensureFeed(c.iba_id, r.broker.api_access_token);
        if (r.session && r.session.open_at) opens.set(r.contract.exchange, Date.parse(r.session.open_at));
        const k = await contracts.get(c.broker_symbol);
        const row = { ...c, account_id: c.iba_id, rule_set: r.rule_set,
          contract: { exchange: r.contract.exchange, lot_size: r.contract.lot_size || (k && k.lot) || 1, tick: k ? k.tick : 0 } };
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

async function runTest() {
  engine = new Engine({ clock: realClock, broker, reporter: gate.reporter(), prices: lazyPrices, sessions,
    foreignOrders: process.env.WMS_FYERS_FOREIGN === 'nudge' ? 'nudge' : 'ignore',   // parallel run with wms-live
    bandWaitMs: 2000,                                                                  // day's band before the first send (T3, 07-Dec)
    pacer: new Pacer({ clock: realClock, onHigh: (a, k) => gate.call('alert', { event: { code: 'RATE_HIGH', account: a, text: `Order calls above 80% of the budget (${k.sec}/s, ${k.min}/min)` } }).catch(() => {}) }),
    log });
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
setInterval(() => {
  const now = codePrint();
  if (!now || now === BOOT_PRINT) return;
  const e = engine || (shadow && shadow.engine);
  const chasing = e && [...e.orders.values()].some((o) => ['stage1', 'stage2', 'gap'].includes(o.phase) && !['FILLED', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(o.status));
  if (chasing) return log('code_changed_waiting', {});
  stop('code-changed');
}, 60000);

process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));

log('starting', { port: PORT, gate: 'osr-test-gate' });
(MODE === 'shadow' ? runShadow() : runTest()).catch((e) => { log('fatal', { err: e.message }); process.exit(1); });
