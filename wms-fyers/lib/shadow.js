// wms-fyers/lib/shadow.js — "watch and log only" (Rulebook R4.10, R12.4; Build Plan 2.5 / 2.6).
//
// For every Fyers MARKET / stop row the LIVE path (wms-live) places, the shadow replays what
// wms-fyers WOULD do — same engine, same rule set — against a PAPER broker that fills only when
// the live best price crosses the paper limit. Nothing is ever sent to Fyers, and nothing is written
// to the live order tables. Every decision goes to a daily log file on the Droplet's disk, and the same line
// to the test event log osr_test.gate_events (code 'shadow_…', via the test gate — readable from the database); when the live
// order finishes, its real fill is logged next to the paper fill, for the go / no-go review.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Engine } = require('./engine');
const { Pacer } = require('./pacer');
const { FakeFyers } = require('../broker/fake');

class Shadow {
  constructor({ gate, contracts, prices, sessions, dir, clock = realClock, log = () => {} }) {
    Object.assign(this, { gate, contracts, prices, sessions, dir, clock, log });
    fs.mkdirSync(dir, { recursive: true });
    this.paper = new FakeFyers({ clock, emit: (a, u) => this.engine.onOrderUpdate(a, u) });
    this.engine = new Engine({
      clock, broker: this.paper, prices: { subscribe: (s) => prices.subscribe(s), unsubscribe: (s) => prices.unsubscribe(s) },
      sessions, pacer: new Pacer({ clock }),
      reporter: this._reporter(),
    });
    this.byLiveId = new Map();      // live row id → shadow row
    this.byLiveBrokerId = new Map(); // live broker order id → shadow row
    this.stats = { seen: 0, replayed: 0, compared: 0 };
    this.firstQuote = new Map();    // symbol → live row id waiting for its first new quote (log only)
  }

  write(kind, data) {
    const day = new Date().toISOString().slice(0, 10);
    const line = JSON.stringify({ at: new Date().toISOString(), kind, ...data }) + '\n';
    fs.appendFile(path.join(this.dir, `shadow-${day}.jsonl`), line, () => {});
    this._toDb(kind, data);
  }

  /** Same line also into the TEST gate's event log (osr_test.gate_events: kind 'alert', code 'shadow_<kind>' —
   *  the table only accepts kinds alert / nudge_import / heartbeat), so it can be read from the database
   *  without the Droplet (owner, 07-Dec). Fire-and-forget: a failed write never touches the shadow's work.
   *  The test gate's 'alert' op only records the event: no push, no order. */
  _toDb(kind, data) {
    if (!this.gate || typeof this.gate.call !== 'function') return;
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const live = [data && data.id, data && data.of].find((x) => typeof x === 'string' && UUID.test(x));
    const event = { ...data, ...(data && data.code ? { paper_code: data.code } : {}), kind: 'alert', code: `shadow_${kind}`, ...(live ? { row_id: live } : {}) };
    this.gate.call('alert', { event }).catch((e) => this.log('shadow_db_write_failed', { kind, err: e.message }));
  }

  _reporter() {
    return {
      result: async (row, f) => this.write('paper_report', { row: row.id, ...f }),
      snapshot: (row, log) => this.write('paper_snapshot', { row: row.id, moves: log.length }),
      alert: async (e) => this.write('paper_alert', e),
      nudgeImport: () => {},
      fired: async (row, id) => this.write('paper_fired', { row: row.id, id }),
      replace: async (row, lots) => ({ ...row, id: `${row.id}:r`, broker_tag: `${row.broker_tag}R`.slice(-10), parent_command_id: row.id, payload: { ...row.payload, lots } }),
    };
  }

  /** A quote from the live price feed: feeds both the engine and the paper book. */
  onQuote(symbol, q) {
    const waiting = this.firstQuote.get(symbol);
    if (waiting) { this.firstQuote.delete(symbol); this.write('first_quote', { id: waiting, symbol, ...quoteView(q) }); }
    this.paper.setQuote(symbol, q);
    this.engine.onQuote(symbol, q);
  }

  async tick() {
    this.paper.match(); this.paper.deliver();
    await this.engine.tick();
  }

  /** A new live row (from the live queue's NOTIFY). */
  async onLiveRow(id) {
    this.stats.seen += 1;
    let r;
    try { r = (await this.gate.peek(id)).row; } catch (e) { return this.log('peek_failed', { id, err: e.message }); }
    if (!r) return;                                         // not a Fyers row
    const p = r.payload || {};
    if (p.id && !p.symbol) return this._liveModify(r);      // a modify / cancel of an earlier order
    const type = Number(p.type);
    if (![2, 3].includes(type)) return;                     // LIMIT orders are not chased — nothing to compare
    const c = await this.contracts.get(p.symbol);
    if (!c) return this.write('skip', { id, why: `no tick size for ${p.symbol}` });
    const exchange = p.symbol.split(':')[0];
    const lots = exchange === 'MCX' ? Number(p.qty) : Number(p.qty) / (c.lot || 1);
    const row = {
      id: r.id, action: 'place', validity: 'DAY', order_kind: 'MARKET', account_id: r.iba_id,
      broker_symbol: p.symbol, broker_tag: `S${String(this.stats.seen).padStart(9, '0')}`, root_command_id: r.id,
      rule_set: r.rule_set, contract: { exchange, lot_size: c.lot, tick: c.tick },
      payload: { side: Number(p.side) === 1 ? 'BUY' : 'SELL', lots, ...(type === 3 ? { trigger: Number(p.stopPrice) } : {}) },
    };
    this.byLiveId.set(r.id, row);
    this.stats.replayed += 1;
    this.write('live_row', { id: r.id, source: r.signal_source, leg: r.leg_role, symbol: p.symbol, type, side: row.payload.side, lots, trigger: row.payload.trigger ?? null });
    // check 09-Dec (Build Plan 2.6.6): log the quote already in hand and the first new quote, with Fyers' own feed
    // time, so a stale price (the same 160,061 on 07-Dec and 08-Dec) can be seen
    const held = this.paper.quotes.get(p.symbol);
    this.write('quote_at_row', { id: r.id, symbol: p.symbol, ...(held ? quoteView(held) : { none: true }) });
    this.firstQuote.set(p.symbol, r.id);
    this.engine.handle(row);
    setTimeout(() => this._learnBrokerId(r.id), 10000).unref?.();
    this._watchUntilDone(r.id, Date.now());
  }

  /** Fix 09-Dec (Build Plan 2.6.5): compare when the live order FINISHES (filled, cancelled, rejected, expired),
   *  not once at 10 minutes — a stop that triggers hours later was never compared. First look at 10 minutes,
   *  then every 5 minutes (one read of the row each), for at most 24 hours; a last compare at 24 h either way. */
  _watchUntilDone(id, startedAt) {
    const look = async () => {
      let r; try { r = (await this.gate.peek(id)).row; } catch (_) { r = null; }
      const done = r && FINAL.has(String(r.broker_status || '').toUpperCase());
      if (done || Date.now() - startedAt >= 24 * 3600e3) return this._compare(id, r, done ? 'finished' : 'still_open_24h');
      setTimeout(look, 5 * 60000).unref?.();
    };
    setTimeout(look, 10 * 60000).unref?.();
  }

  async _learnBrokerId(id) {
    try { const r = (await this.gate.peek(id)).row; if (r && r.broker_order_id) this.byLiveBrokerId.set(String(r.broker_order_id), this.byLiveId.get(id)); } catch (_) {}
  }

  _liveModify(r) {
    const row = this.byLiveBrokerId.get(String(r.payload.id));
    if (!row) return;
    const p = r.payload;
    const isCancel = p.stopPrice == null && p.limitPrice == null && p.qty == null;
    const m = isCancel
      ? { id: `${r.id}`, action: 'cancel', parent_command_id: row.id, root_command_id: row.id, payload: {} }
      : { id: `${r.id}`, action: 'modify', parent_command_id: row.id, root_command_id: row.id, order_kind: 'MARKET',
          payload: Number(p.stopPrice) > 0 ? { trigger: Number(p.stopPrice) } : {} };
    this.write('live_change', { id: r.id, of: row.id, action: m.action, trigger: m.payload.trigger ?? null });
    this.engine.handle(m);
  }

  /** Ten minutes after the live row: log its real fill next to the paper fill. */
  async _compare(id, row, why) {
    let r = row; if (!r) { try { r = (await this.gate.peek(id)).row; } catch (_) { return; } }
    const o = this.engine.orders.get(id);
    if (!r || !o) return;
    this.stats.compared += 1;
    this.write('compare', {
      id, why, symbol: o.symbol, side: o.side, trigger: o.trigger,
      live: { status: r.broker_status, filled: r.filled_qty, avg: r.avg_fill_price },
      paper: { status: o.status, filled_lots: o.filled, avg: o.avg, moves: o.moves, start: o.start, last_limit: o.limit },
    });
  }
}

const FINAL = new Set(['FILLED', 'CANCELLED', 'REJECTED', 'EXPIRED']);
const quoteView = (q) => ({ bid: q.bid ?? null, ask: q.ask ?? null, last: q.last ?? null, feed_time: q.feed_time ?? null,
  feed_age_s: q.feed_time ? Math.round(Date.now() / 1000 - q.feed_time) : null });
const realClock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

module.exports = { Shadow, realClock };
