// wms-mosl/broker/mosl.js — the MOSL adapter: orders, books, and the order + trade feed (MOSL Plan 2.1.1, B3).
// Same interface as wms-fyers/broker/fyers.js, so the engine is the same shape:
//   place / modify / cancel / orderBook → { ok, id, raw } | { ok:false, definite:true, code, message, raw }
//   a network error or a reply that cannot be read is thrown → the engine treats it as UNCLEAR (never re-sent, R3.8).
// Order updates handed to the engine: { id, tag, status (MOSL word), qty, filledQty, avgPrice, limitPrice,
//   stopPrice, type, side, symbol, source }. Fills come only from trade messages (register M9; Results v1 §8:
//   TRADED order frames carry averageprice 0), so trades are added up per order here.
// Sessions (MOSL logins) are held in memory per account and never logged (R11.2).

'use strict';

const T = require('../lib/translate-mosl');
const mosl = require('../lib/mosl');

const P = {
  place: '/rest/trans/v2/placeorder', modify: '/rest/trans/v5/modifyorder', cancel: '/rest/trans/v2/cancelorder',
  orderBook: '/rest/book/v5/getorderbook', orderDetail: '/rest/book/v5/getorderdetailbyuniqueorderid', tradeBook: '/rest/book/v4/gettradebook',
};
const FEED_URL = 'wss://openapi.motilaloswal.com/ws';

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const isStop = (t) => /STOP/i.test(String(t || ''));

/** Fills per order from trade rows: { [uniqueorderid]: { qty, value, trades:Set } }. */
class Fills {
  constructor() { this.by = new Map(); }
  add(t) {
    const id = String(t.uniqueorderid || ''); const no = String(t.tradeno || '');
    if (!id || !no) return null;
    const f = this.by.get(id) || { qty: 0, value: 0, trades: new Set() };
    if (f.trades.has(no)) return null;                    // the same trade twice (feed + book) counts once
    f.trades.add(no); f.qty += num(t.tradeqty) || 0; f.value += (num(t.tradeqty) || 0) * (num(t.tradeprice) || 0);
    this.by.set(id, f);
    return f;
  }
  of(id) { const f = this.by.get(String(id)); return f ? { filledQty: f.qty, avgPrice: f.qty ? f.value / f.qty : null } : { filledQty: 0, avgPrice: null }; }
}

/** One MOSL order row (book or feed) → the engine's update. */
function toUpdate(x, fills, source) {
  const id = String(x.uniqueorderid || '');
  const f = fills.of(id);
  const qty = num(x.orderqty) ?? num(x.quantityinlot) ?? num(x.totalqty);
  const traded = Math.max(num(x.qtytradedtoday) || 0, num(x.totalqtytraded) || 0);
  let status = x.orderstatus;
  // MOSL says TRADED before its trade message (or the trade book, > 1.5 s behind) has arrived: hold the word back
  // so a fill is never reported without its lots and price; the trade completes it (Results v1 §7–8, M9)
  if (T.statusOf(status, 0, 1) === 'FILLED' && f.filledQty < (traded || qty || 0)) status = 'CONFIRM';
  return {
    id, tag: x.tag || null, status, source, qty,
    filledQty: f.filledQty,                                // fills only from trades (M9)
    avgPrice: f.avgPrice,
    limitPrice: num(x.price), stopPrice: num(x.triggerprice) || 0,
    type: isStop(x.ordertype) ? T.TYPE.STOP_LIMIT : T.TYPE.LIMIT,
    side: /BUY/i.test(String(x.buyorsell || '')) ? 1 : -1,
    symbol: x.symbol || null, lastmodifiedtime: x.lastmodifiedtime || null,
  };
}

/** MOSL writes the reply status in different cases — "SUCCESS" on place / modify, "Success" on cancel (T8, 17-Dec). */
const ok = (j) => String((j && j.status) || '').toUpperCase() === 'SUCCESS';

class MoslBroker {
  constructor({ log = () => {}, post = mosl.post } = {}) {
    this.log = log; this.post = post;
    this.sessions = new Map();                            // account → MOSL login (in memory only)
    this.fills = new Fills();
  }

  setSession(account, ctx) { this.sessions.set(account, ctx); }
  _ctx(account) { const c = this.sessions.get(account); if (!c) throw new Error('no MOSL session for this account'); return c; }

  async _call(account, path, body) {
    const r = await this.post(this._ctx(account), path, body);
    if (!r || !r.json) throw new Error(`MOSL ${path}: http ${r && r.http} — reply not readable`);   // unclear
    return r.json;
  }

  _refusal(j) {
    const message = String(j.message || j.status || 'refused');
    const code = T.codeOf(j.errorcode, message);
    const text = j.errorcode ? `${j.errorcode} ${message}` : message;
    if (code === 'UNCLEAR') return { ok: false, unclear: true, definite: false, code, message: text, raw: j };   // R6.4: read the order before anything else
    return { ok: false, definite: true, code, message: text, raw: j };
  }

  async place(account, body) {
    const j = await this._call(account, P.place, T.placeWire(body));
    if (ok(j) && j.uniqueorderid) return { ok: true, id: String(j.uniqueorderid), raw: j };
    if (ok(j)) throw new Error('MOSL accepted the order but returned no order id');   // unclear: look up by tag
    return this._refusal(j);
  }

  /** A fresh read of one order (the newest row MOSL returns for it). */
  async readOrder(account, id) {
    const j = await this._call(account, P.orderDetail, { clientcode: '', uniqueorderid: String(id) });
    const rows = Array.isArray(j.data) ? j.data : (j.data ? [j.data] : []);
    return rows.length ? rows[rows.length - 1] : null;
  }

  /** Modify: read the order, repeat every field with the change (M6); MO1089 (time not current) → read and retry once. */
  async modify(account, body) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const cur = await this.readOrder(account, body.id);
      if (!cur) return { ok: false, definite: true, code: 'REFUSED', message: 'order not found at MOSL', raw: null };
      const st = T.statusOf(cur.orderstatus, 0, 1);
      if (st === 'FILLED') return { ok: false, definite: true, code: 'ALREADY_FILLED', message: 'order already traded', raw: cur };
      if (st === 'CANCELLED' || st === 'REJECTED') return { ok: false, definite: true, code: 'REFUSED', message: `order is ${cur.orderstatus}`, raw: cur };
      const wire = T.modifyWire(body, cur);
      const same = wire.newprice === num(cur.price) && wire.newtriggerprice === (num(cur.triggerprice) || 0)
        && wire.newquantityinlot === (num(cur.quantityinlot) ?? num(cur.orderqty)) && wire.newordertype === (isStop(cur.ordertype) ? 'STOPLOSS' : 'LIMIT');
      if (same) return { ok: false, definite: true, code: 'NO_CHANGE', message: 'no fields changed', raw: null };
      const j = await this._call(account, P.modify, wire);
      if (ok(j)) return { ok: true, raw: j };
      const r = this._refusal(j);
      if (r.code === 'STALE_MODIFY_TIME' && attempt === 0) { this.log('mosl_modify_retry', { id: body.id }); continue; }
      return r;
    }
    return { ok: false, definite: true, code: 'REFUSED', message: 'modify refused twice (MO1089)', raw: null };
  }

  async cancel(account, id) {
    const j = await this._call(account, P.cancel, T.cancelWire(id));
    if (ok(j)) return { ok: true, raw: j };
    const r = this._refusal(j);
    if (r.code === 'REFUSED') {                           // already final? read it, so the engine gets the right code
      const cur = await this.readOrder(account, id).catch(() => null);
      const st = cur && T.statusOf(cur.orderstatus, 0, 1);
      if (st === 'FILLED') return { ...r, code: 'ALREADY_FILLED' };
      if (st === 'CANCELLED') return { ...r, code: 'ALREADY_CANCELLED' };
    }
    return r;
  }

  /** Today's orders, with fills added up from the trade book (gap-fill, restart, unclear replies — R7.4, R9.3). */
  async orderBook(account) {
    const tb = await this._call(account, P.tradeBook, { clientcode: '' });
    for (const t of (Array.isArray(tb.data) ? tb.data : [])) this.fills.add(t);
    const ob = await this._call(account, P.orderBook, { clientcode: '', dateandtime: '' });
    if (ob.status && ob.status !== 'SUCCESS' && !Array.isArray(ob.data)) return { ok: false, message: String(ob.message || ob.status) };
    return { ok: true, orders: (Array.isArray(ob.data) ? ob.data : []).map((x) => toUpdate(x, this.fills, 'rest')) };
  }
}

/** MOSL's order + trade WebSocket for one account (register M10). In-band login, OrderSubscribe + TradeSubscribe,
 *  heartbeat every 30 s. It can stall ~90 s, so a 45 s watchdog with no message → onStale (the service reads the
 *  books, R7.4) and the socket is reopened; every reopen → onReconnect (gap-fill).
 *  1.0.0 (Pings and Checks Review v4, C1 — owner 27-Dec-2026): the service opens it only inside the day's trading window
 *  and closes it at the close (close(); start() again at the next open). A try that never opens is a failure: waits
 *  5 s, then 10 s; after 3 in a row the retries stop and one alert goes out (lib/retry.js, DP2) — never the old
 *  every-18-seconds loop. A drop after it was open is not a failure: it reopens in 3 s. */
class MoslOrderFeed {
  constructor({ account, ctx, broker, WebSocket, onOrder, onStale = () => {}, onReconnect = () => {}, log = () => {}, url = FEED_URL, staleMs = 45000,
    retry = null, onCount = () => {} }) {
    Object.assign(this, { account, ctx, broker, WebSocket, onOrder, onStale, onReconnect, log, url, staleMs, retry, onCount });
    this.state = 'closed'; this.events = 0; this.stopped = false; this.paused = false; this.opens = 0; this.lastOrder = new Map();
    this.openedThisTry = false; this.timer = null;
  }

  start() {
    if (this.stopped) return;
    if (this.ws && (this.state === 'connecting' || this.state === 'open')) return;
    clearTimeout(this.timer); this.timer = null;
    this.paused = false; this.state = 'connecting'; this.openedThisTry = false;
    if (this.retry) this.retry.trying();
    const ws = new this.WebSocket(this.url, { family: 4, handshakeTimeout: 15000 });
    this.ws = ws;
    const send = (o) => { try { ws.send(JSON.stringify(o)); } catch (_) {} };
    ws.on('open', () => {
      if (ws !== this.ws) return;
      this.opens += 1; this.state = 'open'; this.lastMsgAt = Date.now(); this.openedThisTry = true;
      this.onCount('order_feed_opens');
      if (this.retry) this.retry.succeeded();
      send({ clientid: this.ctx.clientId, authtoken: this.ctx.authToken, apikey: this.ctx.apiKey });
      setTimeout(() => { send({ clientid: this.ctx.clientId, action: 'OrderSubscribe' }); send({ clientid: this.ctx.clientId, action: 'TradeSubscribe' }); }, 500);
      this.hb = setInterval(() => send({ clientid: this.ctx.clientId, action: 'heartbeat' }), 30000);
      if (this.opens > 1) this.onReconnect(this.account);
    });
    ws.on('message', (d) => { if (ws !== this.ws) return; this.lastMsgAt = Date.now(); this.handle(String(d)); });
    ws.on('error', (e) => { this.lastError = String(e && e.message).slice(0, 160); this.log('order_feed_error', { error: this.lastError }); });
    ws.on('close', () => { if (ws === this.ws) this._closed(); });
    this.watch = setInterval(() => {
      if (this.state === 'open' && Date.now() - this.lastMsgAt > this.staleMs) {
        this.log('order_feed_stale', { quiet_s: Math.round((Date.now() - this.lastMsgAt) / 1000) });
        this.onStale(this.account);
        try { ws.terminate(); } catch (_) {}
      }
    }, 5000);
  }

  _closed() {
    clearInterval(this.hb); clearInterval(this.watch);
    this.state = 'closed';
    if (this.stopped || this.paused) return;
    if (this.openedThisTry) { this.timer = setTimeout(() => this.start(), 3000); return; }   // a drop after it was open: reopen
    this.onCount('order_feed_fails');
    const wait = this.retry ? this.retry.failed(this.lastError || 'did not open') : 3000;
    if (wait == null) { this.state = 'stopped'; this.log('order_feed_retries_stopped', { account: String(this.account).slice(0, 8) }); return; }
    this.timer = setTimeout(() => this.start(), wait);
  }

  /** The trading window closed (C1): close without retrying; start() opens it again at the next open. */
  close() {
    this.paused = true; clearTimeout(this.timer); this.timer = null; clearInterval(this.hb); clearInterval(this.watch);
    const ws = this.ws; this.ws = null; this.state = 'closed';
    try { if (ws) ws.close(); } catch (_) {}
  }

  /** One feed message (JSON). Order frames carry `orderstatus`; trade frames carry `tradeno`. Anything else
   *  (login reply, subscription replies, heartbeats) is ignored. */
  handle(text) {
    let m = null; try { m = JSON.parse(text); } catch (_) { return; }
    const items = Array.isArray(m) ? m : (Array.isArray(m && m.data) ? m.data : [m && m.data && typeof m.data === 'object' ? m.data : m]);
    for (const x of items) {
      if (!x || typeof x !== 'object') continue;
      if (x.tradeno != null && x.uniqueorderid) {          // a fill (no tag on trades — matched by order id, C50)
        if (!this.broker.fills.add(x)) continue;
        this.events += 1;
        const last = this.lastOrder.get(String(x.uniqueorderid));
        this.onOrder(this.account, toUpdate({ ...(last || { uniqueorderid: x.uniqueorderid, orderstatus: 'CONFIRM' }) }, this.broker.fills, 'feed'));
      } else if (x.orderstatus && x.uniqueorderid) {
        this.events += 1;
        this.lastOrder.set(String(x.uniqueorderid), x);
        this.onOrder(this.account, toUpdate(x, this.broker.fills, 'feed'));
      }
    }
  }

  stop() {
    this.stopped = true; clearTimeout(this.timer); clearInterval(this.hb); clearInterval(this.watch);
    try { this.ws.send(JSON.stringify({ clientid: this.ctx.clientId, action: 'logout' })); } catch (_) {}
    try { this.ws.close(); } catch (_) {}
  }
}

module.exports = { MoslBroker, MoslOrderFeed, Fills, toUpdate, FEED_URL };
