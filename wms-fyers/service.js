// wms-fyers — the Fyers order service (Order Service Rulebook v5; Order Services Build Plan v2).
//
// Live only (18-Dec-2026, owner): works the LIVE queue (wms_live_commands), NEW-FORMAT rows only, through the
// live gate `wms-fyers-gate`. Today's-format rows (MS007) stay with wms-live until MS007 moves (Build Plan 4.6.2).
// The shadow (paper copy of MS007's orders, 07–18 Dec) and the test mode (test queue osr_test) were removed
// 18-Dec — their record is in the Build Plan (2.6) and the saved test-area workbook.
//
// Secrets: read from wms-live's existing .env on the Droplet (WMS_ENV_FILE) — nothing new to set up.
// Broker sessions arrive in signed gate replies, stay in memory, are never logged (R11.2).
//
// 1.0.0 (27-Dec-2026, Pings and Checks Review v4, tracker steps 4 and 5 — owner's go):
//   • Market hours first (DP1, C3, C4): today's calendar read once in the morning (lib/day.js); the order and price
//     connections open 5 min before the day's first open and close 5 min after its last close — nothing at night or on
//     holidays. The price connection keeps one contract flowing (the nearest GOLDM future) so Fyers never drops it quiet.
//   • Retries stop (DP2): 3 failed tries → one iPhone alert; then one try at each natural point; one "recovered" alert.
//   • Ready in the morning (DP10, C5, C34): sessions of every Fyers account with today's login, the contract lists, the
//     calendar — loaded at the start and after the morning login, never on an order's path.
//   • Triggers instead of clocks (DP4): the GTT list is read once at the open and when an unlinked order arrives (C7);
//     a new session arrives as a database notice (C8, migration 238) instead of a check every minute; the queue is read at
//     each start and line repair only (C11); the self-heal check runs at the start, after a login and at the open (C10).
//   • Counted (DP9, C27): today's calls and failures to Fyers in every heartbeat.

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
const { FyersBroker, FyersOrderFeed } = require('./broker/fyers');
const { scrub } = require('./lib/scrub');
const { Retry } = require('./lib/retry');
const { MarketDay } = require('./lib/day');
const counts = require('./lib/counts');
const VERSION = `wms-fyers/${require('./package.json').version}`;

const MODE = 'live';                                     // the only mode since 18-Dec (shadow and test removed)
const realClock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
const PORT = Number(process.env.WMS_FYERS_PORT) || 3010;
const LOG_DIR = process.env.WMS_FYERS_LOG_DIR || path.join(__dirname, 'logs');
const APP_ID = process.env.FYERS_APP_ID;
const GATE_NAME = 'wms-fyers-gate';
const GATE_URL = `${process.env.SUPABASE_URL}/functions/v1/${GATE_NAME}`;
const CLAIMED_BY = 'wms-fyers';
const START = Date.now();

fs.mkdirSync(LOG_DIR, { recursive: true });
function log(event, data = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), mode: MODE, event, ...scrub(data) });
  console.log(line);
  fs.appendFile(path.join(LOG_DIR, `service-${line.slice(7, 17)}.jsonl`), line + '\n', () => {});
}

if (process.env.WMS_FYERS_MODE && process.env.WMS_FYERS_MODE.toLowerCase() !== 'live') log('mode_setting_ignored', { set: process.env.WMS_FYERS_MODE });
for (const k of ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'WMS_LIVE_HMAC_SECRET', 'FYERS_APP_ID', 'PG_HOST', 'PG_USER', 'PG_PASSWORD']) {
  if (!process.env[k]) { log('missing_env', { name: k }); process.exit(2); }
}

const pgConfig = { host: process.env.PG_HOST, port: Number(process.env.PG_PORT) || 5432, database: process.env.PG_DATABASE || 'postgres',
  user: process.env.PG_USER, password: process.env.PG_PASSWORD };
// one connection kept open (20-Dec: the default closed it after 10 s idle, so the minute session check opened a new
// database connection every minute — ~1,440 connection log lines a day)
const pool = new pg.Pool({ ...pgConfig, max: 1, idleTimeoutMillis: 0, keepAlive: true, ssl: { rejectUnauthorized: false } });
const { workingCount } = require('./lib/queue-check');
const gate = new Gate({ url: GATE_URL, anonKey: process.env.SUPABASE_ANON_KEY, secret: process.env.WMS_LIVE_HMAC_SECRET, log });
const contracts = new Contracts({ log });
const istDay = (ms = Date.now()) => new Date(ms + 5.5 * 3600e3).toISOString().slice(0, 10);

let engine; let prices; let listener;
const feeds = new Map();
const broker = new FyersBroker({ appId: APP_ID, log, onCount: (k) => counts.add(k) });

// DP2.3 / 2.5: one alert when a connection's retries stop, one when it is back (gate → alert log + iPhone)
const alertOwner = (code, text, glyph = '🔴', account = null) =>
  gate.call('alert', { event: { code, text, glyph, account } }).catch((e) => log('alert_failed', { code, err: e.message }));
const feedRetry = new Map();                              // account → Retry (kept across reconnects: one stop = one alert)
function retryFor(account) {
  if (!feedRetry.has(account)) feedRetry.set(account, new Retry({ name: `order_feed:${String(account).slice(0, 8)}`, log,
    onStop: (x) => alertOwner('FYERS_ORDER_FEED_STOPPED', `Fyers order connection stopped retrying after ${x.fails} failed tries (${x.error || 'no answer'}). `
      + 'Fyers fills reach WMS only by reading the order book until it is back. Next try: at the next order, the next login, or in 30 min (market hours only).', '🔴', account),
    onRecover: (x) => alertOwner('FYERS_ORDER_FEED_RECOVERED', `Fyers order connection is back (down ${x.down_min} min).`, '🟢', account) }));
  return feedRetry.get(account);
}
const priceRetry = new Retry({ name: 'price_feed', log,
  onStop: (x) => alertOwner('FYERS_PRICE_FEED_STOPPED', `Fyers price connection (wms-fyers) closed ${x.fails} times in a row without reconnecting. `
    + 'A Fyers order that needs prices waits until it is back. Next try: in 30 min (market hours only) or at the next login.'),
  onRecover: (x) => alertOwner('FYERS_PRICE_FEED_RECOVERED', `Fyers price connection (wms-fyers) is back (down ${x.down_min} min).`, '🟢') });

// C34 / DP10: today's market calendar, read once in the morning on the listen line (the gate only while the line is down);
// again on a calendar edit (notice wms_market_changed, migration 237) or at a new day
const day = new MarketDay({ log, read: async (exchange, segment) => {
  if (listener && typeof listener.query === 'function') {
    try { return (await listener.query('select public.wms_gate_market($1, $2) as v', [exchange, segment])).rows[0].v; } catch (_) { /* the gate below */ }
  }
  return gate.call('market', { exchange, segment });
} });
/** Inside today's trading window? From the calendar; if it cannot be read, weekdays 08:55–23:59 IST (never at night). */
function inWindowNow(nowMs = Date.now()) {
  const v = day.inWindow(nowMs); if (v != null) return v;
  const d = new Date(nowMs + 5.5 * 3600e3), m = d.getUTCHours() * 60 + d.getUTCMinutes(), wd = d.getUTCDay();
  return wd >= 1 && wd <= 5 && m >= 8 * 60 + 55 && m <= 23 * 60 + 59;
}
/** Does any market open today? (calendar; weekdays when it cannot be read) */
function tradingToday(nowMs = Date.now()) {
  if (day.fresh()) return day.window() !== null;
  const wd = new Date(nowMs + 5.5 * 3600e3).getUTCDay(); return wd >= 1 && wd <= 5;
}

// opening time per exchange (stage-1 hold-over, R4.6): from today's calendar (special sessions included); before it is
// read, the usual times (MCX 09:00, NSE / BSE 09:15 IST)
const sessions = {
  openAt(exchange, nowMs) {
    const known = day.openAt(exchange, nowMs);
    if (known) return known;
    return Date.parse(`${istDay(nowMs)}T${exchange === 'MCX' ? '09:00' : '09:15'}:00+05:30`);
  },
};

// today's Fyers session for the price feed — same source as wms-scalp-ws (listen-only role may run it)
async function priceSession() {
  const { rows } = await pool.query('select public.at2_scalp_ws_universe() as u');
  return rows[0]?.u?.token || null;
}

/** C3: the price connection object for today's session. Opened only inside the window (dayTick); a start before the
 *  morning login waits for the session notice (C8) instead of asking every minute. */
async function startPrices(onQuote) {
  if (prices) return;
  let token = null;
  try { token = await priceSession(); } catch (e) { log('price_session_failed', { err: e.message }); }
  if (!token) { log('no_price_session_yet', { waits_for: 'session notice' }); return; }
  prices = new FyersPrices({ appId: APP_ID, token, fyersDataSocket: fyers.fyersDataSocket, logPath: LOG_DIR, onQuote,
    onState: (s) => log('price_feed', { state: s }), log, retry: priceRetry, onCount: (k) => counts.add(k) });
  for (const [sym, n] of priceUsers) if (n > 0) prices.subscribe(sym);   // asked for before the connection existed
  const k = contracts.keeper(); if (k) prices.setKeeper(k);
}
function ensurePrices() {
  if (!prices) return;
  if (!prices.keeper) { const k = contracts.keeper(); if (k) prices.setKeeper(k); }
  if (prices.closedForDay) return;                         // closed at last night's close: the next session restarts the service
  if (!prices.started) { prices.start(); log('price_feed_opened', { keeper: prices.keeper }); }
}
// one price socket for the whole process (socket budget, Build Plan §2.3.1); counted per symbol, so two orders
// on one contract never drop each other's subscription
const priceUsers = new Map();
const lazyPrices = {
  subscribe: (s) => { const n = priceUsers.get(s) || 0; priceUsers.set(s, n + 1); if (n === 0 && prices) prices.subscribe(s); },
  unsubscribe: (s) => { const n = (priceUsers.get(s) || 1) - 1; priceUsers.set(s, n); if (n === 0 && prices) prices.unsubscribe(s); },
};

// ───────────────────────── claiming rows (live queue, new-format rows only) ─────────────────────────
let draining = false; let again = false;
let ready = false;                                 // R9.3: no new row is claimed before restart recovery has finished
async function drainQueue(why, heardAt = null) {   // heardAt: when the database's notice arrived (timing, 3.8.30)
  if (!ready) return;                              // the start drains once itself, right after recovery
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
        ensureFeed(c.iba_id, r.broker.api_access_token, 'order');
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

/** C4: an account's order connection — created with its session, OPENED only inside the trading window (never at night).
 *  An order or a login inside the window is a natural point for a stopped connection to try once (DP2.4). */
function ensureFeed(account, token, why = 'window') {
  let f = feeds.get(account);
  if (!f || f.token !== token) {
    if (f) f.stop();
    f = new FyersOrderFeed({ appId: APP_ID, account, token, WebSocket, retry: retryFor(account), onCount: (k) => counts.add(k),
      onOrder: (a, u) => engine.onOrderUpdate(a, u),
      onStale: (a) => { log('order_feed_stale', { account: a }); gapFill(a); },
      onReconnect: (a) => gapFill(a), log });
    feeds.set(account, f);
  }
  if (!inWindowNow()) return;
  if (f.timer || f.state === 'connecting' || f.state === 'open') return;
  if (f.retry.stopped && !f.retry.mayTry(why === 'window' ? 'timer' : why)) return;
  f.start();
}

/** C34 / DP10: every Fyers account with today's login gets its session now (ids on the listen line, each session through
 *  the signed gate — never logged), so its order connection opens at the open, not at its first order. */
async function loadSessions(why) {
  let ids = [];
  try { ids = (await listener.query('select public.wms_fyers_session_accounts() as a')).rows[0].a || []; }
  catch (e) { return log('session_accounts_failed', { err: e.message }); }
  for (const iba of ids) {
    if (broker.tokens.get(iba)) continue;
    try {
      counts.add('session_reads');
      const s = await gate.call('read_session', { iba });
      const token = s && s.sessions && s.sessions[iba];
      if (token) { broker.setSession(iba, token); ensureFeed(iba, token, why === 'login' ? 'login' : 'window'); }
    } catch (e) { log('session_read_failed', { account: String(iba).slice(0, 8), err: e.message }); }
  }
  log('sessions_loaded', { why, accounts: ids.length });
}

async function gapFill(account) {                         // R7.4: read the book, bring every order up to date
  const book = await broker.orderBook(account);
  if (!book.ok) return;
  for (const o of book.orders) engine.onOrderUpdate(account, { ...o, source: 'rest' });
}

function makeEngine() {
  return new Engine({ clock: realClock, broker, reporter: gate.reporter(), prices: lazyPrices, sessions,
    gttCheckMs: 0,      // 1.0.0 (C7): no GTT clock — read at the open (dayTick) and when an unlinked order arrives
    priceFeedUp: () => !!(prices && prices.connected),
    foreignOrders: process.env.WMS_FYERS_FOREIGN === 'nudge' ? 'nudge' : 'ignore',   // parallel run with wms-live
    bandWaitMs: 0,      // 18-Dec (owner): Fyers' price feed never sends the day's band (9 of 9 orders waited 2 s for nothing) — no band check before sending; Fyers refuses an out-of-band price itself (Rulebook F15)
    pacer: new Pacer({ clock: realClock, onHigh: (a, k) => gate.call('alert', { event: { code: 'RATE_HIGH', account: a, text: `Order calls above 80% of the budget (${k.sec}/s, ${k.min}/min)` } }).catch(() => {}) }),
    log });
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
    ensureFeed(account, token, 'login');
    await engine.recover(list, account);
    n += list.length;
  }
  return n;
}

async function runLive() {
  engine = makeEngine();
  const { handleRead } = require('./lib/reads');
  // the live queue's NOTIFY channel (the claim hands out new-format rows only); account reads on request (wms_fyers_read,
  // migration 233); 1.0.0: calendar edits (wms_market_changed, 237) and saved sessions (wms_session_saved, 238)
  listener = startListening({ Client: pg.Client, pgConfig,
    channels: ['wms_live_commands_new', 'wms_fyers_read', 'wms_market_changed', 'wms_session_saved', 'wms_deploy_request', 'wms_deploy_done'],
    probeChannel: 'wms_probe_fyers_live',
    onNotify: (channel, payload) => {
      if (channel === 'wms_fyers_read') return handleRead(payload, { broker, gate, log }).catch((e) => log('read_failed', { err: e.message }));
      if (channel === 'wms_market_changed') return day.load('calendar_changed').then(() => dayTick()).catch(() => {});
      if (channel === 'wms_session_saved') return onSessionSaved(payload).catch((e) => log('session_notice_failed', { err: e.message }));
      if (channel === 'wms_deploy_request') return deploys && deploys.onRequest(payload).catch((e) => log('deploy_failed', { err: e.message }));   // C26
      if (channel === 'wms_deploy_done') return codeRestart.onDeployDone(payload);                                                         // C14
      return drainQueue('notify', Date.now());
    },
    // C11: the queue is read at every start and every line repair — the only times a notice can be missed (your call 27-Dec)
    onConnect: () => drainQueue('gap-fill-on-connect'), log });
  // morning readiness (DP10): calendar, contract lists, working orders, every account's session, the price connection
  await waitForLine(10000);
  await day.load('start').catch(() => {});
  contracts.warm().then(() => { if (prices && !prices.keeper) ensurePrices(); }).catch(() => {});
  try { const n = await recoverLive(); log('recovered', { orders: n }); }
  catch (e) { log('recover_failed', { err: e.message }); }
  ready = true; drainQueue('start');                       // C11: the queue read of the start
  deploys = new DeployRequests({ query: (q, p) => listener.query(q, p), log });
  deploys.start().catch((e) => log('deploy_start_failed', { err: e.message }));   // C26: requests made while it was down
  if (tradingToday()) await loadSessions('start').catch(() => {});
  await startPrices((s, q) => engine.onQuote(s, q));
  setTimeout(() => selfHeal('start'), 4 * 60000 + 30000);  // C10: once after the start (recovery has had its 4 minutes)
  setInterval(() => { dayTick().catch((e) => log('day_tick_failed', { err: e.message })); }, 20000);
  dayTick().catch(() => {});
  const loop = async () => { try { await engine.tick(); } catch (e) { log('tick_failed', { err: e.message }); } setTimeout(loop, 200); };
  loop();
}

function waitForLine(ms) {
  const t0 = Date.now();
  return new Promise((res) => { const w = () => (listener && listener.state && listener.state.connected) || Date.now() - t0 > ms ? res() : setTimeout(w, 200); w(); });
}

// C8 (migration 238): a session saved. A new Fyers session on a trading day → stop cleanly (never mid-chase) and systemd
// starts the service again: the start opens the price connection and every order connection with the new session and
// rebuilds the working orders (R9.3). On a day with no market nothing needs it — ignored (the next trading day's login
// sends its own notice). Before any price connection existed (a start before the login): just load it.
let restartFor = null;
let deploys = null;
async function onSessionSaved(payload) {
  let p = {}; try { p = JSON.parse(payload || '{}'); } catch (_) {}
  if (p.broker !== 'fyers') return;
  if (!tradingToday()) return log('session_saved_ignored', { why: 'no market today' });
  log('session_saved', { account: String(p.iba || '').slice(0, 8) });
  if (!prices) { await startPrices((s, q) => engine.onQuote(s, q)); await loadSessions('login'); setTimeout(() => selfHeal('login'), 60000); return dayTick(); }
  restartFor = 'session-saved';                             // dayTick does it as soon as no chase is running
  return dayTick();
}

// C3 / C4 / C7 / C10: one local clock (no call to Fyers or the database unless something is due): open the connections in
// the window, close them after it; at the window's start read the GTT list once and run the self-heal check.
let lastDay = istDay(); let wasInWindow = null;
async function dayTick() {
  if (istDay() !== lastDay) { lastDay = istDay(); priceRetry.newDay(); for (const r of feedRetry.values()) r.newDay(); }
  await day.tick().catch(() => {});
  codeRestart.check();                                     // C14: a deploy's restart waiting for the chase / the close
  if (restartFor) {
    if (chasingNow()) return log('session_rotated_waiting', {});
    const why = restartFor; restartFor = null; log('session_rotated', {}); return stop(why);
  }
  const inWin = inWindowNow();
  if (inWin) {
    for (const [a, f] of feeds) ensureFeed(a, f.token, 'window');
    ensurePrices();
    if (prices && prices.started && priceRetry.stopped && priceRetry.mayTry('timer')) prices.retryNow();   // DP2.4: one try every 30 min
    if (wasInWindow === false || wasInWindow === null) {
      log('window_open', { window: day.windowText() });
      engine.gttReadAll(wasInWindow === null ? 'start' : 'open');                                  // C7: once at the open
      if (wasInWindow === false) selfHeal('open');                                                // C10
    }
  } else {
    for (const f of feeds.values()) if (!f.paused || f.state !== 'closed') f.close();
    if (prices && prices.started) prices.closeForDay();
  }
  wasInWindow = inWin;
}

// ───────────────────────── health, heartbeat, stop ─────────────────────────
function health() {
  return {
    service: 'wms-fyers', mode: MODE, version: VERSION, up_s: Math.round((Date.now() - START) / 1000),
    listening: listener ? listener.state : null,
    price_feed: prices ? { connected: prices.connected, ticks: prices.ticks, symbols: [...prices.symbols] } : null,
    order_feeds: Object.fromEntries([...feeds].map(([a, f]) => [a.slice(0, 8), { state: f.state, events: f.events }])),
    engine: engine ? engine.health() : null,
  };
}
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(health(), null, 1));
}).listen(PORT, '127.0.0.1');
// C28 (Pings and Checks Review v4): one health line every 10 min — the history the database heartbeat (latest only) lacks
setInterval(() => log('health', beatState()), 600000);

// Database heartbeat (Rulebook R9.1.1, owner 07-Dec): every minute, row 3 of wms_live_heartbeat — the same shape as
// wms-live's row 1 — written on the listen line (public.wms_fyers_beat, migration 196). The 15-minute checker
// (wms-live-heartbeat) alerts email + iPhone when the row goes stale, the feeds are down or the line is deaf.
function beatState() {
  const h = health();
  const st = listener ? listener.state : null;
  const okAt = st && st.probe && st.probe.okAt;
  const listen = { ok: !!(st && st.connected && okAt && Date.now() - okAt < 180000), ok_at: okAt ? new Date(okAt).toISOString() : null,
    checks: st && st.probe ? st.probe.checks : 0, reconnects: st ? st.reconnects : 0, last_fail: st ? st.lastFail : null };
  // a reconnect of a few seconds is not an outage (fix 09-Dec: Fyers drops a quiet price socket and it is back in ~5 s);
  // 'down' only after 30 s down without a break
  const priceUp = !!(prices && (prices.connected || (prices.downSince && Date.now() - prices.downSince < 30000)));
  const feeds = Object.values(h.order_feeds);
  // 1.0.0 (C3, C4): inside the trading window the price connection and every account's order connection should be open;
  // outside it nothing is open and that is normal ("idle"). In the window with no account yet = idle too (07-Dec rule).
  const inWin = inWindowNow();
  const idle = !inWin || (feeds.length === 0 && !prices);
  const up = !inWin || (priceUp && feeds.every((f) => f.state === 'open'));
  const stopped = priceRetry.stopped || [...feedRetry.values()].some((r) => r.stopped);
  const status = stopped ? 'retry_stopped' : up ? (idle ? 'idle' : 'subscribed') : (h.up_s < 120 ? 'starting' : 'down');
  return { service: 'wms-fyers', mode: MODE, version: VERSION, ws_subscribed: up && !stopped, ws_status: status, uptime_seconds: h.up_s, listen,
    order_feeds_idle: idle,
    price_feed: h.price_feed && { connected: priceUp, ticks: h.price_feed.ticks, symbols: h.price_feed.symbols.length, keeper: prices ? prices.keeper : null },
    order_feeds: h.order_feeds, engine: h.engine && { working: h.engine.working, chasing: h.engine.chasing },
    window: day.windowText(), counts: counts.snapshot(),                       // C27: today's calls and failures to Fyers
    retries: { price_feed: priceRetry.snapshot(), order_feeds: Object.fromEntries([...feedRetry].map(([a, r]) => [a.slice(0, 8), r.snapshot()])) } };
}
let beatFailLogged = false;
function dbBeat() {
  if (!listener || typeof listener.query !== 'function') return;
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
  const e = engine;
  return !!e && [...e.orders.values()].some((o) => ['stage1', 'stage2', 'gap'].includes(o.phase) && !['FILLED', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(o.status));
}
// 1.0.1 (C14, Pings and Checks Review v4): once deploys come on request (C26), new code is picked up when the deploy says
// so (notice wms_deploy_done) — never mid-chase, and outside market hours unless the request says now. Until the Droplet
// part is installed, the old once-a-minute look at its own files stays (local only).
const { DeployRequests, CodeRestart } = require('./lib/deploy');
const DEPLOY_ON_REQUEST = fs.existsSync(process.env.WMS_DEPLOY_DIR || '/run/wms-deploy');
const codeRestart = new CodeRestart({ codeChanged: () => { const n = codePrint(); return !!n && n !== BOOT_PRINT; },
  chasing: () => chasingNow(), inWindow: () => inWindowNow(), stop, log });
if (!DEPLOY_ON_REQUEST) setInterval(() => {
  const now = codePrint();
  if (!now || now === BOOT_PRINT) return;
  if (chasingNow()) return log('code_changed_waiting', {});
  stop('code-changed');
}, 60000);

// Health check and self-heal (14-Dec, your rule; R9.3): if the live queue has working orders with a session and this
// process follows none of them, stop cleanly so systemd restarts it — the start rebuilds the orders. Never mid-chase; not
// in the first 4 minutes after a start. Each self-heal raises one alert.
// 1.0.0 (C10, your call 27-Dec): no longer every 5 minutes — at the start (4.5 min in), after a login and at the open.
const STARTED_AT = Date.now();
async function selfHeal(why) {
  if (!engine) return;
  if (Date.now() - STARTED_AT < 4 * 60000) return;
  if (engine.orders.size > 0) return;
  // read on the listen line (no function call); the gate only if the line is down
  let n = await workingCount(listener, 'fyers', true);
  if (n == null) {
    let w;
    try { w = await gate.working('fyers'); } catch (e) { return log('health_check_failed', { err: e.message }); }
    n = (w.rows || []).filter((r) => (w.sessions || {})[r.iba_id]).length;
  }
  log('health_check', { why, working_in_queue: n, followed: engine.orders.size });
  if (!n) return;
  if (chasingNow()) return log('health_waiting', {});
  log('health_orders_not_followed', { working_in_queue: n, followed: 0 });
  try { await gate.call('alert', { event: { code: 'ORDERS_NOT_FOLLOWED', text: `wms-fyers was following 0 of ${n} working orders — restarting itself to rebuild them (R9.3)` } }); } catch (_) {}
  stop('health-orders-not-followed');
}

process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));

log('starting', { version: VERSION, port: PORT, gate: GATE_NAME });

runLive().catch((e) => { log('fatal', { err: e.message }); process.exit(1); });
