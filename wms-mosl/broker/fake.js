// wms-mosl/broker/fake.js — a fake MOSL for the conformance tests (MOSL Plan B7). Never talks to the network.
// Same interface as broker/mosl.js: place / modify / cancel / orderBook, replies { ok, id, raw } or
// { ok:false, definite, code, message } (or a thrown error = unclear). Every place and modify is also turned
// into the real MOSL wire body (translate-mosl) and checked, so a body MOSL would refuse fails the test.
// Order messages carry MOSL's own status words (Confirm, Traded, Cancel, Rejected …), as broker/mosl.js
// passes them on, so the status mapping is tested too.
// Behaviours a test can switch on: refuse, unclear reply, part fills, frozen order, refused price change,
// feed dead, outside change, fill before the reply, NSE / BSE F&O reported in units (b.reportUnits = the lot).

'use strict';

const T = require('../lib/translate-mosl');

const OPEN = 'Confirm', FILLED = 'Traded', CANCELLED = 'Cancel';

class FakeMosl {
  constructor({ clock, emit }) {
    this.clock = clock;
    this.emit = emit || (() => {});
    this.orders = new Map();
    this.quotes = new Map();
    this.calls = [];
    this.seq = 0;
    this.b = {};
  }

  _id() { this.seq += 1; return `1600${String(this.seq).padStart(6, '0')}TEST`; }   // like MOSL's uniqueorderid
  _rec(kind, account, body, wire) { this.calls.push({ kind, account, body, wire, t: this.clock.now() }); }

  setQuote(symbol, q) { this.quotes.set(symbol, { ...this.quotes.get(symbol), ...q }); }

  async place(account, body) {
    const wire = T.placeWire(body);                       // throws on a kind MOSL is never sent (M2)
    this._rec('place', account, body, wire);
    if (wire.ordertype === 'MARKET' || wire.ordertype === 'SL-M') throw new Error('TEST FAILURE: market / stop-market sent to broker');
    if (wire.orderduration !== 'DAY' || wire.goodtilldate !== '') throw new Error('TEST FAILURE: carry-over sent to MOSL (M3)');
    if (!wire.tag || String(wire.tag).length > 10) throw new Error('TEST FAILURE: tag longer than 10 characters (M12)');
    if (wire.ordertype === 'STOPLOSS' && (wire.buyorsell === 'SELL' ? wire.price > wire.triggerprice : wire.price < wire.triggerprice)) {
      return { ok: false, definite: true, code: 'REFUSED', message: 'MO1078 limit price on the wrong side of the trigger', raw: { errorcode: 'MO1078' } };
    }
    if (this.b.placeUnclear) { const keep = this.b.placeUnclearKeeps; this.b.placeUnclear = false;
      if (keep) this._book(account, body); throw new Error('socket hang up'); }
    if (this.b.refuse) return { ok: false, definite: true, code: 'REFUSED', message: this.b.refuse, raw: { status: 'FAILED', message: this.b.refuse } };
    const o = this._book(account, body);
    if (this.b.fillBeforeReply) this._fill(o, o.qty, this.b.fillBeforeReply);   // C10
    return { ok: true, id: o.id, raw: { status: 'SUCCESS', uniqueorderid: o.id } };
  }

  _book(account, body) {
    const o = { id: this._id(), account, tag: body.orderTag, symbol: body.symbol, side: body.side, qty: body.qty,
      type: body.type, limitPrice: body.limitPrice, stopPrice: body.stopPrice, status: OPEN, filledQty: 0, avgPrice: null,
      triggered: body.type !== T.TYPE.STOP_LIMIT, lastmodifiedtime: this.clock.now() };
    this.orders.set(o.id, o);
    this._emit(o);
    return o;
  }

  async modify(account, body) {
    (this.modifyStarts = this.modifyStarts || []).push(this.clock.now());
    this.inFlightModify = (this.inFlightModify || 0) + 1;
    this.maxInFlightModify = Math.max(this.maxInFlightModify || 0, this.inFlightModify);
    try {
      if (this.b.modifyDelayMs) await this.clock.sleep(this.b.modifyDelayMs);   // a slow MOSL reply (T5, 17-Dec)
      return await this._modify(account, body);
    } finally { this.inFlightModify -= 1; (this.modifyEnds = this.modifyEnds || []).push(this.clock.now()); }
  }

  async _modify(account, body) {
    const o = this.orders.get(body.id);
    // the adapter repeats every field from a fresh read (M6) — the fake does the same, so the wire is checked
    const wire = o ? T.modifyWire(body, { uniqueorderid: o.id, ordertype: o.type === 4 ? 'Stop Loss' : 'Limit', price: o.limitPrice,
      triggerprice: o.stopPrice, quantityinlot: o.qty, totalqtytraded: o.filledQty, lastmodifiedtime: o.lastmodifiedtime }) : null;
    this._rec('modify', account, body, wire);
    if (!o) return { ok: false, definite: true, code: 'REFUSED', message: 'no such order', raw: {} };
    if (this.b.frozen) return { ok: false, definite: true, code: 'FROZEN', message: '1000310 order frozen', raw: { errorcode: '1000310' } };
    if (this.b.modifyUnclear) { this.b.modifyUnclear = false; throw new Error('timeout'); }
    if (this.b.refuseModify) { this.b.refuseModify = false; return { ok: false, definite: true, code: 'PRICE_REFUSED', message: 'price change not allowed', raw: {} }; }
    if (o.status === FILLED) return { ok: false, definite: true, code: 'ALREADY_FILLED', message: 'order already traded', raw: {} };
    if (body.type != null && body.type !== o.type && !(o.type === 4 && body.type === 1)) throw new Error('TEST FAILURE: kind change sent to broker');
    const same = (body.limitPrice == null || body.limitPrice === o.limitPrice)
      && (body.stopPrice == null || body.stopPrice === o.stopPrice) && (body.qty == null || body.qty === o.qty);
    if (same) return { ok: false, definite: true, code: 'NO_CHANGE', message: 'no fields changed', raw: {} };
    if (body.limitPrice != null) o.limitPrice = body.limitPrice;
    if (body.stopPrice != null) o.stopPrice = body.stopPrice;
    if (body.type === 1 && o.type === 4) { o.type = 1; o.stopPrice = 0; o.triggered = true; }
    if (body.qty != null) o.qty = body.qty;
    o.modifies = (o.modifies || 0) + 1; o.lastmodifiedtime = this.clock.now();
    this._emit(o);
    return { ok: true, raw: { status: 'SUCCESS' } };
  }

  async cancel(account, id) {
    this._rec('cancel', account, { id }, T.cancelWire(id));
    const o = this.orders.get(id);
    if (!o) return { ok: false, definite: true, code: 'REFUSED', message: 'no such order', raw: {} };
    if (this.b.frozen) return { ok: false, definite: true, code: 'FROZEN', message: '1000310 order frozen', raw: { errorcode: '1000310' } };
    if (o.status === FILLED) return { ok: false, definite: true, code: 'ALREADY_FILLED', message: 'already traded', raw: {} };
    if (o.status === CANCELLED) return { ok: false, definite: true, code: 'ALREADY_CANCELLED', message: 'already cancelled', raw: {} };
    o.status = CANCELLED; this._emit(o);
    return { ok: true, raw: { status: 'SUCCESS' } };
  }

  async orderBook(account) {
    this._rec('orderBook', account, {});
    const u = this.b.reportUnits || 1;
    return { ok: true, orders: [...this.orders.values()].filter((o) => o.account === account).map((o) => ({ ...o, qty: o.qty * u, filledQty: o.filledQty * u })) };
  }

  /** Called by the test harness every clock step: triggers and fills from the quotes. */
  match() {
    for (const o of this.orders.values()) {
      if (o.status !== OPEN) continue;
      const q = this.quotes.get(o.symbol); if (!q) continue;
      if (!o.triggered) {
        const past = o.side === 1 ? q.last >= o.stopPrice : q.last <= o.stopPrice;
        if (!past) continue;
        o.triggered = true;
      }
      if (this.b.noFills) continue;
      const best = o.side === 1 ? q.ask : q.bid;
      if (best == null) continue;
      const crosses = o.side === 1 ? o.limitPrice >= best : o.limitPrice <= best;
      if (!crosses) continue;
      const piece = this.b.partial ? Math.min(this.b.partial, o.qty - o.filledQty) : o.qty - o.filledQty;
      this._fill(o, piece, best);
      if (this.b.partialOnce) { this.b.partial = 0; this.b.partialOnce = false; this.b.noFills = true; }
    }
  }

  _fill(o, qty, price) {
    const before = o.filledQty;
    o.filledQty += qty;
    o.avgPrice = ((o.avgPrice || 0) * before + price * qty) / o.filledQty;
    o.status = o.filledQty >= o.qty ? FILLED : OPEN;    // MOSL shows a part-filled order as Confirm / Partial
    this._emit(o);
  }

  outsideEdit(id, f) { const o = this.orders.get(id); Object.assign(o, f); this._emit(o); }
  outsideChange(id, limitPrice) { this.outsideEdit(id, { limitPrice }); }
  outsideOrder(account, symbol) { return this._book(account, { orderTag: null, symbol, side: 1, qty: 1, type: 1, limitPrice: 1, stopPrice: 0 }); }
  /** End of the day for an unfilled DAY order. MOSL has no "Expired" word (Results v1 §3) — assumed "Cancel";
   *  to confirm in test T8 (M19). */
  expire(id) { const o = this.orders.get(id); o.status = CANCELLED; this._emit(o); }

  _emit(o) {
    if (this.b.feedDead) return;
    const u = this.b.reportUnits || 1;                  // 0.9.2: real MOSL reports NSE / BSE F&O in units (lots × lot)
    const msg = { id: o.id, tag: o.tag, status: o.status, qty: o.qty * u, filledQty: o.filledQty * u, avgPrice: o.avgPrice,
      limitPrice: o.limitPrice, stopPrice: o.stopPrice, symbol: o.symbol, side: o.side, type: o.type, source: 'feed' };
    this.pendingEmits = this.pendingEmits || [];
    this.pendingEmits.push([o.account, msg]);
  }

  deliver() {
    const q = this.pendingEmits || []; this.pendingEmits = [];
    for (const [a, m] of q) { this.emit(a, m); if (this.b.duplicateFeed) this.emit(a, { ...m }); }
  }
}

module.exports = { FakeMosl };
