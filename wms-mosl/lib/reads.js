// wms-mosl/lib/reads.js — MOSL reads on request (21-Dec-2026; MOSL Plan 4.2.3 balance, 4.2.4 positions, 3.8 trade book).
// MOSL answers only the Droplet (M1), so the window's server function cannot read it. It writes a request row
// (migration 228, wms_broker_read_request) whose NOTIFY on channel `wms_mosl_read` reaches this service on its
// listen line; this reads MOSL with the account's day login and posts the answer through the gate (op read_result).
// Read-only: only /rest/report/ and /rest/book/ paths (lib/mosl.js refuses anything else here).
// Meters: one gate call per window read (owner-driven, a few a day); no timer.

'use strict';

const PATHS = {
  funds: '/rest/report/v3/getreportmarginsummary',
  positions: '/rest/book/v4/getposition',
  trades: '/rest/book/v4/gettradebook',
};
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const rowsOf = (j) => (Array.isArray(j && j.data) ? j.data : (j && j.data ? [j.data] : []));
// MOSL says "NO RECORDS FOUND" with status SUCCESS for an empty book (27-Nov runs)
const okReply = (j) => !!j && String(j.status || '').toUpperCase() === 'SUCCESS';
const ACCT = /client|accountid|^userid$/i;               // never pass an account code back to the browser
const clean = (r) => Object.fromEntries(Object.entries(r || {}).filter(([k]) => !ACCT.test(k)));

/** Balance: MOSL's margin summary rows (srno, particulars, amount) → the window's four lines + all rows.
 *  srno 100 Total Available Margin (A−B−C−D), 200 Total Margin (A), 300 Margin Usage (B) — 08-Dec funds_detail run. */
function funds(rows) {
  const by = new Map(rows.map((r) => [Number(r.srno), num(r.amount)]));
  const pick = (n) => (by.has(n) ? by.get(n) : null);
  return {
    available: pick(100), total: pick(200), used: pick(300), cash: pick(201), collateral: pick(220),
    lines: rows.map((r) => ({ srno: Number(r.srno), title: String(r.particulars || ''), amount: num(r.amount) })),
  };
}

/** Positions: one row per contract with a net quantity, as MOSL gives it (unit to confirm at the first live position). */
function positions(rows) {
  return rows.map((r) => ({
    exchange: r.exchange || null, symbol: r.symbol || null, token: r.symboltoken != null ? String(r.symboltoken) : null,
    product: r.productname || null, expiry: r.expirydate || null,
    buy_qty: num(r.buyquantity), sell_qty: num(r.sellquantity), net_qty: num(r.buyquantity) - num(r.sellquantity),
    day_buy_qty: num(r.daybuyquantity), day_sell_qty: num(r.daysellquantity),
    cf_buy_qty: num(r.cfbuyquantity), cf_sell_qty: num(r.cfsellquantity),
    lot_size: r.lotsize != null ? num(r.lotsize) : null, ltp: r.LTP != null ? num(r.LTP) : null,
  })).filter((p) => p.symbol);
}

/** Trade book: every field MOSL gives except account codes (the import maps them; 3.8). */
function trades(rows) { return rows.map(clean); }

const SHAPE = { funds, positions, trades };

/**
 * Handle one NOTIFY payload. deps: { session(iba, loginKey) → ctx, post(ctx, path, body), gate: { call(op, args) }, log }.
 * Never throws; always answers the request (ok or error) so the window never waits for nothing.
 */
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
    const ctx = await session(iba, loginKey);
    const r = await post(ctx, PATHS[kind], { clientcode: '' });
    if (!okReply(r && r.json)) throw new Error(`MOSL ${kind}: ${String((r && r.json && r.json.message) || (r && r.raw) || `http ${r && r.http}`).slice(0, 160)}`);
    const rows = rowsOf(r.json);
    answer = { ok: true, result: { kind, as_of: new Date().toISOString(), ms: Date.now() - t0, ...wrap(kind, SHAPE[kind](rows)) } };
  } catch (e) {
    answer = { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  }
  log('read_done', { kind, ok: answer.ok, ms: Date.now() - t0, err: answer.ok ? undefined : answer.error });
  try { await gate.call('read_result', { id, ok: answer.ok, result: answer.ok ? answer.result : null, error: answer.ok ? null : answer.error }); }
  catch (e) { log('read_post_failed', { kind, err: String((e && e.message) || e) }); }
  return answer;
}
function wrap(kind, v) { return kind === 'funds' ? { funds: v } : kind === 'positions' ? { positions: v } : { trades: v }; }

module.exports = { handleRead, funds, positions, trades, PATHS };
