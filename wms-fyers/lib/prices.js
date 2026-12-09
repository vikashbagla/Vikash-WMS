// wms-fyers/lib/prices.js — live prices straight from Fyers, only for contracts being managed (R8).
// Uses the Fyers SDK data socket (same as wms-scalp-ws). Last price, best bid / ask and the day's
// band (lower / upper circuit) are kept in memory only — never sent to Supabase (R8.2.2).
// One data socket for the whole service (socket budget, Build Plan 2.12).

'use strict';

class FyersPrices {
  constructor({ appId, token, fyersDataSocket, logPath = '', onQuote, onState = () => {}, log = () => {} }) {
    Object.assign(this, { appId, token, fyersDataSocket, logPath, onQuote, onState, log });
    this.symbols = new Set();
    this.connected = false;
    this.downSince = Date.now();               // null while connected
    this.ticks = 0;
  }

  start() {
    this.socket = this.fyersDataSocket.getInstance(`${this.appId}:${this.token}`, this.logPath);
    this.socket.on('connect', () => {
      this.connected = true; this.downSince = null; this.onState('up');
      if (this.symbols.size) this.socket.subscribe([...this.symbols]);
      try { this.socket.autoreconnect(6); } catch (_) {}
    });
    this.socket.on('message', (m) => this._tick(m));
    this.socket.on('error', (e) => { this.log('price_feed_error', { err: typeof e === 'string' ? e : JSON.stringify(e) }); });
    this.socket.on('close', () => { this.connected = false; this.downSince = Date.now(); this.onState('down'); });
    this.socket.connect();
  }

  _tick(m) {
    if (!m || !m.symbol || !this.symbols.has(m.symbol)) return;
    this.ticks += 1;
    const q = {
      last: num(m.ltp),
      bid: num(m.bid_price),
      ask: num(m.ask_price),
      band: (num(m.lower_ckt) && num(m.upper_ckt)) ? { low: num(m.lower_ckt), high: num(m.upper_ckt) } : undefined,
      feed_time: num(m.exch_feed_time) || num(m.last_traded_time),   // Fyers' own time of the quote (seconds) — logged by the shadow
    };
    this.onQuote(m.symbol, q);
  }

  subscribe(symbol) {
    if (this.symbols.has(symbol)) return;
    this.symbols.add(symbol);
    if (this.connected) try { this.socket.subscribe([symbol]); } catch (e) { this.log('subscribe_failed', { symbol }); }
  }

  unsubscribe(symbol) {
    if (!this.symbols.delete(symbol)) return;
    if (this.connected) try { this.socket.unsubscribe([symbol]); } catch (_) { /* harmless until restart */ }
  }
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : undefined; };

module.exports = { FyersPrices };
