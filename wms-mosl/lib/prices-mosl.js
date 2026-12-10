// wms-mosl/lib/prices-mosl.js — live prices from MOSL's own market-data feed (decision D1, 10-Dec: no Fyers
// fallback), only for contracts being managed (R8). One feed per service (T2: room for 3 + the order socket).
// Last price (frame A), best bid / ask (B = level 1) and the day's band (W) are kept in memory only (R8.2.2).
// MOSL closes a feed with nothing registered after ~15 s (T2), so the feed is opened only while a contract is
// watched and is reopened on any close (R8.6). Prices are in rupees on the feed (Test Results v3 §3).

'use strict';

const feedLib = require('./feed');

const SEG = { MCX: 'DERIVATIVES', NSEFO: 'DERIVATIVES', BSEFO: 'DERIVATIVES', NSE: 'CASH', BSE: 'CASH' };
const FRAME_EX = { MCX: 'M', NSEFO: 'N', NSE: 'N', BSE: 'B', BSEFO: 'G' };

class MoslPrices {
  constructor({ clientCode, onQuote, onState = () => {}, log = () => {}, open = feedLib.open }) {
    Object.assign(this, { clientCode, onQuote, onState, log, open });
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
    else this._openFeed();
  }

  unsubscribe(symbol) {
    const k = this.symbols.get(symbol); if (!k) return;
    this.symbols.delete(symbol); this.byFrame.delete(`${FRAME_EX[k.ex]}:${k.scrip}`); this.state.delete(symbol);
    if (this.h && this.connected) this.h.register(k.ex === 'NSEFO' ? 'NSE' : k.ex, SEG[k.ex], k.scrip, false);
    if (!this.symbols.size && this.h) { const h = this.h; this.h = null; h.close(); }   // nothing watched: close (MOSL would)
  }

  _openFeed() {
    if (this.h || this.stopped || !this.symbols.size) return;
    const h = this.open({ clientCode: this.clientCode, on: (e) => this._event(h, e) });
    this.h = h;
  }

  _event(h, e) {
    if (h !== this.h) return;                       // an old feed
    if (e.e === 'open') {
      this.connected = true; this.downSince = null; this.onState('up');
      setTimeout(() => { if (h === this.h) for (const [, k] of this.symbols) h.register(k.ex === 'NSEFO' ? 'NSE' : k.ex, SEG[k.ex], k.scrip, true); }, 300);
    } else if (e.e === 'frames') {
      for (const f of e.frames) this._frame(f);
    } else if (e.e === 'close' || e.e === 'refused') {
      this.connected = false; this.downSince = this.downSince || Date.now(); this.onState('down'); this.h = null;
      if (this.symbols.size && !this.stopped) setTimeout(() => this._openFeed(), 1000);   // R8.6: back in ~1 s
    } else if (e.e === 'error') this.log('price_feed_error', { err: e.error });
  }

  _frame(f) {
    const symbol = this.byFrame.get(`${f.ex}:${f.scrip}`); if (!symbol) return;
    const s = this.state.get(symbol) || {};
    if (f.type === 'A' && f.ltp > 0) s.last = f.ltp;
    else if (f.type === 'B') { if (f.bid > 0) s.bid = f.bid; if (f.ask > 0) s.ask = f.ask; }
    else if (f.type === 'W' && f.lower > 0 && f.upper > 0) s.band = { low: f.lower, high: f.upper };
    else return;
    this.state.set(symbol, s); this.ticks += 1;
    this.onQuote(symbol, { ...s });
  }

  stop() { this.stopped = true; if (this.h) this.h.close(); this.h = null; }
}

module.exports = { MoslPrices };
