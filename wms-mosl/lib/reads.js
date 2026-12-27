// wms-mosl/lib/reads.js — MOSL reads on request (21-Dec-2026; MOSL Plan 4.2.3 balance, 4.2.4 positions, 3.8 trade book).
// MOSL answers only the Droplet (M1), so the window's server function cannot read it. It writes a request row
// (migration 228, wms_broker_read_request) whose NOTIFY on channel `wms_mosl_read` reaches this service on its
// listen line; this reads MOSL with the account's day login and posts the answer through the gate (op read_result).
// Read-only: only /rest/report/ and /rest/book/ paths (lib/mosl.js refuses anything else here).
// Also the 08:00 daily MOSL login (kind 'login', MOSL Plan 4.5 — replaces the relay's daily_login): broker-login asks,
// this logs in for the day, proves it with one read and saves the session in the account's record.
// Meters: one gate call per window read (owner-driven, a few a day) + one per daily login; no timer.

'use strict';

const PATHS = {
  funds: '/rest/report/v3/getreportmarginsummary',
  positions: '/rest/book/v4/getposition',
  trades: '/rest/book/v4/gettradebook',
  orders: '/rest/book/v5/getorderbook',                 // 0.8.3 (23-Dec): today's order book, as MOSL gives it (e.g. its quantity unit)
  login: '/rest/report/v3/getreportmarginsummary',      // the 08:00 daily login (4.5): log in, prove it with one read
};
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const rowsOf = (j) => (Array.isArray(j && j.data) ? j.data : (j && j.data ? [j.data] : []));
// MOSL says "NO RECORDS FOUND" with status SUCCESS for an empty book (27-Nov runs)
const okReply = (j) => !!j && String(j.status || '').toUpperCase() === 'SUCCESS';
const ACCT = /client|accountid|^userid$/i;               // never pass an account code back to the browser
const clean = (r) => Object.fromEntries(Object.entries(r || {}).filter(([k]) => !ACCT.test(k)));

/** Balance: MOSL's margin summary (getreportmarginsummary) rows { srno, particulars, amount } → the window's figures + all rows.
 *  Read live 21-Dec: 102–106 "Total Available Margin for" Cash / FNO / Curr / Comm / Other; 201 Cash deposit; 220 Non cash
 *  deposit; 301 / 321 / 340 / 360 / 381 "Margin Usage(B)" Cash / FO / Currency / Commodity / Brokerage; 600 MTM; 700 BPL.
 *  Owner 21-Dec: the two segments traded — F&O (103) and Commodity (105) — are shown as MOSL gives them, each available in
 *  full before a trade: never added together, never the lower of the two. Each order is checked against its own segment. */
function funds(rows) {
  const by = new Map(rows.map((r) => [Number(r.srno), num(r.amount)]));
  const at = (n) => (by.has(n) ? by.get(n) : null);
  return {
    available_fo: at(103), available_commodity: at(105),
    used_fo: at(321), used_commodity: at(360),
    cash: at(201), collateral: at(220),
    lines: rows.map((r) => ({ srno: Number(r.srno), title: String(r.particulars || ''), amount: num(r.amount) })),
  };
}

/** Positions: one row per contract, as MOSL gives it, plus the R13.3 standard fields (0.9.0, Rulebook v6):
 *  key = MOSL's contract code (master broker_tokens.mosl.code); unit: MCX in lots (confirmed 23-Dec on the GOLDM order
 *  book — MOSL's own `lotsize` is grams and is not used); NSE / BSE F&O in units (24-Dec); other → null.
 *  The database turns these into master contracts and lots. The older fields stay (the window, wms-broker-order 1.6.0). */
function positions(rows) {
  return rows.map((r) => ({
    key: r.symboltoken != null ? String(r.symboltoken) : null, key_type: 'code',
    qty: num(r.buyquantity) - num(r.sellquantity), unit: unitOf(r.exchange),
    exchange: r.exchange || null, symbol: r.symbol || null, code: r.symboltoken != null ? String(r.symboltoken) : null,   // MOSL's contract code (= master broker_tokens.mosl.code); not named *token*, which the scrubber blanks
    product: r.productname || null, expiry: r.expirydate || null,
    buy_qty: num(r.buyquantity), sell_qty: num(r.sellquantity), net_qty: num(r.buyquantity) - num(r.sellquantity),
    day_buy_qty: num(r.daybuyquantity), day_sell_qty: num(r.daysellquantity),
    cf_buy_qty: num(r.cfbuyquantity), cf_sell_qty: num(r.cfsellquantity),
    lot_size: r.lotsize != null ? num(r.lotsize) : null, ltp: r.LTP != null ? num(r.LTP) : null,
  })).filter((p) => p.symbol);
}

/** Trade book: every field MOSL gives except account codes (the import maps them; 3.8). */
function trades(rows) { return rows.map(clean); }

/** Order book (0.8.3): every field MOSL gives except account codes. */
function orders(rows) { return rows.map(clean); }

const SHAPE = { funds, positions, trades, orders, login: () => ({}) };

/**
 * Handle one NOTIFY payload. deps: { session(iba, loginKey) → ctx, post(ctx, path, body), gate: { call(op, args) }, log }.
 * Never throws; always answers the request (ok or error) so the window never waits for nothing.
 */
/** Unit of MOSL's position quantity: MCX lots (23-Dec, GOLDM order book); NSE / BSE F&O units (0.9.2, 24-Dec, live
 *  RELIANCE 2-lot order reported as 1000); anything else not confirmed → null (no lots given). */
function unitOf(ex) {
  const e = String(ex || '').toUpperCase();
  return e === 'MCX' ? 'lots' : (e === 'NSEFO' || e === 'BSEFO') ? 'units' : null;
}

/** MOSL ended the session (e.g. its overnight reset): "Invalid Token" or HTTP 401. */
function deadSession(r) {
  if (!r) return false;
  if (r.http === 401) return true;
  return /invalid\s*(auth\s*)?token|session\s*(has\s*)?expired/i.test(String((r.json && r.json.message) || r.raw || ''));
}

async function handleRead(payload, deps) {
  const { session, post, gate, log } = deps;
  let req;
  try { req = JSON.parse(payload); } catch (_) { log('read_bad_payload', {}); return { ok: false }; }
  const { id, kind, iba } = req || {};
  const loginKey = String((req && req.login_key) || '');
  if (!id || !PATHS[kind] || !iba) { log('read_bad_request', { kind }); return { ok: false }; }
  const t0 = Date.now();
  let answer;
  try {
    if (!/^[A-Z0-9_]{2,20}$/.test(loginKey)) throw new Error('no MOSL login key for this account');
    // 0.9.1 (24-Dec-2026): the 08:00 daily login always logs in afresh, and any other read that MOSL answers
    // "Invalid Token" logs in again once and retries. A login made after midnight (01:45 nudge, 24-Dec) was ended by
    // MOSL overnight, but was kept as "today's" — so the 08:00 and 08:05 logins failed on the dead session.
    let ctx = await session(iba, loginKey, { fresh: kind === 'login', why: kind === 'login' ? 'login' : 'read' });
    let r = await post(ctx, PATHS[kind], { clientcode: '' });
    if (kind !== 'login' && deadSession(r)) {
      log('read_relogin', { kind });
      ctx = await session(iba, loginKey, { fresh: true, why: 'read' });
      r = await post(ctx, PATHS[kind], { clientcode: '' });
    }
    if (!okReply(r && r.json)) throw new Error(`MOSL ${kind}: ${String((r && r.json && r.json.message) || (r && r.raw) || `http ${r && r.http}`).slice(0, 160)}`);
    const rows = rowsOf(r.json);
    let extra = wrap(kind, SHAPE[kind](rows));
    if (kind === 'login') {
      // MOSL Plan 4.5 (was the relay's daily_login): keep today's session in the account's record (mosl-probe relay_session),
      // so WMS shows the account as logged in today. A failed save fails the login — broker-login then retries and alerts.
      const sv = await deps.saveSession(loginKey, ctx.authToken);
      if (!sv || !sv.ok) throw new Error(`logged in, but today's session was not saved: ${String((sv && sv.error) || 'no answer').slice(0, 120)}`);
      extra = { logged_in_at: ctx.loggedInAt || null, session_saved: true };
      if (typeof deps.onLogin === 'function') { try { deps.onLogin(iba); } catch (_) {} }   // DP2.4: a login is a natural point to retry (C1, C2, C19)
    }
    answer = { ok: true, result: { kind, as_of: new Date().toISOString(), ms: Date.now() - t0, ...extra } };
  } catch (e) {
    answer = { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  }
  log('read_done', { kind, ok: answer.ok, ms: Date.now() - t0, err: answer.ok ? undefined : answer.error });
  try { await gate.call('read_result', { id, ok: answer.ok, result: answer.ok ? answer.result : null, error: answer.ok ? null : answer.error }); }
  catch (e) { log('read_post_failed', { kind, err: String((e && e.message) || e) }); }
  return answer;
}
function wrap(kind, v) { return kind === 'funds' ? { funds: v } : kind === 'positions' ? { positions: v } : kind === 'trades' ? { trades: v } : kind === 'orders' ? { orders: v } : {}; }

module.exports = { handleRead, funds, positions, trades, orders, PATHS, deadSession };
