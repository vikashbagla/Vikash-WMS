// Copied from wms-mosl/lib/retry.js (same rule for both order services; Pings and Checks Review v4). Keep the two copies identical.
// wms-mosl/lib/retry.js — one retry rule for every connection and job (Pings and Checks Review v4, DP2; owner 27-Dec-2026).
//
//   1. A failed try waits longer each time: the waits are set per kind of call (default 5 s, then 10 s).
//   2. After 3 failures in a row the quick retries STOP and one alert goes out (onStop) — never a loop.
//   3. Recovery: after a stop it tries ONCE at each natural point — the next order, the next login, a manual "try now",
//      or 30 min after the last try (the caller checks market hours) — never a new burst and no repeat alert.
//   4. When a try works again after a stop, one "recovered" alert (onRecover).
// Pure state; the caller does the trying. Time comes from `now` so tests can step it.

'use strict';

const NATURAL = new Set(['order', 'login', 'manual']);

class Retry {
  constructor({ name, waits = [5000, 10000], max = 3, recoverEveryMs = 30 * 60000, onStop = () => {}, onRecover = () => {}, now = Date.now, log = () => {} }) {
    Object.assign(this, { name, waits, max, recoverEveryMs, onStop, onRecover, now, log });
    this.fails = 0; this.state = 'ok'; this.stoppedAt = null; this.lastTryAt = 0; this.probing = false;
    this.today = { tries: 0, fails: 0, stops: 0 };
  }

  /** A try is starting (counted for the heartbeat, DP9). */
  trying() { this.lastTryAt = this.now(); this.today.tries += 1; }

  /** A try failed. Returns the wait before the next try (ms), or null when the retries have stopped. */
  failed(err) {
    this.today.fails += 1;
    if (this.state === 'stopped') { this.probing = false; this.lastTryAt = this.now(); return null; }   // a recovery try failed: stay stopped, no new alert
    this.fails += 1;
    if (this.fails >= this.max) {
      this.state = 'stopped'; this.stoppedAt = this.now(); this.today.stops += 1;
      this.log('retry_stopped', { name: this.name, fails: this.fails, err: err ? String(err).slice(0, 160) : undefined });
      try { this.onStop({ name: this.name, fails: this.fails, error: err ? String(err).slice(0, 200) : null }); } catch (_) {}
      return null;
    }
    this.state = 'retrying';
    return this.waits[Math.min(this.fails - 1, this.waits.length - 1)];
  }

  /** A try worked: back to normal; one "recovered" alert if it had stopped. */
  succeeded() {
    const was = this.state;
    this.fails = 0; this.state = 'ok'; this.probing = false;
    if (was === 'stopped') {
      const downMin = Math.round((this.now() - this.stoppedAt) / 60000);
      this.stoppedAt = null;
      this.log('retry_recovered', { name: this.name, down_min: downMin });
      try { this.onRecover({ name: this.name, down_min: downMin }); } catch (_) {}
    }
  }

  /** May a stopped connection try once now? why: 'order' | 'login' | 'manual' | 'timer' (30 min after the last try). */
  mayTry(why) {
    if (this.state !== 'stopped') return true;
    if (this.probing) return false;
    if (NATURAL.has(why) || (why === 'timer' && this.now() - this.lastTryAt >= this.recoverEveryMs)) { this.probing = true; return true; }
    return false;
  }

  get stopped() { return this.state === 'stopped'; }

  /** For the heartbeat (DP9): state + today's counts. */
  snapshot() { return { state: this.state, fails: this.fails, ...this.today }; }

  /** A new day: today's counts start again (the state stays). */
  newDay() { this.today = { tries: 0, fails: 0, stops: 0 }; }
}

module.exports = { Retry };
