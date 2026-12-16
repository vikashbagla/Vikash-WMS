// wms-mosl-prices — MOSL live-price stream service (TEST phase). Droplet, own systemd unit.
// =============================================================================
// WHY (16-Dec-2026, owner): "create a new independent mosl live price service ... morning 9:15 we will
// know if that works and how it does and can we migrate to it".
//   Fyers' Standard plan caps its price stream at 100 symbols; the app prices ~140. MOSL's broadcast
//   feed allows 200 per connection and is free. A 2-minute test on 16-Dec streamed MCX prices fine.
//   This service runs the full test: every symbol the app prices + extra large-cap NSE shares to go past
//   150, all day, and records how well it works.
//
// WHAT IT DOES (Mon–Fri, 08:55–23:35 IST):
//   1. Asks its own Edge Function `wms-mosl-prices` (HMAC) for the Veins MOSL account details and TODAY's
//      saved session (from the 08:01 morning login) — so it does not log in again. Only if there is no
//      session today does it log in itself (prepared login, same as the MOSL relay).
//   2. Gets the symbol list as MOSL codes (wms_mosl_price_targets, migration 210) + MOSL_PRICES_PAD extras.
//   3. Opens MOSL's feed (≤ 190 symbols per connection), registers every symbol, answers heartbeats,
//      reconnects by itself, and keeps the latest price per symbol in memory.
//   4. Every 15 minutes (and 09:17) writes one summary row to mosl_price_runs: per exchange how many
//      symbols are priced / moving, time between price changes, symbols with no change for 5 min,
//      reconnects, memory — plus a spot check of 4 feed prices against MOSL's own price lookup.
//   Health: http://127.0.0.1:3020 (Droplet only).
//
// ISOLATION — a PURE ADDITION:
//   - Own folder, own unit (wms-mosl-prices.service), own memory cap, own Edge Function, own table.
//   - Never imports, reads or signals wms-live, wms-mosl (MOSL orders), wms-fyers, wms-scalp-ws.
//   - Calls MOSL only on /rest/report/ (price lookups, limit) and /rest/login/ (only when no session today).
//     It cannot reach any order path (no /rest/trans/ anywhere in this file).
//   - Nothing in the app reads its prices yet (TEST phase). Pushing it to dev does not restart any other
//     service (the auto-deploy restarts only on wms-live/ changes); this service restarts itself when
//     its own files change.
// =============================================================================

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { watchFile } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import WebSocket from 'ws';
import { FEED_URL, loginPacket, registerPacket, heartbeatReply, parse, feedKey } from './lib/feed.js';
import { Tally } from './lib/tally.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const VERSION = 'wms-mosl-prices/0.1.1';
const env = (k, d = '') => (process.env[k] ?? d).toString().trim();
const CFG = {
  supabaseUrl: env('SUPABASE_URL'), anonKey: env('SUPABASE_ANON_KEY'), hmacSecret: env('WMS_LIVE_HMAC_SECRET'),
  moslBase: env('MOSL_BASE_URL', 'https://openapi.motilaloswal.com'), ipUrl: env('MOSL_IP_URL', 'https://api4.ipify.org'),   // overrides: offline tests only
  feedUrl: env('MOSL_FEED_URL', FEED_URL),
  pad: Math.max(0, Math.min(150, Number(env('MOSL_PRICES_PAD', '60')) || 0)),
  perConn: Math.max(10, Math.min(195, Number(env('MOSL_PRICES_PER_CONN', '190')) || 190)),
  port: Number(env('MOSL_PRICES_PORT', '3020')) || 3020,
  windowFrom: env('MOSL_PRICES_FROM', '08:55'), windowTo: env('MOSL_PRICES_TO', '23:35'),
};
const USER_AGENT = 'MOSL/V.1.1.0';
const ALLOWED = ['/rest/report/', '/rest/login/'];
const log = (...a) => console.log('[wms-mosl-prices]', ...a);
const warn = (...a) => console.warn('[wms-mosl-prices]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── IST clock ───────────────────────────────────────────────────────────────
export function ist(ms = Date.now()) {
  const d = new Date(ms + 330 * 60_000);
  return { day: d.getUTCDay(), hm: d.getUTCHours() * 60 + d.getUTCMinutes(), date: d.toISOString().slice(0, 10), hhmm: d.toISOString().slice(11, 16) };
}
const toMin = (s) => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
export function inWindow(ms = Date.now(), from = CFG.windowFrom, to = CFG.windowTo) {
  const t = ist(ms);
  return t.day >= 1 && t.day <= 5 && t.hm >= toMin(from) && t.hm < toMin(to);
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
export function scrub(o) {
  if (o === null || typeof o !== 'object') return o;
  if (Array.isArray(o)) return o.map(scrub);
  const out = {};
  for (const [k, v] of Object.entries(o)) out[k] = /token|secret|password|totp|2fa|apikey|session/i.test(k) ? '[hidden]' : scrub(v);
  return out;
}
async function record(kind, report, ok = true) {
  const r = await callEf({ op: 'record', kind, ok, report: scrub({ version: VERSION, ...report }) });
  if (r.status !== 200 || !r.json?.ok) warn(`record ${kind} failed: ${r.err ?? r.json?.error ?? r.status}`);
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
function moslPost(ctx, path, body) {
  if (!ALLOWED.some((p) => path.startsWith(p))) return Promise.reject(new Error(`refused path ${path}`));
  const u = new URL(CFG.moslBase + path); const payload = JSON.stringify(body);
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({ method: 'POST', hostname: u.hostname, port: u.port || undefined, path: u.pathname, family: 4, timeout: 15_000,
      headers: { ...headers(ctx), 'Content-Length': String(Buffer.byteLength(payload)) } }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch { /* raw */ }
        resolve({ http: res.statusCode ?? 0, ms: Date.now() - t0, json }); });
    });
    req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', reject);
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
const S = { running: false, starting: false, day: null, ctx: null, targets: [], skipped: {}, conns: [], tally: null,
  reconnects: 0, startedAt: null, lastSummaryKey: null, lastError: null, loginMode: null, limit: null, nextTry: 0 };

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
  const login = await moslPost(ctx, '/rest/login/v7/authdirectapi', { userid: p.clientId, password: p.pwHash, '2FA': p.twoFA, totp: p.totp });
  if (login.json?.status !== 'SUCCESS' || !login.json?.AuthToken) throw new Error(`login failed: ${login.json?.message ?? login.http}`);
  ctx.authToken = login.json.AuthToken;
  const at = await moslPost(ctx, '/rest/login/v1/getaccesstoken', { clientcode: '' }).catch(() => null);
  if (at?.json?.accesstoken) ctx.accessToken = at.json.accesstoken;
  S.loginMode = 'own_login';
  return ctx;
}

export function planTargets(rows, today) {
  const live = []; const skipped = { unmapped: [], expired: [], duplicate: [] }; const seen = new Set();
  for (const r of rows) {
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
      c.open = true; c.opens++; c.lastPacket = Date.now();
      try {
        ws.send(loginPacket(S.ctx.clientId));
        await sleep(1000);
        for (const t of list) { if (ws.readyState !== WebSocket.OPEN) break; ws.send(registerPacket(t.exchange, t.exch_type, t.scripcode)); await sleep(15); }
        log(`conn ${i}: open, ${list.length} symbols registered`);
      } catch (e) { warn(`conn ${i} register: ${e.message}`); }
    });
    ws.on('message', (data) => {
      try {
        c.lastPacket = Date.now();
        const { packets, rest } = parse(Buffer.isBuffer(data) ? data : Buffer.from(data), c.rest);
        c.rest = rest.length > 300 ? Buffer.alloc(0) : rest;
        for (const pk of packets) {
          if (pk.type === 'Heartbeat') { try { ws.send(heartbeatReply()); } catch { /* closed */ } continue; }
          S.tally.add(pk);
        }
      } catch (e) { S.lastError = `parse: ${e.message}`; }
    });
    ws.on('error', (e) => { S.lastError = `conn ${i}: ${String(e?.message ?? e).slice(0, 120)}`; });
    ws.on('close', (code, reason) => {
      c.open = false;
      if (!S.running) return;
      S.reconnects++;
      if (c.closes.length < 50) c.closes.push({ at: ist().hhmm, code, reason: String(reason).slice(0, 80) });
      const wait = Math.min(60_000, 5_000 * Math.max(1, c.closes.length));
      log(`conn ${i}: closed (${code}) — reconnect in ${wait / 1000}s`);
      c.timer = setTimeout(connect, wait);
    });
  };
  connect();
  return c;
}

async function start() {
  if (S.running || S.starting || Date.now() < S.nextTry) return;
  S.starting = true;
  const t = ist();
  try {
    S.ctx = await getSession();
    const tg = await callEf({ op: 'targets', pad: CFG.pad });
    if (tg.status !== 200 || !tg.json?.ok) throw new Error(`targets failed: ${tg.json?.error ?? tg.err ?? tg.status}`);
    const { live, skipped } = planTargets(tg.json.targets ?? [], t.date);
    S.targets = live; S.skipped = skipped;
    const lim = await moslPost(S.ctx, '/rest/report/v3/getbroadcastmaxlimit', { clientcode: '' }).catch((e) => ({ json: { error: e.message } }));
    S.limit = Number(lim.json?.data?.MaxBroadcastLimit) || 0;
    const per = Math.min(CFG.perConn, S.limit > 0 ? S.limit - 5 : 195);
    S.tally = new Tally(live);
    S.running = true; S.day = t.date; S.startedAt = Date.now(); S.reconnects = 0; S.lastError = null;
    S.conns = chunk(live, per).map((list, i) => openConn(i, list));
    const count = (g) => live.filter((x) => (x.extra ? 'EXTRA' : x.exchange) === g).length;
    await record('start', {
      login: S.loginMode, mosl_limit_answer: lim.json?.data ?? lim.json ?? null, per_connection: per, connections: S.conns.length,
      symbols: live.length, by_group: { NSE: count('NSE'), NSEFO: count('NSEFO'), BSE: count('BSE'), MCX: count('MCX'), EXTRA: count('EXTRA') },
      skipped,
    });
    log(`started: ${live.length} symbols on ${S.conns.length} connection(s), login=${S.loginMode}`);
  } catch (e) {
    S.lastError = String(e?.message ?? e).slice(0, 200);
    S.nextTry = Date.now() + 5 * 60_000;           // retry in 5 min, never in a loop
    warn('start failed:', S.lastError);
    await record('start', { error: S.lastError }, false);
  } finally { S.starting = false; }
}

async function stop(why) {
  if (!S.running) return;
  await summary(why === 'day_end' ? 'day_end' : 'summary', why);
  S.running = false;
  for (const c of S.conns) { clearTimeout(c.timer); try { c.ws?.close(); } catch { /* ignore */ } }
  S.conns = []; S.ctx = null; S.tally = null;
  log(`stopped (${why})`);
}

async function spotCheck() {
  const out = [];
  const picks = [];
  const groups = new Map();
  for (const t of S.targets) { const g = t.extra ? 'EXTRA' : t.exchange; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(t); }
  for (const list of groups.values()) {               // one random priced symbol per group
    const priced = list.filter((t) => S.tally.find(t.fyers_symbol)?.ltp > 0);
    if (priced.length) picks.push(priced[Math.floor(Math.random() * priced.length)]);
  }
  for (const t of picks.slice(0, 5)) {
    const feed = S.tally.find(t.fyers_symbol);
    const r = await moslPost(S.ctx, '/rest/report/v3/getltpdata', { clientcode: '', exchange: t.exchange, scripcode: Number(t.scripcode) }).catch(() => null);
    const rest = Number(r?.json?.data?.ltp) / 100 || null;
    out.push({ sym: t.fyers_symbol, feed: feed?.ltp ?? null, lookup: rest, lookup_msg: rest ? undefined : String(r?.json?.message ?? r?.json?.errorcode ?? r?.http ?? 'no reply').slice(0, 80), diff_pct: rest && feed?.ltp ? Math.round(((feed.ltp - rest) / rest) * 10000) / 100 : null,
      feed_age_s: feed?.last ? Math.round((Date.now() - feed.last) / 1000) : null });
  }
  return out;
}

async function summary(kind = 'summary', why = null) {
  if (!S.running || !S.tally) return;
  const t = ist();
  const rep = {
    at_ist: t.hhmm, why, login: S.loginMode, up_min: Math.round((Date.now() - S.startedAt) / 60_000),
    connections: S.conns.map((c) => ({ i: c.i, symbols: c.list.length, open: c.open, opens: c.opens, silent_s: Math.round((Date.now() - c.lastPacket) / 1000), closes: c.closes.slice(-10) })),
    reconnects: S.reconnects, last_error: S.lastError,
    memory_mb: Math.round(process.memoryUsage().rss / 1048576),
    ...S.tally.summary(),
  };
  try { rep.spot_check = await spotCheck(); } catch (e) { rep.spot_check_error = e.message; }
  if (['09:1', '15:3', '23:3'].some((p) => t.hhmm.startsWith(p)) || kind !== 'summary') rep.indices = S.tally.indexValues().slice(0, 120);
  await record(kind, rep);
}

// ── Main loop: start/stop by the clock, summaries on the quarter hour, silence watchdog ──
async function tick() {
  const now = Date.now(); const t = ist(now);
  const want = inWindow(now);
  if (want && S.running && S.day !== t.date) await stop('new_day');
  if (want && !S.running) await start();
  if (!want && S.running) await stop('day_end');
  if (!S.running) return;
  for (const c of S.conns) {                         // no data for 2 min while the socket says open → reconnect
    if (c.open && now - c.lastPacket > 120_000) { S.lastError = `conn ${c.i}: silent 2 min — reconnecting`; try { c.ws.terminate(); } catch { /* ignore */ } }
  }
  const q = t.hm % 15 === 0 || t.hhmm === '09:17';
  const key = `${t.date} ${t.hhmm}`;
  if (q && S.lastSummaryKey !== key) { S.lastSummaryKey = key; await summary(); }
}

function health() {
  const srv = http.createServer((req, res) => {
    const body = { version: VERSION, running: S.running, day: S.day, login: S.loginMode, symbols: S.targets.length, limit: S.limit,
      connections: S.conns.map((c) => ({ i: c.i, open: c.open, symbols: c.list.length, silent_s: Math.round((Date.now() - c.lastPacket) / 1000) })),
      reconnects: S.reconnects, last_error: S.lastError, packets: S.tally?.packets ?? 0, memory_mb: Math.round(process.memoryUsage().rss / 1048576) };
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body, null, 1));
  });
  srv.listen(CFG.port, '127.0.0.1');
  return srv;
}

async function main() {
  for (const k of ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'WMS_LIVE_HMAC_SECRET']) if (!env(k)) { warn(`missing ${k} — exiting`); process.exit(78); }
  log(`${VERSION} starting — window ${CFG.windowFrom}–${CFG.windowTo} IST Mon–Fri, pad ${CFG.pad}, ≤${CFG.perConn}/connection`);
  const srv = health();
  await record('event', { event: 'service_start', in_window: inWindow(), pad: CFG.pad });
  const loop = setInterval(() => { tick().catch((e) => { S.lastError = `tick: ${e.message}`; }); }, 20_000);
  tick().catch((e) => { S.lastError = `tick: ${e.message}`; });

  let stopping = false;
  const shutdown = async (why) => {
    if (stopping) return; stopping = true;
    clearInterval(loop);
    try { await Promise.race([stop(why), sleep(10_000)]); } catch { /* ignore */ }
    srv.close(); process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('sigterm'));
  process.on('SIGINT', () => shutdown('sigint'));
  // Self-update: when the auto-deploy pulls a change to this service's own files, restart (systemd brings it back).
  for (const f of ['service.js', 'lib/feed.js', 'lib/tally.js']) {
    watchFile(join(HERE, f), { interval: 5000 }, (cur, prev) => {
      if (cur.mtimeMs !== prev.mtimeMs) { log(`${f} changed — restarting in 15s`); setTimeout(() => shutdown('self-update'), 15_000).unref(); }
    });
  }
  process.on('uncaughtException', (e) => { S.lastError = `uncaught: ${String(e?.message ?? e).slice(0, 150)}`; warn(S.lastError); });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
export { VERSION };
