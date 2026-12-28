// wms-scalp-ws.js — SCALP DRIVER for the rebuilt engine `wms-scalp` (Scalp Redo Plan v5 §3.8, tracker 5.1)
// ============================================================================
// The independent Droplet service (owner rule 2026-09-01): its own Fyers Data WebSocket for the contracts the
// enabled scalp books trade. It only WATCHES PRICES AND POKES THE ENGINE — every decision is in wms-scalp.
//
// What changed for the rebuild (07-Dec-2026):
//   1. Per BOOK, not per strategy (§3.8 1.1): each book's own arm, contract, band and paper target, read from
//      scalp_ws_books() (migration 194). A tick that crosses several books is ONE poke listing them all (3.1).
//   2. Market hours from the calendar (1.3): each book's session from market_session; ticks poke only from
//      ~30 s after the open to the close (3.12 — entries in the first 30 s belong to the session-open poke).
//   3. Session open (2.4): a `bell` poke at the open (unprotected check), an `entries` poke ~30 s later with the
//      price then — only if the driver was already running at the bell (a restart is not a new open).
//   4. Roll (2.5): Event A `advance` at 08:30 on trading days (the engine decides if it is roll day; retried
//      every 2 min while a previous close is missing — A16), the scheduled `roll` once at each roll_time
//      (retried only while the engine says it waits for an open market / the 30 s).
//   5. Kill switch turned off (2.7, Q29 d): one `kill_off` poke.
//   6. One poke at a time per book (3.2): crossings are held while its poke is in flight; on the answer the
//      driver re-reads and re-checks the LATEST price. A poke with no answer in 20 s is released, 🔴, retried
//      once; a failed poke is retried once (3.3). The engine's version check stops any double write (3.4).
//   7. Its own heartbeat (5.2, Q17): scalp_ws_beat() every minute; wms-scalp `driver_check` raises A19.
//   8. Broker back (Scalp Open Items 3.5, 16-Dec-2026, mig 209): every minute reads the order service's health
//      (scalp_ws_broker()); per order service — each book's own account's service (migration 235): one `broker_back`
//      poke for that service's books when it goes from down to up, and one after this driver's own start for books
//      with a rung marked "broker down". Never on a timer (decideBrokerBack → decideBrokerBackPerService).
//   9. 27-Dec-2026 (Pings and Checks Review v4, C12 / C13 — owner's go): no clocks for things a notice can tell it.
//      The books are re-read on each change notice, after each poke, at a new day (local clock) and on a calendar edit
//      or a saved session (migrations 237, 238) — the 30-min safety re-read is gone (C12). The order services' health is
//      read when a service's heartbeat changes status (notice wms_service_state, migration 238), at the start and on
//      each line repair — no longer every minute (C13).
// ============================================================================

import 'dotenv/config';
import http from 'node:http';
import pg from 'pg';
import fyers from 'fyers-api-v3';
const { fyersDataSocket } = fyers;
import { decidePoke, bookPokeState, tickWindowOpen, decideSessionPokes, hmsToSec, decideOldPaperPoke, decideBrokerBack } from './scalp-poke.js';

const FYERS_APP_ID      = process.env.FYERS_APP_ID;
const SUPABASE_URL      = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const CRON_SECRET_KEY   = process.env.CRON_SECRET_KEY;
const ENGINE            = process.env.SCALP_ENGINE || 'wms-scalp';
const HEALTH_PORT       = Number(process.env.SCALP_WS_HEALTH_PORT) || 3003;
const FIRST_ENTRY_COOLDOWN_MS = Number(process.env.SCALP_WS_FIRST_ENTRY_COOLDOWN_MS) || 3000;
const LOG_PATH          = process.env.FYERS_WS_LOG_PATH || '/tmp';
const ADVANCE_AT_S      = (Number(process.env.SCALP_WS_PREOPEN_MIN) || 510) * 60;              // 08:30 IST
const ADVANCE_RETRY_MS  = Number(process.env.SCALP_WS_ADVANCE_RETRY_MS) || 120000;
const ADVANCE_UNTIL_S   = 9 * 3600 + 15 * 60;                                                  // give up retrying at 09:15
const ROLL_RETRY_MS     = Number(process.env.SCALP_WS_ROLL_THROTTLE_MS) || 60000;
const POKE_TIMEOUT_MS   = 20000;

if (!FYERS_APP_ID)     { console.error('[scalp-ws] FYERS_APP_ID missing'); process.exit(1); }
if (!CRON_SECRET_KEY)  { console.error('[scalp-ws] CRON_SECRET_KEY missing — cannot auth engine calls'); process.exit(1); }

const pool = new pg.Pool({
  host: process.env.PG_HOST, port: Number(process.env.PG_PORT) || 5432,
  database: process.env.PG_DATABASE || 'postgres', user: process.env.PG_USER,
  password: process.env.PG_PASSWORD, max: 2, ssl: { rejectUnauthorized: false },
  application_name: 'wms-scalp-ws',
  // 20-Dec-2026 (owner: log ingest): keep the connection open. The default closed it after 10 s idle, so the 60-s beat
  // and broker check opened a new database connection about twice a minute, day and night (~2,900 a day, each logged).
  idleTimeoutMillis: 0, keepAlive: true,
});

const ist = (ms = Date.now()) => { const d = new Date(ms + 5.5 * 3600 * 1000); return { day: d.toISOString().slice(0, 10), sec: d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds() }; };
const STARTED = ist();

let liveToken = null;
let lastTickMs = 0;
let killSwitch = null;
const books = new Map();        // book_id -> poke state (bookPokeState + memory: inFlight, bellDay, entriesDay, ...)
const lastPrice = new Map();    // symbol -> latest price
const state = { service: 'wms-scalp-ws', engine: ENGINE, connected: false, ticks: 0, pokes: 0, pokeErrors: 0, lastPokeAt: null,
  symbols: [], books: 0, startedAt: new Date().toISOString(), lastError: null };
let socket = null;
let refreshTimer = null;
const daily = { advanceDay: null, advanceTryMs: 0, advanceDone: false, rollDone: {}, rollTryMs: {} };

async function universe() {
  const { rows } = await pool.query('select public.scalp_ws_books() as u');
  const u = rows[0]?.u || {};
  return { token: u.token || null, killSwitch: !!u.kill_switch, books: Array.isArray(u.books) ? u.books : [] };
}

const symbolsOf = () => [...new Set([...books.values()].flatMap((b) => [b.symbol, b.oldSymbol]).filter(Boolean))];   // + a paper book's old contract on roll day (mig 203)

// Reconcile books + the live subscription WITHOUT a restart; a book that stays keeps its poke memory.
function applyBooks(list) {
  const before = new Set(symbolsOf());
  const seen = new Set();
  for (const b of list) {
    if (!b.book_id || !b.symbol) continue;
    seen.add(b.book_id);
    books.set(b.book_id, bookPokeState(b, books.get(b.book_id) || {}));
  }
  for (const id of [...books.keys()]) if (!seen.has(id)) books.delete(id);
  const after = new Set(symbolsOf());
  const added = [...after].filter((s) => !before.has(s)), removed = [...before].filter((s) => !after.has(s));
  state.symbols = [...after]; state.books = books.size;
  if (socket && state.connected) {
    if (added.length)   { try { socket.subscribe(added);     console.log('[scalp-ws] +subscribe', added.join(',')); }   catch (e) { console.error('[scalp-ws] subscribe(add) failed:', String(e && e.message || e)); } }
    if (removed.length) { try { socket.unsubscribe(removed); console.log('[scalp-ws] -unsubscribe', removed.join(',')); } catch (e) { console.warn('[scalp-ws] unsubscribe failed (harmless until restart):', String(e && e.message || e)); } }
  }
  return { added, removed };
}

// ── engine calls ───────────────────────────────────────────────────────────────────────────
const alerted = new Map();
async function ownerAlert(key, title, body) {                         // 🔴 to the owner's phone, at most every 30 min per key
  if (Date.now() - (alerted.get(key) || 0) < 1800000) return;
  alerted.set(key, Date.now());
  try {
    await fetch(`${SUPABASE_URL}/functions/v1/wms-push`, { method: 'POST',
      headers: { Authorization: `Bearer ${SUPABASE_ANON_KEY}`, 'x-cron-key': CRON_SECRET_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, body, level: 'time-sensitive', sound: true }) });
  } catch (e) { console.error('[scalp-ws] alert failed:', String(e && e.message || e)); }
}

async function callEngine(body, label) {
  const once = async () => {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/${ENGINE}`, { method: 'POST',
      headers: { Authorization: `Bearer ${SUPABASE_ANON_KEY}`, 'x-cron-key': CRON_SECRET_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(POKE_TIMEOUT_MS) });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 200)}`);
    try { return JSON.parse(text); } catch { return {}; }
  };
  try { return await once(); }
  catch (e1) {
    state.pokeErrors++;
    console.error(`[scalp-ws] ${label} failed (${String(e1 && e1.message || e1)}) — retrying once`);
    try { return await once(); }
    catch (e2) {
      state.pokeErrors++; state.lastError = `${label}: ${String(e2 && e2.message || e2)}`;
      console.error(`[scalp-ws] ${label} failed again:`, state.lastError);
      await ownerAlert(`poke:${body.action}`, `Scalp driver · ${body.action} poke failed twice`, state.lastError.slice(0, 300));
      return null;
    }
  }
}
const notesOf = (r) => (r && Array.isArray(r.notes) ? r.notes.join(' | ') : '');

// Poke `tick` for the books crossed on one tick (3.1); each book held until the engine answers (3.2).
async function pokeBooks(list, label = 'tick') {
  if (!list.length) return;
  for (const x of list) { const st = books.get(x.book_id); if (st) st.inFlight = true; }
  state.pokes++; state.lastPokeAt = new Date().toISOString();
  const r = await callEngine({ action: 'tick', books: list }, label);
  if (r && r.notes) console.log(`[scalp-ws] ${label} → ${notesOf(r).slice(0, 300)}`);
  for (const x of list) { const st = books.get(x.book_id); if (st) st.inFlight = false; }
  await refreshUniverse();                                            // re-read the arms the engine just wrote …
  evaluate(list.map((x) => x.book_id));                               // … and re-check the LATEST price (3.2)
}

function evaluate(bookIds) {
  const now = Date.now(), { sec } = ist(now);
  const crossed = [];
  for (const id of bookIds) {
    const st = books.get(id); if (!st || st.inFlight) continue;
    const price = lastPrice.get(st.symbol); if (!(price > 0) && !(st.oldSymbol && lastPrice.get(st.oldSymbol) > 0)) continue;
    const open = tickWindowOpen(st.session, sec);
    const d = price > 0 ? decidePoke(st, price, now, FIRST_ENTRY_COOLDOWN_MS, open) : { poke: false };
    if (d.set) Object.assign(st, d.set);
    // roll day, paper: a target on the OLD contract reached at the old contract's price (§3.8 1.2, mig 203)
    const oldPrice = st.oldSymbol ? lastPrice.get(st.oldSymbol) : undefined;
    const o = decideOldPaperPoke(st, oldPrice, open);
    if (o.set) Object.assign(st, o.set);
    if (d.poke || o.poke) {
      const x = d.poke && d.why === 'parked-near' ? { book_id: id, price, reason: 'near_parked' } : { book_id: id, price };
      if (o.poke) x.old_price = oldPrice;
      crossed.push(x);
    }
  }
  if (crossed.length) pokeBooks(crossed);
}

function onTick(msg) {
  if (!msg || msg.type !== 'sf' || !msg.symbol) return;
  const price = Number(msg.ltp);
  if (!Number.isFinite(price) || price <= 0) return;
  lastPrice.set(msg.symbol, price);
  state.ticks++; lastTickMs = Date.now();
  evaluate([...books.values()].filter((b) => b.symbol === msg.symbol || b.oldSymbol === msg.symbol).map((b) => b.bookId));
}

// ── the clock: session open, Event A, the roll (every 15 s) ─────────────────────────────────
let booksDay = ist().day;
async function scheduler() {
  const { day, sec } = ist();
  if (day !== booksDay) { booksDay = day; scheduleRefresh(); }           // C12: today's sessions for every book, once a day
  // 2.4 session open — bell (book ids) then ~30 s later entries (books + the price then)
  const bell = [], entries = [];
  for (const st of books.values()) {
    const d = decideSessionPokes(st, day, sec, STARTED.sec, STARTED.day);
    if (d.bell) { bell.push(st.bookId); st.bellDay = d.set.bellDay; }
    if (d.entries) {
      const px = lastPrice.get(st.symbol);
      if (px > 0) { entries.push({ book_id: st.bookId, price: px }); st.entriesDay = d.set.entriesDay; }   // no price yet → next pass
    }
  }
  if (bell.length) { const r = await callEngine({ action: 'session_open', phase: 'bell', book_ids: bell }, 'session-open bell'); console.log('[scalp-ws] bell →', notesOf(r).slice(0, 300)); }
  if (entries.length) {
    entries.forEach((x) => { const st = books.get(x.book_id); if (st) st.inFlight = true; });
    const r = await callEngine({ action: 'session_open', phase: 'entries', books: entries }, 'session-open entries');
    entries.forEach((x) => { const st = books.get(x.book_id); if (st) st.inFlight = false; });
    console.log('[scalp-ws] entries →', notesOf(r).slice(0, 300));
    await refreshUniverse();
  }
  const anyOpenToday = [...books.values()].some((b) => b.session && b.session.is_open);
  // 2.5 Event A — once a trading morning from 08:30; retried while a previous close is missing (A16)
  if (daily.advanceDay !== day) { daily.advanceDay = day; daily.advanceDone = false; daily.advanceTryMs = 0; }
  if (anyOpenToday && !daily.advanceDone && sec >= ADVANCE_AT_S && sec <= ADVANCE_UNTIL_S && Date.now() - daily.advanceTryMs >= ADVANCE_RETRY_MS) {
    daily.advanceTryMs = Date.now();
    const r = await callEngine({ action: 'advance' }, 'Event A advance');
    const n = notesOf(r);
    console.log('[scalp-ws] Event A →', n.slice(0, 300));
    if (r && !/A16|no previous close/.test(n)) daily.advanceDone = true;
  }
  // 2.5 the scheduled roll — once at each roll_time; retried only while the engine waits for the open
  const byTime = new Map();
  for (const st of books.values()) if (st.rollMin != null && st.session && st.session.is_open) byTime.set(st.rollMin, [...(byTime.get(st.rollMin) || []), st.bookId]);
  for (const [min, ids] of byTime) {
    const key = `${day}@${min}`;
    if (daily.rollDone[key] || sec < min * 60 || Date.now() - (daily.rollTryMs[key] || 0) < ROLL_RETRY_MS) continue;
    daily.rollTryMs[key] = Date.now();
    const r = await callEngine({ action: 'roll', book_ids: ids }, 'roll');
    const n = notesOf(r);
    console.log('[scalp-ws] roll →', n.slice(0, 300));
    if (r && !/waits for an open market|within 30 s/.test(n)) daily.rollDone[key] = true;
  }
}

// 8. Broker back — the order service's health (mig 209), read when a service's heartbeat changes status (C13, notice
// wms_service_state), at the start and on each line repair. A missing function is logged once and skipped.
const brokerMem = { wasDown: false, startupPending: true };
let brokerFailLogged = false;
/** C13: a service beat again after 3+ min of silence → it was down, even if its status reads the same as before. */
function onServiceState(payload) {
  let p = {}; try { p = JSON.parse(payload || '{}'); } catch (_) {}
  if (p.was_silent && p.service) {
    brokerMem.services = brokerMem.services || {};
    brokerMem.services[p.service] = { ...(brokerMem.services[p.service] || { started: true }), wasDown: true };
  }
  brokerCheck().catch(() => {});
}
async function brokerCheck() {
  let cur;
  try { const { rows } = await pool.query('select public.scalp_ws_broker() as b'); cur = rows[0]?.b; brokerFailLogged = false; }
  catch (e) { if (!brokerFailLogged) { brokerFailLogged = true; console.error('[scalp-ws] broker check failed:', String(e && e.message || e)); } return; }
  const d = decideBrokerBack(brokerMem, cur);
  Object.assign(brokerMem, d.set);
  if (!d.poke) return;
  console.log(`[scalp-ws] ${d.why} → broker_back for ${d.book_ids.length} book(s)`);
  const r = await callEngine({ action: 'broker_back', book_ids: d.book_ids }, 'broker back');
  console.log('[scalp-ws] broker_back →', notesOf(r).slice(0, 300));
}

async function beat() {
  try { await pool.query('select public.scalp_ws_beat($1::jsonb)', [JSON.stringify({ ...state, at: new Date().toISOString() })]); }
  catch (e) { console.error('[scalp-ws] heartbeat failed:', String(e && e.message || e)); }
}

async function start() {
  let u;
  try { u = await universe(); }
  catch (e) { state.lastError = 'universe: ' + String(e && e.message || e); console.error('[scalp-ws]', state.lastError); return void setTimeout(start, 30000); }
  if (!u.token) { console.log('[scalp-ws] no token yet — retry 60s'); return void setTimeout(start, 60000); }
  liveToken = u.token; killSwitch = u.killSwitch; state.lastError = null;
  applyBooks(u.books);
  if (!books.size) { console.log('[scalp-ws] no enabled scalp books — idle, recheck in 60s'); return void setTimeout(start, 60000); }
  console.log(`[scalp-ws] connecting Fyers Data WS — ${books.size} book(s) on ${state.symbols.length} contract(s): ${state.symbols.join(', ')} → engine ${ENGINE}`);
  try { socket = fyersDataSocket.getInstance(`${FYERS_APP_ID}:${liveToken}`, LOG_PATH); }
  catch (e) { state.lastError = 'getInstance: ' + String(e && e.message || e); console.error('[scalp-ws]', state.lastError); return void setTimeout(start, 30000); }
  socket.on('connect', () => {
    state.connected = true; state.lastError = null;
    console.log('[scalp-ws] CONNECTED — subscribing');
    try { if (socket.SymbolUpdateMode) socket.mode(socket.SymbolUpdateMode); } catch (e) {}
    try { socket.subscribe(state.symbols); } catch (e) { console.error('[scalp-ws] subscribe failed:', String(e && e.message || e)); }
    try { socket.autoreconnect(6); } catch (e) {}
  });
  socket.on('message', onTick);
  socket.on('error', (e) => { state.connected = false; state.lastError = typeof e === 'string' ? e : JSON.stringify(e); console.error('[scalp-ws] ws error:', state.lastError); });
  socket.on('close', () => { state.connected = false; console.log('[scalp-ws] ws closed'); });
  try { socket.connect(); } catch (e) { state.lastError = 'connect: ' + String(e && e.message || e); setTimeout(start, 30000); }
}

// Re-read the books (LISTEN → instant; also after every poke and every 30 min). Token rotation restarts.
async function refreshUniverse() {
  let u;
  try { u = await universe(); } catch (e) { return; }
  if (u.token && liveToken && u.token !== liveToken) { console.log('[scalp-ws] token rotated — restarting'); process.exit(1); }
  if (!socket && u.books.length) { applyBooks(u.books); return; }
  const was = killSwitch; killSwitch = u.killSwitch;
  if (was === true && killSwitch === false) {                         // 2.7 kill switch turned off → one poke
    const r = await callEngine({ action: 'kill_off' }, 'kill switch off'); console.log('[scalp-ws] kill_off →', notesOf(r).slice(0, 300));
  }
  const { added, removed } = applyBooks(u.books);
  if (added.length || removed.length) console.log(`[scalp-ws] books refresh: +${added.length} -${removed.length} contracts -> ${books.size} book(s)`);
}
let _refreshInFlight = false;
function scheduleRefresh() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    if (_refreshInFlight) { scheduleRefresh(); return; }
    _refreshInFlight = true;
    try { await refreshUniverse(); } finally { _refreshInFlight = false; }
  }, 600);
}
// ── LISTEN-PROBE BEGIN ─ identical copy in wms-live/index.js, wms-scalp-ws.js (test: listen-probe.test.mjs) ──
// WHY (26-Nov-2026): on 25-Nov ~22:52 IST the Supabase database crashed and restarted.
// The connection pooler kept OUR side of the line open, so no error ever arrived: the
// LISTEN was gone and this program heard nothing until a manual restart next morning.
// Every `everyMs` we NOTIFY our own private channel on this same connection and expect
// to hear it back within `waitMs`. No echo (or the NOTIFY itself fails) = dead line ->
// onDead(reason) once -> the caller drops the connection and reconnects.
// Cost: one tiny statement a minute on the already-open connection. No new connection,
// no Edge Function call, and Postgres does not log it (log_statement = ddl).
function armListenProbe(client, channel, onDead, opts = {}) {
  const everyMs = opts.everyMs ?? 60_000;
  const waitMs  = opts.waitMs  ?? 15_000;
  const st = { okAt: null, checks: 0, dead: false, reason: null };
  let pending = null;
  let stopped = false;
  const onNote = (msg) => {
    if (!pending || msg.channel !== channel || msg.payload !== pending.nonce) return;
    clearTimeout(pending.timer); pending = null; st.okAt = Date.now();
  };
  function stop() {
    stopped = true; clearInterval(iv);
    if (pending) { clearTimeout(pending.timer); pending = null; }
    if (typeof client.removeListener === 'function') client.removeListener('notification', onNote);
  }
  const fail = (reason) => {
    if (stopped) return;
    st.dead = true; st.reason = reason; stop();
    try { onDead(reason); } catch (_) { /* never throw out of a timer */ }
  };
  const tick = () => {
    if (stopped || pending) return;
    st.checks++;
    const nonce = `p${process.pid}x${Date.now().toString(36)}`;
    pending = { nonce, timer: setTimeout(() => fail(`no echo within ${waitMs / 1000}s`), waitMs) };
    Promise.resolve().then(() => client.query(`NOTIFY ${channel}, '${nonce}'`))
      .catch((e) => fail(`probe failed: ${String((e && e.message) || e).slice(0, 120)}`));
  };
  client.on('notification', onNote);
  const iv = setInterval(tick, everyMs);
  return { stop, state: st, tick };
}
// ── LISTEN-PROBE END ──

const PROBE_CHANNEL = 'wms_probe_scalp';   // private to this program (26-Nov-2026)
let listenConnects = 0;

// Event-driven: LISTEN on a dedicated pg client (wms_ws_refresh — book arm / contract / settings, rung status,
// strategy on/off, kill switch: migrations 108, 194). Reconnects on drop or when the LISTEN-PROBE finds it dead.
function startListener() {
  const client = new pg.Client({
    host: process.env.PG_HOST, port: Number(process.env.PG_PORT) || 5432,
    database: process.env.PG_DATABASE || 'postgres', user: process.env.PG_USER,
    password: process.env.PG_PASSWORD, ssl: { rejectUnauthorized: false },
    application_name: 'wms-scalp-ws-listen',
  });
  let probe = null;
  let restarted = false;
  const restart = (why) => {
    if (restarted) return;
    restarted = true;
    console.error('[scalp-ws] LISTEN line down:', why, '— reconnecting in 5s');
    if (probe) probe.stop();
    try { client.end().catch(() => {}); } catch (_) {}
    setTimeout(() => { try { client.connection && client.connection.stream && client.connection.stream.destroy(); } catch (_) {} }, 3000);
    setTimeout(startListener, 5000);
  };
  client.on('notification', (msg) => {
    if (msg.channel === 'wms_ws_refresh' || msg.channel === 'wms_market_changed' || msg.channel === 'wms_session_saved') scheduleRefresh();
    else if (msg.channel === 'wms_service_state') onServiceState(msg.payload);
  });
  client.on('error', (e) => restart('error: ' + String(e && e.message || e)));
  client.on('end', () => restart('connection ended'));
  client.connect()
    .then(() => client.query('LISTEN wms_ws_refresh'))
    .then(() => client.query('LISTEN wms_market_changed'))
    .then(() => client.query('LISTEN wms_session_saved'))
    .then(() => client.query('LISTEN wms_service_state'))
    .then(() => client.query(`LISTEN ${PROBE_CHANNEL}`))
    .then(() => {
      console.log('[scalp-ws] LISTEN wms_ws_refresh, wms_market_changed, wms_session_saved, wms_service_state — event-driven');
      probe = armListenProbe(client, PROBE_CHANNEL, (why) => restart('listen probe: ' + why));
      probe.tick();
      scheduleRefresh();
      if (listenConnects++ > 0) brokerCheck().catch(() => {});          // C13: a repaired line may have missed a notice
    })
    .catch((e) => restart('connect failed: ' + String(e && e.message || e)));
}

// Any watched book's market open now (calendar) — for the stale-feed watchdog.
function anySessionOpenNow() {
  const { sec } = ist();
  return [...books.values()].some((b) => b.session && b.session.is_open && sec >= hmsToSec(b.session.open_time) && sec <= hmsToSec(b.session.close_time));
}

function main() {
  setInterval(() => { scheduler().catch((e) => console.error('[scalp-ws] scheduler:', String(e && e.message || e))); }, 15000);
  setInterval(beat, 60000); beat();
  // C28 (Pings and Checks Review v4): one health line every 10 min in the service log (history; the database keeps the latest only)
  setInterval(() => console.log('[scalp-ws] health', JSON.stringify({ ...state, at: new Date().toISOString(), lastTickAgoS: lastTickMs ? Math.round((Date.now() - lastTickMs) / 1000) : null })), 600000);
  setTimeout(() => { brokerCheck().catch(() => {}); }, 30000);          // C13: once after the start; then on notices
  setInterval(() => {
    if (state.connected && anySessionOpenNow() && lastTickMs && (Date.now() - lastTickMs) > 120000) {
      console.log('[scalp-ws] no ticks >120s during market hours — restarting'); process.exit(1);
    }
  }, 30000);
  http.createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, ...state })); })
    .listen(HEALTH_PORT, '127.0.0.1', () => console.log(`[scalp-ws] health on 127.0.0.1:${HEALTH_PORT}`));
  process.on('SIGTERM', () => { console.log('[scalp-ws] SIGTERM — bye'); process.exit(0); });
  start();
  startListener();
}
if (!process.env.SCALP_WS_IMPORT_ONLY) main();
