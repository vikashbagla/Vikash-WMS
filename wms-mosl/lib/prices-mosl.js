// wms-mosl/lib/prices-mosl.js — live prices from MOSL's own market-data feed (decision D1, 10-Dec: no Fyers
// fallback), only for contracts being managed (R8). One feed per service (T2: room for 3 + the order socket).
// Last price (frame A), best bid / ask (B = level 1) and the day's band (W) are kept in memory only (R8.2.2).
// Prices are in rupees on the feed (Test Results v3 §3).
// 1.0.0 (Pings and Checks Review v4, C2 — owner 27-Dec-2026): the feed is open through the day's trading window, not only
// while an order watches prices, so no order waits for it to open (DP6, P15). MOSL closes a feed with nothing registered
// after ~15 s (T2), so one contract (the "keeper", a liquid MCX future) stays registered all day. Outside the window it is
// closed (DP1), even if an order rests overnight. A drop after it was open reopens in ~1 s (R8.6); a try that never
// opens waits 5 s, then 10 s; after 3 in a row the retries stop and one alert goes out (lib/retry.js, DP2).

'use strict';

const feedLib = require('./feed');

const SEG = { MCX: 'DERIVATIVES', NSEFO: 'DERIVATIVES', BSEFO: 'DERIVATIVES', NSE: 'CASH', BSE: 'CASH' };
const FRAME_EX = { MCX: 'M', NSEFO: 'N', NSE: 'N', BSE: 'B', BSEFO: 'G' };

class MoslPrices {
  constructor({ clientCode, onQuote, onState = () => {}, log = () => {}, open = feedLib.open, retry = null, onCount = () => {} }) {
    Object.assign(this, { clientCode, onQuote, onState, log, open, retry, onCount });
    this.keeper = null; this.dayOpen = false; this.openedThisTry = false; this.timer = null;
    this.symbols = new Map();                       // "MCX:458305" → { ex, scrip }
    this.byFrame = new Map();                       // "M:458305" → symbol
    this.state = new Map();                         // symbol → { last, bid, ask, band }
    this.connected = false; this.downSince = Date.now(); this.ticks = 0; this.h = null; this.stopped = false;
  }

  _key(symbol) { const m = /^([A-Z]+):(\d+)$/.exec(symbol); return m ? { ex: m[1], scrip: Number(m[2]) } : null; }

  subscribe(symbol) {
    if (this.symbols.has(symbol)) return;
    const k = this._key(symbol); if (!k || !SEG[k.ex]) { this.log('price_symbol_unknown', { symbol }); return; }
    this.symbols.set(symbol, k); this.byFrame.set(`${FRAME_EX[k.ex]}:${k.scrip}`, symbol);
    if (this.h && this.connected) this.h.register(k.ex === 'NSEFO' ? 'NSE' : k.ex, SEG[k.ex], k.scrip, true);
    else if (!this.h && (!this.retry || this.retry.mayTry('order'))) this._openFeed();   // an order is a natural point to try (DP2.4)
  }

  unsubscribe(symbol) {
    const k = this.symbols.get(symbol); if (!k) return;
    this.symbols.delete(symbol); this.byFrame.delete(`${FRAME_EX[k.ex]}:${k.scrip}`); this.state.delete(symbol);
    if (this.h && this.connected && !(this.keeper && this.keeper.symbol === symbol)) this.h.register(k.ex === 'NSEFO' ? 'NSE' : k.ex, SEG[k.ex], k.scrip, false);
    if (!this.symbols.size && !this._wanted() && this.h) { const h = this.h; this.h = null; h.close(); }   // nothing watched, outside the window: close
  }

  /** C2: the contract kept registered all day so MOSL does not close an empty feed (set once the MCX list is in). */
  setKeeper(symbol) {
    const k = this._key(symbol || ''); if (!k || !SEG[k.ex]) return;
    const old = this.keeper; this.keeper = { symbol, ...k };
    if (this.h && this.connected) {
      if (old && !this.symbols.has(old.symbol)) this.h.register(old.ex === 'NSEFO' ? 'NSE' : old.ex, SEG[old.ex], old.scrip, false);
      this.h.register(k.ex === 'NSEFO' ? 'NSE' : k.ex, SEG[k.ex], k.scrip, true);
    } else if (this.dayOpen) this._openFeed();
  }

  /** C2: the trading window opened — keep the feed open until closeForDay(). why: 'window' | 'timer' | 'order' | 'login'. */
  openForDay(why = 'window') {
    this.dayOpen = true;
    if (this.h || this.stopped || this.timer) return;                 // already open, or a retry is already waiting
    if (this.retry && !this.retry.mayTry(why)) return;
    this._openFeed();
  }

  /** C2 / DP1: the window closed — close, even if an order rests overnight; reopened at the next open. */
  closeForDay() {
    this.dayOpen = false; clearTimeout(this.timer); this.timer = null;
    if (this.h) { const h = this.h; this.h = null; this.connected = false; h.close(); this.onState('closed'); }
  }

  _wanted() { return this.dayOpen && !!this.keeper; }

  _openFeed() {
    if (this.h || this.stopped || (!this.symbols.size && !this._wanted())) return;
    clearTimeout(this.timer); this.timer = null;
    this.openedThisTry = false;
    if (this.retry) this.retry.trying();
    const h = this.open({ clientCode: this.clientCode, on: (e) => this._event(h, e) });
    this.h = h;
  }

  _registerAll(h) {
    const all = new Map(this.symbols); if (this.keeper && !all.has(this.keeper.symbol)) all.set(this.keeper.symbol, this.keeper);
    for (const [, k] of all) h.register(k.ex === 'NSEFO' ? 'NSE' : k.ex, SEG[k.ex], k.scrip, true);
  }

  _event(h, e) {
    if (h !== this.h) return;                       // an old feed
    if (e.e === 'open') {
      this.connected = true; this.downSince = null; this.openedThisTry = true; this.onState('up');
      this.onCount('price_feed_opens');
      if (this.retry) this.retry.succeeded();
      setTimeout(() => { if (h === this.h) this._registerAll(h); }, 300);
    } else if (e.e === 'frames') {
      for (const f of e.frames) this._frame(f);
    } else if (e.e === 'close' || e.e === 'refused') {
      this.connected = false; this.downSince = this.downSince || Date.now(); this.onState('down'); this.h = null;
      if (this.stopped || (!this.symbols.size && !this._wanted())) return;
      if (this.openedThisTry) { this.timer = setTimeout(() => this._openFeed(), 1000); return; }   // R8.6: a drop → back in ~1 s
      this.onCount('price_feed_fails');
      const wait = this.retry ? this.retry.failed(this.lastError || `price feed ${e.e}`) : 1000;
      if (wait == null) { this.log('price_feed_retries_stopped', {}); return; }
      this.timer = setTimeout(() => this._openFeed(), wait);
    } else if (e.e === 'error') { this.lastError = e.error; this.log('price_feed_error', { err: e.error }); }
  }

  _frame(f) {
    const symbol = this.byFrame.get(`${f.ex}:${f.scrip}`); if (!symbol) return;      // the keeper's own prices are not used
    const s = this.state.get(symbol) || {};
    if (f.type === 'A' && f.ltp > 0) s.last = f.ltp;
    else if (f.type === 'B') { if (f.bid > 0) s.bid = f.bid; if (f.ask > 0) s.ask = f.ask; }
    else if (f.type === 'W' && f.lower > 0 && f.upper > 0) s.band = { low: f.lower, high: f.upper };
    else return;
    this.state.set(symbol, s); this.ticks += 1;
    this.onQuote(symbol, { ...s });
  }

  stop() { this.stopped = true; clearTimeout(this.timer); if (this.h) this.h.close(); this.h = null; }
}

module.exports = { MoslPrices };
