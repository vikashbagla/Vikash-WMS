// Copied from wms-mosl/lib/day.js (same rule for both order services; Pings and Checks Review v4). Keep the two copies identical.
// wms-mosl/lib/day.js — today's market calendar, read once in the morning (Pings and Checks Review v4: DP1, DP10, C9, C34).
//
// Replaces the once-a-minute market-hours read (D9). Read once per day for each exchange + segment WMS trades on MOSL,
// on the listen line (one small statement each, no function call); again only when the day changes or the database
// says the calendar was edited (channel wms_market_changed, migration 237). A failed read is tried again after 5 min.
// Gives: is a segment open now (held CARRY orders, R7.17), when it opens, and the day's trading window — from the
// first open to the last close — inside which the MOSL connections are kept open (C1, C2). Outside it nothing opens.

'use strict';

const PAIRS = [['MCX', 'COMM'], ['NSE', 'FNO'], ['NSE', 'EQ'], ['BSE', 'EQ']];
const istDay = (ms) => new Date(ms + 5.5 * 3600e3).toISOString().slice(0, 10);

class MarketDay {
  /** read(exchange, segment) → the gate's market answer ({ known, day, trading_day, open_at, close_at }). */
  /** leadMs / lagMs: the connections open 5 min before the first open (a held order sent at the open must find its
   *  connection ready) and close 5 min after the last close (the exchange's end-of-session messages — a dropped order —
   *  still arrive), never past 23:59:59 IST. */
  constructor({ read, now = Date.now, log = () => {}, pairs = PAIRS, retryMs = 5 * 60000, leadMs = 5 * 60000, lagMs = 5 * 60000 }) {
    Object.assign(this, { read, now, log, pairs, retryMs, leadMs, lagMs });
    this.day = null; this.by = new Map(); this.loadedAt = 0; this.failedAt = 0; this.loading = null; this.reads = 0;
  }

  /** Is today's calendar in memory? */
  fresh() { return this.day === istDay(this.now()) && this.by.size > 0; }

  /** Load today's calendar (once a day; again on a notice or after a failed read). */
  async load(why = 'morning') {
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const day = istDay(this.now()); const by = new Map(); let failed = 0;
      for (const [ex, seg] of this.pairs) {
        try { this.reads += 1; const v = await this.read(ex, seg); if (v && v.known) by.set(`${ex}|${seg}`, v); }
        catch (e) { failed += 1; this.log('market_read_failed', { k: `${ex}|${seg}`, err: String(e.message).slice(0, 120) }); }
      }
      if (by.size && (!failed || this.day !== day)) { this.day = day; this.by = by; this.loadedAt = this.now(); }
      if (failed) this.failedAt = this.now(); else this.failedAt = 0;
      this.log('market_day', { why, day, segments: by.size, failed, window: this.windowText() });
      return !failed;
    })().finally(() => { this.loading = null; });
    return this.loading;
  }

  /** Called by the service's local clock: reload at a new day, or 5 min after a failed read. No call otherwise. */
  async tick() {
    const waiting = this.failedAt && this.now() - this.failedAt < this.retryMs;   // a failed read waits 5 min, never every tick
    if (!this.fresh()) return waiting ? null : this.load(this.day ? 'new_day' : 'start');
    if (this.failedAt && !waiting) return this.load('retry');
    return null;
  }

  _v(exchange, segment) { return this.fresh() ? this.by.get(`${exchange}|${segment}`) || null : null; }

  /** true / false; null when today's calendar is not known (the engine then holds / alerts, R7.17.3). */
  isOpen(exchange, segment, nowMs = this.now()) {
    const v = this._v(exchange, segment);
    if (!v) return null;
    if (!v.trading_day) return false;
    return nowMs >= Date.parse(v.open_at) && nowMs <= Date.parse(v.close_at);
  }

  /** Today's opening time for an exchange (ms), or null. */
  openAt(exchange, nowMs = this.now()) {
    let best = null;
    for (const [k, v] of this.by) if (k.startsWith(`${exchange}|`) && v.trading_day && v.open_at && istDay(Date.parse(v.open_at)) === istDay(nowMs)) {
      const t = Date.parse(v.open_at); if (best == null || t < best) best = t;
    }
    return best;
  }

  /** The day's trading window: first open − 5 min → last close + 5 min across every segment; null when no market opens
   *  today or the calendar is unknown. */
  window() {
    if (!this.fresh()) return null;
    let from = null, to = null;
    for (const v of this.by.values()) {
      if (!v.trading_day || !v.open_at || !v.close_at) continue;
      const a = Date.parse(v.open_at), b = Date.parse(v.close_at);
      if (from == null || a < from) from = a; if (to == null || b > to) to = b;
    }
    if (from == null) return null;
    const dayEnd = Date.parse(`${istDay(from)}T23:59:59+05:30`);
    return { from: from - this.leadMs, to: Math.min(to + this.lagMs, dayEnd) };
  }

  /** Inside today's trading window now? false when no market opens today; null when the calendar is unknown. */
  inWindow(nowMs = this.now()) {
    if (!this.fresh()) return null;
    const w = this.window();
    return !!w && nowMs >= w.from && nowMs <= w.to;
  }

  windowText() {
    const w = this.window(); if (!w) return null;
    const t = (ms) => new Date(ms + 5.5 * 3600e3).toISOString().slice(11, 16);
    return `${t(w.from)}–${t(w.to)}`;
  }
}

module.exports = { MarketDay, PAIRS };
