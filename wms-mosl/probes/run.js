// probes/run.js — the no-order tests of MOSL test campaign 2 (MOSL Plan 2.2–2.6; owner's OK 09-Dec-2026).
// Read-only: login, contract lists, prices, connections. No order path exists (lib/mosl.js refuses it).
// Which tests run is set in ../run.json (committed); each test runs once per run_id and records its
// findings in the test area (osr_test.gate_events, code mosl_T…) through the test gate's record-only op.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const mosl = require('../lib/mosl');
const feed = require('../lib/feed');
const { record } = require('../lib/signed');
const WebSocket = require('ws');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const istParts = (d = new Date()) => { const t = new Date(d.getTime() + 330 * 60000); return { day: t.getUTCDay(), min: t.getUTCHours() * 60 + t.getUTCMinutes() }; };
const mcxOpen = (d) => { const p = istParts(d); return p.day >= 1 && p.day <= 5 && p.min >= 9 * 60 + 5 && p.min <= 23 * 60 + 20; };

function doneFile(logDir) { return path.join(logDir, 'probes-done.json'); }
function loadDone(logDir) { try { return JSON.parse(fs.readFileSync(doneFile(logDir), 'utf8')); } catch (_) { return {}; } }
function markDone(logDir, key) { const d = loadDone(logDir); d[key] = new Date().toISOString(); try { fs.writeFileSync(doneFile(logDir), JSON.stringify(d)); } catch (_) {} }

const MON = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
function expiryOf(row) {
  const m = /(\d{1,2})-([A-Za-z]{3})-(\d{4})/.exec(String(row.scripname || '') + ' ' + String(row.expirydate || ''));
  return m && MON[m[2].toUpperCase()] != null ? Date.UTC(+m[3], MON[m[2].toUpperCase()], +m[1]) : null;
}
const isFut = (r) => /^FUT/i.test(String(r.instrumentname || ''));   // FUTCOM / FUTIDX / FUTSTK — not OPTFUT (options on futures)

// ── T10 contract lists ────────────────────────────────────────────────────────────────────────
async function t10(cfg, ctx, out, recordIt = true) {
  const lists = {};
  for (const ex of ['MCX', 'NSEFO', 'NSE', 'BSE']) {
    let r;
    try { r = await mosl.post(ctx, '/rest/report/v3/getscripsbyexchangename', { clientcode: '', exchangename: ex }, 120000); }
    catch (e) { await record(cfg, 'mosl_T10_list', { exchange: ex, ok: false, error: String(e.message).slice(0, 200) }); continue; }
    const rows = Array.isArray(r.json && r.json.data) ? r.json.data : [];
    lists[ex] = rows;
    if (!recordIt) continue;
    const byInstr = {}; let withIsin = 0;
    for (const x of rows) { byInstr[x.instrumentname || '?'] = (byInstr[x.instrumentname || '?'] || 0) + 1; if (String(x.scripisinno || '').trim().length === 12) withIsin++; }
    await record(cfg, 'mosl_T10_list', { exchange: ex, ok: rows.length > 0, http: r.http, ms: r.ms, bytes: r.bytes, rows: rows.length,
      status: r.json && r.json.status, message: r.json && r.json.message, fields: rows[0] ? Object.keys(rows[0]) : [],
      by_instrument: byInstr, with_isin: withIsin, sample: rows.slice(0, 3) });
    // compact rows for the trial match (done on the database side): futures for MCX / NSEFO, equity for NSE / BSE
    const pick = (ex === 'MCX' || ex === 'NSEFO')
      ? rows.filter(isFut).map((x) => [x.scripcode, x.scripshortname, x.scripname, x.expirydate, x.marketlot, x.instrumentname, x.ticksize, x.maxqtyperorder])
      : rows.filter((x) => String(x.scripisinno || '').trim().length === 12).map((x) => [x.scripcode, String(x.scripisinno).trim(), x.scripshortname, x.marketlot, x.instrumentname, x.ticksize, x.maxqtyperorder]);
    for (let i = 0; i < pick.length; i += 1500) {
      await record(cfg, 'mosl_T10_rows', { exchange: ex, part: i / 1500 + 1, parts: Math.ceil(pick.length / 1500), rows: pick.slice(i, i + 1500) });
    }
  }
  // the near-month MCX futures for the price tests
  const now = Date.now();
  const near = {};
  for (const x of (lists.MCX || []).filter(isFut)) {
    const u = String(x.scripshortname || '').toUpperCase(); const ex = expiryOf(x);
    if (!['GOLDPETAL', 'GOLDM', 'SILVERM'].includes(u) || !ex || ex < now + 5 * 86400000) continue;
    if (!near[u] || ex < near[u].ex) near[u] = { ex, scrip: Number(x.scripcode), name: x.scripname, lot: x.marketlot, tick: x.ticksize, band: [x.lowercircuitprice, x.uppercircuitprice] };
  }
  out.mcx = near;
  if (recordIt) await record(cfg, 'mosl_T10_done', { near_month: near });
}

// ── T10opt option codes for the one-time master load (MOSL Plan 3.2.2, your OK 10-Dec) ─────────────────
// The 09-Dec T10 run kept only futures for NSE F&O and had no BSE F&O list. This downloads both lists and records
// (a) each list's size and fields, (b) only the option rows WMS's master holds today (run.json `wanted_options`,
// keys "EXCH|UNDERLYING|YYYY-MM-DD|CE|STRIKE"). Read-only.
async function t10opt(cfg, ctx, wanted) {
  const want = new Set((wanted || []).map((k) => String(k).toUpperCase()));
  for (const [ex, wex] of [['NSEFO', 'NSE'], ['BSEFO', 'BSE']]) {
    let r;
    try { r = await mosl.post(ctx, '/rest/report/v3/getscripsbyexchangename', { clientcode: '', exchangename: ex }, 180000); }
    catch (e) { await record(cfg, 'mosl_T10opt_list', { exchange: ex, ok: false, error: String(e.message).slice(0, 200) }); continue; }
    const rows = Array.isArray(r.json && r.json.data) ? r.json.data : [];
    const byInstr = {};
    for (const x of rows) byInstr[x.instrumentname || '?'] = (byInstr[x.instrumentname || '?'] || 0) + 1;
    await record(cfg, 'mosl_T10opt_list', { exchange: ex, ok: rows.length > 0, http: r.http, ms: r.ms, rows: rows.length,
      status: r.json && r.json.status, message: r.json && r.json.message, fields: rows[0] ? Object.keys(rows[0]) : [], by_instrument: byInstr, sample: rows.slice(0, 3) });
    const hits = [];
    for (const x of rows) {
      const e = expiryOf(x); if (!e) continue;
      const k = (strike) => [wex, String(x.scripshortname || '').trim(), new Date(e).toISOString().slice(0, 10), String(x.optiontype || '').trim(), strike].join('|').toUpperCase();
      const key = [k(Number(x.strikeprice)), k(Number(x.strikeprice) / 100)].find((y) => want.has(y));   // strike in rupees or paisa
      if (key) hits.push([x.scripcode, x.scripshortname, x.scripname, x.expirydate, x.marketlot, x.instrumentname, x.ticksize, x.maxqtyperorder, x.optiontype, x.strikeprice, key]);
    }
    // strike format check: a few raw option rows, so a key mismatch (e.g. strike in paisa) can be seen
    const opts = rows.filter((x) => /^OPT/i.test(String(x.instrumentname || ''))).slice(0, 5)
      .map((x) => [x.scripcode, x.scripshortname, x.scripname, x.expirydate, x.optiontype, x.strikeprice]);
    await record(cfg, 'mosl_T10opt_rows', { exchange: ex, wanted: want.size, found: hits.length, rows: hits, option_sample: opts });
  }
}

// ── T1 market-data feed (10 min, MCX open) ────────────────────────────────────────────────────
async function t1(cfg, ctx, mcx, minutes = 10) {
  while (!mcxOpen()) await sleep(60000);
  const stats = { types: {}, per_scrip: {}, events: [], first_frame_ms: null, messages: 0, text: [] };
  const t0 = Date.now();
  const h = feed.open({ clientCode: ctx.clientId, on: (ev) => {
    if (ev.e === 'frames') {
      stats.messages++;
      if (stats.first_frame_ms == null) stats.first_frame_ms = Date.now() - t0;
      for (const f of ev.frames) {
        stats.types[f.type] = (stats.types[f.type] || 0) + 1;
        const k = `${f.ex}:${f.scrip}`; const s = stats.per_scrip[k] || (stats.per_scrip[k] = { n: 0, last_at: null, max_gap_ms: 0 });
        const now = Date.now(); if (s.last_at) s.max_gap_ms = Math.max(s.max_gap_ms, now - s.last_at); s.last_at = now; s.n++;
        if (f.type === 'A') s.ltp = f.ltp;
        if (f.type === 'B') { s.bid = f.bid; s.ask = f.ask; s.bidQty = f.bidQty; s.askQty = f.askQty; }
        if (f.type === 'W') s.band = [f.lower, f.upper];
        if (!s.sample_time) s.sample_time = f.time;
      }
    } else if (ev.e === 'text') { if (stats.text.length < 10) stats.text.push(ev.text); }
    else stats.events.push({ ...ev, at_ms: Date.now() - t0 });
  } });
  await sleep(3000);
  for (const c of Object.values(mcx)) h.register('MCX', 'DERIVATIVES', c.scrip);
  const rest = [];
  for (let i = 0; i < minutes; i++) {
    await sleep(60000);
    const c = mcx.GOLDPETAL || Object.values(mcx)[0];
    if (c) { try { const r = await mosl.post(ctx, '/rest/report/v3/getltpdata', { clientcode: '', exchange: 'MCX', scripcode: c.scrip }); rest.push({ at_ms: Date.now() - t0, ms: r.ms, ltp_paisa: r.json && r.json.data && r.json.data.ltp, feed: stats.per_scrip[`M:${c.scrip}`] && stats.per_scrip[`M:${c.scrip}`].ltp }); } catch (_) {} }
    if (h.closed) break;
  }
  h.close();
  for (const s of Object.values(stats.per_scrip)) delete s.last_at;
  await record(cfg, 'mosl_T1_feed', { minutes, url: feed.URL_PROD, contracts: mcx, ...stats, rest_vs_feed: rest, closed: h.closed });
}

// ── T2 quiet connection + connections per login ───────────────────────────────────────────────
async function t2(cfg, ctx, mcx) {
  const t0 = Date.now(); const quiet = [];
  const q = feed.open({ clientCode: ctx.clientId, on: (ev) => { if (ev.e !== 'frames') quiet.push({ ...ev, at_ms: Date.now() - t0 }); } });
  await sleep(20 * 60000);                      // nothing registered: does MOSL close an idle feed?
  const quietResult = { events: quiet.slice(0, 30), closed: q.closed, still_open: !q.closed };
  q.close();
  // connections per login: 3 feeds + 1 order/trade socket together, 5 minutes
  const c = mcx.GOLDPETAL || Object.values(mcx)[0];
  const socks = [];
  for (let i = 0; i < 3; i++) {
    const s = { kind: `feed${i + 1}`, frames: 0, events: [] };
    s.h = feed.open({ clientCode: ctx.clientId, on: (ev) => { if (ev.e === 'frames') s.frames += ev.frames.length; else s.events.push({ ...ev, at_ms: Date.now() - t0 }); } });
    socks.push(s);
  }
  await sleep(3000);
  if (c && mcxOpen()) socks.forEach((s) => s.h.register('MCX', 'DERIVATIVES', c.scrip));
  const tr = { kind: 'trade', events: [], msgs: 0 };
  try {
    tr.ws = new WebSocket('wss://openapi.motilaloswal.com/ws', { family: 4, handshakeTimeout: 15000 });
    tr.ws.on('open', () => { tr.events.push({ e: 'open', at_ms: Date.now() - t0 }); tr.ws.send(JSON.stringify({ clientid: ctx.clientId, authtoken: ctx.authToken, apikey: ctx.apiKey })); setTimeout(() => { try { tr.ws.send(JSON.stringify({ clientid: ctx.clientId, action: 'OrderSubscribe' })); } catch (_) {} }, 500); });
    tr.ws.on('message', (d) => { tr.msgs++; if (tr.events.length < 10) tr.events.push({ e: 'msg', text: String(d).replace(/"auth[^"]*":"[^"]*"/gi, '"auth":"[hidden]"').slice(0, 200) }); });
    tr.ws.on('close', (code) => tr.events.push({ e: 'close', code, at_ms: Date.now() - t0 }));
    tr.ws.on('error', (e) => tr.events.push({ e: 'error', error: String(e.message).slice(0, 120) }));
  } catch (e) { tr.events.push({ e: 'error', error: String(e.message) }); }
  const hb = setInterval(() => { try { tr.ws && tr.ws.readyState === 1 && tr.ws.send(JSON.stringify({ clientid: ctx.clientId, action: 'heartbeat' })); } catch (_) {} }, 30000);
  await sleep(5 * 60000);
  clearInterval(hb);
  const conc = socks.map((s) => ({ kind: s.kind, frames: s.frames, closed: s.h.closed, events: s.events.slice(0, 8) }));
  conc.push({ kind: 'trade', msgs: tr.msgs, events: tr.events });
  socks.forEach((s) => s.h.close()); try { tr.ws && tr.ws.close(); } catch (_) {}
  await record(cfg, 'mosl_T2_connections', { quiet_20min: quietResult, concurrent_5min: conc, market_open: mcxOpen() });
}

// ── T3 daily session: how long a login lasts; does an open feed survive the next morning's login ──
async function t3(cfg, ctx, mcx, untilIstHour = 10) {
  const t0 = Date.now(); const checks = []; let firstFail = null; let feedEvents = []; let frames = 0;
  const c = mcx.GOLDPETAL || Object.values(mcx)[0];
  const f = feed.open({ clientCode: ctx.clientId, on: (ev) => { if (ev.e === 'frames') frames += ev.frames.length; else feedEvents.push({ ...ev, at: new Date().toISOString() }); } });
  await sleep(3000); if (c) f.register('MCX', 'DERIVATIVES', c.scrip);
  const end = (() => { const d = new Date(Date.now() + 330 * 60000); d.setUTCDate(d.getUTCDate() + 1); d.setUTCHours(untilIstHour, 0, 0, 0); return d.getTime() - 330 * 60000; })();
  let lastReport = Date.now();
  while (Date.now() < end) {
    await sleep(30 * 60000);
    let ok = false, msg = null;
    try { const r = await mosl.post(ctx, '/rest/login/v5/getprofile', { clientcode: '' }); ok = r.json && r.json.status === 'SUCCESS'; msg = r.json && r.json.message; } catch (e) { msg = e.message; }
    checks.push({ at: new Date().toISOString(), ok, msg: ok ? null : String(msg).slice(0, 120) });
    if (!ok && !firstFail) firstFail = checks[checks.length - 1];
    if (Date.now() - lastReport > 3 * 3600000) { lastReport = Date.now(); await record(cfg, 'mosl_T3_progress', { session_from: ctx.loggedInAt, checks: checks.slice(-6), first_fail: firstFail, feed_frames: frames, feed_events: feedEvents.slice(-10), feed_closed: f.closed }).catch(() => {}); }
  }
  f.close();
  await record(cfg, 'mosl_T3_session', { session_from: ctx.loggedInAt, first_fail: firstFail, checks, feed_frames: frames, feed_events: feedEvents.slice(0, 40), feed_closed: f.closed, hours: Math.round((Date.now() - t0) / 3600000) });
}

/** Run the tests listed in run.json that have not run yet for its run_id. */
async function runAll({ cfg, logDir, plan, log }) {
  if (!plan || !Array.isArray(plan.probes) || !plan.run_id) return;
  if (plan.until && Date.now() > Date.parse(plan.until)) return log('probes_expired', { run_id: plan.run_id });
  const done = loadDone(logDir);
  const todo = plan.probes.filter((p) => !done[`${plan.run_id}:${p}`]);
  if (!todo.length) return;
  // at most 3 starts per run (a crash — e.g. a contract list too big for memory — must not loop logins)
  const tries = Number(done[`${plan.run_id}:starts`] || 0) + 1;
  if (tries > 3) return log('probes_gave_up', { run_id: plan.run_id, starts: tries - 1 });
  { const d = loadDone(logDir); d[`${plan.run_id}:starts`] = tries; try { fs.writeFileSync(doneFile(logDir), JSON.stringify(d)); } catch (_) {} }
  log('probes_start', { run_id: plan.run_id, todo });
  let ctx = null;
  try {
    ctx = await mosl.login(cfg, plan.login_key);
    await record(cfg, 'mosl_probe_login', { run_id: plan.run_id, login_key: plan.login_key, ok: true, at: ctx.loggedInAt, public_ip: ctx.publicIp });
    const out = {};
    if (todo.includes('T10opt')) { await t10opt(cfg, ctx, plan.wanted_options); markDone(logDir, `${plan.run_id}:T10opt`); }
    if (todo.some((p) => ['T10', 'T1', 'T2', 'T3'].includes(p))) {
      await t10(cfg, ctx, out, todo.includes('T10'));  // first: gives the contract codes the others use
      if (todo.includes('T10')) markDone(logDir, `${plan.run_id}:T10`);
    }
    const jobs = [];
    if (todo.includes('T3')) jobs.push(t3(cfg, ctx, out.mcx).then(() => markDone(logDir, `${plan.run_id}:T3`)));
    if (todo.includes('T1')) { await t1(cfg, ctx, out.mcx); markDone(logDir, `${plan.run_id}:T1`); }
    if (todo.includes('T2')) { await t2(cfg, ctx, out.mcx); markDone(logDir, `${plan.run_id}:T2`); }
    await Promise.all(jobs);
    log('probes_done', { run_id: plan.run_id });
  } catch (e) {
    log('probes_error', { error: String(e.message).slice(0, 200) });
    await record(cfg, 'mosl_probe_error', { run_id: plan.run_id, error: String(e.message).slice(0, 300) }).catch(() => {});
  } finally { mosl.forget(ctx); }
}

module.exports = { runAll, mcxOpen, expiryOf };
