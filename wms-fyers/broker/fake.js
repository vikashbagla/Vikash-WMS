// wms-fyers/broker/fake.js — a fake Fyers for the conformance tests (Build Plan 2.4).
// Same interface as broker/fyers.js. Never talks to the network.
// Behaviours a test can switch on: refuse, unclear reply, delay, part fills, frozen order,
// refused price change, passed trigger, feed dead, outside change, GTT firing.

'use strict';

class FakeFyers {
  constructor({ clock, emit }) {
    this.clock = clock;
    this.emit = emit || (() => {});       // (account, update) → engine.onOrderUpdate
    this.orders = new Map();               // id → order
    this.gtts = new Map();
    this.quotes = new Map();               // symbol → { bid, ask, last }
    this.calls = [];                       // every call made, for the tests to inspect
    this.seq = 0;
    this.b = {};                           // behaviour switches
  }

  _id(p) { this.seq += 1; return `${p}${String(this.seq).padStart(6, '0')}`; }
  _rec(kind, account, body) { this.calls.push({ kind, account, body, t: this.clock.now() }); }

  setQuote(symbol, q) { this.quotes.set(symbol, { ...this.quotes.get(symbol), ...q }); }

  async place(account, body) {
    this._rec('place', account, body);
    if (this.b.placeUnclear) { const keep = this.b.placeUnclearKeeps; this.b.placeUnclear = false;
      if (keep) this._book(account, body); throw new Error('socket hang up'); }
    if (this.b.refuse) return { ok: false, definite: true, code: 'REFUSED', message: this.b.refuse, raw: { s: 'error', message: this.b.refuse } };
    if (body.type === 2 || body.type === 3) throw new Error('TEST FAILURE: market / stop-market sent to broker');
    if (body.type === 4 && this.b.refusePassedTrigger) {
      const q = this.quotes.get(body.symbol) || {};
      const past = body.side === 1 ? q.last >= body.stopPrice : q.last <= body.stopPrice;
      if (past) return { ok: false, definite: true, code: 'TRIGGER_PASSED', message: 'trigger price already crossed', raw: {} };
    }
    const o = this._book(account, body);
    if (this.b.fillBeforeReply) this._fill(o, o.qty, this.b.fillBeforeReply);   // C10
    return { ok: true, id: o.id, raw: { s: 'ok', id: o.id } };
  }

  _book(account, body) {
    const o = { id: this._id('F'), fyersId: body.fyersId || `fy-${this._id('U')}`, account, tag: body.orderTag, symbol: body.symbol, side: body.side, qty: body.qty,
      type: body.type, limitPrice: body.limitPrice, stopPrice: body.stopPrice, status: 6, filledQty: 0, avgPrice: null,
      triggered: body.type !== 4 };
    this.orders.set(o.id, o);
    this._emit(o);
    return o;
  }

  async placeGtt(account, body) {
    this._rec('placeGtt', account, body);
    if (this.b.refuse) return { ok: false, definite: true, code: 'REFUSED', message: this.b.refuse, raw: {} };
    const g = { id: this._id('G'), account, body, active: true, fyersId: `fy-${this._id('U')}` };
    this.gtts.set(g.id, g);
    return { ok: true, id: g.id, raw: { s: 'ok', id: g.id, id_fyers: this.b.noFyersId ? undefined : g.fyersId } };
  }

  async modifyGtt(account, body) {
    this._rec('modifyGtt', account, body);
    const g = this.gtts.get(body.id);
    if (!g || !g.active) return { ok: false, definite: true, code: 'REFUSED', message: 'no active GTT', raw: {} };
    g.body = { ...g.body, orderInfo: { ...g.body.orderInfo, leg1: body.orderInfo.leg1 } };
    return { ok: true, raw: { s: 'ok' } };
  }

  async cancelGtt(account, id) {
    this._rec('cancelGtt', account, { id });
    const g = this.gtts.get(id); if (g) g.active = false;
    return { ok: true, raw: {} };
  }

  async modify(account, body) {
    this._rec('modify', account, body);
    const o = this.orders.get(body.id);
    if (!o) return { ok: false, definite: true, code: 'REFUSED', message: 'no such order', raw: {} };
    if (this.b.frozen) return { ok: false, definite: true, code: 'FROZEN', message: 'order frozen', raw: {} };
    if (this.b.modifyUnclear) { this.b.modifyUnclear = false; throw new Error('timeout'); }
    if (this.b.refuseModify) { this.b.refuseModify = false; return { ok: false, definite: true, code: 'PRICE_REFUSED', message: 'price change not allowed', raw: {} }; }
    if (o.status === 2) return { ok: false, definite: true, code: 'ALREADY_FILLED', message: 'order already filled', raw: {} };
    if (body.type == null) return { ok: false, definite: true, code: 'REFUSED', message: 'limitPrice does not match: 0', raw: {} };   // real Fyers (T3, 07-Dec)
    if (body.type != null && body.type !== o.type && !(o.type === 4 && body.type === 1)) {
      throw new Error('TEST FAILURE: kind change sent to broker');
    }
    const same = (body.limitPrice == null || body.limitPrice === o.limitPrice)
      && (body.stopPrice == null || body.stopPrice === o.stopPrice) && (body.qty == null || body.qty === o.qty);
    if (same) return { ok: false, definite: true, code: 'NO_CHANGE', message: 'no fields changed', raw: {} };
    if (body.limitPrice != null) o.limitPrice = body.limitPrice;
    if (body.stopPrice != null) o.stopPrice = body.stopPrice;
    if (body.qty != null) o.qty = body.qty;
    o.modifies = (o.modifies || 0) + 1;
    this._emit(o);
    return { ok: true, raw: { s: 'ok' } };
  }

  async cancel(account, id) {
    this._rec('cancel', account, { id });
    const o = this.orders.get(id);
    if (!o) return { ok: false, definite: true, code: 'REFUSED', message: 'no such order', raw: {} };
    if (this.b.frozen) return { ok: false, definite: true, code: 'FROZEN', message: 'order frozen', raw: {} };
    if (o.status === 2) return { ok: false, definite: true, code: 'ALREADY_FILLED', message: 'already filled', raw: {} };
    if (o.status === 1) return { ok: false, definite: true, code: 'ALREADY_CANCELLED', message: 'already cancelled', raw: {} };
    o.status = 1; this._emit(o);
    return { ok: true, raw: { s: 'ok' } };
  }

  async gttBook(account) {
    this._rec('gttBook', account, {});
    if (this.b.gttBookFails) return { ok: false, message: 'gtt book unavailable' };
    return { ok: true, gtts: [...this.gtts.values()].filter((g) => g.account === account && !g.gone).map((g) => {
      const l1 = g.body.orderInfo.leg1, l2 = g.body.orderInfo.leg2;
      return { id: g.id, fyersId: g.fyersId, status: g.fired ? 2 : (g.active ? 6 : 1),
        trigger: l1.triggerPrice, limit: l1.price, qty: l1.qty,
        trigger2: l2 ? l2.triggerPrice : null, limit2: l2 ? l2.price : null, qty2: l2 ? l2.qty : null };
    }) };
  }

  async orderBook(account) {
    this._rec('orderBook', account, {});
    return { ok: true, orders: [...this.orders.values()].filter((o) => o.account === account).map((o) => ({ ...o })) };
  }

  /** Called by the test harness every clock step: triggers, GTT firing and fills from the quotes. */
  match() {
    for (const g of this.gtts.values()) {
      if (!g.active) continue;
      const q = this.quotes.get(g.body.symbol); if (!q || q.last == null) continue;
      const leg1 = g.body.orderInfo.leg1, leg2 = g.body.orderInfo.leg2;
      let legHit = null;
      if (leg2) {                                          // OCO: leg 1 above, leg 2 below (F5)
        if (q.last >= leg1.triggerPrice) legHit = leg1; else if (q.last <= leg2.triggerPrice) legHit = leg2;
      } else if ((g.body.side === 1 && q.last >= leg1.triggerPrice) || (g.body.side === -1 && q.last <= leg1.triggerPrice)) {
        legHit = leg1;
      }
      if (!legHit) continue;
      g.active = false; g.fired = true;                    // fires once (F4)
      this._book(g.account, { fyersId: this.b.noFyersId ? undefined : g.fyersId, orderTag: null, symbol: g.body.symbol, side: g.body.side, qty: legHit.qty,   // real Fyers: no tag on the fired order (T4)
        type: 1, limitPrice: legHit.price, stopPrice: 0 });
    }
    for (const o of this.orders.values()) {
      if (o.status !== 6) continue;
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
    o.status = o.filledQty >= o.qty ? 2 : 6;
    this._emit(o);
  }

  /** Simulate a change made in the Fyers app (C26). */
  outsideChange(id, limitPrice) { const o = this.orders.get(id); o.limitPrice = limitPrice; this._emit(o); }
  /** Simulate a change made in the Fyers app to a GTT: leg 1 values; no feed message (as real Fyers). */
  outsideGttChange(id, leg1) { const g = this.gtts.get(id); g.body = { ...g.body, orderInfo: { ...g.body.orderInfo, leg1: { ...g.body.orderInfo.leg1, ...leg1 } } }; }
  /** Simulate a GTT cancelled in the Fyers app (still listed, status cancelled) or gone from the list (expired). */
  outsideGttCancel(id, { gone = false } = {}) { const g = this.gtts.get(id); g.active = false; if (gone) g.gone = true; }
  /** Simulate a change made in the Fyers app to a day order: any of limit, trigger, quantity. */
  outsideEdit(id, f) { const o = this.orders.get(id); Object.assign(o, f); this._emit(o); }
  /** Simulate an order placed in the Fyers app (C25). */
  outsideOrder(account, symbol) { const o = this._book(account, { orderTag: null, symbol, side: 1, qty: 1, type: 1, limitPrice: 1, stopPrice: 0 }); return o; }
  expire(id) { const o = this.orders.get(id); o.status = 7; this._emit(o); }
  /** An unfilled day order dropped at the close, or cancelled in the Fyers app — Fyers reports both as "Cancelled" (1). */
  dropCancelled(id) { const o = this.orders.get(id); o.status = 1; this._emit(o); }

  _emit(o) {
    if (this.b.feedDead) return;
    const msg = { id: o.id, tag: o.tag, status: o.status, qty: o.qty, filledQty: o.filledQty, avgPrice: o.avgPrice,
      limitPrice: o.limitPrice, stopPrice: o.stopPrice, symbol: o.symbol, side: o.side, type: o.type, fyersId: this.b.noFyersId ? null : o.fyersId, source: 'feed' };
    this.pendingEmits = this.pendingEmits || [];
    this.pendingEmits.push([o.account, msg]);
  }

  /** Deliver queued feed messages (the harness calls this, so delivery is asynchronous like the real feed). */
  deliver() {
    const q = this.pendingEmits || []; this.pendingEmits = [];
    for (const [a, m] of q) { this.emit(a, m); if (this.b.duplicateFeed) this.emit(a, { ...m }); }
  }
}

module.exports = { FakeFyers };
