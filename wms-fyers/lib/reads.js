// wms-fyers/lib/reads.js — account reads on request (Order Service Rulebook v6 R13; owner 23-Dec-2026: a feature of the
// service — no engine changes). A caller asks the database (wms_broker_read_request, migration 233); its notice on
// channel `wms_fyers_read` reaches this service on its listen line; this reads Fyers with the account's day session
// and answers through the gate (op read_result). The database turns the answer into the one standard shape (R13.3).
// Offered: positions (register F19). Read-only: GET only — no order call can come from here.
// Meters: per request (caller-driven), no timer; one gate call for the answer, plus one for the session if not yet held.

'use strict';

const KINDS = new Set(['positions']);

/** Fyers net positions → R13.3 rows: key = Fyers symbol (= the master symbol); MCX quantity in lots, other F&O in units. */
function positions(netPositions) {
  const out = [];
  for (const p of netPositions || []) {
    const key = String(p.symbol || ''); if (!key) continue;
    let qty = Number(p.netQty); if (!Number.isFinite(qty)) qty = Number(p.qty || 0) * (Number(p.side) < 0 ? -1 : 1);
    const exchange = key.split(':')[0].toUpperCase();
    out.push({ key, key_type: 'symbol', exchange, qty, unit: exchange === 'MCX' ? 'lots' : 'units' });
  }
  return out;
}

/**
 * Handle one notice. deps: { broker (setSession, tokens, positions), gate: { call(op, args) }, log }.
 * Never throws; always answers the request so the caller never waits for nothing.
 */
async function handleRead(payload, deps) {
  const { broker, gate, log } = deps;
  let req;
  try { req = JSON.parse(payload); } catch (_) { log('read_bad_payload', {}); return { ok: false }; }
  const { id, kind, iba } = req || {};
  if (!id || !iba || !kind) { log('read_bad_request', { kind }); return { ok: false }; }
  const t0 = Date.now();
  let answer;
  try {
    if (!KINDS.has(kind)) throw new Error(`read "${kind}" is not offered by wms-fyers (positions only)`);
    if (!broker.tokens.get(iba)) {
      const s = await gate.call('read_session', { iba });
      const token = s && s.sessions && s.sessions[iba];
      if (!token) throw new Error('this account has not logged in today');
      broker.setSession(iba, token);
    }
    const r = await broker.positions(iba);
    if (!r.ok) throw new Error(`Fyers positions: ${String(r.message || 'no answer').slice(0, 160)}`);
    answer = { ok: true, result: { kind, as_of: new Date().toISOString(), ms: Date.now() - t0, positions: positions(r.netPositions) } };
  } catch (e) {
    answer = { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  }
  log('read_done', { kind, ok: answer.ok, ms: Date.now() - t0, err: answer.ok ? undefined : answer.error });
  try { await gate.call('read_result', { id, ok: answer.ok, result: answer.ok ? answer.result : null, error: answer.ok ? null : answer.error }); }
  catch (e) { log('read_post_failed', { kind, err: String((e && e.message) || e) }); }
  return answer;
}

module.exports = { handleRead, positions, KINDS };
