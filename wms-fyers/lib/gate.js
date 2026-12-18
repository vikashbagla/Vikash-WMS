// wms-fyers/lib/gate.js — signed calls to the gate Edge Function (R11.1).
// Same HMAC wire format as wms-live (METHOD \n TIMESTAMP \n NONCE \n sha256(body)).
// Modes shadow / test point at the TEST gate `osr-test-gate` (osr_test area); mode live points at the
// live gate `wms-fyers-gate` (migration 185, new-format rows only). Everything sent is scrubbed of
// sessions and keys (R11.2).

'use strict';

const crypto = require('node:crypto');
const { scrub } = require('./scrub');

class Gate {
  constructor({ url, anonKey, secret, fetchImpl = fetch, log = () => {} }) {
    Object.assign(this, { url, anonKey, secret, fetch: fetchImpl, log });
  }

  _sign(body) {
    const ts = new Date().toISOString();
    const nonce = crypto.randomBytes(16).toString('hex');
    const hash = crypto.createHash('sha256').update(body).digest('hex');
    const sig = crypto.createHmac('sha256', this.secret).update(['POST', ts, nonce, hash].join('\n')).digest('hex');
    return { 'X-WMS-Timestamp': ts, 'X-WMS-Nonce': nonce, 'X-WMS-Signature': sig };
  }

  async call(op, args = {}) {
    const body = JSON.stringify(scrub({ op, ...args }));
    let res;
    try {
      res = await this.fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: this.anonKey, Authorization: `Bearer ${this.anonKey}`, ...this._sign(body) },
        body, signal: AbortSignal.timeout(15000),
      });
    } catch (e) { throw Object.assign(new Error(`gate ${op}: ${e.message}`), { serverError: true }); }
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch (_) {}
    if (!res.ok) throw Object.assign(new Error(`gate ${op} ${res.status}: ${text.slice(0, 200)}`), { serverError: res.status >= 500 });
    return json;
  }

  claim(broker, claimedBy) { return this.call('claim', { broker, claimed_by: claimedBy }); }   // reply holds the session: never logged
  working(broker)          { return this.call('working', { broker }); }
  peek(id)                 { return this.call('peek', { id }); }

  /** The reporter interface the engine expects (lib/engine.js). */
  reporter() {
    return {
      result: (row, f) => this.call('report', { id: baseId(row.id), fields: wire(f) }),
      snapshot: (row, log) => this.call('report', { id: baseId(row.id), fields: { chase_log: log } }).catch(() => {}),
      alert: (evt) => this.call('alert', { event: { kind: 'alert', ...evt } }),
      nudgeImport: (account, id) => this.call('alert', { event: { kind: 'nudge_import', account, broker_order_id: id } }).catch(() => {}),
      fired: (row, brokerId) => this.call('fired', { id: baseId(row.id), broker_order_id: brokerId }),
      /** Is the market open now for this contract (R7.17)? true / false; null when the gate cannot say. */
      marketOpen: async (symbol) => { const r = await this.call('market_open', { broker_symbol: symbol }); return r && typeof r.open === 'boolean' ? r.open : null; },
      replace: async (row, lots) => {
        const r = await this.call('replace', { id: baseId(row.id), lots });
        if (!r || !r.ok) throw new Error(`replace refused: ${r && r.error}`);
        return r.command;
      },
    };
  }
}

// a DAY two-leg order's second leg is tracked as "<id>:leg2" inside the engine; it reports on its row
const baseId = (id) => String(id).split(':')[0];

/** Engine report → gate fields (status words, broker id, fills, log). */
function wire(f) {
  const out = {};
  if (f.status) out.status = f.status;            // DONE = a modify / cancel row carried out
  for (const k of ['broker_order_id', 'filled_lots', 'avg_price', 'broker_response', 'changed_outside', 'error', 'chase_log', 'final']) if (f[k] != null) out[k] = f[k];
  if (f.note && !out.error) out.note = f.note;
  return out;
}

module.exports = { Gate, wire };
