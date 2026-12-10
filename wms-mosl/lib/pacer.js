// wms-mosl/lib/pacer.js — copy of wms-fyers/lib/pacer.js (10-Dec-2026). MOSL budget set by the service:
//   ≤ 4 / s and ≤ 100 / min per account — half of what MOSL took in test (~8 orders / s, MO3035; register M8).
// wms-fyers/lib/pacer.js — per-account call budget at half the broker's limits (Rulebook R3.7).
//   Fyers: ≤ 5 / s and ≤ 100 / min per account (limits 10 / s, 200 / min).
//   Chase moves may use only their reserved share (60%), so new orders, changes and cancels
//   always have room (R3.7.5). 🔴 once when more than 80% of the budget is used (R3.7.4).
// Waiters are served first-come first-served (C16 "queued fairly").

'use strict';

class Pacer {
  constructor({ clock, perSec = 5, perMin = 100, chaseShare = 0.6, onHigh = () => {} }) {
    this.clock = clock;
    this.perSec = perSec; this.perMin = perMin;
    this.chaseSec = Math.max(1, Math.floor(perSec * chaseShare));
    this.chaseMin = Math.max(1, Math.floor(perMin * chaseShare));
    this.onHigh = onHigh;
    this.acct = new Map();      // account → { calls: [{t, chase}], waiting: [] }
    this.maxSecSeen = 0; this.maxMinSeen = 0;
  }

  _a(account) {
    if (!this.acct.has(account)) this.acct.set(account, { calls: [], waiting: [], highSent: false });
    return this.acct.get(account);
  }

  _counts(a, now) {
    a.calls = a.calls.filter((c) => now - c.t < 60000);
    const sec = a.calls.filter((c) => now - c.t < 1000);
    return {
      sec: sec.length, min: a.calls.length,
      chaseSec: sec.filter((c) => c.chase).length, chaseMin: a.calls.filter((c) => c.chase).length,
    };
  }

  /** Can one call go now? */
  canGo(account, chase = false) {
    const a = this._a(account);
    const k = this._counts(a, this.clock.now());
    if (k.sec >= this.perSec || k.min >= this.perMin) return false;
    if (chase && (k.chaseSec >= this.chaseSec || k.chaseMin >= this.chaseMin)) return false;
    return true;
  }

  /** Record one call (the caller has checked canGo or waited). */
  take(account, chase = false) {
    const a = this._a(account);
    const now = this.clock.now();
    a.calls.push({ t: now, chase });
    const k = this._counts(a, now);
    this.maxSecSeen = Math.max(this.maxSecSeen, k.sec);
    this.maxMinSeen = Math.max(this.maxMinSeen, k.min);
    if (!a.highSent && (k.sec > 0.8 * this.perSec || k.min > 0.8 * this.perMin)) {
      a.highSent = true; a.highAt = now;
      this.onHigh(account, k);
    }
    if (a.highSent && now - a.highAt >= 60000 && k.min <= 0.5 * this.perMin) a.highSent = false;   // re-arm after a quiet minute
  }

  /** Wait (fairly, in arrival order) until a call may go, then take it. */
  async acquire(account, chase = false) {
    const a = this._a(account);
    if (a.waiting.length === 0 && this.canGo(account, chase)) { this.take(account, chase); return; }
    await new Promise((resolve) => a.waiting.push({ chase, resolve }));
  }

  /** Called on every clock step: release waiters in order while the budget allows. */
  pump() {
    for (const [account, a] of this.acct) {
      while (a.waiting.length) {
        const w = a.waiting[0];
        if (!this.canGo(account, w.chase)) break;
        a.waiting.shift();
        this.take(account, w.chase);
        w.resolve();
      }
    }
  }

  usage(account) {
    const a = this._a(account);
    return this._counts(a, this.clock.now());
  }
}

module.exports = { Pacer };
