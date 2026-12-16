// wms-mosl.js — MOSL (Motilal Oswal) relay service. READ-ONLY phase.
// =============================================================================
// WHY THIS EXISTS (HISTORY 2026-10-16)
//   MOSL's moAPI accepts calls only from an IPv4 machine that sends the exact
//   header `User-Agent: MOSL/V.1.1.0`. Supabase Edge Functions rewrite that
//   header (MO2004) and Cloudflare Workers connect over IPv6 (MO2039). This
//   Droplet (139.59.67.107, IPv4, registered on the MOSL app) is the only place
//   WMS can reach MOSL from. Plan: WMS Claude/MOSL Broker Addition/
//   "MOSL Droplet Relay Plan v1".
//
// WHAT IT DOES
//   1. LISTENs on Postgres channel `mosl_relay` (existing listen-only role,
//      same PG_* settings as wms-live). Zero calls while idle.
//   2. On a notify, asks the existing `mosl-probe` Edge Function (HMAC, same
//      WMS_LIVE_HMAC_SECRET as wms-live) for a prepared login — kept in memory
//      only, never written to disk or logged.
//   3. Calls MOSL from this Droplet: login, profile, margin, books, MCX contract
//      list, one LTP, then N timed repeats (latency measurement).
//   4. Posts a scrubbed summary + per-leg timings back to `mosl-probe`, which
//      writes one row to `mosl_relay_runs` (no secrets, no tokens).
//
// ISOLATION — this file is a PURE ADDITION:
//   - Separate systemd unit (wms-mosl.service), own memory cap. It does not
//     import, read or signal index.js / wms-scalp-ws.js.
//   - Uses only Node built-ins + the already-installed `pg`. No package changes.
//   - Never touches wms_live_commands (the order queue).
//   - The auto-deploy script does NOT restart this service. Instead it watches
//     its own file: when a git pull changes it, it exits 90s later (after the
//     auto-deploy's npm ci has finished) and systemd starts the new code.
//
// ☠️ ORDERS: moslPost() refuses any path outside /rest/login, /rest/book and
//    /rest/report. The ONLY routes to /rest/trans are transPost() — the owner-
//    approved ORDER TEST MODE (16-Oct-2026, expired 24-Oct) — and campaignPost()
//    — the VEINS TEST CAMPAIGN (27-Nov-2026): signed by wms-broker-order, GOLDPETAL,
//    1 lot, never MARKET, unfillable unless the owner allows a fill, and it
//    self-disables after CAMPAIGN_UNTIL.
//
// Order test (until ORDER_TEST_UNTIL; contract SILVERMIC | GOLDPETAL):
//   select pg_notify('mosl_relay', '{"mode":"order_test","contract":"GOLDPETAL"}');
//   modes: order_test | overnight_place | order_status | cancel_tests
//   daily_login (pg_cron 08:01 IST Mon–Fri): select pg_notify('mosl_relay', '{"mode":"daily_login"}');
//   ws_watch: select pg_notify('mosl_relay', '{"mode":"ws_watch","minutes":5}');
//   veins_test (27-Nov-2026, until CAMPAIGN_UNTIL): owner tests on the VEINS account, GOLDPETAL only,
//     signed by wms-broker-order (dev "MOSL (test)" tab) — see VEINS TEST CAMPAIGN below.
//   fill_test (OWNER ONLY, real 1-lot GOLDPETAL trade):
//   select pg_notify('mosl_relay', '{"mode":"fill_test","confirm":"I-AUTHORISE-FILL"}');
//
// Trigger (from SQL):
//   select pg_notify('mosl_relay', json_build_object(
//     't', (extract(epoch from clock_timestamp())*1000)::bigint, 'reps', 5)::text);
// =============================================================================

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { watchFile } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const VERSION = 'wms-mosl/1.11.1';

// ── Config (all existing .env values; nothing new) ──────────────────────────
const env = (k, d = '') => (process.env[k] ?? d).toString().trim();
const CFG = {
  supabaseUrl: env('SUPABASE_URL'),
  anonKey:     env('SUPABASE_ANON_KEY'),
  hmacSecret:  env('WMS_LIVE_HMAC_SECRET'),
  pgHost:      env('PG_HOST'),
  pgPort:      Number(env('PG_PORT', '5432')) || 5432,
  pgDatabase:  env('PG_DATABASE', 'postgres'),
  pgUser:      env('PG_USER'),
  pgPassword:  env('PG_PASSWORD'),
  moslBase:    env('MOSL_BASE_URL', 'https://openapi.motilaloswal.com'),  // override only for offline tests
  ipUrl:       env('MOSL_IP_URL', 'https://api4.ipify.org'),
};
const LISTEN_CHANNEL = 'mosl_relay';
const USER_AGENT = 'MOSL/V.1.1.0';
const ALLOWED_PREFIXES = ['/rest/login/', '/rest/book/', '/rest/report/'];
const WANT = ['GOLDM', 'SILVERM', 'SILVERMIC', 'GOLDPETAL'];
const RUN_TIMEOUT_MS = 60_000;
const MOSL_CALL_TIMEOUT_MS = 15_000;
const SELF_RESTART_DELAY_MS = 90_000;

const log = (...a) => console.log('[wms-mosl]', ...a);
const warn = (...a) => console.warn('[wms-mosl]', ...a);

// ── HMAC (identical to index.js signHmacRequest / _shared/hmac.ts) ──────────
export function signHmac(method, body, secret = CFG.hmacSecret) {
  const timestamp = new Date().toISOString();
  const nonce = crypto.randomBytes(16).toString('hex');
  const bodyHash = crypto.createHash('sha256').update(body || '').digest('hex');
  const canonical = [method.toUpperCase(), timestamp, nonce, bodyHash].join('\n');
  const signature = crypto.createHmac('sha256', secret).update(canonical).digest('hex');
  return { 'X-WMS-Timestamp': timestamp, 'X-WMS-Nonce': nonce, 'X-WMS-Signature': signature };
}

// ── Edge Function client (mosl-probe relay modes) ───────────────────────────
async function callEf(payload) {
  const url = `${CFG.supabaseUrl}/functions/v1/mosl-probe`;
  const body = JSON.stringify(payload);
  const t0 = Date.now();
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: CFG.anonKey,
      Authorization: `Bearer ${CFG.anonKey}`,
      ...signHmac('POST', body),
    },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep null */ }
  return { status: res.status, ms: Date.now() - t0, json, err: res.ok ? null : text.slice(0, 200) };
}

// ── MOSL caller (IPv4 only, exact User-Agent, keep-alive like a real order path)
const agentFor = (u) => (u.startsWith('https:')
  ? new https.Agent({ keepAlive: true, family: 4, maxSockets: 4 })
  : new http.Agent({ keepAlive: true, family: 4, maxSockets: 4 }));

export function buildHeaders(ctx) {
  // Same header set as supabase/functions/mosl-probe (OpenAlgo-proven).
  // Login must NOT carry Authorization/accesstoken.
  const h = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': USER_AGENT,
    ApiKey: ctx.apiKey,
    apisecretkey: ctx.apiSecret,
    ClientLocalIp: '127.0.0.1',
    ClientPublicIp: ctx.publicIp,
    MacAddress: '00:00:00:00:00:00',
    SourceId: 'WEB',
    vendorinfo: ctx.clientId,
    osname: 'Windows 10',
    osversion: '10.0.19041',
    devicemodel: 'AHV',
    manufacturer: 'DELL',
    productname: 'WMS',
    productversion: '1.0.0',
    browsername: 'Chrome',
    browserversion: '120.0',
  };
  if (ctx.authToken) h.Authorization = ctx.authToken;
  if (ctx.accessToken) h.accesstoken = ctx.accessToken;
  return h;
}

export function moslPost(ctx, path, body) {
  if (!ALLOWED_PREFIXES.some((p) => path.startsWith(p))) {
    return Promise.reject(new Error(`wms-mosl refuses path ${path} — read-only phase`));
  }
  return rawPost(ctx, path, body);
}

// ── ORDER TEST MODE (owner-approved 16-Oct-2026, personal MOSL account) ─────
// The ONLY route to MOSL's order endpoints. Locked down in code:
//   - self-disables after ORDER_TEST_UNTIL (no config can extend it)
//   - only place / modify / cancel; place only 1 lot of the ONE contract the
//     test picked (front-month SILVERMIC on MCX), never a MARKET order
//   - prices must sit far from the market (checked here, not just by the caller)
export const ORDER_TEST_UNTIL = Date.parse('2026-10-23T18:30:00Z');   // Sat 24-Oct 00:00 IST
const MIN_DISTANCE = 0.02;            // every price/trigger at least 2% from LTP
const TOWARD_CIRCUIT = 0.9;           // place 90% of the way from LTP to the daily price limit
const TEST_CONTRACTS = ['SILVERMIC', 'GOLDPETAL'];
const TAG_RE = /^WMS(T|O|F)/;            // only orders carrying our test tags are ever cancelled
const TRANS_PATHS = {
  place: '/rest/trans/v2/placeorder',
  modify: '/rest/trans/v5/modifyorder',
  cancel: '/rest/trans/v2/cancelorder',
};
export function transPost(ctx, kind, body, now = Date.now()) {
  const path = TRANS_PATHS[kind];
  if (!path) return Promise.reject(new Error(`order test: unknown call ${kind}`));
  if (!(now < ORDER_TEST_UNTIL)) return Promise.reject(new Error('order test mode has expired'));
  const t = ctx.orderTest;
  if (!t || !t.token || !t.ltp) return Promise.reject(new Error('order test: not armed'));
  if (t.fill) {
    // OWNER-TRIGGERED FILL TEST: near-market and MARKET allowed, but only
    // 1 lot of the one GOLDPETAL contract, only orders tagged WMSF…
    if (kind === 'place') {
      if (body.exchange !== 'MCX' || Number(body.symboltoken) !== t.token) return Promise.reject(new Error('fill test: wrong contract'));
      if (Number(body.quantityinlot) !== 1) return Promise.reject(new Error('fill test: quantity must be 1 lot'));
      if (!/^WMSF/.test(String(body.tag ?? ''))) return Promise.reject(new Error('fill test: tag must start WMSF'));
    }
    return rawPost(ctx, path, body);
  }
  if (kind === 'place') {
    if (body.exchange !== 'MCX' || Number(body.symboltoken) !== t.token) return Promise.reject(new Error('order test: wrong contract'));
    if (Number(body.quantityinlot) !== 1) return Promise.reject(new Error('order test: quantity must be 1 lot'));
    if (String(body.ordertype).toUpperCase() === 'MARKET') return Promise.reject(new Error('order test: MARKET orders are never sent'));
  }
  if (kind === 'place' || kind === 'modify') {
    const px = Number(kind === 'place' ? body.price : body.newprice);
    const trg = Number(kind === 'place' ? body.triggerprice : body.newtriggerprice) || 0;
    const far = (v) => v === 0 || Math.abs(v - t.ltp) / t.ltp >= MIN_DISTANCE;
    if (!far(px) || !far(trg)) return Promise.reject(new Error(`order test: price/trigger too close to market (<${MIN_DISTANCE * 100}%)`));
  }
  return rawPost(ctx, path, body);
}

function rawPost(ctx, path, body) {
  const u = new URL(CFG.moslBase + path);
  const mod = u.protocol === 'https:' ? https : http;
  const payload = JSON.stringify(body);
  const headers = { ...buildHeaders(ctx), 'Content-Length': String(Buffer.byteLength(payload)) };
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const req = mod.request({
      method: 'POST', hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, headers, agent: ctx.agent, family: 4, timeout: MOSL_CALL_TIMEOUT_MS,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const ms = Date.now() - t0;
        let json = null;
        try { json = JSON.parse(text); } catch { /* keep raw */ }
        resolve({ http: res.statusCode ?? 0, ms, json, raw: json ? undefined : text.slice(0, 300) });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function getText(url) {
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.get({ hostname: u.hostname, port: u.port || undefined, path: u.pathname, family: 4, timeout: 5000 }, (res) => {
      let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve(s.trim()));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// Strip anything token-like before it leaves this process.
export function scrub(o) {
  if (o === null || typeof o !== 'object') return o;
  if (Array.isArray(o)) return o.map(scrub);
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    out[k] = /token|secret|password|totp|2fa|apikey/i.test(k) ? '[hidden]' : scrub(v);
  }
  return out;
}
const brief = (r) => ({ http: r.http, ms: r.ms, status: r.json?.status ?? null,
  message: r.json?.message ?? r.raw ?? null, errorcode: r.json?.errorcode ?? null });
const stats = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return { n: s.length, min: s[0], median: s[Math.floor(s.length / 2)], max: s[s.length - 1], all: a };
};

// ── One probe run ───────────────────────────────────────────────────────────
export async function runProbe(trigger = {}) {
  const tReceived = Date.now();
  const timings = { received_at: new Date(tReceived).toISOString() };
  if (Number.isFinite(Number(trigger.t))) timings.wake_ms = tReceived - Number(trigger.t);
  const reps = Math.min(20, Math.max(1, Number(trigger.reps) || 5));
  const report = { version: VERSION, read_only: true, reps };
  let step = 'prepare';
  const ctx = { agent: agentFor(CFG.moslBase), apiKey: '', apiSecret: '', clientId: '', publicIp: '0.0.0.0', authToken: '', accessToken: '' };

  try {
    try { ctx.publicIp = await getText(CFG.ipUrl); } catch { /* keep 0.0.0.0 */ }
    report.droplet_public_ip = ctx.publicIp;

    // 1) Prepared login from Supabase (memory only)
    const prep = await callEf({ mode: 'relay_prepare' });
    timings.prepare_ms = prep.ms;
    if (prep.status !== 200 || !prep.json?.ok) {
      report.prepare = { http: prep.status, error: prep.json?.error ?? prep.err ?? null, missing: prep.json?.missing ?? null };
      return { ok: false, step, timings, report };
    }
    const p = prep.json;
    Object.assign(ctx, { apiKey: p.apiKey, apiSecret: p.apiSecret, clientId: p.clientId });

    // 2) Login
    step = 'login';
    const login = await moslPost(ctx, '/rest/login/v7/authdirectapi', { userid: p.clientId, password: p.pwHash, '2FA': p.twoFA, totp: p.totp });
    timings.login_ms = login.ms;
    report.login = brief(login);
    if (login.json?.status !== 'SUCCESS' || !login.json?.AuthToken) {
      report.login_response_fields = login.json ? Object.keys(login.json) : null;
      return { ok: false, step, timings, report };
    }
    ctx.authToken = login.json.AuthToken;

    step = 'access_token';
    const at = await moslPost(ctx, '/rest/login/v1/getaccesstoken', { clientcode: '' });
    timings.get_access_ms = at.ms;
    report.get_access = brief(at);
    if (at.json?.accesstoken) ctx.accessToken = at.json.accesstoken;

    // 3) Reads
    step = 'reads';
    const prof = await moslPost(ctx, '/rest/login/v5/getprofile', { clientcode: '' });
    timings.profile_ms = prof.ms;
    report.profile = { ...brief(prof), fields: prof.json?.data ? Object.keys(prof.json.data) : null,
      segments: prof.json?.data?.exchanges ?? prof.json?.data?.products ?? null };

    const ms = await moslPost(ctx, '/rest/report/v3/getreportmarginsummary', { clientcode: '' });
    timings.margin_ms = ms.ms;
    report.margin_summary = { ...brief(ms), rows: Array.isArray(ms.json?.data) ? ms.json.data.length : null,
      sample: Array.isArray(ms.json?.data) ? scrub(ms.json.data.slice(0, 6)) : scrub(ms.json?.data ?? null) };

    const ob = await moslPost(ctx, '/rest/book/v5/getorderbook', { clientcode: '', dateandtime: '' });
    timings.order_book_ms = ob.ms;
    report.order_book = { ...brief(ob), count: Array.isArray(ob.json?.data) ? ob.json.data.length : 0,
      fields: Array.isArray(ob.json?.data) && ob.json.data[0] ? Object.keys(ob.json.data[0]) : null };

    const pos = await moslPost(ctx, '/rest/book/v4/getposition', { clientcode: '' });
    timings.positions_ms = pos.ms;
    report.positions = { ...brief(pos), count: Array.isArray(pos.json?.data) ? pos.json.data.length : 0,
      fields: Array.isArray(pos.json?.data) && pos.json.data[0] ? Object.keys(pos.json.data[0]) : null };

    const tb = await moslPost(ctx, '/rest/book/v4/gettradebook', { clientcode: '' });
    timings.trade_book_ms = tb.ms;
    report.trade_book = { ...brief(tb), count: Array.isArray(tb.json?.data) ? tb.json.data.length : 0 };

    // 4) MCX contract list → our contracts
    step = 'instruments';
    const inst = await moslPost(ctx, '/rest/report/v3/getscripsbyexchangename', { clientcode: '', exchangename: 'MCX' });
    timings.instruments_ms = inst.ms;
    const rows = Array.isArray(inst.json?.data) ? inst.json.data : [];
    const nameOf = (r) => String(r.scripname ?? r.scripshortname ?? r.symbol ?? r.name ?? '');
    const matches = rows.filter((r) => {
      const n = nameOf(r).toUpperCase();
      const isFut = /FUT/i.test(String(r.instrumentname ?? r.instrumenttype ?? n));
      return isFut && WANT.some((w) => new RegExp(`^${w}\\b`).test(n));
    });
    report.mcx_instruments = {
      ...brief(inst), total_rows: rows.length, fields: rows[0] ? Object.keys(rows[0]) : null,
      matches: matches.slice(0, 40).map((r) => ({
        name: nameOf(r), scripcode: r.scripcode ?? r.symboltoken ?? null,
        lot: r.marketlot ?? r.lotsize ?? null, tick: r.ticksize ?? null,
        expiry: r.expirydate ?? null, instrument: r.instrumentname ?? null, maxqty: r.maxqtyperorder ?? null,
      })),
    };
    rows.length = 0;   // free the big list before the latency loop

    // 5) One LTP + timed repeats (latency of a warm Droplet → MOSL call)
    step = 'latency';
    const smic = matches.find((r) => /^SILVERMIC\b/i.test(nameOf(r)));
    const code = smic ? Number(smic.scripcode ?? smic.symboltoken) : null;
    const ltpMs = [], obMs = [];
    let firstLtp = null;
    for (let i = 0; i < reps; i++) {
      if (code) {
        const l = await moslPost(ctx, '/rest/report/v3/getltpdata', { clientcode: '', exchange: 'MCX', scripcode: code });
        ltpMs.push(l.ms);
        if (!firstLtp) firstLtp = l;
      }
      const o = await moslPost(ctx, '/rest/book/v5/getorderbook', { clientcode: '', dateandtime: '' });
      obMs.push(o.ms);
    }
    report.ltp_silvermic = firstLtp
      ? { ...brief(firstLtp), contract: nameOf(smic), scripcode: code, data: scrub(firstLtp.json?.data ?? null), note: 'MOSL prices are in paisa — divide by 100' }
      : { skipped: 'no SILVERMIC future found in MCX list' };
    timings.ltp_repeat_ms = stats(ltpMs);
    timings.order_book_repeat_ms = stats(obMs);
    step = 'done';
    timings.total_ms = Date.now() - tReceived;
    return { ok: true, step, timings, report };
  } catch (e) {
    report.error = String(e?.message ?? e).slice(0, 300);
    timings.total_ms = Date.now() - tReceived;
    return { ok: false, step, timings, report };
  } finally {
    ctx.agent.destroy();
    ctx.authToken = ''; ctx.accessToken = ''; ctx.apiKey = ''; ctx.apiSecret = '';
  }
}

// ── Order test run (far-from-market orders; see ORDER TEST MODE above) ──────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OPEN_STATUSES = /^(sent|confirm|partial|unknown)$/i;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ddmmmyyyy = (d) => `${String(d.getUTCDate()).padStart(2, '0')}-${MON[d.getUTCMonth()]}-${d.getUTCFullYear()}`;

// loginKey (Multi-Account Logins Phase 3, 1.7.0): which MOSL account to log in — its login_key
// in the account records (VB = Vikash, VEINS = Veins). mosl-probe picks that account's secrets
// (MOSL_<KEY>_*). No key = mosl-probe's default ('VB').
async function loginCtx(timings, report, loginKey) {
  const ctx = { agent: agentFor(CFG.moslBase), apiKey: '', apiSecret: '', clientId: '', publicIp: '0.0.0.0', authToken: '', accessToken: '' };
  try { ctx.publicIp = await getText(CFG.ipUrl); } catch { /* keep */ }
  const prep = await callEf(loginKey ? { mode: 'relay_prepare', login_key: loginKey } : { mode: 'relay_prepare' });
  timings.prepare_ms = prep.ms;
  if (prep.status !== 200 || !prep.json?.ok) {
    // Names of missing settings only (never values) — so the morning email says what to add.
    const why = prep.json?.error ? `: ${String(prep.json.error).slice(0, 120)}` : '';
    const miss = Array.isArray(prep.json?.missing) && prep.json.missing.length ? ` (missing: ${prep.json.missing.slice(0, 8).join(', ')})` : '';
    throw new Error(`prepare failed (http ${prep.status})${why}${miss}`);
  }
  const p = prep.json;
  Object.assign(ctx, { apiKey: p.apiKey, apiSecret: p.apiSecret, clientId: p.clientId });
  const login = await moslPost(ctx, '/rest/login/v7/authdirectapi', { userid: p.clientId, password: p.pwHash, '2FA': p.twoFA, totp: p.totp });
  timings.login_ms = login.ms;
  report.login = brief(login);
  if (login.json?.status !== 'SUCCESS' || !login.json?.AuthToken) throw new Error('login failed');
  ctx.authToken = login.json.AuthToken;
  const at = await moslPost(ctx, '/rest/login/v1/getaccesstoken', { clientcode: '' });
  if (at.json?.accesstoken) ctx.accessToken = at.json.accesstoken;
  return ctx;
}

// Expiry date from the contract name ("GOLDPETAL 30-NOV-2026") — epoch-free, so no unit guessing.
const MONIDX = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
export function expiryFromName(name) {
  const m = /(\d{1,2})-([A-Za-z]{3})-(\d{4})/.exec(String(name ?? ''));
  if (!m || MONIDX[m[2].toUpperCase()] == null) return null;
  return Date.UTC(Number(m[3]), MONIDX[m[2].toUpperCase()], Number(m[1]), 18, 30);   // end of that day in IST
}

const CONTRACT_CACHE = new Map();
export const clearContractCache = () => CONTRACT_CACHE.clear();   // tests
async function pickTestContract(ctx, trigger, report, timings, opts = {}) {
    const want = TEST_CONTRACTS.includes(String(trigger.contract).toUpperCase()) ? String(trigger.contract).toUpperCase() : 'SILVERMIC';
    // The whole-MCX contract list takes ~15 s to download — keep this contract's rows for 20 min (27-Nov:
    // every test run waited on it, so the tab often showed "still running"). The price is always read fresh.
    let futs = opts.cache ? CONTRACT_CACHE.get(want) : null;
    if (futs && Date.now() - futs.at < 20 * 60_000) { futs = futs.rows; timings.instruments_ms = 0; }
    else {
      const inst = await moslPost(ctx, '/rest/report/v3/getscripsbyexchangename', { clientcode: '', exchangename: 'MCX' });
      timings.instruments_ms = inst.ms;
      const rows = Array.isArray(inst.json?.data) ? inst.json.data : [];
      futs = rows.filter((r) => new RegExp(`^${want}\\b`, 'i').test(String(r.scripname ?? '')) && /^FUT/i.test(String(r.instrumentname ?? '')))
        .sort((a, b) => Number(a.expirydate) - Number(b.expirydate));
      rows.length = 0;
      if (opts.cache && futs.length) CONTRACT_CACHE.set(want, { at: Date.now(), rows: futs });
    }
    // opts.minDays: skip a contract expiring within that many days (27-Nov: the Nov GOLDPETAL expiring
    // Mon 30-Nov was picked — wrong contract for carry-over tests, and its listed band was already stale).
    const minDays = Number(opts.minDays) || 0;
    const c = futs.find((r) => { const e = expiryFromName(r.scripname); return !minDays || (e != null && e - Date.now() >= minDays * 86400_000); });
    if (!c) throw new Error(`no ${want} future found${minDays ? ` expiring ${minDays}+ days out` : ''}`);
    const token = Number(c.scripcode);
    const tick = Number(c.ticksize) || 1;
    const ltpRes = await moslPost(ctx, '/rest/report/v3/getltpdata', { clientcode: '', exchange: 'MCX', scripcode: token });
    const ltp = Number(ltpRes.json?.data?.ltp) / 100;
    if (!(ltp > 0)) throw new Error('no LTP');
    // Circuit limits: the contract list may give rupees or paisa — normalise against LTP.
    const norm = (v) => { v = Number(v); if (!(v > 0)) return null; return v > ltp * 10 ? v / 100 : v; };
    const lcl = norm(c.lowercircuitprice) ?? ltp * 0.97;
    const ucl = norm(c.uppercircuitprice) ?? ltp * 1.03;
    const rt = (v) => Math.round(v / tick) * tick;
    const farBuy = rt(ltp - TOWARD_CIRCUIT * (ltp - lcl));    // 90% of the way down to the lower limit
    const farSell = rt(ltp + TOWARD_CIRCUIT * (ucl - ltp));   // 90% of the way up to the upper limit
    report.contract = { name: c.scripname, scripcode: token, lot: c.marketlot, tick, ltp, lcl, ucl, farBuy, farSell,
      raw_circuits: { lower: c.lowercircuitprice, upper: c.uppercircuitprice }, maxqty: c.maxqtyperorder, algoid: c.algoid ?? null };
    const buyOk = farBuy - 20 * tick >= lcl && farBuy <= ltp * (1 - MIN_DISTANCE);
    const sellOk = farSell + 20 * tick <= ucl && farSell >= ltp * (1 + MIN_DISTANCE);
    report.contract.below_market_ok = buyOk; report.contract.above_market_ok = sellOk;
    if (!(ltp >= lcl && ltp <= ucl)) report.contract.band_note = 'price is outside the listed daily band — the band has widened since the list was made';
    if (opts.lenient) {
      // Campaign: one side is enough. Orders on a side that is not usable are refused by campaignCheck
      // (never placed nearer than 2%), and the step shows why.
      if (!buyOk && !sellOk) throw new Error('daily price band too narrow on both sides for a safe far-from-market test');
    } else {
      if (farBuy - 20 * tick < lcl || farSell + 20 * tick > ucl) throw new Error('stop buffer would cross the daily price limit');
      if (farBuy > ltp * (1 - MIN_DISTANCE) || farSell < ltp * (1 + MIN_DISTANCE)) throw new Error('daily price band too narrow for a safe far-from-market test');
    }
    ctx.orderTest = { token, ltp };
    return { token, tick, ltp, lcl, ucl, farBuy, farSell, rt };
}

export async function runOrderTest(trigger = {}) {
  const t0 = Date.now();
  const timings = {};
  const report = { version: VERSION, mode: 'order_test', cases: [] };
  let step = 'login';
  let ctx = null;
  const placed = [];   // uniqueorderids we created
  try {
    if (!(Date.now() < ORDER_TEST_UNTIL)) throw new Error('order test mode has expired');
    ctx = await loginCtx(timings, report);

    // 1) Pick the contract + far-from-market prices
    step = 'contract';
    const { token, tick, ltp, farBuy, farSell, rt } = await pickTestContract(ctx, trigger, report, timings);

    // 2) Place the test matrix (all far from market; MARKET is never sent)
    step = 'place';
    const gtd = ddmmmyyyy(new Date(Date.now() + 7 * 86400_000));
    const base = { clientcode: '', exchange: 'MCX', symboltoken: token, quantityinlot: 1, disclosedquantity: 0, amoorder: 'N', algoid: '', goodtilldate: '', participantcode: '' };
    const cases = [
      { id: 'T01', note: 'LIMIT BUY, DAY', o: { buyorsell: 'BUY', ordertype: 'LIMIT', producttype: 'NORMAL', orderduration: 'DAY', price: farBuy, triggerprice: 0 } },
      { id: 'T02', note: 'LIMIT SELL, DAY', o: { buyorsell: 'SELL', ordertype: 'LIMIT', producttype: 'NORMAL', orderduration: 'DAY', price: farSell, triggerprice: 0 } },
      { id: 'T03', note: 'STOP-LIMIT SELL (trigger below market)', o: { buyorsell: 'SELL', ordertype: 'STOPLOSS', producttype: 'NORMAL', orderduration: 'DAY', price: rt(farBuy - 20 * tick), triggerprice: farBuy } },
      { id: 'T04', note: 'STOP-LIMIT BUY (trigger above market)', o: { buyorsell: 'BUY', ordertype: 'STOPLOSS', producttype: 'NORMAL', orderduration: 'DAY', price: rt(farSell + 20 * tick), triggerprice: farSell } },
      { id: 'T05', note: 'SL-M attempt A: STOPLOSS with price 0', o: { buyorsell: 'SELL', ordertype: 'STOPLOSS', producttype: 'NORMAL', orderduration: 'DAY', price: 0, triggerprice: farBuy } },
      { id: 'T06', note: 'SL-M attempt B: ordertype "SL-M"', o: { buyorsell: 'SELL', ordertype: 'SL-M', producttype: 'NORMAL', orderduration: 'DAY', price: 0, triggerprice: farBuy } },
      { id: 'T07', note: 'LIMIT BUY, GTC (carry-over)', o: { buyorsell: 'BUY', ordertype: 'LIMIT', producttype: 'NORMAL', orderduration: 'GTC', price: farBuy, triggerprice: 0 } },
      { id: 'T08', note: `LIMIT BUY, GTD ${gtd} (carry-over)`, o: { buyorsell: 'BUY', ordertype: 'LIMIT', producttype: 'NORMAL', orderduration: 'GTD', price: farBuy, triggerprice: 0, goodtilldate: gtd } },
      { id: 'T09', note: 'STOP-LIMIT SELL, GTC (carry-over stop)', o: { buyorsell: 'SELL', ordertype: 'STOPLOSS', producttype: 'NORMAL', orderduration: 'GTC', price: rt(farBuy - 20 * tick), triggerprice: farBuy } },
      { id: 'T10', note: 'LIMIT BUY, IOC', o: { buyorsell: 'BUY', ordertype: 'LIMIT', producttype: 'NORMAL', orderduration: 'IOC', price: farBuy, triggerprice: 0 } },
      { id: 'T11', note: 'LIMIT BUY, VALUEPLUS (intraday)', o: { buyorsell: 'BUY', ordertype: 'LIMIT', producttype: 'VALUEPLUS', orderduration: 'DAY', price: farBuy, triggerprice: 0 } },
    ];
    for (const k of cases) {
      const body = { ...base, ...k.o, tag: `WMST${k.id}` };
      let r;
      try { r = await transPost(ctx, 'place', body); }
      catch (e) { report.cases.push({ id: k.id, note: k.note, blocked_locally: String(e.message) }); continue; }
      const uid = r.json?.uniqueorderid || null;
      if (uid) placed.push(uid);
      report.cases.push({ id: k.id, note: k.note, request: body, ms: r.ms, http: r.http,
        status: r.json?.status ?? null, message: r.json?.message ?? r.raw ?? null, errorcode: r.json?.errorcode ?? null, uniqueorderid: uid });
      await sleep(150);
    }

    // 3) What the books say about them
    step = 'books';
    await sleep(2000);
    const ob1 = await moslPost(ctx, '/rest/book/v5/getorderbook', { clientcode: '', dateandtime: '' });
    const mine = (d) => (Array.isArray(d) ? d.filter((o) => placed.includes(o.uniqueorderid)) : []);
    report.order_book_after_place = { ms: ob1.ms, status: ob1.json?.status, message: ob1.json?.message, rows: mine(ob1.json?.data) };
    report.order_book_all_count = Array.isArray(ob1.json?.data) ? ob1.json.data.length : 0;
    report.order_detail = [];
    for (const uid of placed) {
      const d = await moslPost(ctx, '/rest/book/v5/getorderdetailbyuniqueorderid', { clientcode: '', uniqueorderid: uid });
      report.order_detail.push({ uniqueorderid: uid, ms: d.ms, status: d.json?.status, message: d.json?.message, data: d.json?.data ?? null });
    }
    if (placed[0]) {
      const td = await moslPost(ctx, '/rest/book/v4/gettradedetailbyuniqueorderid', { clientcode: '', uniqueorderid: placed[0] });
      report.trade_detail_sample = { ms: td.ms, status: td.json?.status, message: td.json?.message, data: td.json?.data ?? null };
    }

    // 4) Modify one open order (needs lastmodifiedtime + qtytradedtoday from the book)
    step = 'modify';
    const openRows = report.order_book_after_place.rows.filter((o) => OPEN_STATUSES.test(String(o.orderstatus)));
    const target = openRows.find((o) => /LIMIT/i.test(o.ordertype) && /BUY/i.test(o.buyorsell)) ?? openRows[0];
    if (target) {
      const tRead = Date.now();
      const fresh = await moslPost(ctx, '/rest/book/v5/getorderdetailbyuniqueorderid', { clientcode: '', uniqueorderid: target.uniqueorderid });
      const row = (Array.isArray(fresh.json?.data) ? fresh.json.data[0] : fresh.json?.data) ?? target;
      const isStop = /STOP/i.test(target.ordertype);
      const body = {
        clientcode: '', uniqueorderid: target.uniqueorderid,
        newordertype: String(target.ordertype).toUpperCase(), neworderduration: String(target.orderduration || 'DAY').toUpperCase(),
        newquantityinlot: 1, newdisclosedquantity: 0,
        newprice: isStop ? Number(target.price) - 5 * tick : rt(Number(target.price) - 10 * tick),
        newtriggerprice: isStop ? Number(target.triggerprice) - 5 * tick : 0,
        newgoodtilldate: '', lastmodifiedtime: row.lastmodifiedtime ?? target.lastmodifiedtime, qtytradedtoday: Number(row.qtytradedtoday ?? 0),
      };
      let m;
      try { m = await transPost(ctx, 'modify', body); } catch (e) { m = { ms: 0, json: { status: 'BLOCKED', message: e.message } }; }
      report.modify = { target: target.uniqueorderid, request: body, read_ms: fresh.ms, modify_ms: m.ms, read_plus_modify_ms: Date.now() - tRead,
        status: m.json?.status, message: m.json?.message ?? m.raw ?? null, errorcode: m.json?.errorcode ?? null };
      await sleep(1000);
      const after = await moslPost(ctx, '/rest/book/v5/getorderdetailbyuniqueorderid', { clientcode: '', uniqueorderid: target.uniqueorderid });
      report.modify.after = after.json?.data ?? null;
    } else {
      report.modify = { skipped: 'no order stayed open (all rejected?)' };
    }

    // 5) Cancel everything still open
    step = 'cancel';
    report.cancel = [];
    const ob2 = await moslPost(ctx, '/rest/book/v5/getorderbook', { clientcode: '', dateandtime: '' });
    for (const o of mine(ob2.json?.data)) {
      if (!OPEN_STATUSES.test(String(o.orderstatus))) continue;
      const r = await transPost(ctx, 'cancel', { clientcode: '', uniqueorderid: o.uniqueorderid }).catch((e) => ({ ms: 0, json: { status: 'BLOCKED', message: e.message } }));
      report.cancel.push({ uniqueorderid: o.uniqueorderid, tag: o.tag, ms: r.ms, status: r.json?.status, message: r.json?.message ?? null, errorcode: r.json?.errorcode ?? null });
    }

    // 6) Final state + the other books (for reference fields)
    step = 'final';
    await sleep(1500);
    const ob3 = await moslPost(ctx, '/rest/book/v5/getorderbook', { clientcode: '', dateandtime: '' });
    report.order_book_final = mine(ob3.json?.data).map((o) => ({ uniqueorderid: o.uniqueorderid, orderid: o.orderid, tag: o.tag, ordertype: o.ordertype, orderduration: o.orderduration, orderstatus: o.orderstatus, error: o.error }));
    report.still_open = report.order_book_final.filter((o) => OPEN_STATUSES.test(String(o.orderstatus))).map((o) => o.uniqueorderid);
    const tb = await moslPost(ctx, '/rest/book/v4/gettradebook', { clientcode: '' });
    report.trade_book = { status: tb.json?.status, message: tb.json?.message, count: Array.isArray(tb.json?.data) ? tb.json.data.length : 0 };
    const pd = await moslPost(ctx, '/rest/book/v4/getpositiondetail', { clientcode: '' });
    report.position_detail = { status: pd.json?.status, message: pd.json?.message, data: Array.isArray(pd.json?.data) ? pd.json.data.slice(0, 5) : pd.json?.data ?? null };
    step = 'done';
    timings.total_ms = Date.now() - t0;
    return { ok: report.still_open.length === 0, step, timings, report };
  } catch (e) {
    report.error = String(e?.message ?? e).slice(0, 300);
    // Safety net: try to cancel anything we placed
    if (ctx && placed.length) {
      report.emergency_cancel = [];
      for (const uid of placed) {
        const r = await transPost(ctx, 'cancel', { clientcode: '', uniqueorderid: uid }).catch((er) => ({ json: { status: 'ERR', message: er.message } }));
        report.emergency_cancel.push({ uid, status: r.json?.status, message: r.json?.message ?? null });
      }
    }
    timings.total_ms = Date.now() - t0;
    return { ok: false, step, timings, report };
  } finally {
    if (ctx) { ctx.agent.destroy(); ctx.authToken = ''; ctx.accessToken = ''; ctx.apiKey = ''; ctx.apiSecret = ''; }
  }
}

// ── Overnight carry-over test + status + cleanup ────────────────────────────
// overnight_place : leave GTC/GTD orders (tag WMSO..) far from market on the
//                   chosen contract, to see if they survive the close.
// order_status    : read-only — every order with a WMS test tag, plus books.
// cancel_tests    : cancel every OPEN order carrying a WMS test tag (only those).
const pickRow = (o) => ({ uniqueorderid: o.uniqueorderid, orderid: o.orderid, tag: o.tag, symbol: o.symbol, buyorsell: o.buyorsell,
  ordertype: o.ordertype, orderduration: o.orderduration, goodtilldate: o.goodtilldate, price: o.price, triggerprice: o.triggerprice,
  orderstatus: o.orderstatus, error: o.error, entrydatetime: o.entrydatetime, lastmodifiedtime: o.lastmodifiedtime,
  recordinserttime: o.recordinserttime, totalqtytraded: o.totalqtytraded, averageprice: o.averageprice, algoid: o.algoid });

export async function runOrderMode(trigger = {}) {
  const t0 = Date.now();
  const timings = {};
  const mode = String(trigger.mode);
  const report = { version: VERSION, mode, now_utc: new Date().toISOString() };
  let step = 'login';
  let ctx = null;
  try {
    ctx = await loginCtx(timings, report);
    if (mode === 'overnight_place') {
      if (!(Date.now() < ORDER_TEST_UNTIL)) throw new Error('order test mode has expired');
      step = 'contract';
      const { token, tick, farBuy, farSell, rt } = await pickTestContract(ctx, trigger, report, timings);
      step = 'place';
      const gtd = ddmmmyyyy(new Date(Date.now() + 7 * 86400_000));
      const base = { clientcode: '', exchange: 'MCX', symboltoken: token, quantityinlot: 1, disclosedquantity: 0, amoorder: 'N', algoid: '', participantcode: '', producttype: 'NORMAL' };
      const k = String(trigger.contract || 'SILVERMIC').toUpperCase().slice(0, 2);   // SI / GO
      const cases = [
        { tag: `WMSO${k}1`, note: 'GTC LIMIT BUY far below (like a target/entry)', o: { buyorsell: 'BUY', ordertype: 'LIMIT', orderduration: 'GTC', price: farBuy, triggerprice: 0, goodtilldate: '' } },
        { tag: `WMSO${k}2`, note: 'GTC STOP-LIMIT BUY far above (like a short\'s stop)', o: { buyorsell: 'BUY', ordertype: 'STOPLOSS', orderduration: 'GTC', price: rt(farSell + 20 * tick), triggerprice: farSell, goodtilldate: '' } },
        { tag: `WMSO${k}3`, note: `GTD ${gtd} LIMIT BUY far below`, o: { buyorsell: 'BUY', ordertype: 'LIMIT', orderduration: 'GTD', price: farBuy, triggerprice: 0, goodtilldate: gtd } },
      ];
      report.placed = [];
      for (const cse of cases) {
        const body = { ...base, ...cse.o, tag: cse.tag };
        const r = await transPost(ctx, 'place', body).catch((e) => ({ ms: 0, json: { status: 'BLOCKED', message: e.message } }));
        report.placed.push({ tag: cse.tag, note: cse.note, request: body, ms: r.ms, status: r.json?.status, message: r.json?.message ?? r.raw ?? null, errorcode: r.json?.errorcode ?? null, uniqueorderid: r.json?.uniqueorderid ?? null });
        await sleep(200);
      }
      await sleep(2000);
    }
    step = 'books';
    const ob = await moslPost(ctx, '/rest/book/v5/getorderbook', { clientcode: '', dateandtime: '' });
    const all = Array.isArray(ob.json?.data) ? ob.json.data : [];
    report.order_book_status = { status: ob.json?.status, message: ob.json?.message, total_rows: all.length };
    report.test_orders = all.filter((o) => TAG_RE.test(String(o.tag ?? ''))).map(pickRow);
    report.non_test_orders = all.filter((o) => !TAG_RE.test(String(o.tag ?? ''))).map(pickRow);   // e.g. orders placed in the MOSL app
    if (mode === 'cancel_tests') {
      step = 'cancel';
      ctx.orderTest = { token: -1, ltp: 1 };   // arm for cancel only (place/modify still need a real contract)
      report.cancel = [];
      for (const o of all) {
        if (!TAG_RE.test(String(o.tag ?? '')) || !OPEN_STATUSES.test(String(o.orderstatus))) continue;
        const r = await transPost(ctx, 'cancel', { clientcode: '', uniqueorderid: o.uniqueorderid }).catch((e) => ({ ms: 0, json: { status: 'BLOCKED', message: e.message } }));
        report.cancel.push({ uniqueorderid: o.uniqueorderid, tag: o.tag, ms: r.ms, status: r.json?.status, message: r.json?.message ?? null, errorcode: r.json?.errorcode ?? null });
      }
      await sleep(1500);
      const ob2 = await moslPost(ctx, '/rest/book/v5/getorderbook', { clientcode: '', dateandtime: '' });
      report.after_cancel = (Array.isArray(ob2.json?.data) ? ob2.json.data : []).filter((o) => TAG_RE.test(String(o.tag ?? ''))).map(pickRow);
    }
    const tb = await moslPost(ctx, '/rest/book/v4/gettradebook', { clientcode: '' });
    report.trade_book = { status: tb.json?.status, message: tb.json?.message, rows: Array.isArray(tb.json?.data) ? tb.json.data.slice(0, 20) : [] };
    const pos = await moslPost(ctx, '/rest/book/v4/getposition', { clientcode: '' });
    report.positions = { status: pos.json?.status, message: pos.json?.message, rows: Array.isArray(pos.json?.data) ? pos.json.data.slice(0, 20) : [] };
    const pd = await moslPost(ctx, '/rest/book/v4/getpositiondetail', { clientcode: '' });
    report.position_detail = { status: pd.json?.status, message: pd.json?.message, rows: Array.isArray(pd.json?.data) ? pd.json.data.slice(0, 20) : pd.json?.data ?? null };
    step = 'done';
    timings.total_ms = Date.now() - t0;
    return { ok: true, step, timings, report };
  } catch (e) {
    report.error = String(e?.message ?? e).slice(0, 300);
    timings.total_ms = Date.now() - t0;
    return { ok: false, step, timings, report };
  } finally {
    if (ctx) { ctx.agent.destroy(); ctx.authToken = ''; ctx.accessToken = ''; ctx.apiKey = ''; ctx.apiSecret = ''; }
  }
}

// ── OWNER-TRIGGERED END-TO-END FILL TEST (GOLDPETAL, 1 lot) ─────────────────
// Started ONLY by the owner (payload must carry confirm:"I-AUTHORISE-FILL").
// Sequence: market-order attempt → protected-limit entry → wait for fill →
// books/references → SL (stop-limit) + TP (limit) as separate orders →
// bracket-field attempts (far, non-executing) → modify SL → cancel SL/TP →
// protected-limit exit → final books. Any failure after a fill: cancel our
// open orders and exit the 1 lot with a protected limit.
const FILL_CONFIRM = 'I-AUTHORISE-FILL';

async function waitStatus(ctx, uid, ms = 15000) {
  const t0 = Date.now(); const seen = [];
  while (Date.now() - t0 < ms) {
    const d = await moslPost(ctx, '/rest/book/v5/getorderdetailbyuniqueorderid', { clientcode: '', uniqueorderid: uid });
    const row = Array.isArray(d.json?.data) ? d.json.data[0] : d.json?.data;
    const st = String(row?.orderstatus ?? '?');
    if (!seen.length || seen[seen.length - 1].status !== st) seen.push({ at_ms: Date.now() - t0, status: st, exch: row?.orderid ?? null });
    if (/^(traded|rejected|cancel|error)$/i.test(st)) return { row, seen, final: st, waited_ms: Date.now() - t0 };
    await sleep(400);
  }
  return { row: null, seen, final: 'timeout', waited_ms: Date.now() - t0 };
}

export async function runFillTest(trigger = {}) {
  const t0 = Date.now();
  const timings = {};
  const report = { version: VERSION, mode: 'fill_test', steps: [] };
  const log = (name, r, extra = {}) => report.steps.push({ step: name, ms: r?.ms ?? null, status: r?.json?.status ?? null,
    message: r?.json?.message ?? r?.raw ?? null, errorcode: r?.json?.errorcode ?? null, uniqueorderid: r?.json?.uniqueorderid ?? null, ...extra });
  let step = 'login'; let ctx = null; let longOpen = false; const mine = [];
  let P = null;
  const place = async (name, o) => {
    const body = { clientcode: '', exchange: 'MCX', symboltoken: P.token, quantityinlot: 1, disclosedquantity: 0, amoorder: 'N', algoid: '',
      goodtilldate: '', participantcode: '', producttype: 'NORMAL', orderduration: 'DAY', triggerprice: 0, ...o };
    const r = await transPost(ctx, 'place', body).catch((e) => ({ ms: 0, json: { status: 'BLOCKED', message: e.message } }));
    if (r.json?.uniqueorderid) mine.push(r.json.uniqueorderid);
    log(name, r, { request: body });
    return r.json?.uniqueorderid ?? null;
  };
  const exitLong = async (why) => {
    const ltpR = await moslPost(ctx, '/rest/report/v3/getltpdata', { clientcode: '', exchange: 'MCX', scripcode: P.token });
    const l = Number(ltpR.json?.data?.ltp) / 100 || P.ltp;
    const uid = await place(`exit (${why})`, { buyorsell: 'SELL', ordertype: 'LIMIT', price: P.rt(Math.max(P.lcl, l * 0.995)), tag: 'WMSFEXIT' });
    if (!uid) return;
    const w = await waitStatus(ctx, uid, 20000);
    report.exit = { uniqueorderid: uid, ...w, row: w.row ? pickRow(w.row) : null };
    if (/^traded$/i.test(w.final)) longOpen = false;
  };
  try {
    if (trigger.confirm !== FILL_CONFIRM) throw new Error('fill test needs the owner confirmation phrase');
    if (!(Date.now() < ORDER_TEST_UNTIL)) throw new Error('order test mode has expired');
    ctx = await loginCtx(timings, report);
    step = 'contract';
    P = await pickTestContract(ctx, { contract: 'GOLDPETAL' }, report, timings);
    ctx.orderTest.fill = true;

    // A) Market order attempt (expected: rejected — no market orders via API)
    step = 'market';
    const mkt = await place('A. MARKET BUY attempt', { buyorsell: 'BUY', ordertype: 'MARKET', price: 0, tag: 'WMSFMKT' });
    let entryUid = null;
    if (mkt) {
      const w = await waitStatus(ctx, mkt, 8000);
      report.market_attempt = { ...w, row: w.row ? pickRow(w.row) : null };
      if (/^traded$/i.test(w.final)) { longOpen = true; entryUid = mkt; }
      else if (w.final === 'timeout') log('cancel pending market attempt', await transPost(ctx, 'cancel', { clientcode: '', uniqueorderid: mkt }));
    }

    // B) Bracket-style attempts — far from market so they cannot fill
    step = 'bracket';
    const b1 = await place('B1. LIMIT BUY far + stoploss/squareoff fields', { buyorsell: 'BUY', ordertype: 'LIMIT', price: P.farBuy, stoploss: P.rt(P.farBuy * 0.01), squareoff: P.rt(P.farBuy * 0.01), trailingstoploss: 0, tag: 'WMSFBR1' });
    const b2 = await place('B2. LIMIT BUY far, ordercategory BRACKET', { buyorsell: 'BUY', ordertype: 'LIMIT', price: P.farBuy, ordercategory: 'BRACKET', stoploss: P.rt(P.farBuy * 0.01), squareoff: P.rt(P.farBuy * 0.01), tag: 'WMSFBR2' });
    await sleep(1500);
    report.bracket_rows = [];
    for (const u of [b1, b2].filter(Boolean)) {
      const d = await moslPost(ctx, '/rest/book/v5/getorderdetailbyuniqueorderid', { clientcode: '', uniqueorderid: u });
      const row = Array.isArray(d.json?.data) ? d.json.data[0] : d.json?.data;
      report.bracket_rows.push(row ? { ...pickRow(row), stoploss: row.stoploss, squareoff: row.squareoff, trailingstoploss: row.trailingstoploss, ordercategory: row.ordercategory, booktype: row.booktype } : null);
      if (row && OPEN_STATUSES.test(String(row.orderstatus))) log(`cancel bracket ${u}`, await transPost(ctx, 'cancel', { clientcode: '', uniqueorderid: u }));
    }

    // C) Protected-limit entry (how AT2 must enter on MOSL)
    if (!longOpen) {
      step = 'entry';
      const tE = Date.now();
      entryUid = await place('C. ENTRY: LIMIT BUY at LTP+0.5% (protected)', { buyorsell: 'BUY', ordertype: 'LIMIT', price: P.rt(Math.min(P.ucl, P.ltp * 1.005)), tag: 'WMSFENT' });
      if (!entryUid) throw new Error('entry not accepted');
      const w = await waitStatus(ctx, entryUid, 15000);
      report.entry = { ...w, row: w.row ? pickRow(w.row) : null, place_to_final_ms: Date.now() - tE };
      if (!/^traded$/i.test(w.final)) {
        log('cancel unfilled entry', await transPost(ctx, 'cancel', { clientcode: '', uniqueorderid: entryUid }));
        throw new Error(`entry did not fill (${w.final})`);
      }
      longOpen = true;
    }
    const fill = Number(report.entry?.row?.averageprice ?? report.market_attempt?.row?.averageprice) || P.ltp;

    // D) Books and references after the fill
    step = 'books_after_fill';
    await sleep(1000);
    const tb = await moslPost(ctx, '/rest/book/v4/gettradebook', { clientcode: '' });
    report.trade_book_after_entry = Array.isArray(tb.json?.data) ? tb.json.data : tb.json;
    const td = await moslPost(ctx, '/rest/book/v4/gettradedetailbyuniqueorderid', { clientcode: '', uniqueorderid: entryUid });
    report.trade_detail_entry = { ms: td.ms, data: td.json?.data ?? td.json };
    const pos = await moslPost(ctx, '/rest/book/v4/getposition', { clientcode: '' });
    report.positions_after_entry = Array.isArray(pos.json?.data) ? pos.json.data : pos.json;
    const pd = await moslPost(ctx, '/rest/book/v4/getpositiondetail', { clientcode: '' });
    report.position_detail_after_entry = Array.isArray(pd.json?.data) ? pd.json.data : pd.json;

    // E) SL + TP as separate orders (1% each side of the fill)
    step = 'sl_tp';
    const slTrig = P.rt(fill * 0.99), slPx = P.rt(fill * 0.987), tpPx = P.rt(fill * 1.01);
    const slUid = await place('E1. SL: STOP-LIMIT SELL (trigger −1%, limit −1.3%)', { buyorsell: 'SELL', ordertype: 'STOPLOSS', price: slPx, triggerprice: slTrig, tag: 'WMSFSL' });
    const tpUid = await place('E2. TP: LIMIT SELL +1%', { buyorsell: 'SELL', ordertype: 'LIMIT', price: tpPx, tag: 'WMSFTP' });
    await sleep(1500);

    // F) Trail the SL (modify), like AT2's trailing stop
    step = 'modify_sl';
    if (slUid) {
      const tM = Date.now();
      const d = await moslPost(ctx, '/rest/book/v5/getorderdetailbyuniqueorderid', { clientcode: '', uniqueorderid: slUid });
      const row = Array.isArray(d.json?.data) ? d.json.data[0] : d.json?.data;
      report.sl_before_modify = row ? pickRow(row) : null;
      if (row && OPEN_STATUSES.test(String(row.orderstatus))) {
        const body = { clientcode: '', uniqueorderid: slUid, newordertype: 'STOPLOSS', neworderduration: 'DAY', newquantityinlot: 1, newdisclosedquantity: 0,
          newprice: P.rt(fill * 0.989), newtriggerprice: P.rt(fill * 0.992), newgoodtilldate: '', lastmodifiedtime: row.lastmodifiedtime, qtytradedtoday: Number(row.qtytradedtoday ?? 0) };
        const m = await transPost(ctx, 'modify', body);
        log('F. MODIFY SL (trail up 0.2%)', m, { request: body, read_ms: d.ms, read_plus_modify_ms: Date.now() - tM });
        await sleep(1000);
        const a = await moslPost(ctx, '/rest/book/v5/getorderdetailbyuniqueorderid', { clientcode: '', uniqueorderid: slUid });
        const ar = Array.isArray(a.json?.data) ? a.json.data[0] : a.json?.data;
        report.sl_after_modify = ar ? pickRow(ar) : null;
      }
    }

    // G) Cancel SL + TP, then exit with a protected limit
    step = 'exit';
    for (const u of [slUid, tpUid].filter(Boolean)) log(`G. cancel ${u === slUid ? 'SL' : 'TP'}`, await transPost(ctx, 'cancel', { clientcode: '', uniqueorderid: u }));
    await sleep(800);
    await exitLong('end of test');

    // H) Final books
    step = 'final';
    await sleep(1500);
    const tb2 = await moslPost(ctx, '/rest/book/v4/gettradebook', { clientcode: '' });
    report.trade_book_final = Array.isArray(tb2.json?.data) ? tb2.json.data : tb2.json;
    const pos2 = await moslPost(ctx, '/rest/book/v4/getposition', { clientcode: '' });
    report.positions_final = Array.isArray(pos2.json?.data) ? pos2.json.data : pos2.json;
    const ob = await moslPost(ctx, '/rest/book/v5/getorderbook', { clientcode: '', dateandtime: '' });
    report.order_book_final = (Array.isArray(ob.json?.data) ? ob.json.data : []).filter((o) => /^WMSF/.test(String(o.tag ?? ''))).map(pickRow);
    report.still_open = report.order_book_final.filter((o) => OPEN_STATUSES.test(String(o.orderstatus))).map((o) => o.uniqueorderid);
    report.position_left_open = longOpen;
    step = 'done';
    timings.total_ms = Date.now() - t0;
    return { ok: !longOpen && report.still_open.length === 0, step, timings, report };
  } catch (e) {
    report.error = String(e?.message ?? e).slice(0, 300);
    if (ctx && P) {
      report.cleanup = [];
      for (const u of mine) {
        const r = await transPost(ctx, 'cancel', { clientcode: '', uniqueorderid: u }).catch((er) => ({ json: { status: 'ERR', message: er.message } }));
        report.cleanup.push({ u, status: r.json?.status, message: r.json?.message ?? null });
      }
      if (longOpen) await exitLong('cleanup after error').catch(() => {});
    }
    report.position_left_open = longOpen;
    timings.total_ms = Date.now() - t0;
    return { ok: false, step, timings, report };
  } finally {
    if (ctx) { ctx.agent.destroy(); ctx.authToken = ''; ctx.accessToken = ''; ctx.apiKey = ''; ctx.apiSecret = ''; }
  }
}

// ── Live order/trade feed watch (read-only + one far, non-executing order) ──
// Connects to MOSL's trade WebSocket from this IPv4, logs in in-band, subscribes
// to order + trade updates, and records every frame for N minutes. Meanwhile
// it places ONE far-from-market GOLDPETAL order and cancels it (to see API-order
// events). The owner can place a trade in the MOSL app during the window to
// see whether app orders appear on the feed and in the API books.
async function wsConnect(url, headers) {
  const { default: WebSocket } = await import('ws');
  return new Promise((resolve) => {
    const frames = [];
    let opened = false;
    const ws = new WebSocket(url, { headers, family: 4, handshakeTimeout: 10000 });
    ws.on('open', () => { opened = true; resolve({ ws, frames, opened: true }); });
    ws.on('error', (e) => { if (!opened) resolve({ ws: null, frames, opened: false, error: String(e?.message ?? e) }); });
    ws.on('unexpected-response', (_req, res) => { if (!opened) resolve({ ws: null, frames, opened: false, error: `HTTP ${res.statusCode}` }); });
  });
}

export async function runWsWatch(trigger = {}) {
  const t0 = Date.now();
  const timings = {};
  const minutes = Math.min(10, Math.max(1, Number(trigger.minutes) || 5));
  const report = { version: VERSION, mode: 'ws_watch', minutes, attempts: [], frames: [] };
  let step = 'login'; let ctx = null; let ws = null; let hb = null;
  try {
    ctx = await loginCtx(timings, report);
    const url = CFG.moslBase.replace(/^http/, 'ws') + '/ws';
    step = 'connect';
    // Try plain first (as MOSL's own SDK does), then with the MOSL User-Agent.
    let conn = null;
    for (const [label, headers] of [['no headers', {}], ['MOSL User-Agent', { 'User-Agent': USER_AGENT }]]) {
      const tC = Date.now();
      conn = await wsConnect(url, headers);
      report.attempts.push({ label, opened: conn.opened, error: conn.error ?? null, ms: Date.now() - tC });
      if (conn.opened) break;
    }
    if (!conn?.opened) throw new Error('could not open the trade WebSocket');
    ws = conn.ws;
    const rec = (dir, data) => {
      if (report.frames.length >= 300) return;
      let parsed = null; try { parsed = JSON.parse(String(data)); } catch { /* raw */ }
      report.frames.push({ t_ms: Date.now() - t0, dir, data: parsed ? scrub(parsed) : String(data).slice(0, 500) });
    };
    let closed = null;
    ws.on('message', (d) => rec('in', d));
    ws.on('close', (code, reason) => { closed = { code, reason: String(reason), at_ms: Date.now() - t0 }; });
    const send = (o) => { ws.send(JSON.stringify(o)); rec('out', JSON.stringify(scrub(o))); };
    send({ clientid: ctx.clientId, authtoken: ctx.authToken, apikey: ctx.apiKey });
    await sleep(500);
    send({ clientid: ctx.clientId, action: 'OrderSubscribe' });
    send({ clientid: ctx.clientId, action: 'TradeSubscribe' });
    hb = setInterval(() => { try { send({ clientid: ctx.clientId, action: 'heartbeat' }); } catch { /* closed */ } }, 30_000);

    // One far, non-executing API order so we see what an API order looks like on the feed.
    step = 'api_order';
    if (Date.now() < ORDER_TEST_UNTIL) {
      const P = await pickTestContract(ctx, { contract: 'GOLDPETAL' }, report, timings);
      const body = { clientcode: '', exchange: 'MCX', symboltoken: P.token, quantityinlot: 1, disclosedquantity: 0, amoorder: 'N', algoid: '', goodtilldate: '', participantcode: '',
        producttype: 'NORMAL', orderduration: 'DAY', buyorsell: 'BUY', ordertype: 'LIMIT', price: P.farBuy, triggerprice: 0, tag: 'WMSTWS1' };
      const r = await transPost(ctx, 'place', body).catch((e) => ({ json: { status: 'BLOCKED', message: e.message } }));
      report.api_order = { placed_at_ms: Date.now() - t0, status: r.json?.status, message: r.json?.message ?? null, uniqueorderid: r.json?.uniqueorderid ?? null };
      await sleep(4000);
      if (r.json?.uniqueorderid) {
        const c = await transPost(ctx, 'cancel', { clientcode: '', uniqueorderid: r.json.uniqueorderid }).catch((e) => ({ json: { status: 'ERR', message: e.message } }));
        report.api_order.cancel = { at_ms: Date.now() - t0, status: c.json?.status, message: c.json?.message ?? null };
      }
    }

    step = 'watch';
    const until = t0 + (Number(trigger.test_seconds) > 0 ? Number(trigger.test_seconds) * 1000 : minutes * 60_000);   // test_seconds: offline tests only
    while (Date.now() < until && !closed) await sleep(1000);
    report.closed = closed;

    step = 'books';
    const ob = await moslPost(ctx, '/rest/book/v5/getorderbook', { clientcode: '', dateandtime: '' });
    const all = Array.isArray(ob.json?.data) ? ob.json.data : [];
    report.non_test_orders = all.filter((o) => !TAG_RE.test(String(o.tag ?? ''))).map(pickRow);
    report.ws_test_order = all.filter((o) => o.tag === 'WMSTWS1').map(pickRow);
    const tb = await moslPost(ctx, '/rest/book/v4/gettradebook', { clientcode: '' });
    report.trade_book = Array.isArray(tb.json?.data) ? tb.json.data : tb.json;
    const pos = await moslPost(ctx, '/rest/book/v4/getposition', { clientcode: '' });
    report.positions = Array.isArray(pos.json?.data) ? pos.json.data : pos.json;
    step = 'done';
    timings.total_ms = Date.now() - t0;
    return { ok: true, step, timings, report };
  } catch (e) {
    report.error = String(e?.message ?? e).slice(0, 300);
    timings.total_ms = Date.now() - t0;
    return { ok: false, step, timings, report };
  } finally {
    if (hb) clearInterval(hb);
    try { ws?.send(JSON.stringify({ clientid: ctx?.clientId, action: 'logout' })); } catch { /* ignore */ }
    try { ws?.close(); } catch { /* ignore */ }
    if (ctx) { ctx.agent.destroy(); ctx.authToken = ''; ctx.accessToken = ''; ctx.apiKey = ''; ctx.apiSecret = ''; }
  }
}

// ── PRICE WATCH (16-Dec-2026) — READ-ONLY test of MOSL's live-price broadcast feed ──
// Question being answered: can MOSL's market-data WebSocket replace / back up Fyers for live prices?
// Protocol copied from MOSL's own Python SDK (github.com/motradingapi/PythonSDK, MOFSLOPENAPI.py):
//   feed  wss://ws1feed.motilaloswal.com/jwebsocket/jwebsocket (binary, little-endian)
//   login 'Q' packet (client code + "VER 2.0"), register 'D' packet per scrip (exchange letter,
//   'C'ash/'D'erivatives, scripcode), reply '1' to heartbeats. Every reply is a run of 30-byte packets:
//   exch(1) scrip(int32) time(int32, secs since 1980-01-01) type(1) body(20).
//   type A = LTP, B–F = depth levels, G = day OHLC + prev close, W = circuit limits, m = open interest, H = index.
// Places NO orders. Records counts, cadence and sample prices only (no secrets) in mosl_relay_runs.
//   select pg_notify('mosl_relay', '{"mode":"price_watch","minutes":3}');
//   optional "scrips":[["NSE","CASH",2885],["MCX","DERIVATIVES",123456]] — default: 2 NSE shares + nearest GOLDM/SILVERM.
const FEED_URL = 'wss://ws1feed.motilaloswal.com/jwebsocket/jwebsocket';
const FEED_VERSION = 'VER 2.0';
const EXCH_LETTER = { NSECD: 'C', NCDEX: 'D', BSEFO: 'G' };
const EXCH_NAME = { N: 'NSE', B: 'BSE', M: 'MCX', D: 'NCDEX', C: 'NSECD', G: 'BSEFO' };
const PKT_TYPE = { A: 'LTP', B: 'depth1', C: 'depth2', D: 'depth3', E: 'depth4', F: 'depth5', G: 'DayOHLC', W: 'DPR', m: 'OI', H: 'Index', 1: 'Heartbeat' };
const MOSL_EPOCH_MS = Date.UTC(1980, 0, 1) - 330 * 60_000;   // feed seconds count from 01-Jan-1980 00:00 IST

export function feedLoginPacket(clientCode, msgType = 'Q') {
  const b = Buffer.alloc(114, 0x20);                       // pack("=cHB15sB30sBBBB10sBBBBB45s")
  let o = 0;
  b.write(msgType, o, 'latin1'); o += 1;
  b.writeUInt16LE(111, o); o += 2;
  b.writeUInt8(clientCode.length, o); o += 1; b.fill(0x20, o, o + 15); b.write(clientCode.slice(0, 15), o, 'latin1'); o += 15;
  b.writeUInt8(clientCode.length, o); o += 1; b.fill(0x20, o, o + 30); b.write(clientCode.slice(0, 30), o, 'latin1'); o += 30;
  for (const v of [1, 1, 1, FEED_VERSION.length]) b.writeUInt8(v, o++);
  b.fill(0x20, o, o + 10); b.write(FEED_VERSION, o, 'latin1'); o += 10;
  for (const v of [0, 0, 0, 0, 1]) b.writeUInt8(v, o++);
  return b;                                                // remaining 45 bytes stay spaces
}
export function feedRegisterPacket(exchange, exchType, scripcode, add = true) {
  const ex = String(exchange).toUpperCase();
  const b = Buffer.alloc(10);                              // pack("=cHcciB")
  b.write('D', 0, 'latin1'); b.writeUInt16LE(7, 1);
  b.write(EXCH_LETTER[ex] ?? ex[0], 3, 'latin1');
  b.write(String(exchType).toUpperCase()[0], 4, 'latin1');
  b.writeInt32LE(Number(scripcode), 5); b.writeUInt8(add ? 1 : 0, 9);
  return b;
}
export function parseFeedPackets(buf) {
  const out = [];
  if (!buf || buf.length % 30 !== 0) return null;
  for (let i = 0; i < buf.length; i += 30) {
    const p = buf.subarray(i, i + 30);
    const ex = String.fromCharCode(p[0]); const scrip = p.readInt32LE(1); const secs = p.readInt32LE(5);
    const t = String.fromCharCode(p[9]); const body = p.subarray(10, 30);
    const f = (k) => Math.round(body.readFloatLE(k) * 100) / 100;
    const n = (k) => body.readInt32LE(k);
    const pk = { ex: EXCH_NAME[ex] ?? ex, scrip, type: PKT_TYPE[t] ?? `?${t}`, at: new Date(MOSL_EPOCH_MS + secs * 1000).toISOString() };
    if (t === 'A') Object.assign(pk, { ltp: f(0), qty: n(4), vol: n(8), atp: f(12), oi: n(16) });
    else if ('BCDEF'.includes(t)) Object.assign(pk, { bid: f(0), bidQty: n(4), ask: f(10), askQty: n(14) });
    else if (t === 'G') Object.assign(pk, { open: f(0), high: f(4), low: f(8), prevClose: f(12) });
    else if (t === 'W') Object.assign(pk, { upper: f(0), lower: f(4) });
    else if (t === 'm') Object.assign(pk, { oi: n(0), oiHigh: n(4), oiLow: n(8) });
    else if (t === 'H') Object.assign(pk, { value: f(0) });
    out.push(pk);
  }
  return out;
}

export async function runPriceWatch(trigger = {}) {
  const t0 = Date.now();
  const timings = {};
  const minutes = Math.min(10, Math.max(1, Number(trigger.minutes) || 3));
  const report = { version: VERSION, mode: 'price_watch', minutes, scrips: [], per_scrip: {}, samples: [], odd_frames: [] };
  let step = 'login'; let ctx = null; let ws = null;
  try {
    ctx = await loginCtx(timings, report, trigger.login_key);
    step = 'limit';
    const lim = await moslPost(ctx, '/rest/report/v3/getbroadcastmaxlimit', { clientcode: '' });
    report.broadcast_limit = scrub(lim.json ?? { http: lim.status });

    step = 'scrips';
    let scrips = Array.isArray(trigger.scrips) ? trigger.scrips.slice(0, 50) : null;
    if (!scrips) {
      scrips = [['NSE', 'CASH', 2885, 'RELIANCE'], ['NSE', 'CASH', 1333, 'HDFCBANK']];
      const inst = await moslPost(ctx, '/rest/report/v3/getscripsbyexchangename', { clientcode: '', exchangename: 'MCX' });
      timings.instruments_ms = inst.ms;
      const rows = Array.isArray(inst.json?.data) ? inst.json.data : [];
      for (const want of ['GOLDM', 'SILVERM']) {
        const c = rows.filter((r) => new RegExp(`^${want}\\b`, 'i').test(String(r.scripname ?? '')) && /^FUT/i.test(String(r.instrumentname ?? '')))
          .sort((a, b) => Number(a.expirydate) - Number(b.expirydate))[0];
        if (c) scrips.push(['MCX', 'DERIVATIVES', Number(c.scripcode), c.scripname]);
      }
      rows.length = 0;
    }
    report.scrips = scrips;

    step = 'connect';
    const tC = Date.now();
    const conn = await wsConnect(FEED_URL, {});
    report.connect = { opened: conn.opened, error: conn.error ?? null, ms: Date.now() - tC };
    if (!conn.opened) throw new Error('could not open the price feed');
    ws = conn.ws;
    let closed = null; let frames = 0; let bytes = 0;
    ws.on('close', (code, reason) => { closed = { code, reason: String(reason).slice(0, 200), at_ms: Date.now() - t0 }; });
    ws.on('message', (data, isBinary) => { try {
      frames++; const buf = Buffer.isBuffer(data) ? data : Buffer.from(data); bytes += buf.length;
      const pkts = parseFeedPackets(buf);
      if (!pkts) {
        if (report.odd_frames.length < 20) report.odd_frames.push({ t_ms: Date.now() - t0, len: buf.length, binary: !!isBinary, text: buf.toString('latin1').replace(/[^\x20-\x7e]/g, '.').slice(0, 160), hex: buf.subarray(0, 40).toString('hex') });
        return;
      }
      for (const pk of pkts) {
        if (pk.type === 'Heartbeat') { try { const h = Buffer.alloc(3); h.write('1', 0, 'latin1'); h.writeUInt16LE(0, 1); ws.send(h); } catch { /* closed */ } }
        const key = `${pk.ex}:${pk.scrip}:${pk.type}`;
        const s = report.per_scrip[key] ??= { n: 0, first_ms: Date.now() - t0, last_ms: 0, gaps: [], last: null };
        const now = Date.now() - t0;
        if (s.n && s.gaps.length < 400) s.gaps.push(now - s.last_ms);
        s.n++; s.last_ms = now; s.last = pk;
        if (report.samples.length < 60) report.samples.push({ t_ms: now, ...pk });
      }
    } catch (e) { report.handler_error ??= String(e?.message ?? e).slice(0, 200); } });
    ws.send(feedLoginPacket(ctx.clientId));
    await sleep(1000);
    for (const [ex, typ, code] of scrips) { ws.send(feedRegisterPacket(ex, typ, code)); await sleep(50); }
    report.registered_at_ms = Date.now() - t0;

    step = 'watch';
    const until = Date.now() + (Number(trigger.test_seconds) > 0 ? Number(trigger.test_seconds) * 1000 : minutes * 60_000);
    while (Date.now() < until && !closed) await sleep(1000);
    report.closed = closed;
    report.totals = { frames, bytes, watch_s: Math.round((Date.now() - t0 - report.registered_at_ms) / 1000) };
    for (const s of Object.values(report.per_scrip)) {
      const g = s.gaps.slice().sort((a, b) => a - b);
      s.gap_median_ms = g.length ? g[Math.floor(g.length / 2)] : null;
      s.gap_max_ms = g.length ? g[g.length - 1] : null;
      delete s.gaps;
    }

    step = 'rest_compare';   // one REST LTP per scrip, to check the feed's price matches
    report.rest_ltp = [];
    for (const [ex, , code] of scrips.slice(0, 6)) {
      const r = await moslPost(ctx, '/rest/report/v3/getltpdata', { clientcode: '', exchange: ex, scripcode: Number(code) });
      report.rest_ltp.push({ ex, scrip: code, ltp: Number(r.json?.data?.ltp) / 100 || null, status: r.json?.status ?? r.status });
    }
    step = 'done';
    timings.total_ms = Date.now() - t0;
    return { ok: true, step, timings, report };
  } catch (e) {
    report.error = String(e?.message ?? e).slice(0, 300);
    timings.total_ms = Date.now() - t0;
    return { ok: false, step, timings, report };
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    if (ctx) { ctx.agent.destroy(); ctx.authToken = ''; ctx.accessToken = ''; ctx.apiKey = ''; ctx.apiSecret = ''; }
  }
}

// ── Daily unattended login (08:01 IST, pg_cron → pg_notify) ─────────────────
// Mirrors the Fyers morning login: log in with TOTP, confirm the session works
// (profile + margin), record the outcome. mosl-probe emails success/failure;
// an 08:20 IST watchdog emails if no successful login was recorded today.
// READ-ONLY. The session is NOT saved anywhere (avoids the "any token" trap).
export async function runDailyLogin(trigger = {}) {
  const t0 = Date.now();
  const timings = {};
  if (Number.isFinite(Number(trigger.t))) timings.wake_ms = t0 - Number(trigger.t);
  // Which MOSL account (Phase 3): the key from the trigger (broker-login → broker_login_notify_mosl(key)).
  const loginKey = /^[A-Z0-9_]{2,20}$/.test(String(trigger.login_key ?? '').toUpperCase()) ? String(trigger.login_key).toUpperCase() : null;
  const report = { version: VERSION, mode: 'daily_login', login_key: loginKey ?? 'VB' };
  let step = 'login'; let ctx = null;
  try {
    ctx = await loginCtx(timings, report, loginKey);
    report.droplet_public_ip = ctx.publicIp;
    report.access_token_ok = !!ctx.accessToken;
    step = 'verify';
    const prof = await moslPost(ctx, '/rest/login/v5/getprofile', { clientcode: '' });
    timings.profile_ms = prof.ms;
    report.profile = { status: prof.json?.status ?? null, message: prof.json?.message ?? null, segments: prof.json?.data?.exchanges ?? null };
    const ms = await moslPost(ctx, '/rest/report/v3/getreportmarginsummary', { clientcode: '' });
    timings.margin_ms = ms.ms;
    const rows = Array.isArray(ms.json?.data) ? ms.json.data : [];
    const comm = rows.find((r) => /Available Margin for Comm/i.test(String(r.particulars ?? '')));
    report.margin_commodity = comm ? Number(comm.amount) : null;
    const ok = prof.json?.status === 'SUCCESS' && ms.json?.status === 'SUCCESS';
    step = ok ? 'done' : 'verify_failed';
    // P2 (Multi-Account Logins, 1.8.0): keep today's session in THIS account's record (mosl-probe
    // relay_session). Sent only to our own Edge Function (HMAC); never logged or recorded here.
    // A failed save does not fail the login — it is reported so it can be fixed.
    if (ok && ctx.authToken) {
      const sv = await callEf({ mode: 'relay_session', login_key: loginKey ?? 'VB', session: ctx.authToken });
      report.session_saved = sv.status === 200 && sv.json?.ok === true;
      if (!report.session_saved) report.session_error = String(sv.json?.error ?? sv.err ?? `http ${sv.status}`).slice(0, 160);
    }
    timings.total_ms = Date.now() - t0;
    return { ok, step, timings, report };
  } catch (e) {
    report.error = String(e?.message ?? e).slice(0, 300);
    timings.total_ms = Date.now() - t0;
    return { ok: false, step, timings, report };
  } finally {
    if (ctx) { ctx.agent.destroy(); ctx.authToken = ''; ctx.accessToken = ''; ctx.apiKey = ''; ctx.apiSecret = ''; }
  }
}

// ── Funds detail (owner request 06-Nov-2026, Broker Order Modal plan) ───────
// ONE-OFF, READ-ONLY: records what MOSL reports about margin + pledged holdings so
// the plan can say exactly which figures the order modal can show. Three report
// calls only (margin summary — all rows, margin detail, DP holding). Never places,
// never stores the session. Account-identifying fields are dropped before recording.
const ACCT_KEY = /dpid|boid|clientcode|clientid|account|pan|mobile|email/i;
function dropAcct(o) {
  if (o === null || typeof o !== 'object') return o;
  if (Array.isArray(o)) return o.map(dropAcct);
  const out = {};
  for (const [k, v] of Object.entries(o)) { if (!ACCT_KEY.test(k)) out[k] = dropAcct(v); }
  return out;
}
export async function runFundsDetail(trigger = {}) {
  const t0 = Date.now();
  const timings = {};
  // login_key (27-Nov-2026): which account to read — e.g. {"mode":"funds_detail","login_key":"VEINS"}. None = mosl-probe's default (VB).
  const loginKey = /^[A-Z0-9_]{2,20}$/.test(String(trigger.login_key ?? '').toUpperCase()) ? String(trigger.login_key).toUpperCase() : null;
  const report = { version: VERSION, mode: 'funds_detail', read_only: true, login_key: loginKey ?? 'VB' };
  let step = 'login'; let ctx = null;
  const rowsOf = (r) => (Array.isArray(r.json?.data) ? r.json.data : r.json?.data ? [r.json.data] : []);
  try {
    ctx = await loginCtx(timings, report, loginKey);
    step = 'reads';
    const ms = await moslPost(ctx, '/rest/report/v3/getreportmarginsummary', { clientcode: '' });
    timings.margin_summary_ms = ms.ms;
    report.margin_summary = { ...brief(ms), rows: dropAcct(rowsOf(ms).map((r) => ({ srno: r.srno, particulars: r.particulars, amount: r.amount }))) };
    const md = await moslPost(ctx, '/rest/report/v3/getreportmargindetail', { clientcode: '' });
    timings.margin_detail_ms = md.ms;
    const mdRows = rowsOf(md);
    report.margin_detail = { ...brief(md), count: mdRows.length, fields: mdRows[0] ? Object.keys(mdRows[0]).filter((k) => !ACCT_KEY.test(k)) : null, rows: dropAcct(mdRows.slice(0, 60)) };
    const dp = await moslPost(ctx, '/rest/report/v3/getdpholding', { clientcode: '' });
    timings.dp_holding_ms = dp.ms;
    const dpRows = rowsOf(dp);
    report.dp_holding = { ...brief(dp), count: dpRows.length, fields: dpRows[0] ? Object.keys(dpRows[0]).filter((k) => !ACCT_KEY.test(k)) : null, rows: dropAcct(dpRows.slice(0, 100)) };
    const ok = ms.json?.status === 'SUCCESS';
    step = ok ? 'done' : 'reads_failed';
    timings.total_ms = Date.now() - t0;
    return { ok, step, timings, report };
  } catch (e) {
    report.error = String(e?.message ?? e).slice(0, 300);
    timings.total_ms = Date.now() - t0;
    return { ok: false, step, timings, report };
  } finally {
    if (ctx) { ctx.agent.destroy(); ctx.authToken = ''; ctx.accessToken = ''; ctx.apiKey = ''; ctx.apiSecret = ''; }
  }
}

// ══ VEINS TEST CAMPAIGN (owner, 27-Nov-2026 — MOSL Order Build Plan v2 §5) ══════════════════
// The ONLY order route in this file that works after 24-Oct: owner-started tests on the VEINS
// MOSL account, GOLDPETAL only, sent from the dev "MOSL (test)" tab through wms-broker-order.
// Locked down in code:
//   - every request must carry a fresh HMAC signature from wms-broker-order (made only after the
//     owner session + order password) — a plain pg_notify cannot place anything here;
//   - self-disables after CAMPAIGN_UNTIL; login key VEINS only; front-month GOLDPETAL only;
//   - never MARKET; 1 lot (2 only for a fill test); our tag WMSV… on every order, and only
//     WMSV-tagged orders are ever modified or cancelled;
//   - without "allow fill" every order must be unable to fill (campaignCheck below);
//   - fill tests always end flat (cleanup exits any open lot with a protected limit).
export const CAMPAIGN_UNTIL = Date.parse('2026-12-12T18:30:00Z');   // Sun 13-Dec-2026 00:00 IST
const CAMPAIGN_KEY = 'VEINS';
const CAMPAIGN_FAR = 0.02;
const CAMPAIGN_TAG = /^WMSV[A-Z0-9]{0,6}$/;
const CAMPAIGN_FRESH_MS = 120_000;

/** The canonical string wms-broker-order signs (keep identical to mosl_test.ts). */
export function campaignCanonical(t) {
  return [String(t.req ?? ''), String(t.action ?? ''), String(t.ts ?? ''), t.allow_fill === true ? '1' : '0', JSON.stringify(t.params ?? {})].join('|');
}
export function campaignSigOk(t, secret = CFG.hmacSecret, now = Date.now()) {
  if (!secret || typeof t?.sig !== 'string' || !/^[0-9a-f]{64}$/.test(t.sig)) return 'missing signature';
  const ts = Number(t.ts);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > CAMPAIGN_FRESH_MS) return 'stale or missing timestamp';
  const want = crypto.createHmac('sha256', secret).update(campaignCanonical(t)).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(want), Buffer.from(t.sig))) return 'bad signature';
  return null;
}

/**
 * The safety rule for ONE order call (pure — unit-tested). C = { token, ltp, allowFill, maxLots }.
 * `row` = the existing order for modify/cancel (side, type, tag). Returns null (ok) or the reason.
 * Without allowFill nothing may be able to fill:
 *   LIMIT BUY ≤ LTP×0.98 · LIMIT SELL ≥ LTP×1.02
 *   STOPLOSS not yet passed (BUY trigger above / SELL trigger below the price): trigger ≥ 2% away
 *   STOPLOSS already passed (BUY trigger ≤ LTP / SELL trigger ≥ LTP): its limit must be unfillable, as a LIMIT
 */
export function campaignCheck(kind, body, C, row = null, now = Date.now()) {
  if (!(now < CAMPAIGN_UNTIL)) return 'test campaign has ended';
  // Cancel only ever removes our own test orders, so it needs no price (works even when no contract is usable).
  if (kind === 'cancel') return row && CAMPAIGN_TAG.test(String(row.tag ?? '')) ? null : 'only WMSV test orders are ever cancelled';
  if (!C || !(C.ltp > 0) || !C.token) return 'campaign not armed';
  const side = String(kind === 'place' ? body.buyorsell : row?.buyorsell ?? '').toUpperCase();
  const type = String(kind === 'place' ? body.ordertype : body.newordertype ?? row?.ordertype ?? '').toUpperCase().replace(/\s+/g, '');
  if (kind === 'modify' && !(row && CAMPAIGN_TAG.test(String(row.tag ?? '')))) return 'only WMSV test orders are ever modified';
  if (kind === 'place') {
    if (body.exchange !== 'MCX' || Number(body.symboltoken) !== C.token) return 'wrong contract (the test GOLDPETAL contract only)';
    if (!CAMPAIGN_TAG.test(String(body.tag ?? ''))) return 'tag must be WMSV + up to 6 letters/digits';
    const lots = Number(body.quantityinlot);
    if (!(lots >= 1 && lots <= (C.maxLots ?? 1)) || !Number.isInteger(lots)) return `quantity must be 1${(C.maxLots ?? 1) > 1 ? '–' + C.maxLots : ''} lot`;
  }
  if (type === 'MARKET' || type === 'SL-M') return 'MARKET / SL-M orders are never sent';
  if (type !== 'LIMIT' && type !== 'STOPLOSS') return `order type ${type || '?'} not allowed`;
  if (side !== 'BUY' && side !== 'SELL') return 'side must be BUY or SELL';
  const px = Number(kind === 'place' ? body.price : body.newprice);
  const trg = Number(kind === 'place' ? body.triggerprice : body.newtriggerprice) || 0;
  if (!(px > 0)) return 'a limit price is required';
  if (C.allowFill) {
    if (Math.abs(px - C.ltp) / C.ltp > 0.03 || (trg && Math.abs(trg - C.ltp) / C.ltp > 0.03)) return 'fill test: prices must stay within 3% of the market';
    return null;
  }
  const l = C.ltp, lo = l * (1 - CAMPAIGN_FAR), hi = l * (1 + CAMPAIGN_FAR);
  const limitSafe = side === 'BUY' ? px <= lo : px >= hi;
  if (type === 'LIMIT') return limitSafe ? null : `limit must be ≥ ${CAMPAIGN_FAR * 100}% away on the non-fill side (BUY below, SELL above the price ${l})`;
  if (!(trg > 0)) return 'a stop needs a trigger price';
  const passed = side === 'BUY' ? trg <= l : trg >= l;
  if (passed) return limitSafe ? null : 'a stop whose trigger is already passed must have an unfillable limit (BUY ≤ −2%, SELL ≥ +2%)';
  const far = Math.abs(trg - l) / l >= CAMPAIGN_FAR;
  if (!far) return `stop trigger must be ≥ ${CAMPAIGN_FAR * 100}% from the price ${l}`;
  if (side === 'BUY' ? px < trg : px > trg) return 'stop limit must be at or beyond the trigger (BUY ≥, SELL ≤)';
  return null;
}

function campaignPost(ctx, kind, body, row = null) {
  const why = campaignCheck(kind, body, ctx.campaign, row);
  if (why) return Promise.resolve({ ms: 0, http: 0, json: { status: 'BLOCKED', message: `blocked by WMS test guard: ${why}` } });
  return rawPost(ctx, TRANS_PATHS[kind], body);
}
const cRow = async (ctx, uid) => {
  const d = await moslPost(ctx, '/rest/book/v5/getorderdetailbyuniqueorderid', { clientcode: '', uniqueorderid: uid });
  const rows = Array.isArray(d.json?.data) ? d.json.data : d.json?.data ? [d.json.data] : [];
  let row = rows[rows.length - 1] ?? null;
  if (row && !row.tag) {   // the detail call may not carry our tag — take it from the order book
    const ob = await moslPost(ctx, '/rest/book/v5/getorderbook', { clientcode: '', dateandtime: '' });
    const b = (Array.isArray(ob.json?.data) ? ob.json.data : []).find((o) => o.uniqueorderid === uid);
    if (b) row = { ...row, tag: b.tag, buyorsell: row.buyorsell ?? b.buyorsell, ordertype: row.ordertype ?? b.ordertype };
  }
  return { ms: d.ms, row, all: rows };
};
const cLtp = async (ctx) => {
  const r = await moslPost(ctx, '/rest/report/v3/getltpdata', { clientcode: '', exchange: 'MCX', scripcode: ctx.campaign.token });
  const v = Number(r.json?.data?.ltp) / 100;
  if (v > 0) ctx.campaign.ltp = v;
  return { ltp: v > 0 ? v : ctx.campaign.ltp, ms: r.ms };
};
const cReply = (r) => ({ ms: r.ms, http: r.http, status: r.json?.status ?? null, message: r.json?.message ?? r.raw ?? null,
  errorcode: r.json?.errorcode ?? null, uniqueorderid: r.json?.uniqueorderid ?? null });

// The order book shows goodtilldate "0" on a DAY order; sending "0" back on modify is refused
// (M01085 "Order Duration and GTD combination does not work", 27-Nov). Only a GTD order carries a date.
export const gtdForModify = (row) => /^GTD$/i.test(String(row?.orderduration ?? '')) && /^\d{1,2}-[A-Za-z]{3}-\d{4}$/.test(String(row?.goodtilldate ?? '')) ? String(row.goodtilldate) : '';

export async function runCampaign(trigger = {}) {
  const t0 = Date.now();
  const timings = {};
  const action = String(trigger.action ?? '');
  const p = (trigger.params && typeof trigger.params === 'object') ? trigger.params : {};
  const report = { version: VERSION, mode: 'veins_test', req: String(trigger.req ?? '').slice(0, 40), action, allow_fill: trigger.allow_fill === true, steps: [] };
  const step = (name, r, extra = {}) => report.steps.push({ step: name, at_ms: Date.now() - t0, ...(r ? cReply(r) : {}), ...extra });
  let stage = 'signature'; let ctx = null; const mine = []; let held = 0;   // held: lots WE bought in this run and still hold
  try {
    const bad = campaignSigOk(trigger);
    if (bad) throw new Error(`refused: ${bad}`);
    if (!(Date.now() < CAMPAIGN_UNTIL)) throw new Error('test campaign has ended');
    stage = 'login';
    ctx = await loginCtx(timings, report, CAMPAIGN_KEY);
    stage = 'contract';
    let P;
    try { P = await pickTestContract(ctx, { contract: 'GOLDPETAL' }, report, timings, { minDays: 7, lenient: true, cache: true }); }
    catch (e) {
      // Read-only and clean-up actions still run without a usable contract (27-Nov: Status failed on it).
      if (!['status', 'scrip', 'cancel', 'cancel_all'].includes(action)) throw e;
      report.contract_error = e.message;
      P = { token: 0, ltp: 0, tick: 1, farBuy: 0, farSell: 0, rt: (v) => v };
    }
    ctx.orderTest = null;   // the expired Oct test path stays shut
    const FILL_ACTIONS = ['round_trip', 'chase', 'pair'];
    const allowFill = trigger.allow_fill === true && FILL_ACTIONS.includes(action);
    ctx.campaign = { token: P.token, ltp: P.ltp, allowFill, maxLots: 1 };
    const rt = P.rt, tick = P.tick;
    const base = { clientcode: '', exchange: 'MCX', symboltoken: P.token, quantityinlot: 1, disclosedquantity: 0, amoorder: 'N', algoid: '',
      goodtilldate: '', participantcode: '', producttype: 'NORMAL', orderduration: 'DAY', triggerprice: 0 };
    const place = async (name, o) => {
      const body = { ...base, ...o };
      const r = await campaignPost(ctx, 'place', body);
      if (r.json?.uniqueorderid) mine.push(r.json.uniqueorderid);
      step(name, r, { request: body });
      return r.json?.uniqueorderid ?? null;
    };
    const cancel = async (name, uid) => {
      const { row } = await cRow(ctx, uid);
      const r = await campaignPost(ctx, 'cancel', { clientcode: '', uniqueorderid: uid }, row);
      step(name, r, { uniqueorderid: uid, status_before: row?.orderstatus ?? null });
      return r;
    };
    const modify = async (name, uid, newPx, newTrg, known = null) => {
      const tR = Date.now();
      const rd = known ? { ms: 0, row: known } : await cRow(ctx, uid);
      const row = rd.row;
      if (!row) { step(name, null, { error: 'order not found', uniqueorderid: uid }); return null; }
      const type = String(row.ordertype).toUpperCase().replace(/\s+/g, '') === 'STOPLOSS' || /stop/i.test(row.ordertype) ? 'STOPLOSS' : 'LIMIT';
      const body = { clientcode: '', uniqueorderid: uid, newordertype: type, neworderduration: String(row.orderduration || 'DAY').toUpperCase(),
        newquantityinlot: 1, newdisclosedquantity: 0, newprice: rt(newPx), newtriggerprice: type === 'STOPLOSS' ? rt(newTrg) : 0,
        newgoodtilldate: gtdForModify(row), lastmodifiedtime: row.lastmodifiedtime, qtytradedtoday: Number(row.qtytradedtoday ?? 0) };
      const r = await campaignPost(ctx, 'modify', body, { ...row, ordertype: type });
      step(name, r, { request: body, read_ms: rd.ms, read_plus_modify_ms: Date.now() - tR });
      return r;
    };
    const waitFinal = async (uid, ms) => {
      const tW = Date.now(); const seen = [];
      while (Date.now() - tW < ms) {
        const { row } = await cRow(ctx, uid);
        const st = String(row?.orderstatus ?? '?');
        if (!seen.length || seen[seen.length - 1].status !== st) seen.push({ at_ms: Date.now() - tW, status: st });
        if (/^(traded|rejected|cancel|error)$/i.test(st)) return { row, seen, final: st };
        await sleep(400);
      }
      return { row: null, seen, final: 'timeout' };
    };
    const protectedBuy = async (name) => {
      const { ltp } = await cLtp(ctx);
      const uid = await place(name, { buyorsell: 'BUY', ordertype: 'LIMIT', price: rt(Math.min(P.ucl, ltp * 1.005)), tag: 'WMSVENT' });
      if (!uid) throw new Error('entry not accepted');
      const w = await waitFinal(uid, 15000);
      step(`${name} — result`, null, { final: w.final, seen: w.seen, row: w.row ? pickRow(w.row) : null });
      if (!/^traded$/i.test(w.final)) { await cancel('cancel unfilled entry', uid); throw new Error(`entry did not fill (${w.final})`); }
      held = 1;
      return Number(w.row?.averageprice) || ltp;
    };
    const protectedSell = async (name) => {
      const { ltp } = await cLtp(ctx);
      const uid = await place(name, { buyorsell: 'SELL', ordertype: 'LIMIT', price: rt(Math.max(P.lcl, ltp * 0.995)), tag: 'WMSVEXIT' });
      if (!uid) return;
      const w = await waitFinal(uid, 20000);
      step(`${name} — result`, null, { final: w.final, seen: w.seen, row: w.row ? pickRow(w.row) : null });
      if (/^traded$/i.test(w.final)) held = 0;
    };
    const books = async () => {
      const ob = await moslPost(ctx, '/rest/book/v5/getorderbook', { clientcode: '', dateandtime: '' });
      const all = Array.isArray(ob.json?.data) ? ob.json.data : [];
      report.order_book = { status: ob.json?.status ?? null, message: ob.json?.message ?? null, total_rows: all.length };
      report.test_orders = all.filter((o) => /^WMSV/.test(String(o.tag ?? ''))).map((o) => ({ ...pickRow(o), qtytradedtoday: o.qtytradedtoday ?? null, ordercategory: o.ordercategory ?? null }));
      report.other_orders = all.filter((o) => !/^WMSV/.test(String(o.tag ?? ''))).map(pickRow);
      const tb = await moslPost(ctx, '/rest/book/v4/gettradebook', { clientcode: '' });
      report.trade_book = Array.isArray(tb.json?.data) ? tb.json.data.slice(0, 40) : { status: tb.json?.status ?? null, message: tb.json?.message ?? null };
      const pos = await moslPost(ctx, '/rest/book/v4/getposition', { clientcode: '' });
      report.positions = Array.isArray(pos.json?.data) ? pos.json.data.slice(0, 20) : { status: pos.json?.status ?? null, message: pos.json?.message ?? null };
      return all;
    };
    const defaults = (side, type) => (type === 'STOPLOSS'
      ? (side === 'BUY' ? { triggerprice: P.farSell, price: rt(P.farSell + 20 * tick) } : { triggerprice: P.farBuy, price: rt(P.farBuy - 20 * tick) })
      : (side === 'BUY' ? { price: P.farBuy } : { price: P.farSell }));
    const tagOf = (s) => `WMSV${String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)}`;

    stage = action;
    switch (action) {
      case 'status': {
        const ms = await moslPost(ctx, '/rest/report/v3/getreportmarginsummary', { clientcode: '' });
        report.margin_summary = dropAcct((Array.isArray(ms.json?.data) ? ms.json.data : []).map((r) => ({ particulars: r.particulars, amount: r.amount })));
        await books();
        break;
      }
      case 'scrip': {
        const inst = await moslPost(ctx, '/rest/report/v3/getscripsbyexchangename', { clientcode: '', exchangename: 'MCX' });
        const rows = Array.isArray(inst.json?.data) ? inst.json.data : [];
        report.scrips = rows.filter((r) => /^(GOLDPETAL|GOLDM|SILVERM|SILVERMIC|GOLD|SILVER)\b/i.test(String(r.scripname ?? '')) && /^FUT/i.test(String(r.instrumentname ?? '')))
          .sort((a, b) => Number(a.expirydate) - Number(b.expirydate)).slice(0, 40);
        report.scrip_fields = rows[0] ? Object.keys(rows[0]) : null;
        rows.length = 0;
        break;
      }
      case 'place': {
        const side = String(p.side ?? 'BUY').toUpperCase(); const type = String(p.type ?? 'LIMIT').toUpperCase();
        const d = defaults(side, type);
        const o = { buyorsell: side, ordertype: type, price: p.price ? rt(Number(p.price)) : d.price, triggerprice: type === 'STOPLOSS' ? (p.trigger ? rt(Number(p.trigger)) : d.triggerprice) : 0,
          orderduration: ['DAY', 'GTC', 'GTD', 'IOC'].includes(String(p.duration).toUpperCase()) ? String(p.duration).toUpperCase() : 'DAY',
          goodtilldate: String(p.duration).toUpperCase() === 'GTD' ? String(p.gtd || ddmmmyyyy(new Date(Date.now() + 86400_000))) : '',
          amoorder: p.amo === 'Y' ? 'Y' : 'N', tag: tagOf(p.tag || 'P') };
        const uid = await place('place', o);
        if (uid) { await sleep(1500); const { row } = await cRow(ctx, uid); report.order_after = row ? { ...pickRow(row), qtytradedtoday: row.qtytradedtoday ?? null } : null; }
        break;
      }
      case 'carry_set': {   // §5.1 — GTC + GTD, limit + stop, far; left resting overnight
        const amo = p.amo === 'Y' ? 'Y' : 'N';
        const gtd = ddmmmyyyy(new Date(Date.now() + 5 * 86400_000));   // 5 days: alive through the next-trading-day check even over a weekend
        const sfx = amo === 'Y' ? 'A' : 'N';
        const sets = [
          ['GTC limit BUY', { buyorsell: 'BUY', ordertype: 'LIMIT', orderduration: 'GTC', price: P.farBuy, tag: `WMSVC1${sfx}` }],
          ['GTC stop-limit SELL', { buyorsell: 'SELL', ordertype: 'STOPLOSS', orderduration: 'GTC', triggerprice: P.farBuy, price: rt(P.farBuy - 20 * tick), tag: `WMSVC2${sfx}` }],
          [`GTD ${gtd} limit BUY`, { buyorsell: 'BUY', ordertype: 'LIMIT', orderduration: 'GTD', goodtilldate: gtd, price: P.farBuy, tag: `WMSVC3${sfx}` }],
          [`GTD ${gtd} stop-limit SELL`, { buyorsell: 'SELL', ordertype: 'STOPLOSS', orderduration: 'GTD', goodtilldate: gtd, triggerprice: P.farBuy, price: rt(P.farBuy - 20 * tick), tag: `WMSVC4${sfx}` }],
          ['DAY limit BUY (control)', { buyorsell: 'BUY', ordertype: 'LIMIT', orderduration: 'DAY', price: P.farBuy, tag: `WMSVC5${sfx}` }],
        ];
        for (const [n, o] of sets) { await place(`${n}${amo === 'Y' ? ' (AMO)' : ''}`, { ...o, amoorder: amo }); await sleep(250); }
        await sleep(2000);
        await books();
        break;
      }
      case 'modify': {
        const uid = String(p.uid ?? '');
        if (!uid) throw new Error('uid required');
        await modify('modify', uid, Number(p.price), Number(p.trigger) || 0);
        await sleep(1000);
        const { row } = await cRow(ctx, uid); report.order_after = row ? pickRow(row) : null;
        break;
      }
      case 'modify_repeat': {   // M5: how many modifies MOSL allows on one order
        const uid = String(p.uid ?? ''); const n = Math.min(30, Math.max(1, Number(p.n) || 30));
        if (!uid) throw new Error('uid required');
        const first = (await cRow(ctx, uid)).row;
        if (!first) throw new Error('order not found');
        const isBuy = /BUY/i.test(first.buyorsell);
        const px0 = Number(first.price), trg0 = Number(first.triggerprice) || 0;
        // One tick further from the market, then back — always on the unfillable side.
        // A LIMIT moves its price (BUY down / SELL up); a STOP moves trigger AND limit together
        // (SELL stop down / BUY stop up) so its limit stays at or beyond the trigger (27-Nov: the
        // first version moved a SELL stop's limit UP past its trigger and the guard blocked it).
        const isStop = trg0 > 0;
        const d = isStop ? (isBuy ? tick : -tick) : (isBuy ? -tick : tick);
        // 27-Nov run 87: MOSL answered #1 and #2, then one call got no reply for 15 s and the whole run
        // ended "timeout" without saying which call. Now each change records which call went silent,
        // the run stops there cleanly, and the order's state is read afterwards.
        const gap = Math.max(300, Math.min(5000, Number(p.gap_ms) || 1000));
        report.gap_ms = gap;
        for (let i = 1; i <= n; i++) {
          const k = i % 2;
          const tI = Date.now(); let phase = 'read';
          try {
            const rd = await cRow(ctx, uid);
            phase = 'modify';
            const r = await modify(`modify #${i}`, uid, px0 + d * k, isStop ? trg0 + d * k : trg0, rd.row);
            if (r?.json?.status !== 'SUCCESS') { report.stopped_at = i; break; }
          } catch (e) {
            step(`modify #${i}`, null, { status: 'NO REPLY', message: `MOSL gave no answer to the ${phase === 'read' ? 'order read' : 'modify'} (${e.message} after ${Date.now() - tI} ms)` });
            report.stopped_at = i; break;
          }
          await sleep(gap);
        }
        try { const { row } = await cRow(ctx, uid); report.order_after = row ? pickRow(row) : null; } catch { /* reported above */ }
        report.modifies_done = report.stopped_at ? report.stopped_at - 1 : n;
        break;
      }
      case 'cancel': {
        const uid = String(p.uid ?? '');
        if (!uid) throw new Error('uid required');
        await cancel('cancel', uid);
        await sleep(1000);
        const { row } = await cRow(ctx, uid); report.order_after = row ? pickRow(row) : null;
        break;
      }
      case 'cancel_all': {
        const all = await books();
        for (const o of all) if (/^WMSV/.test(String(o.tag ?? '')) && OPEN_STATUSES.test(String(o.orderstatus))) await cancel(`cancel ${o.tag}`, o.uniqueorderid);
        await sleep(1500);
        await books();
        break;
      }
      case 'rate_burst': {   // M11: 11 far orders as fast as possible, then cancel them
        const fired = await Promise.all(Array.from({ length: 11 }, (_, i) => campaignPost(ctx, 'place',
          { ...base, buyorsell: 'BUY', ordertype: 'LIMIT', price: rt(P.farBuy - i * tick), tag: `WMSVR${String(i).padStart(2, '0')}` })));
        fired.forEach((r, i) => { if (r.json?.uniqueorderid) mine.push(r.json.uniqueorderid); step(`burst #${i + 1}`, r); });
        await sleep(2000);
        for (const u of [...mine]) await cancel(`cancel ${u}`, u);
        break;
      }
      case 'band_test': {   // M7: limits beyond the day's band (unfillable side)
        await place('SELL limit above the upper band', { buyorsell: 'SELL', ordertype: 'LIMIT', price: rt(P.ucl + 10 * tick), tag: 'WMSVB1' });
        await place('BUY limit below the lower band', { buyorsell: 'BUY', ordertype: 'LIMIT', price: rt(P.lcl - 10 * tick), tag: 'WMSVB2' });
        await sleep(1500); await books();
        for (const u of [...mine]) await cancel(`cleanup ${u}`, u);
        break;
      }
      case 'passed_stop': {   // M8: a stop whose trigger the price has ALREADY passed — does MOSL accept it, and what state does it show?
        // 27-Nov v1 used a SELL stop with its limit ABOVE the trigger; MOSL refused that shape outright
        // (MO1078: a SELL stop's limit must be at or below its trigger). Now: a BUY stop with trigger 2.5% BELOW
        // the price (already passed) and limit = trigger — if it fires at once it is a BUY limit 2.5% under the
        // market, which cannot fill. The below-market side is also the one with room in the day's band.
        const { ltp } = await cLtp(ctx);
        const px = rt(ltp * 0.975);
        const uid = await place('BUY stop-limit, trigger already passed (−2.5%), limit = trigger', { buyorsell: 'BUY', ordertype: 'STOPLOSS', triggerprice: px, price: px, tag: 'WMSVPS1' });
        if (uid) {
          const tW = Date.now(); report.state_seen = [];
          while (Date.now() - tW < 6000) {
            const { row } = await cRow(ctx, uid);
            const st = String(row?.orderstatus ?? '?');
            if (!report.state_seen.length || report.state_seen.at(-1).status !== st) report.state_seen.push({ at_ms: Date.now() - tW, status: st, type: row?.ordertype ?? null });
            await sleep(700);
          }
        }
        await books();
        for (const u of [...mine]) await cancel(`cleanup ${u}`, u);
        break;
      }
      case 'feed_modify':   // M4 (+ M12/M13 via minutes / reconnect)
      case 'feed_watch': {
        const minutes = Math.min(15, Math.max(1, Number(p.minutes) || (action === 'feed_modify' ? 1 : 5)));
        const url = CFG.moslBase.replace(/^http/, 'ws') + '/ws';
        report.frames = [];
        const open = async () => {
          const conn = await wsConnect(url, {});
          if (!conn.opened) throw new Error(`feed did not open (${conn.error ?? '?'})`);
          const ws = conn.ws;
          ws.on('message', (d) => {
            if (report.frames.length >= 400) return;
            let j = null; try { j = JSON.parse(String(d)); } catch { /* raw */ }
            report.frames.push({ t_ms: Date.now() - t0, data: j ? scrub(j) : String(d).slice(0, 400) });
          });
          const send = (o) => ws.send(JSON.stringify(o));
          send({ clientid: ctx.clientId, authtoken: ctx.authToken, apikey: ctx.apiKey });
          await sleep(500);
          send({ clientid: ctx.clientId, action: 'OrderSubscribe' });
          send({ clientid: ctx.clientId, action: 'TradeSubscribe' });
          const hb = setInterval(() => { try { send({ clientid: ctx.clientId, action: 'heartbeat' }); } catch { /* closed */ } }, 30_000);
          return { ws, hb };
        };
        let f = await open();
        try {
          if (action === 'feed_modify') {
            const uid = await place('far BUY limit (for the feed)', { buyorsell: 'BUY', ordertype: 'LIMIT', price: P.farBuy, tag: 'WMSVFM1' });
            await sleep(3000);
            const fr = [...report.frames].reverse().find((x) => x.data && typeof x.data === 'object' && String(x.data.uniqueorderid ?? x.data?.data?.uniqueorderid ?? '') === uid);
            const fRow = fr ? (fr.data.data ?? fr.data) : null;
            report.feed_row_used = fRow ? { lastmodifiedtime: fRow.lastmodifiedtime ?? null, qtytradedtoday: fRow.qtytradedtoday ?? null, orderstatus: fRow.orderstatus ?? null } : null;
            if (uid && fRow?.lastmodifiedtime) {
              const r1 = await modify('modify using the feed\'s lastmodifiedtime (no read)', uid, P.farBuy - 5 * tick, 0, { ...fRow, tag: 'WMSVFM1', buyorsell: 'BUY', ordertype: 'LIMIT' });
              if (r1?.json?.status !== 'SUCCESS') {
                // 27-Nov run 102: the feed reported the order's time with YESTERDAY's date (26-Nov 14:28:11 on
                // 27-Nov) and MOSL refused it (MO1089). Record what the order book says, then try the feed's
                // time with today's IST date — tells us whether only the date in the feed is wrong.
                const { row } = await cRow(ctx, uid);
                report.feed_vs_book = { feed: fRow.lastmodifiedtime, book: row?.lastmodifiedtime ?? null };
                const today = ddmmmyyyy(new Date(Date.now() + 5.5 * 3600_000));
                const fixed = String(fRow.lastmodifiedtime).replace(/^\d{1,2}-[A-Za-z]{3}-\d{4}/, today);
                await modify('modify using the feed\'s time with today\'s date (no read)', uid, P.farBuy - 6 * tick, 0, { ...fRow, lastmodifiedtime: fixed, tag: 'WMSVFM1', buyorsell: 'BUY', ordertype: 'LIMIT' });
              }
            } else step('feed had no lastmodifiedtime for our order', null, { uid });
            await sleep(2000);
            if (uid) await cancel('cancel', uid);
          }
          const until = t0 + minutes * 60_000;
          let reconnected = false;
          while (Date.now() < until) {
            await sleep(1000);
            if (p.reconnect === true && !reconnected && Date.now() - t0 > (minutes * 60_000) / 2) {
              clearInterval(f.hb); try { f.ws.close(); } catch { /* ignore */ }
              step('dropped the feed on purpose', null);
              f = await open(); reconnected = true; step('feed reconnected', null);
            }
          }
        } finally {
          clearInterval(f.hb);
          try { f.ws.send(JSON.stringify({ clientid: ctx.clientId, action: 'logout' })); } catch { /* ignore */ }
          try { f.ws.close(); } catch { /* ignore */ }
        }
        await books();
        break;
      }
      case 'round_trip': {   // M14 — needs allow fill
        if (!allowFill) throw new Error('round trip needs "allow fill"');
        const fill = await protectedBuy('A. entry: protected BUY (LTP +0.5%)');
        await sleep(800);
        report.after_entry = { trade_book: (await moslPost(ctx, '/rest/book/v4/gettradebook', { clientcode: '' })).json?.data ?? null };
        const sl = await place('B. stop-limit SELL (trigger −1%, limit −1.3%)', { buyorsell: 'SELL', ordertype: 'STOPLOSS', triggerprice: rt(fill * 0.99), price: rt(fill * 0.987), tag: 'WMSVSL' });
        if (sl) for (let i = 1; i <= 3; i++) { await sleep(1000); await modify(`C${i}. trail the stop (+${i * 0.1}%)`, sl, fill * (0.987 + i * 0.001), fill * (0.99 + i * 0.001)); }
        if (sl) { await sleep(800); await cancel('D. cancel the stop', sl); }
        await sleep(500);
        await protectedSell('E. exit: protected SELL (LTP −0.5%)');
        await sleep(1500); await books();
        break;
      }
      case 'chase': {   // M15 — a triggered stop-limit whose limit is moved until it fills
        if (!allowFill) throw new Error('chase needs "allow fill"');
        const fill = await protectedBuy('A. entry: protected BUY (LTP +0.5%)');
        let { ltp } = await cLtp(ctx);
        const trig = rt(Math.min(fill, ltp) - 2 * tick);
        const sl = await place('B. stop-limit SELL, trigger 2 ticks below, limit = trigger (no buffer)', { buyorsell: 'SELL', ordertype: 'STOPLOSS', triggerprice: trig, price: trig, tag: 'WMSVCH' });
        if (!sl) throw new Error('stop not accepted');
        const tW = Date.now(); let triggeredAt = null; let moves = 0; let done = false;
        while (Date.now() - tW < Math.min(240, Math.max(30, Number(p.seconds) || 180)) * 1000) {
          await sleep(1000);
          const { row } = await cRow(ctx, sl);
          ({ ltp } = await cLtp(ctx));
          const st = String(row?.orderstatus ?? '?');
          if (/^traded$/i.test(st)) { done = true; held = 0; step('stop FILLED', null, { row: pickRow(row), ltp, moves, secs_after_trigger: triggeredAt ? (Date.now() - triggeredAt) / 1000 : null }); break; }
          if (/^(rejected|cancel|error)$/i.test(st)) { step(`stop ended: ${st}`, null, { row: pickRow(row) }); break; }
          if (!triggeredAt && ltp <= trig) { triggeredAt = Date.now(); step('price at/below the trigger', null, { ltp, status: st }); }
          if (triggeredAt && Date.now() - triggeredAt >= 3000 && moves < 10) {
            moves++;
            await modify(`C${moves}. move the limit to LTP − 2 ticks`, sl, ltp - 2 * tick, trig, row);
          }
        }
        if (!done) {
          const { row } = await cRow(ctx, sl);
          if (row && OPEN_STATUSES.test(String(row.orderstatus))) await cancel('D. cancel the stop (not filled in time)', sl);
          await sleep(800);
          const after = await cRow(ctx, sl);
          if (/^traded$/i.test(String(after.row?.orderstatus))) held = 0;
          else await protectedSell('E. exit: protected SELL');
        }
        await sleep(1500); await books();
        break;
      }
      case 'pair': {   // M17 — SL + TP both resting; when one fills, cancel the other
        if (!allowFill) throw new Error('pair needs "allow fill"');
        const fill = await protectedBuy('A. entry: protected BUY (LTP +0.5%)');
        const { ltp } = await cLtp(ctx);
        const gap = Math.max(3, Number(p.ticks) || 5) * tick;
        const sl = await place(`B1. SL: stop-limit SELL (trigger −${gap})`, { buyorsell: 'SELL', ordertype: 'STOPLOSS', triggerprice: rt(Math.min(fill, ltp) - gap), price: rt(Math.min(fill, ltp) - gap - 15 * tick), tag: 'WMSVPSL' });
        const tp = await place(`B2. TP: limit SELL (+${gap})`, { buyorsell: 'SELL', ordertype: 'LIMIT', price: rt(Math.max(fill, ltp) + gap), tag: 'WMSVPTP' });
        const tW = Date.now(); let first = null;
        while (Date.now() - tW < Math.min(300, Math.max(30, Number(p.seconds) || 240)) * 1000) {
          await sleep(500);
          const a = sl ? (await cRow(ctx, sl)).row : null; const b = tp ? (await cRow(ctx, tp)).row : null;
          const aT = /^traded$/i.test(String(a?.orderstatus)); const bT = /^traded$/i.test(String(b?.orderstatus));
          if (aT || bT) {
            first = aT ? 'SL' : 'TP'; held = 0;
            const other = aT ? tp : sl;
            const tC = Date.now();
            const c = other ? await cancel(`C. ${first} filled → cancel the ${aT ? 'TP' : 'SL'}`, other) : null;
            step('pair result', null, { first, cancel_ms: Date.now() - tC, cancel_status: c?.json?.status ?? null, both_filled: aT && bT });
            await sleep(1000);
            const o2 = other ? (await cRow(ctx, other)).row : null;
            if (/^traded$/i.test(String(o2?.orderstatus))) { held = -1; step('BOTH legs filled — buying back the extra lot', null); }
            break;
          }
        }
        if (!first) {
          for (const u of [sl, tp].filter(Boolean)) await cancel('D. cancel (neither filled in time)', u);
          await sleep(800);
          await protectedSell('E. exit: protected SELL');
        }
        if (held === -1) {
          const { ltp: l2 } = await cLtp(ctx);
          const u = await place('F. buy back the extra lot (protected)', { buyorsell: 'BUY', ordertype: 'LIMIT', price: rt(Math.min(P.ucl, l2 * 1.005)), tag: 'WMSVFIX' });
          if (u) { const w = await waitFinal(u, 15000); if (/^traded$/i.test(w.final)) held = 0; }
        }
        await sleep(1500); await books();
        break;
      }
      default:
        throw new Error(`unknown test action "${action}"`);
    }
    report.position_left_open = held !== 0;
    timings.total_ms = Date.now() - t0;
    return { ok: !report.steps.some((s) => s.status === 'BLOCKED') && held === 0, step: 'done', timings, report };
  } catch (e) {
    report.error = String(e?.message ?? e).slice(0, 300);
    if (ctx?.campaign) {
      // Cleanup: cancel every open order this run placed; exit any lot this run still holds.
      report.cleanup = [];
      for (const u of mine) {
        try {
          const { row } = await cRow(ctx, u);
          if (row && OPEN_STATUSES.test(String(row.orderstatus))) {
            const r = await campaignPost(ctx, 'cancel', { clientcode: '', uniqueorderid: u }, row);
            report.cleanup.push({ u, ...cReply(r) });
          }
        } catch (er) { report.cleanup.push({ u, error: String(er?.message ?? er).slice(0, 120) }); }
      }
      if (held !== 0) {
        try {
          const { ltp } = await cLtp(ctx);
          const side = held > 0 ? 'SELL' : 'BUY';
          const px = side === 'SELL' ? ltp * 0.995 : ltp * 1.005;
          const r = await campaignPost(ctx, 'place', { clientcode: '', exchange: 'MCX', symboltoken: ctx.campaign.token, quantityinlot: 1, disclosedquantity: 0, amoorder: 'N', algoid: '',
            goodtilldate: '', participantcode: '', producttype: 'NORMAL', orderduration: 'DAY', triggerprice: 0, buyorsell: side, ordertype: 'LIMIT', price: Math.round(px), tag: 'WMSVCLN' });
          report.cleanup.push({ exit: side, ...cReply(r) });
        } catch (er) { report.cleanup.push({ exit_error: String(er?.message ?? er).slice(0, 120) }); }
      }
    }
    report.position_left_open = held !== 0;
    timings.total_ms = Date.now() - t0;
    return { ok: false, step: stage, timings, report };
  } finally {
    if (ctx) { ctx.agent.destroy(); ctx.authToken = ''; ctx.accessToken = ''; ctx.apiKey = ''; ctx.apiSecret = ''; }
  }
}

let busy = false;
let lastRecordMs = null;
async function handleTrigger(payloadText) {
  if (busy) { warn('probe already running — ignoring trigger'); return; }
  busy = true;
  let trigger = {};
  try { trigger = JSON.parse(payloadText || '{}') || {}; } catch { /* plain text payload */ }
  try {
    const isOrderTest = ['order_test', 'overnight_place', 'order_status', 'cancel_tests', 'fill_test', 'ws_watch', 'daily_login', 'funds_detail', 'veins_test', 'price_watch'].includes(trigger.mode);
    const wsMin = Math.min(10, Math.max(1, Number(trigger.minutes) || 5));
    const campMin = Math.min(15, Math.max(1, Number(trigger.params?.minutes) || 5));
    const pwMin = Math.min(10, Math.max(1, Number(trigger.minutes) || 3));
    const limit = trigger.mode === 'ws_watch' ? wsMin * 60_000 + 90_000
      : trigger.mode === 'price_watch' ? pwMin * 60_000 + 150_000
      : trigger.mode === 'veins_test' ? (/^feed_/.test(String(trigger.action)) ? campMin * 60_000 + 90_000 : /^(chase|pair)$/.test(String(trigger.action)) ? 400_000 : 170_000)
      : isOrderTest ? 170_000 : RUN_TIMEOUT_MS;
    const result = await Promise.race([
      trigger.mode === 'veins_test' ? runCampaign(trigger)
      : trigger.mode === 'order_test' ? runOrderTest(trigger) : trigger.mode === 'fill_test' ? runFillTest(trigger)
        : trigger.mode === 'ws_watch' ? runWsWatch(trigger) : trigger.mode === 'price_watch' ? runPriceWatch(trigger) : trigger.mode === 'daily_login' ? runDailyLogin(trigger) : trigger.mode === 'funds_detail' ? runFundsDetail(trigger)
        : isOrderTest ? runOrderMode(trigger) : runProbe(trigger),
      new Promise((r) => setTimeout(() => r({ ok: false, step: 'timeout', timings: {}, report: { error: `run exceeded ${limit}ms` } }), limit)),
    ]);
    result.timings.prev_record_ms = lastRecordMs;
    const rec = await callEf({ mode: 'relay_record', kind: isOrderTest ? String(trigger.mode) : 'probe', ok: result.ok, step: result.step,
      timings: result.timings, report: scrub(result.report) });
    lastRecordMs = rec.ms;
    log(`probe ${result.ok ? 'OK' : 'FAILED at ' + result.step} · total ${result.timings.total_ms ?? '?'}ms · recorded http ${rec.status} (${rec.ms}ms)`);
  } catch (e) {
    warn('probe/record error:', String(e?.message ?? e).slice(0, 200));
  } finally {
    busy = false;
  }
}

// ── LISTEN-PROBE BEGIN ─ identical copy in wms-live/index.js, wms-mosl.js, wms-scalp-ws.js (test: listen-probe.test.mjs) ──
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

const PROBE_CHANNEL = 'wms_probe_mosl';   // private to this program (26-Nov-2026)

// ── Postgres LISTEN (same pattern + role as wms-live; separate connection) ──
async function listenLoop(pg) {
  let attempt = 0;
  let announced = false;
  while (running) {
    attempt++;
    const client = new pg.Client({
      host: CFG.pgHost, port: CFG.pgPort, database: CFG.pgDatabase,
      user: CFG.pgUser, password: CFG.pgPassword,
      ssl: { rejectUnauthorized: false }, keepAlive: true, application_name: 'wms-mosl',
    });
    pgClient = client;
    try {
      client.on('error', (err) => warn('pg error:', err.message));
      client.on('notification', (msg) => {
        if (msg.channel !== LISTEN_CHANNEL) return;
        log('trigger received');
        handleTrigger(msg.payload).catch(() => {});
      });
      await client.connect();
      await client.query(`LISTEN ${LISTEN_CHANNEL}`);
      await client.query(`LISTEN ${PROBE_CHANNEL}`);
      attempt = 0;
      log(`listening on '${LISTEN_CHANNEL}'`);
      // Dead-line check (26-Nov-2026): see LISTEN-PROBE above.
      let probeDead;
      const probeDeadP = new Promise((r) => { probeDead = r; });
      const probe = armListenProbe(client, PROBE_CHANNEL, (why) => {
        warn(`listen probe: ${why} — dropping the connection and reconnecting`);
        probeDead();
      });
      probe.tick();
      if (!announced) {
        announced = true;
        callEf({ mode: 'relay_record', kind: 'startup', ok: true, step: 'listening',
          timings: {}, report: { version: VERSION, pid: process.pid } })
          .then((r) => log(`startup recorded (http ${r.status}, ${r.ms}ms)`))
          .catch((e) => warn('startup record failed:', String(e?.message ?? e).slice(0, 120)));
      }
      await Promise.race([
        new Promise((resolve) => { client.once('end', resolve); client.once('error', resolve); }),
        probeDeadP,
      ]);
      probe.stop();
      warn('pg connection ended');
      setTimeout(() => { try { client.connection?.stream?.destroy(); } catch { /* ignore */ } }, 3000).unref?.();
    } catch (e) {
      warn(`pg connect failed (#${attempt}):`, String(e?.message ?? e).slice(0, 160));
    }
    try { await client.end(); } catch { /* ignore */ }
    if (!running) break;
    await new Promise((r) => setTimeout(r, Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))));
  }
}

let running = true;
let pgClient = null;

async function main() {
  const missing = ['supabaseUrl', 'anonKey', 'hmacSecret', 'pgHost', 'pgUser', 'pgPassword'].filter((k) => !CFG[k]);
  if (missing.length) {
    console.error('[wms-mosl] missing settings:', missing.join(', '));
    process.exit(78);   // unit has RestartPreventExitStatus=78 — no crash loop
  }
  const { default: pg } = await import('pg');
  log(`${VERSION} starting (pid ${process.pid})`);

  // Self-update: when a git pull changes this file, exit after the auto-deploy
  // has finished (npm ci), and systemd (Restart=always) starts the new code.
  watchFile(SELF, { interval: 5000 }, (cur, prev) => {
    if (cur.mtimeMs !== prev.mtimeMs) {
      log(`own file changed — restarting in ${SELF_RESTART_DELAY_MS / 1000}s`);
      setTimeout(() => shutdown('self-update'), SELF_RESTART_DELAY_MS).unref();
    }
  });

  const shutdown = async (why) => {
    log(`stopping (${why})`);
    running = false;
    try { await pgClient?.end(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await listenLoop(pg);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error('[wms-mosl] fatal:', e); process.exit(1); });
}
