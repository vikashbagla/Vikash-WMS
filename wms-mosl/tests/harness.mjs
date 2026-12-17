// Test harness (copy of wms-fyers' harness): fake clock + fake MOSL + recording report gate, wired to the real engine.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { Engine } = require('../lib/engine.js');
const { Pacer } = require('../lib/pacer.js');
const { FakeMosl } = require('../broker/fake.js');

export const TEST_RULES = {
  name: 'TEST-STOP', version: 1, rest_buffer: 0.0075, rest_buffer_unit: 'pct', clock_start: 'triggered',
  wait_s: 5, after_wait: 'chase', step: 0.0075, step_unit: 'pct', step_growth: 1, chase_every_s: 1,
  alert_at_pct: 1, max_chase_pct: 10, gap_wait_s: 60, stale_price_s: 5,
};

export const SILVER = { exchange: 'MCX', segment: 'COMM', wireExchange: 'MCX', token: 458305, lot_size: 1, tick: 1, band: { low: 150000, high: 250000 } };
export const INDIANB = { exchange: 'NSE', segment: 'FNO', wireExchange: 'NSEFO', token: 61234, lot_size: 1000, tick: 0.05, band: { low: 500, high: 900 } };
export const INDIANB_EQ = { exchange: 'NSE', segment: 'EQ', wireExchange: 'NSE', token: 14309, lot_size: 1, tick: 0.05, band: { low: 500, high: 900 } };

class FakeClock {
  constructor(t) { this.t = t; this.timers = []; }
  now() { return this.t; }
  sleep(ms) { return new Promise((r) => this.timers.push({ at: this.t + Math.max(ms, 1), r })); }
  fire() { const due = this.timers.filter((x) => x.at <= this.t); this.timers = this.timers.filter((x) => x.at > this.t); due.forEach((x) => x.r()); }
}

export const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };

let seq = 0;
export function makeRow(over = {}) {
  seq += 1;
  const id = over.id || `row-${seq}`;
  const tag = over.broker_tag || `W${String(seq).padStart(9, '0')}`;
  return {
    id, action: 'place', validity: 'DAY', order_kind: 'MARKET', account_id: 'acct1', broker_symbol: 'MCX:458305',
    broker_tag: tag, root_command_id: id, contract: SILVER, rule_set: TEST_RULES,
    payload: { side: 'SELL', lots: 2 }, ...over,
  };
}

export function setup({ start = Date.parse('2026-12-07T04:00:00Z'), openAt } = {}) {   // 09:30 IST
  const clock = new FakeClock(start);
  const reports = []; const alerts = []; const snapshots = []; const fired = []; const replaced = []; const nudges = [];
  const subs = new Set(); const subLog = [];
  let failReports = 0;
  const reporter = {
    async result(row, f) { if (failReports > 0) { failReports -= 1; const e = new Error('503'); e.serverError = true; throw e; } reports.push({ row: row.id, t: clock.now(), ...f }); },
    async alert(e) { alerts.push({ ...e, t: clock.now() }); },
    snapshot(row, log) { snapshots.push({ row: row.id, n: log.length, t: clock.now() }); },
    async fired(row, id) { fired.push({ row: row.id, id }); },
    async replace(row, lots) { const r = { ...row, id: `${row.id}:r`, broker_tag: `${row.broker_tag.slice(0, 9)}R`, parent_command_id: row.id, payload: { ...row.payload, lots } }; replaced.push(r); return r; },
    nudgeImport(account, id) { nudges.push({ account, id }); },
  };
  const prices = { subscribe(s) { subs.add(s); subLog.push(['sub', s]); }, unsubscribe(s) { subs.delete(s); subLog.push(['unsub', s]); } };
  const market = { open: true };                                                       // B4: the calendar's answer (true / false / null)
  const sessions = { openAt: (ex, now) => (typeof openAt === 'function' ? openAt(now) : openAt != null ? openAt : Date.parse('2026-12-07T03:30:00Z')),   // 09:00 IST
    isOpen: () => market.open };
  const pacerAlerts = [];
  const pacer = new Pacer({ clock, onHigh: (a, k) => pacerAlerts.push({ a, k }) });
  let engine;
  const broker = new FakeMosl({ clock, emit: (a, u) => engine.onOrderUpdate(a, u) });
  engine = new Engine({ clock, broker, reporter, prices, sessions, pacer });

  const quote = (symbol, q) => { broker.setQuote(symbol, q); engine.onQuote(symbol, { ...broker.quotes.get(symbol) }); };
  /** Advance the clock in 100 ms steps, running the broker and the engine like the live loop. */
  async function advance(ms, { feed = true, refreshQuotes = true } = {}) {
    const steps = Math.ceil(ms / 100);
    for (let i = 0; i < steps; i++) {
      clock.t += 100;
      clock.fire(); await flush();
      if (refreshQuotes && i % 5 === 0) for (const [s, q] of broker.quotes) if (subs.has(s)) engine.onQuote(s, { ...q });
      broker.match(); if (feed) broker.deliver(); await flush();
      await engine.tick(); await flush();
    }
  }
  return {
    market, clock, engine, broker, reports, alerts, snapshots, fired, replaced, nudges, subs, subLog, pacer, pacerAlerts,
    quote, advance, failReports: (n) => { failReports = n; },
    calls: (k) => broker.calls.filter((c) => c.kind === k),
    statusOf: (id) => engine.orders.get(id)?.status,
  };
}
