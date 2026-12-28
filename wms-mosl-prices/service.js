// wms-mosl-prices — the live-price service for the app's screens. Droplet, own systemd unit.
// =============================================================================
// WHY: Live Prices Stream Plan v3 (owner, 16–17 Dec 2026). Fyers' Standard plan caps its stream at 100 symbols
//   and its price requests at 50 a minute; the app prices ~140. MOSL's broadcast feed is free, 200 symbols per
//   connection, no request limits. Tested 16–17 Dec with 185 symbols: all priced, zero disconnects.
//
// WHAT IT DOES:
//   1. Runs only while a market is open, by the market timings held in the database (market_session — holidays
//      and special sessions included): from 5 min before the first session opens to 5 min after the last closes.
//      If the timings can't be read, it falls back to weekdays 08:55–23:35.
//   2. Gets the Veins MOSL account details + TODAY's saved session (08:01 morning login) from its own Edge
//      Function `wms-mosl-prices` (HMAC) — no second login unless there is no session today.
//   3. Gets the app's price list with MOSL codes, opens MOSL's feed (≤ 190 symbols per connection), registers every
//      symbol, answers heartbeats, reconnects by itself (and after 2 min of silence), keeps the latest price,
//      previous close and day open / high / low of each symbol in memory. NIFTY 50, NIFTY BANK and SENSEX arrive
//      on their own and are matched by code (lib/book.js).
//   4. Every 2 s sends the symbols that changed to the Cloudflare latest-prices store (PRICE_STORE_URL +
//      PRICE_STORE_KEY in the Droplet .env; until both are set, nothing is sent). Outbound only.
//   4a. New symbols at once (step 2.3): listens for the database's signal (migration 214 — a new trade, watchlist
//      add or book contract) and registers the new symbol on an open connection; re-reads the list only at start
//      and when its listening line reconnects (lib/listen.js). No timed re-check.
//   5. Every 60 s a heartbeat (row 5 of wms_live_heartbeat) written straight to the database on one kept-open
//      connection (0.4.0, 20-Dec — log ingest); its Edge Function only if the database can't be reached. The heartbeat
//      checker alerts the owner if the service goes silent or its feed is down while a market is open.
//   6. 0.5.0 (27-Dec-2026, owner — Pings and Checks Review v4, C21 / DP2 / C27): a start that fails is tried again after
//      5 min, then 10 min; after 3 failed starts it stops trying and reports "retry_stopped" (the heartbeat checker sends
//      ONE iPhone alert, and one "recovered" alert when it streams again); it then tries once every 30 min inside the
//      window. Today's MOSL calls and failures ride in the heartbeat (counts).
//   Nothing about prices is saved anywhere (owner, 17-Dec). Health: http://127.0.0.1:3020 (Droplet only).
//
// ISOLATION: own folder, unit, memory cap, Edge Function. Never imports, reads or signals wms-live, wms-mosl
//   (MOSL orders), wms-fyers, wms-scalp-ws. Calls MOSL only on /rest/login/ (only when no session today) — no
//   order path exists in this file. Restarts itself when its own files change (the auto-deploy pulls dev).
// =============================================================================

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { watchFile } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import WebSocket from 'ws';
import { FEED_URL, loginPacket, registerPacket, heartbeatReply, parse, feedKey } from './lib/feed.js';
import { Book } from './lib/book.js';
import { startListening } from './lib/listen.js';
import { makeBeatWriter } from './lib/beat.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const VERSION = 'wms-mosl-prices/0.5.1';
const env = (k, d = '') => (process.env[k] ?? d).toString().trim();
const CFG = {
  supabaseUrl: env('SUPABASE_URL'), anonKey: env('SUPABASE_ANON_KEY'), hmacSecret: env('WMS_LIVE_HMAC_SECRET'),
  moslBase: env('MOSL_BASE_URL', 'https://openapi.motilaloswal.com'), ipUrl: env('MOSL_IP_URL', 'https://api4.ipify.org'),   // overrides: offline tests only
  feedUrl: env('MOSL_FEED_URL', FEED_URL),
  perConn: Math.max(10, Math.min(195, Number(env('MOSL_PRICES_PER_CONN', '190')) || 190)),
  port: Number(env('MOSL_PRICES_PORT', '3020')) || 3020,
  storeUrl: env('PRICE_STORE_URL'), storeKey: env('PRICE_STORE_KEY'),
  pushMs: 2000, beatMs: 60_000, silentMs: 120_000,
  fallbackFrom: '08:55', fallbackTo: '23:35',
  pg: { host: env('PG_HOST'), port: Number(env('PG_PORT', '5432')) || 5432, database: env('PG_DATABASE', 'postgres'),
        user: env('PG_USER'), password: env('PG_PASSWORD') },   // the listen-only login the order services use
};
const USER_AGENT = 'MOSL/V.1.1.0';
const ALLOWED = ['/rest/login/'];
const log = (...a) => console.log('[wms-mosl-prices]', ...a);
const warn = (...a) => console.warn('[wms-mosl-prices]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── IST clock + trading window ──────────────────────────────────────────────
export function ist(ms = Date.now()) {
  const d = new Date(ms + 330 * 60_000);
  return { day: d.getUTCDay(), hm: d.getUTCHours() * 60 + d.getUTCMinutes(), date: d.toISOString().slice(0, 10), hhmm: d.toISOString().slice(11, 16) };
}
const toMin = (s) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(s || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
/** sessions: [{is_open, open_time, close_time}] for today → { from, to } minutes, or null when no market opens. */
export function windowFromSessions(sessions) {
  const open = (sessions || []).filter((x) => x && x.is_open === true && toMin(x.open_time) !== null && toMin(x.close_time) !== null);
  if (!open.length) return null;
  const from = Math.max(0, Math.min(...open.map((x) => toMin(x.open_time))) - 5);
  const to = Math.min(24 * 60 - 1, Math.max(...open.map((x) => toMin(x.close_time))) + 5);
  return { from, to };
}
export function fallbackWindow(t) {
  return t.day >= 1 && t.day <= 5 ? { from: toMin(CFG.fallbackFrom), to: toMin(CFG.fallbackTo) } : null;
}

// ── Edge Function (HMAC — same scheme as the other Droplet services) ────────
export function signHmac(method, body, secret = CFG.hmacSecret) {
  const timestamp = new Date().toISOString();
  const nonce = crypto.randomBytes(16).toString('hex');
  const bodyHash = crypto.createHash('sha256').update(body || '').digest('hex');
  const signature = crypto.createHmac('sha256', secret).update([method, timestamp, nonce, bodyHash].join('\n')).digest('hex');
  return { 'X-WMS-Timestamp': timestamp, 'X-WMS-Nonce': nonce, 'X-WMS-Signature': signature };
}
async function callEf(payload) {
  const body = JSON.stringify(payload);
  try {
    const res = await fetch(`${CFG.supabaseUrl}/functions/v1/wms-mosl-prices`, {
      method: 'POST', body, signal: AbortSignal.timeout(20_000),
      headers: { 'Content-Type': 'application/json', apikey: CFG.anonKey, Authorization: `Bearer ${CFG.anonKey}`, ...signHmac('POST', body) },
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* keep null */ }
    return { status: res.status, json, err: res.ok ? null : text.slice(0, 200) };
  } catch (e) { return { status: 0, json: null, err: String(e?.message ?? e).slice(0, 200) }; }
}
// ── MOSL REST (IPv4, exact User-Agent) — report + login paths only ──────────
function headers(ctx) {
  const h = { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': USER_AGENT, ApiKey: ctx.apiKey,
    apisecretkey: ctx.apiSecret, ClientLocalIp: '127.0.0.1', ClientPublicIp: ctx.publicIp, MacAddress: '00:00:00:00:00:00',
    SourceId: 'WEB', vendorinfo: ctx.clientId, osname: 'Windows 10', osversion: '10.0.19041', devicemodel: 'AHV',
    manufacturer: 'DELL', productname: 'WMS', productversion: '1.0.0', browsername: 'Chrome', browserversion: '120.0' };
  if (ctx.authToken) h.Authorization = ctx.authToken;
  if (ctx.accessToken) h.accesstoken = ctx.accessToken;
  return h;
}
// C27: today's calls and failures to MOSL, in each heartbeat
const COUNTS = { day: null, rest_calls: 0, rest_fails: 0, logins: 0, login_fails: 0, starts: 0, start_fails: 0, conn_opens: 0, conn_closes: 0 };
function count(k, n = 1) { const d = ist().date; if (COUNTS.day !== d) { for (const x of Object.keys(COUNTS)) COUNTS[x] = 0; COUNTS.day = d; } COUNTS[k] += n; }
function moslPost(ctx, path, body) {
  if (!ALLOWED.some((p) => path.startsWith(p))) return Promise.reject(new Error(`refused path ${path}`));
  const u = new URL(CFG.moslBase + path); const payload = JSON.stringify(body);
  const t0 = Date.now();
  count('rest_calls');
  return new Promise((resolve, reject) => {
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({ method: 'POST', hostname: u.hostname, port: u.port || undefined, path: u.pathname, family: 4, timeout: 15_000,
      headers: { ...headers(ctx), 'Content-Length': String(Buffer.byteLength(payload)) } }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch { /* raw */ }
        if (!json || (res.statusCode ?? 0) >= 400) count('rest_fails');
        resolve({ http: res.statusCode ?? 0, ms: Date.now() - t0, json }); });
    });
    req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', (e) => { count('rest_fails'); reject(e); });
    req.write(payload); req.end();
  });
}
function getText(url) {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('https:') ? https : http).get(url, { family: 4, timeout: 5000 }, (res) => { let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve(s.trim())); });
    req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', reject);
  });
}


// ── State ───────────────────────────────────────────────────────────────────
const S = { running: false, starting: false, day: null, ctx: null, startFails: 0, retryStopped: false, stoppedAt: null, targets: [], skipped: {}, conns: [], book: null, listen: null, added: 0,
  reconnects: 0, startedAt: null, lastError: null, loginMode: null, nextTry: 0,
  plan: { date: null, win: undefined, source: null, triedAt: 0 },
  push: { ok: null, lastAt: null, fails: 0, sent: 0, needFull: true }, beat: { lastAt: null, ok: null } };

/** Today's trading window, from the database's market timings (read once a day; fallback if unreadable). */
async function todaysWindow(t) {
  const P = S.plan;
  if (P.date === t.date && P.win !== undefined && (P.source === 'calendar' || Date.now() - P.triedAt < 15 * 60_000)) return P.win;
  P.triedAt = Date.now();
  const r = await callEf({ op: 'hours', date: t.date });
  if (r.status === 200 && r.json?.ok && Array.isArray(r.json.sessions)) {
    Object.assign(P, { date: t.date, win: windowFromSessions(r.json.sessions), source: 'calendar' });
  } else {
    Object.assign(P, { date: t.date, win: fallbackWindow(t), source: 'fallback' });
    S.lastError = `market timings unreadable (${r.json?.error ?? r.err ?? r.status}) — using weekday 08:55–23:35`;
  }
  return P.win;
}

async function getSession() {
  const prep = await callEf({ op: 'prepare' });
  if (prep.status !== 200 || !prep.json?.ok) throw new Error(`prepare failed: ${prep.json?.error ?? prep.err ?? prep.status}`);
  const p = prep.json;
  const ctx = { clientId: p.clientId, apiKey: p.apiKey, apiSecret: p.apiSecret, authToken: p.session || '', accessToken: '', publicIp: '0.0.0.0' };
  try { ctx.publicIp = await getText(CFG.ipUrl); } catch { /* keep */ }
  if (ctx.authToken) {
    S.loginMode = 'morning_session';
    const at = await moslPost(ctx, '/rest/login/v1/getaccesstoken', { clientcode: '' }).catch(() => null);
    if (at?.json?.accesstoken) ctx.accessToken = at.json.accesstoken;
    else S.lastError = `access token: ${at?.json?.message ?? at?.http ?? 'no reply'}`;
    return ctx;
  }
  count('logins');
  const login = await moslPost(ctx, '/rest/login/v7/authdirectapi', { userid: p.clientId, password: p.pwHash, '2FA': p.twoFA, totp: p.totp }).catch((e) => { count('login_fails'); throw e; });
  if (login.json?.status !== 'SUCCESS' || !login.json?.AuthToken) { count('login_fails'); throw new Error(`login failed: ${login.json?.message ?? login.http}`); }
  ctx.authToken = login.json.AuthToken;
  const at = await moslPost(ctx, '/rest/login/v1/getaccesstoken', { clientcode: '' }).catch(() => null);
  if (at?.json?.accesstoken) ctx.accessToken = at.json.accesstoken;
  S.loginMode = 'own_login';
  return ctx;
}


/** Price-list rows → feed targets. Indices are not registered (MOSL sends them on its own; lib/book.js matches them). */
export function planTargets(rows, today) {
  const live = []; const skipped = { unmapped: [], expired: [], duplicate: [] }; const seen = new Set();
  for (const r of rows) {
    if (/-INDEX$/.test(r.fyers_symbol || '')) continue;
    if (!r.exchange || !r.scripcode) { skipped.unmapped.push(r.fyers_symbol); continue; }
    if (r.expired || (r.expiry && r.expiry < today)) { skipped.expired.push(r.fyers_symbol); continue; }
    const key = feedKey(r.exchange, r.scripcode);
    if (seen.has(key)) { skipped.duplicate.push(r.fyers_symbol); continue; }
    seen.add(key); live.push({ ...r, key });
  }
  return { live, skipped };
}
export const chunk = (a, n) => { const out = []; for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n)); return out; };

function openConn(i, list) {
  const c = { i, list, ws: null, open: false, lastPacket: Date.now(), rest: Buffer.alloc(0), opens: 0, closes: [], timer: null };
  const connect = () => {
    if (!S.running) return;
    c.rest = Buffer.alloc(0);
    const ws = new WebSocket(CFG.feedUrl, { family: 4, handshakeTimeout: 10_000 });
    c.ws = ws;
    ws.on('open', async () => {
      c.open = true; c.opens++; c.lastPacket = Date.now(); count('conn_opens');
      try {
        ws.send(loginPacket(S.ctx.clientId));
        await sleep(1000);
        for (const t of c.list) { if (ws.readyState !== WebSocket.OPEN) break; ws.send(registerPacket(t.exchange, t.exch_type, t.scripcode)); await sleep(15); }
        log(`conn ${i}: open, ${c.list.length} symbols registered`);
      } catch (e) { warn(`conn ${i} register: ${e.message}`); }
    });
    ws.on('message', (data) => {
      try {
        c.lastPacket = Date.now();
        const { packets, rest } = parse(Buffer.isBuffer(data) ? data : Buffer.from(data), c.rest);
        c.rest = rest.length > 300 ? Buffer.alloc(0) : rest;
        for (const pk of packets) {
          if (pk.type === 'Heartbeat') { try { ws.send(heartbeatReply()); } catch { /* closed */ } continue; }
          S.book.onPacket(pk);
        }
      } catch (e) { S.lastError = `parse: ${e.message}`; }
    });
    ws.on('error', (e) => { S.lastError = `conn ${i}: ${String(e?.message ?? e).slice(0, 120)}`; });
    ws.on('close', (code, reason) => {
      c.open = false;
      if (!S.running) return;
      S.reconnects++; count('conn_closes');
      if (c.closes.length < 50) c.closes.push({ at: ist().hhmm, code, reason: String(reason).slice(0, 80) });
      const wait = Math.min(60_000, 5_000 * Math.max(1, c.closes.length));
      log(`conn ${i}: closed (${code}) — reconnect in ${wait / 1000}s`);
      c.timer = setTimeout(connect, wait);
    });
  };
  connect();
  return c;
}

/** Register symbols mid-day (signal or re-read list): only the ones not already streaming; fill open connections first. */
function addSymbols(rows, why) {
  if (!S.running || !S.book) return 0;
  const { live } = planTargets(rows, ist().date);
  const fresh = S.book.add(live);
  for (const t of fresh) {
    S.targets.push(t);
    let c = S.conns.find((x) => x.list.length < CFG.perConn);
    if (!c) { c = openConn(S.conns.length, []); S.conns.push(c); }
    c.list.push(t);
    if (c.open && c.ws?.readyState === WebSocket.OPEN) { try { c.ws.send(registerPacket(t.exchange, t.exch_type, t.scripcode)); } catch { /* re-registered on reconnect */ } }
  }
  if (fresh.length) { S.added += fresh.length; log(`${why}: added ${fresh.map((t) => t.fyers_symbol).join(', ')}`); }
  return fresh.length;
}
async function refreshList(why) {
  const tg = await callEf({ op: 'targets' });
  if (tg.status === 200 && tg.json?.ok) addSymbols(tg.json.targets ?? [], why);
  else S.lastError = `list re-read failed: ${tg.json?.error ?? tg.err ?? tg.status}`;
}

// C21 / DP2: a failed start waits 5 min, then 10 min; after 3 in a row it stops ("retry_stopped" — one alert from the
// heartbeat checker) and tries once every 30 min inside the window; a start that works → "recovered" (checker).
export const START_WAITS = [5 * 60_000, 10 * 60_000];
export const START_MAX = 3;
export const RECOVER_EVERY = 30 * 60_000;
export function nextStartTry(fails, stopped, nowMs) {
  if (stopped) return { at: nowMs + RECOVER_EVERY, stopped: true };
  if (fails >= START_MAX) return { at: nowMs + RECOVER_EVERY, stopped: true };
  return { at: nowMs + START_WAITS[Math.min(fails - 1, START_WAITS.length - 1)], stopped: false };
}
async function start() {
  if (S.running || S.starting || Date.now() < S.nextTry) return;
  S.starting = true;
  const t = ist();
  count('starts');
  try {
    S.ctx = await getSession();
    const tg = await callEf({ op: 'targets' });
    if (tg.status !== 200 || !tg.json?.ok) throw new Error(`targets failed: ${tg.json?.error ?? tg.err ?? tg.status}`);
    const { live, skipped } = planTargets(tg.json.targets ?? [], t.date);
    S.targets = live; S.skipped = skipped;
    S.book = new Book(live);
    S.running = true; S.day = t.date; S.startedAt = Date.now(); S.reconnects = 0; S.lastError = null; S.push.needFull = true;
    S.conns = chunk(live, CFG.perConn).map((list, i) => openConn(i, [...list]));
    if (CFG.pg.host && CFG.pg.user && CFG.pg.password) {
      S.listen = startListening(CFG.pg, { log,
        onAdd: (rows) => addSymbols(rows, 'signal'),
        onReconnect: () => { refreshList('listen reconnect').catch(() => {}); } });
    } else S.lastError = 'PG_* not set — new symbols arrive only with the next morning\'s list';
    log(`started: ${live.length} symbols on ${S.conns.length} connection(s), login=${S.loginMode}; skipped ${skipped.unmapped.length} unmapped, ${skipped.expired.length} expired`);
    if (S.retryStopped) log(`recovered after ${Math.round((Date.now() - S.stoppedAt) / 60000)} min`);
    S.startFails = 0; S.retryStopped = false; S.stoppedAt = null; S.nextTry = 0;
    beat().catch(() => {});
  } catch (e) {
    S.lastError = String(e?.message ?? e).slice(0, 200);
    count('start_fails');
    S.startFails++;
    const n = nextStartTry(S.startFails, S.retryStopped, Date.now());
    if (n.stopped && !S.retryStopped) { S.retryStopped = true; S.stoppedAt = Date.now(); warn(`start failed ${S.startFails} times — stopped retrying; next try in 30 min`); }
    S.nextTry = n.at;                              // never in a loop (DP2)
    warn('start failed:', S.lastError);
    beat().catch(() => {});
  } finally { S.starting = false; }
}

async function stop(why) {
  if (!S.running) return;
  S.running = false;
  for (const c of S.conns) { clearTimeout(c.timer); try { c.ws?.close(); } catch { /* ignore */ } }
  try { S.listen?.stop(); } catch { /* ignore */ }
  S.conns = []; S.ctx = null; S.book = null; S.listen = null; S.added = 0;
  log(`stopped (${why})`);
  beat().catch(() => {});
}

// ── Push to the Cloudflare latest-prices store (only the symbols that changed; the full set after a start) ──
async function push() {
  if (!S.running || !S.book || !CFG.storeUrl || !CFG.storeKey) return;
  const prices = S.push.needFull ? S.book.all() : S.book.takeDirty();
  if (S.push.needFull) S.book.takeDirty();
  if (!Object.keys(prices).length) return;
  const body = JSON.stringify({ sent_at: Date.now(), full: S.push.needFull, prices });
  try {
    const res = await fetch(CFG.storeUrl, { method: 'POST', body, signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'X-Push-Key': CFG.storeKey } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json().catch(() => ({}));
    S.push.ok = true; S.push.lastAt = Date.now(); S.push.sent += Object.keys(prices).length; S.push.fails = 0;
    S.push.needFull = j.need_full === true;          // the store asks for everything after it restarts
  } catch (e) {
    S.push.ok = false; S.push.fails++; S.push.needFull = true;   // send everything next time
    if (S.push.fails === 1 || S.push.fails % 30 === 0) warn(`push failed (${S.push.fails}): ${String(e?.message ?? e).slice(0, 120)}`);
  }
}

// ── Heartbeat: row 5 of wms_live_heartbeat, every 60 s — straight to the database (lib/beat.js), the Edge Function as fallback ──
const beatWriter = makeBeatWriter(CFG.pg);
function feedUp() { const now = Date.now(); return S.conns.length > 0 && S.conns.every((c) => c.open && now - c.lastPacket < CFG.silentMs); }
async function beat() {
  const st = S.book ? S.book.stats() : null;
  const warming = S.running && Date.now() - S.startedAt < 90_000;   // first 90 s after a start: connections still opening
  const status = S.starting ? 'starting' : S.running ? (feedUp() ? 'streaming' : warming ? 'starting' : 'feed_down')
    : S.want ? (S.retryStopped ? 'retry_stopped' : 'start_failed') : (S.plan.win === null ? 'closed_today' : 'idle');
  const payload = { op: 'heartbeat', status, subscribed: status === 'streaming' || status === 'idle' || status === 'closed_today' || status === 'starting',
    raw: { version: VERSION, window: S.plan.win, window_source: S.plan.source, login: S.loginMode, symbols: st?.symbols ?? 0, priced: st?.priced ?? 0,
      connections: S.conns.map((c) => ({ open: c.open, silent_s: Math.round((Date.now() - c.lastPacket) / 1000) })),
      reconnects: S.reconnects, last_error: S.lastError, skipped: { unmapped: S.skipped.unmapped?.length ?? 0, expired: S.skipped.expired?.length ?? 0 },
      push: { configured: !!(CFG.storeUrl && CFG.storeKey), ok: S.push.ok, last_at: S.push.lastAt, fails: S.push.fails },
      listen: S.listen ? { connected: S.listen.state.connected, opens: S.listen.state.opens, signals: S.listen.state.signals, added: S.added } : null,
      counts: { ...COUNTS }, start_fails: S.startFails, retry_stopped: S.retryStopped,      // C27, DP2
      memory_mb: Math.round(process.memoryUsage().rss / 1048576), uptime_s: Math.round(process.uptime()) } };
  if (await beatWriter.write(payload)) { S.beat = { lastAt: Date.now(), ok: true, via: 'db' }; return; }
  const r = await callEf(payload);
  S.beat = { lastAt: Date.now(), ok: r.status === 200 && r.json?.ok === true, via: 'function' };
  if (!S.beat.ok) warn(`heartbeat failed: ${r.json?.error ?? r.err ?? r.status}`);
}

// ── Main loop: start/stop by the market timings, silence watchdog ──
async function tick() {
  const now = Date.now(); const t = ist(now);
  const win = await todaysWindow(t);
  const want = !!win && t.hm >= win.from && t.hm <= win.to;
  S.want = want;
  if (S.retryDay !== t.date) { S.retryDay = t.date; S.startFails = 0; S.retryStopped = false; S.stoppedAt = null; S.nextTry = 0; }   // DP2: a new day starts afresh
  if (want && S.running && S.day !== t.date) await stop('new_day');
  if (want && !S.running) await start();
  if (!want && S.running) await stop('market_closed');
  if (!S.running) return;
  for (const c of S.conns) {                         // no data for 2 min while the socket says open → reconnect
    if (c.open && now - c.lastPacket > CFG.silentMs) { S.lastError = `conn ${c.i}: silent 2 min — reconnecting`; try { c.ws.terminate(); } catch { /* ignore */ } }
  }
}

function healthBody() {
  return { version: VERSION, running: S.running, day: S.day, window: S.plan.win, window_source: S.plan.source, login: S.loginMode,
      ...(S.book ? S.book.stats() : { symbols: 0 }), skipped: S.skipped,
      connections: S.conns.map((c) => ({ i: c.i, open: c.open, symbols: c.list.length, silent_s: Math.round((Date.now() - c.lastPacket) / 1000) })),
      reconnects: S.reconnects, last_error: S.lastError, push: { configured: !!(CFG.storeUrl && CFG.storeKey), ...S.push }, heartbeat: S.beat,
      listen: S.listen ? { ...S.listen.state, added: S.added } : null,
      memory_mb: Math.round(process.memoryUsage().rss / 1048576) };
}

function health() {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(healthBody(), null, 1));
  });
  srv.listen(CFG.port, '127.0.0.1');
  return srv;
}

async function main() {
  for (const k of ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'WMS_LIVE_HMAC_SECRET']) if (!env(k)) { warn(`missing ${k} — exiting`); process.exit(78); }
  log(`${VERSION} starting — market timings from the database; push to store: ${CFG.storeUrl && CFG.storeKey ? 'on' : 'off (not configured)'}`);
  const srv = health();
  const loop = setInterval(() => { tick().catch((e) => { S.lastError = `tick: ${e.message}`; }); }, 20_000);
  const pushLoop = setInterval(() => { push().catch(() => {}); }, CFG.pushMs);
  const beatLoop = setInterval(() => { beat().catch(() => {}); }, CFG.beatMs);
  // C28 (Pings and Checks Review v4): one health line every 10 min in the service log (history; the database keeps the latest only)
  const healthLoop = setInterval(() => { try { const h = healthBody(); delete h.listen; log('health', JSON.stringify(h)); } catch { /* never throws */ } }, 600_000);
  tick().catch((e) => { S.lastError = `tick: ${e.message}`; }).finally(() => beat().catch(() => {}));

  let stopping = false;
  const shutdown = async (why) => {
    if (stopping) return; stopping = true;
    clearInterval(loop); clearInterval(pushLoop); clearInterval(beatLoop); clearInterval(healthLoop);
    try { await Promise.race([stop(why), sleep(10_000)]); } catch { /* ignore */ }
    srv.close(); process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('sigterm'));
  process.on('SIGINT', () => shutdown('sigint'));
  // Self-update: when the auto-deploy pulls a change to this service's own files, restart (systemd brings it back).
  for (const f of ['service.js', 'lib/feed.js', 'lib/book.js', 'lib/listen.js']) {
    watchFile(join(HERE, f), { interval: 5000 }, (cur, prev) => {
      if (cur.mtimeMs !== prev.mtimeMs) { log(`${f} changed — restarting in 15s`); setTimeout(() => shutdown('self-update'), 15_000).unref(); }
    });
  }
  process.on('uncaughtException', (e) => { S.lastError = `uncaught: ${String(e?.message ?? e).slice(0, 150)}`; warn(S.lastError); });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
export { VERSION };
