// wms-fyers/lib/prices.js — live prices straight from Fyers, only for contracts being managed (R8).
// Uses the Fyers SDK data socket (same as wms-scalp-ws). Last price, best bid / ask and the day's
// band (lower / upper circuit) are kept in memory only — never sent to Supabase (R8.2.2).
// One data socket for the whole service (socket budget, Build Plan 2.12).
// 1.0.0 (Pings and Checks Review v4, C3): opened at the window's start with one keeper contract, closed at its end.

'use strict';

class FyersPrices {
  constructor({ appId, token, fyersDataSocket, logPath = '', onQuote, onState = () => {}, log = () => {}, retry = null, onCount = () => {} }) {
    Object.assign(this, { appId, token, fyersDataSocket, logPath, onQuote, onState, log, retry, onCount });
    this.symbols = new Set();
    this.connected = false;
    this.downSince = Date.now();               // null while connected
    this.ticks = 0;
    this.started = false;                      // 1.0.0: opened once in this process (C3)
    this.closedForDay = false;                 // closed at the window's end — the next day's session restarts the service
    this.keeper = null;
  }

  /** C3: the contract kept registered through the window (a tick always flowing). */
  setKeeper(symbol) {
    if (!symbol || symbol === this.keeper) return;
    const old = this.keeper; this.keeper = symbol;
    if (old && !this.users(old)) this._drop(old);
    this._add(symbol);
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.socket = this.fyersDataSocket.getInstance(`${this.appId}:${this.token}`, this.logPath);
    this.socket.on('connect', () => {
      this.connected = true; this.downSince = null; this.onState('up'); this.onCount('price_feed_opens');
      if (this.retry) this.retry.succeeded();
      if (this.symbols.size) this.socket.subscribe([...this.symbols]);
      try { this.socket.autoreconnect(3); } catch (_) {}   // DP2: the library tries 3 times
    });
    this.socket.on('message', (m) => this._tick(m));
    this.socket.on('error', (e) => { this.log('price_feed_error', { err: typeof e === 'string' ? e : JSON.stringify(e) }); });
    this.socket.on('close', () => {
      const was = this.connected;
      this.connected = false; if (was || !this.downSince) this.downSince = Date.now(); this.onState('down'); this.onCount('price_feed_closes');
      // DP2: three closes in a row with no connect between them = the library's retries failed → one alert (onStop)
      if (!this.closedForDay && this.retry) this.retry.failed('price connection closed');
    });
    if (this.retry) this.retry.trying();
    this.socket.connect();
  }

  /** DP2.4: after the retries stopped, one try now (every 30 min in the window; no new alert if it fails). */
  retryNow() {
    if (!this.started || this.closedForDay || this.connected) return;
    if (this.retry) this.retry.trying();
    this.log('price_feed_retry_now', {});
    try { this.socket.connect(); } catch (e) { if (this.retry) this.retry.failed(e.message); }
  }

  /** C3: the window closed — close it (an order resting overnight is picked up at the next open, DP1.3). */
  closeForDay() {
    if (!this.started || this.closedForDay) return;
    this.closedForDay = true;
    try { this.socket.close(); } catch (_) {}
    this.connected = false; this.downSince = Date.now();
    this.log('price_feed_closed_for_day', {});
  }

  _tick(m) {
    if (!m || !m.symbol || !this.symbols.has(m.symbol)) return;
    this.ticks += 1;
    const q = {
      last: num(m.ltp),
      bid: num(m.bid_price),
      ask: num(m.ask_price),
      band: (num(m.lower_ckt) && num(m.upper_ckt)) ? { low: num(m.lower_ckt), high: num(m.upper_ckt) } : undefined,
      feed_time: num(m.exch_feed_time) || num(m.last_traded_time),   // Fyers' own time of the quote (seconds)
    };
    this.onQuote(m.symbol, q);
  }

  users(symbol) { return (this.orderUse && this.orderUse.get(symbol)) || 0; }

  /** An order's contract (counted by the service; the keeper always stays). */
  subscribe(symbol) {
    this.orderUse = this.orderUse || new Map();
    this.orderUse.set(symbol, this.users(symbol) + 1);
    this._add(symbol);
  }

  unsubscribe(symbol) {
    this.orderUse = this.orderUse || new Map();
    const n = Math.max(0, this.users(symbol) - 1); this.orderUse.set(symbol, n);
    if (n === 0 && symbol !== this.keeper) this._drop(symbol);
  }

  _add(symbol) {
    if (this.symbols.has(symbol)) return;
    this.symbols.add(symbol);
    if (this.connected) try { this.socket.subscribe([symbol]); } catch (e) { this.log('subscribe_failed', { symbol }); }
  }

  _drop(symbol) {
    if (!this.symbols.delete(symbol)) return;
    if (this.connected) try { this.socket.unsubscribe([symbol]); } catch (_) { /* harmless until restart */ }
  }
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : undefined; };

module.exports = { FyersPrices };
