// wms-fyers/lib/engine.js — the order engine of wms-fyers (Order Service Rulebook v2).
//
// Carries out each claimed queue row exactly as written and reports the result. Everything it
// touches is injected, so the same code runs against the real Fyers adapter, the fake broker in
// the tests:
//   clock    { now(), sleep(ms) }
//   broker   { place, placeGtt, modify, cancel, cancelGtt, orderBook }      (broker/*.js)
//   reporter { result(row, fields), alert(evt), snapshot(row, log), fired(row, gttRow, brokerId),
//              replace(row, lots) → newRow, nudgeImport(account) }        (the report gate)
//   prices   { subscribe(symbol), unsubscribe(symbol) }                       (the price feed)
//   sessions { openAt(exchange, nowMs) → ms of today's opening time }         (market_hours)
//
// Words used: "order" = one live broker order we manage, keyed by the row that placed it.

'use strict';

const C = require('./chase');
const T = require('./translate-fyers');

const RANK = { PENDING: 0, OPEN: 1, PARTIAL: 2, FILLED: 9, CANCELLED: 9, REJECTED: 9, EXPIRED: 9 };
const FINAL = new Set(['FILLED', 'CANCELLED', 'REJECTED', 'EXPIRED']);
const istDay = (ms) => new Date(ms + 5.5 * 3600e3).toISOString().slice(0, 10);
const BACKOFF = [2000, 5000, 10000, 20000];   // R7.10

class Engine {
  constructor(deps) {
    Object.assign(this, deps);                 // clock, broker, reporter, prices, sessions, pacer, log
    this.log = deps.log || (() => {});
    this.orders = new Map();                   // row id → order state
    this.byTag = new Map();                    // broker tag → order
    this.byBrokerId = new Map();               // broker order id → order
    this.quotes = new Map();                   // symbol → { bid, ask, last, at }
    this.watchers = new Map();                 // symbol → number of managed orders on it
    this.chains = new Map();                   // root id → promise (rows of one order run in order, R1.4.2)
    this.alerted = new Set();                  // once per event (R9.8.4)
    this.feedCount = new Map();                // account → order-feed events (R7.2)
    this.restFillCount = new Map();
    this.unknown = new Map();                  // broker id → first seen (R7.13)
    this.gttCheckMs = deps.gttCheckMs ?? 15000; // GTT list read while a WMS GTT rests (no feed for GTTs); 0 = by event only (C7)
    this.gttHints = new Map();                 // account → when to read its GTT list (C7: an untagged order arrived)
    this.gttCheckedAt = new Map();             // account → last GTT list read
    this.gttChecking = new Set();
    this.stopping = false;
  }

  // ───────────────────────────── taking rows in ─────────────────────────────

  /** A row handed over by the pre-send gate (already claimed). Rows of one order run in order. */
  handle(row) {
    const root = row.root_command_id || row.id;
    const prev = this.chains.get(root) || Promise.resolve();
    const next = prev.then(() => this._handle(row)).catch((e) => this._fail(row, e));
    this.chains.set(root, next);
    return next;
  }

  async _handle(row) {
    if (row.action === 'place') return this._place(row);
    if (row.action === 'modify') return this._modify(row);
    if (row.action === 'cancel') return this._cancel(row);
    throw new T.RefuseBeforeSend('BAD_ACTION', `unknown action ${row.action}`);
  }

  async _fail(row, e) {
    if (e instanceof T.RefuseBeforeSend) {
      await this._report(row, { status: 'REJECTED', error: `${e.code}: ${e.message}`, refused_before_send: true });
      return;
    }
    this.log('error', { row: row.id, err: String(e && e.message) });
    await this._report(row, { status: 'error', error: String(e && e.message) });
  }

  // ───────────────────────────── place ─────────────────────────────

  async _place(row) {
    const p = row.payload || {};
    const side = T.sideOf(p);
    const lots = Number(p.lots ?? p.qty);
    T.fyersQty(lots, row.contract);            // refuses non-whole lots before anything else (C14)
    const o = this._newOrder(row, side, lots);

    if (p.second_leg) return this._placeTwoLeg(o);
    if (row.validity === 'CARRY') return this._placeCarry(o);

    if (o.kind === 'LIMIT') {
      o.limit = Number(p.price ?? p.limitPrice);
      return this._send(o, { limit: o.limit, trigger: o.trigger });
    }
    // MARKET — managed by the service (R4.2–R4.4)
    this._watch(o);
    if (o.trigger != null) {
      o.start = o.trigger;
      o.limit = this._stage1(o).price;
      o.phase = 'resting';
      this._logMove(o, 'stage1', o.limit, 'rests as a stop-limit', { start: o.start, from: 'trigger' });   // R7.12 (G2, 12-Dec)
      const r = await this._send(o, { limit: o.limit, trigger: o.trigger });
      if (r && !r.ok && r.code === 'TRIGGER_PASSED') {          // C72 / R4.6.5
        this._logMove(o, 'trigger-passed', o.limit, 'stop-limit refused → plain limit');
        o.phase = 'stage1';
        o.stage1Until = this.clock.now() + o.rs.wait_s * 1000;
        o.triggered = true;
        return this._send(o, { limit: o.limit, trigger: null });
      }
      return r;
    }
    const q = await this._quoteFor(o);
    o.start = C.startPrice(o, q);
    o.limit = this._stage1(o).price;
    {                                                         // R7.12 (G2, 12-Dec): the start of every managed order is on its row
      const now = this.clock.now();
      this._logMove(o, 'stage1', o.limit, 'first limit', { start: o.start, from: 'live price', bid: q.bid ?? null, ask: q.ask ?? null,
        last: q.last ?? null, price_age_ms: now - q.at, waited_ms: now - o.arrivedAt });
    }
    o.phase = 'stage1';
    o.triggered = true;
    const r = await this._send(o, { limit: o.limit, trigger: null });
    if (r && r.ok) o.stage1Until = this.clock.now() + o.rs.wait_s * 1000;   // clock_start = accepted (C68)
    return r;
  }

  _newOrder(row, side, lots) {
    const p = row.payload || {};
    const o = {
      row, id: row.id, account: row.account_id || row.iba_id, side, lots,
      kind: row.order_kind, validity: row.validity, rs: row.rule_set || null,
      trigger: p.trigger ?? (p.stopPrice ? Number(p.stopPrice) : null),
      tick: row.contract.tick, band: row.contract.band, symbol: row.broker_symbol,
      status: 'PENDING', filled: 0, avg: null, brokerId: null, phase: 'sent',
      moves: 0, log: [], lastChangeAt: 0, lastSnapAt: this.clock.now(), changes: [], trigChanges: [], qtyChanges: [],
      arrivedAt: this.clock.now(),                          // G1 (12-Dec): only a price received after this counts
    };
    if (o.trigger != null) o.trigger = Number(o.trigger);
    this.orders.set(o.id, o);
    this.byTag.set(row.broker_tag, o);
    return o;
  }

  _stage1(o) { return C.stage1Limit(o, o.rs, o.start, o.tick, o.band); }

  /** Send one place to the broker. Records the broker id before reporting (R7.5). */
  async _send(o, exec) {
    await this._ensureBand(o);
    const body = T.placeBody(o.row, exec);
    await this.pacer.acquire(o.account, false);
    o.lastChangeAt = this.clock.now();
    const sentAt = this.clock.now();
    if (o.kind === 'MARKET') this._logMove(o, 'sent', exec.limit, 'to Fyers', { since_pickup_ms: sentAt - o.arrivedAt });
    const r = await this._call(() => this.broker.place(o.account, body));
    o.lastReply = r;
    if (o.kind === 'MARKET') this._logMove(o, r.ok ? 'accepted' : 'reply', exec.limit, r.ok ? 'accepted by Fyers' : (r.message || r.code || 'no clear reply'),
      { broker_ms: this.clock.now() - sentAt });
    if (r.ok) {
      o.brokerId = r.id; this.byBrokerId.set(r.id, o);
      o.ftype = body.type;                                   // Fyers needs the type on every modify (T3, 07-Dec)
      this._advance(o, 'OPEN');
      const extra = {};
      if (o.row.timing && !o.timed) {                        // timing (Build Plan 3.8.30): once per order, every kind
        o.timed = true;
        const m = (o.row.payload && o.row.payload._meta && o.row.payload._meta.timing) || {};
        this._logMove(o, 'timing', exec.limit, 'where the time went', { ...m, row_created_at: o.row.created_at || null, ...o.row.timing,
          picked_up_at: new Date(o.arrivedAt).toISOString(), sent_at: new Date(sentAt).toISOString(),
          accepted_at: new Date(this.clock.now()).toISOString(), broker_ms: this.clock.now() - sentAt });
        extra.chase_log = o.log.slice();
      }
      await this._report(o.row, { status: o.status, broker_order_id: r.id, broker_response: r.raw, ...extra });
      this._applyPending(o);
      return r;
    }
    if (r.unclear) return this._unclearPlace(o, r);           // R3.8, C9, C48
    if (r.code === 'TRIGGER_PASSED') return r;                 // handled by the caller (C72)
    return this._rejected(o, r);
  }

  async _rejected(o, r) {
    o.status = 'REJECTED'; o.phase = 'done';
    this._unwatch(o);
    await this._report(o.row, { status: 'REJECTED', broker_response: r.raw, error: r.message });
    await this._alert('REJECTED', o, `Order refused by Fyers: ${r.message}`);   // R3.9, C12
    return r;
  }

  async _unclearPlace(o, r) {
    o.phase = 'uncertain';
    await this._report(o.row, { status: 'error', error: 'unclear broker reply — looking up by tag', broker_response: r.raw });
    const found = await this._findByTag(o);
    if (found) {
      o.brokerId = found.id; this.byBrokerId.set(found.id, o);
      o.phase = o.kind === 'MARKET' ? (o.triggered ? 'stage1' : 'resting') : 'sent';
      if (o.phase === 'stage1' && !o.stage1Until) o.stage1Until = this.clock.now() + (o.rs ? o.rs.wait_s * 1000 : 0);
      this.onOrderUpdate(o.account, { ...found, source: 'rest' });
      await this._report(o.row, { status: o.status, broker_order_id: found.id, note: 'linked by tag after unclear reply' });
    } else {
      await this._alert('UNCLEAR_PLACE', o, 'Unclear reply from Fyers and no order with our tag in the book — not re-sent');
    }
    return r;                                                  // never re-sent (C9, C48)
  }

  async _findByTag(o) {
    const book = await this._call(() => this.broker.orderBook(o.account));
    if (!book.ok) return null;
    return (book.orders || []).find((x) => x.tag === o.row.broker_tag) || null;
  }

  // ───────────────────────────── CARRY (GTT) ─────────────────────────────

  async _placeCarry(o) {
    const p = o.row.payload || {};
    if (o.trigger == null) {
      if (o.kind === 'MARKET') throw new T.RefuseBeforeSend('CARRY_MARKET_NEEDS_TRIGGER', 'a CARRY market order needs a trigger');
      o.trigger = Number(p.price ?? p.limitPrice);           // LIMIT carried as a GTT that fires at its price
    }
    if (o.kind === 'MARKET') { o.start = o.trigger; o.limit = this._stage1(o).price; }
    else o.limit = Number(p.price ?? p.limitPrice);
    await this._ensureBand(o);
    const body = T.gttBody(o.row, { limit: o.limit, trigger: o.trigger });
    await this.pacer.acquire(o.account, false);
    const r = await this._call(() => this.broker.placeGtt(o.account, body));
    o.lastReply = r;
    if (r.ok) {
      o.gttId = r.id; o.phase = 'gtt'; o.status = 'OPEN'; o.gttLimits = [o.limit];
      o.gttFyersId = (r.raw && r.raw.id_fyers) || null;       // the order the GTT creates carries the same Fyers ID
      await this._report(o.row, { status: 'OPEN', broker_order_id: r.id, broker_response: r.raw, note: 'GTT resting at Fyers' });
      return r;
    }
    if (r.unclear) return this._unclearPlace(o, r);
    return this._rejected(o, r);
  }

  /** A GTT fired: Fyers created a new order carrying our tag (C39, C49).
   *  R7.16.1 (10-Dec race fix): every later update for this order is HELD until WMS has the fired row,
   *  then applied in arrival order — so a fill can never be reported before its fired row exists. */
  async _gttFired(o, upd) {
    o.brokerId = upd.id; this.byBrokerId.set(upd.id, o);
    o.ftype = Number(upd.type) || T.TYPE.LIMIT;             // a fired GTT leaves a plain limit order
    o.phase = 'sent';
    o.held = [upd];                                          // the update that showed the fire goes first
    try {
      o.firedAt = this.clock.now(); o.firedRowId = null;
      try {
        const res = await this.reporter.fired(o.row, upd.id);
        o.firedRowId = (res && res.id) || null;
        // the fired order's own row shows its status from the start (11-Dec: it stayed blank until a change);
        // the GTT row keeps which order its GTT created, so a restart can find it again (R7.17)
        this._report(o.row, { status: o.status || 'OPEN', broker_order_id: upd.id,
          broker_response: { id_fyers: o.gttFyersId || null, gtt_id: o.gttId || null, fired_id: String(upd.id), rearms: o.rearms || 0 } });
      }
      catch (e) {                                            // fired row not recorded: fills still reach the GTT row (counted there)
        this.log('fired_failed', { row: o.row.id, id: upd.id, error: String(e && e.message) });
        this._alert('GTT_FIRED_NOT_RECORDED', o, `A WMS overnight order (GTT) fired (order ${upd.id}) but WMS could not record it — check the fill was booked`);
      }
      this._firedTakeover(o);
    } finally {
      const q = o.held; o.held = null;
      for (const u of q) this._apply(o, u);
    }
  }

  _firedTakeover(o) {
    if (o.kind !== 'MARKET' || o.managed === false) return;  // LIMIT, or changed outside WMS: watched only
    // MARKET + trigger: the service takes it over (decision 9)
    this._watch(o);
    o.triggered = true;
    const now = this.clock.now();
    const open = this.sessions.openAt(o.row.contract.exchange, now);
    const gapEnd = open + o.rs.gap_wait_s * 1000;
    const q = this.quotes.get(o.symbol);
    const pastAtOpen = now < gapEnd && o.rs.gap_wait_s > 0 && q && this._past(o, q.last);
    if (pastAtOpen) {                                        // R4.6 — opening gap (C32)
      o.phase = 'gap'; o.gapUntil = gapEnd;
      this._logMove(o, 'gap-hold', o.limit, `rest until ${new Date(gapEnd).toISOString()}`);
    } else {
      o.phase = 'stage1'; o.stage1Until = now + o.rs.wait_s * 1000;
    }
  }

  _past(o, price) {
    if (price == null || o.trigger == null) return false;
    return o.side === 'BUY' ? price >= o.trigger : price <= o.trigger;
  }

  // ───────────────────────────── two-leg (R4.7) ─────────────────────────────

  async _placeTwoLeg(o) {
    const p = o.row.payload;
    const leg2 = p.second_leg;
    if (o.validity === 'CARRY') {                            // one Fyers OCO GTT
      if (o.kind === 'MARKET') { o.start = o.trigger; o.limit = this._stage1(o).price; }
      else o.limit = Number(p.price);
      const l2 = { trigger: Number(leg2.trigger), limit: Number(leg2.price ?? leg2.trigger) };
      const body = T.gttBody(o.row, { limit: o.limit, trigger: o.trigger, leg2: l2 });
      await this.pacer.acquire(o.account, false);
      const r = await this._call(() => this.broker.placeGtt(o.account, body));
      if (!r.ok) return r.unclear ? this._unclearPlace(o, r) : this._rejected(o, r);
      o.gttId = r.id; o.phase = 'gtt'; o.status = 'OPEN'; o.gttLimits = [o.limit, l2.limit]; o.leg2Trigger = l2.trigger;
      o.gttFyersId = (r.raw && r.raw.id_fyers) || null;
      await this._report(o.row, { status: 'OPEN', broker_order_id: r.id, note: 'OCO GTT resting at Fyers' });
      return r;
    }
    // DAY: two separate orders; when one fills the service cancels the other
    const rowB = { ...o.row, id: `${o.row.id}:leg2`, payload: { ...p, ...leg2, second_leg: undefined } };
    const b = this._newOrder(rowB, o.side, o.lots);
    this.byTag.set(o.row.broker_tag, o);                     // leg 1 keeps the tag lookup
    o.other = b; b.other = o; b.leg = 2; o.leg = 1;
    await this._placeSimple(o);
    await this._placeSimple(b);
  }

  async _placeSimple(o) {
    const p = o.row.payload;
    if (o.kind === 'LIMIT') { o.limit = Number(p.price); return this._send(o, { limit: o.limit, trigger: o.trigger }); }
    this._watch(o);
    o.start = o.trigger; o.limit = this._stage1(o).price; o.phase = 'resting';
    return this._send(o, { limit: o.limit, trigger: o.trigger });
  }

  // ───────────────────────────── modify / cancel ─────────────────────────────

  _target(row) {
    const o = this.orders.get(row.parent_command_id) || this.orders.get(row.root_command_id);
    return o || null;
  }

  async _modify(row) {
    const o = this._target(row);
    if (!o) throw new T.RefuseBeforeSend('NO_ORDER', 'order to modify is not managed by this service');
    if (row.order_kind && row.order_kind !== o.kind) {
      throw new T.RefuseBeforeSend('KIND_CHANGE', 'a modify cannot change the order kind');   // R6.1, C74
    }
    if (FINAL.has(o.status)) {
      if (o.status === 'FILLED') return this._report(row, { status: 'FILLED', note: 'already filled', filled_lots: o.filled, avg_price: o.avg });
      return this._report(row, { status: o.status, note: `order already ${o.status.toLowerCase()}` });
    }
    const p = row.payload || {};
    const ch = {};
    if (p.trigger != null) ch.trigger = Number(p.trigger);
    if (p.price != null) ch.limit = Number(p.price);
    if (p.lots != null) ch.qty = T.fyersQty(Number(p.lots), o.row.contract);
    if (o.kind === 'MARKET' && ch.trigger != null && ch.limit == null) {
      o.start = ch.trigger;                                   // the stage-1 limit follows the new trigger (C34)
      ch.limit = C.stage1Limit({ side: o.side }, o.rs, ch.trigger, o.tick, o.band).price;
    }
    if (o.phase === 'gtt') {                                 // a resting GTT: trigger and limit moved in one change (C34)
      const trig = ch.trigger ?? o.trigger; const lim = ch.limit ?? o.limit;
      const body = T.gttModifyBody(o.gttId, o.row, { limit: lim, trigger: trig, lots: ch.qty != null ? Number(p.lots) : o.lots });
      await this.pacer.acquire(o.account, false);
      o.gttBusy = true; o.lastChangeAt = this.clock.now();
      const r = await this._call(() => this.broker.modifyGtt(o.account, body));
      o.gttBusy = false; o.lastChangeAt = this.clock.now();
      if (r.ok || r.code === 'NO_CHANGE') {
        o.trigger = trig; o.limit = lim; if (o.kind === 'MARKET') o.start = trig;
        if (o.gttLimits) o.gttLimits[0] = lim;
        if (ch.qty != null) o.lots = Number(p.lots);
        return this._report(row, { status: 'DONE', broker_order_id: o.gttId, note: 'GTT modified', broker_response: r.raw });
      }
      if (r.unclear) return this._report(row, { status: 'error', error: 'GTT modify unclear — check the GTT book', broker_response: r.raw });
      return this._report(row, { status: 'REJECTED', error: r.message, broker_response: r.raw });
    }
    await this._waitChangeGap(o);                            // R6.3, C75
    const body = T.modifyBody(o.brokerId, ch, o.row.contract, o.ftype);
    await this.pacer.acquire(o.account, false);
    o.lastChangeAt = this.clock.now();
    if (ch.limit != null) o.changes.push(ch.limit);
    if (ch.trigger != null) o.trigChanges.push(ch.trigger);
    if (ch.qty != null) o.qtyChanges.push(ch.qty);
    o.inFlight = true;
    const r = await this._call(() => this.broker.modify(o.account, body));
    o.inFlight = false;
    if (r.ok || r.code === 'NO_CHANGE') {                    // C17, C18
      if (ch.trigger != null) o.trigger = ch.trigger;
      if (ch.trigger === 0) o.ftype = T.TYPE.LIMIT;
      if (ch.limit != null) o.limit = ch.limit;
      if (ch.qty != null) o.lots = Number(p.lots);
      if (o.phase === 'stage2' || o.phase === 'held') {      // C35: chase continues from the new values
        if (ch.trigger != null) o.start = ch.trigger;
        if (o.phase === 'held') o.phase = 'stage2';
      }
      this._logMove(o, 'modify', o.limit, r.ok ? 'ok' : 'no fields changed');
      return this._report(row, { status: 'DONE', broker_order_id: o.brokerId, note: r.ok ? 'modified' : 'no fields changed', broker_response: r.raw });
    }
    if (r.code === 'ALREADY_FILLED') { await this._refresh(o); return this._report(row, { status: 'FILLED', note: 'already filled', filled_lots: o.filled, avg_price: o.avg }); }
    if (r.unclear) { o.phase = 'uncertain'; await this._refresh(o); return this._report(row, { status: 'error', error: 'modify unclear — order read from broker', broker_response: r.raw }); }
    if (r.code === 'FROZEN') return this._frozen(o, row, r);
    await this._report(row, { status: 'REJECTED', error: r.message, broker_response: r.raw });
    return this._alert('MODIFY_REFUSED', o, `Modify refused: ${r.message}`);
  }

  async _cancel(row) {
    const o = this._target(row);
    if (!o) throw new T.RefuseBeforeSend('NO_ORDER', 'order to cancel is not managed by this service');
    if (o.status === 'CANCELLED' || o.status === 'EXPIRED') {          // C76
      return this._report(row, { status: o.status, note: `already ${o.status.toLowerCase()}` });   // 18-Dec: a cancel row carries its order's end
    }
    if (o.status === 'FILLED') return this._report(row, { status: 'FILLED', note: 'already filled', filled_lots: o.filled, avg_price: o.avg });
    await this._waitChangeGap(o);
    await this.pacer.acquire(o.account, false);
    o.lastChangeAt = this.clock.now();
    o.cancelRequested = true;
    o.gttBusy = o.phase === 'gtt';
    const r = o.phase === 'gtt'
      ? await this._call(() => this.broker.cancelGtt(o.account, o.gttId))
      : await this._call(() => this.broker.cancel(o.account, o.brokerId));
    o.gttBusy = false;
    if (r.ok || r.code === 'ALREADY_CANCELLED') {
      if (o.phase === 'gtt') {
        this._advance(o, 'CANCELLED');
        this._report(o.row, { status: 'CANCELLED', broker_order_id: o.gttId, note: 'GTT cancelled' });   // no feed message for GTTs (T1)
      }
      this._endChase(o, 'cancelled by caller');
      // 18-Dec (Week 2 check): a cancel row carries its order's end (CANCELLED), not a blank broker status — a blank one
      // read as "stuck" to the 15-minute reconciliation (16-Dec row, 100 warnings)
      return this._report(row, { status: 'CANCELLED', broker_order_id: o.brokerId || o.gttId, note: 'cancel accepted', broker_response: r.raw });
    }
    if (r.code === 'ALREADY_FILLED') { await this._refresh(o); return this._report(row, { status: 'FILLED', note: 'already filled', filled_lots: o.filled, avg_price: o.avg }); }  // C22
    if (r.code === 'FROZEN') return this._frozen(o, row, r);
    if (r.unclear) { await this._refresh(o); return this._report(row, { status: 'error', error: 'cancel unclear — order read from broker' }); }
    return this._report(row, { status: 'REJECTED', error: r.message, broker_response: r.raw });
  }

  async _frozen(o, row, r) {
    o.phase = 'frozen';
    await this._report(row, { status: 'REJECTED', error: 'order frozen at Fyers', broker_response: r.raw });
    return this._alert('FROZEN', o, 'Order frozen at Fyers — no change or cancel accepted. Call the Fyers desk. No second order sent.');   // C20
  }

  async _waitChangeGap(o) {
    while (this.clock.now() - o.lastChangeAt < 1000) await this.clock.sleep(1000 - (this.clock.now() - o.lastChangeAt));
  }

  // ───────────────────────────── following the order ─────────────────────────────

  /** One order message from the feed or the REST check (Fyers fields already mapped). */
  onOrderUpdate(account, u) {
    if (u.source === 'feed') this.feedCount.set(account, (this.feedCount.get(account) || 0) + 1);
    let o = (u.tag && this.byTag.get(u.tag)) || this.byBrokerId.get(u.id);
    if (o && o.leg === 1 && u.id && o.brokerId && u.id !== o.brokerId && o.other && o.other.brokerId === u.id) o = o.other;
    if (!o) return this._unknownOrder(account, u);
    if (o.held) { o.held.push(u); return; }                  // R7.16.1: fired row not confirmed yet — hold
    if (o.deadIds && u.id && o.deadIds.has(String(u.id))) return;   // R7.17: a dropped fired order, already re-armed
    if (o.phase === 'gtt' && u.id && u.id !== o.gttId) { this._gttFired(o, u); return; }
    this._apply(o, u);
  }

  _apply(o, u) {
    if (u.id && o.brokerId && u.id !== o.brokerId) return;     // a message for an older order of this row
    const status = T.statusOf(u.status, u.filledQty, u.qty);
    if (!status) return;
    const lotsFilled = this._toLots(o, u.filledQty || 0);
    // changed outside WMS? (C26) — a working order whose price, trigger or quantity is not what we last set
    if (!FINAL.has(status) && o.phase !== 'gtt' && !o.inFlight) this._outsideDay(o, u);
    const before = { status: o.status, filled: o.filled };
    if (lotsFilled > o.filled) {
      o.filled = lotsFilled; o.avg = u.avgPrice ?? o.avg;
      if (u.source === 'rest') this.restFillCount.set(o.account, (this.restFillCount.get(o.account) || 0) + 1);
      if (o.trigger != null && !o.triggered) this._triggered(o, 'first fill');   // R4.5
    } else if (lotsFilled > 0 && lotsFilled === o.filled && u.avgPrice != null) {
      o.avg = u.avgPrice;                                       // R7.18 (28-Dec): a price-only correction is kept
    }
    if ((status === 'CANCELLED' || status === 'EXPIRED') && this._carryDrop(o)) {   // R7.17: a fired CARRY order ended unfilled
      o.rearming = true;
      this._carryDropped(o, status, before);
      return;
    }
    this._applyStatus(o, status, before);
  }

  _applyStatus(o, status, before) {
    this._advance(o, status);
    if (o.status !== before.status || o.filled !== before.filled) {   // only real changes (R7.9, C80)
      if (FINAL.has(o.status) && o.filled > 0 && !o.priceChecked) this._finalPrice(o);   // R7.18: final average from the book
      else this._report(o.row, { status: o.status, filled_lots: o.filled, avg_price: o.avg, broker_order_id: o.brokerId });
      this._checkFeed(o);
    }
    if (o.status === 'FILLED' && o.other && !FINAL.has(o.other.status)) this._cancelOther(o);
    if (o.status === 'FILLED' && o.other && o.other.status === 'FILLED') this._alert('BOTH_LEGS', o, 'Both legs of a two-leg order filled — no corrective order sent');  // C37
    if (FINAL.has(o.status)) this._endChase(o, o.status.toLowerCase());
    if (FINAL.has(o.status) && o.echoIds && !o.echoed) this._echoEnd(o);
  }

  /** R7.17.5: a linked order carrying a part-filled carried order's unfilled lots has ended — its end is written
   *  on every row before it (the order's own row last), so the engine sees the order end once, as one order
   *  (filled → FILLED; cancelled by you → CANCELLED, its rules apply). No broker number is sent, so nothing is
   *  copied onto a fired row; the fills stay counted once, on the rows that filled (Fill Booking rule 14). */
  /** R7.18 (28-Dec-2026): an order that ends with fills is reported with the broker's FINAL average, read once from
   *  the order book — the feed's average can lag its lot count on a fast multi-piece fill (28-Dec PNBHOUSING roll:
   *  12 lots reported with the average of the first 4 trades). Book not readable, or its lots differ → the feed's
   *  average is kept. Its lots never change here; only the price. */
  async _finalPrice(o) {
    o.priceChecked = true;
    const book = await this._call(() => this.broker.orderBook(o.account));
    const x = book && book.ok ? (book.orders || []).find((y) => (o.brokerId && y.id === o.brokerId) || (o.row.broker_tag && y.tag === o.row.broker_tag)) : null;
    if (x && x.avgPrice != null && Number(x.avgPrice) > 0 && this._toLots(o, x.filledQty || 0) === o.filled) {
      if (Number(x.avgPrice) !== Number(o.avg)) this.log('final_price', { row: o.row.id, feed: o.avg, book: Number(x.avgPrice) });
      o.avg = Number(x.avgPrice);
    } else this.log('final_price_unread', { row: o.row.id, why: x ? 'lots differ' : (book && book.ok ? 'not in book' : 'book not read') });
    await this._report(o.row, { status: o.status, filled_lots: o.filled, avg_price: o.avg, broker_order_id: o.brokerId });
  }

  _echoEnd(o) {
    o.echoed = true;
    const ids = o.echoIds.slice();
    const root = ids[ids.length - 1];
    for (const id of ids) {
      const f = { status: o.status, note: `ended with its linked order ${o.row.id} (R7.17.5)` };
      if (id === root && o.echoBase != null) f.filled_lots = o.echoBase + o.filled;
      this._report({ id }, f);
    }
  }

  // ───────────────────────────── R7.17 — a fired CARRY order that ends unfilled ─────────────────────────────
  // A GTT fires once (F4): the order it creates is a day order. If the price falls back and it is still unfilled
  // at the close, Fyers drops it (reported "Cancelled", late — F18). CARRY means it lives until filled or cancelled
  // by WMS, so the service places a new GTT at the same prices and keeps the same row (11-Dec, your rule):
  //   • dropped by the close → continue: a new GTT, same row; the engine is not told anything ended;
  //   • cancelled by you in the Fyers app → stop managing; reported as today (the engine decides, e.g. Scalp Q36).
  // Fyers gives no flag telling the two apart (WMS GTT Engine Plan §3), so the time decides: ended on a later
  // day than it fired, or while the market is closed → dropped by the close; otherwise → cancelled by you.

  _carryDrop(o) {
    return o.validity === 'CARRY' && o.firedAt !== undefined && !!o.brokerId && !o.cancelRequested && !o.rearming
      && !o.other && !(o.gttLimits && o.gttLimits.length > 1) && o.managed !== false;
  }

  async _carryDropped(o, status, before) {
    const now = this.clock.now();
    const laterDay = o.firedAt != null && istDay(now) !== istDay(o.firedAt);
    let open = null;
    if (!laterDay) {
      try { const r = this.reporter.marketOpen ? await this.reporter.marketOpen(o.row.broker_symbol || o.symbol) : null; open = r == null ? null : !!r; }
      catch (e) { open = null; }
    }
    const byClose = laterDay || open === false;
    if (!byClose) {                                          // cancelled by you (or the market state unknown)
      o.rearming = false;
      if (open == null) this._alert('CARRY_DROP_UNSURE', o, `A WMS overnight order's fired order (${o.brokerId}) was cancelled and WMS could not tell if the market was open — treated as cancelled by you, not placed again. Check it.`);
      return this._applyStatus(o, status, before);
    }
    if (o.filled > 0) return this._carryRest(o, status, before);   // part-filled, then dropped (R7.17.5)
    const deadId = String(o.brokerId);
    o.deadIds = o.deadIds || new Set(); o.deadIds.add(deadId);
    o.brokerId = null;                                       // kept in byBrokerId, so a late copy finds this order and is ignored
    if (o.firedRowId) this._report({ id: o.firedRowId }, { status, broker_order_id: deadId, note: 'dropped by Fyers at the close (unfilled) — placed again as a new GTT (R7.17)' });
    if (o.kind === 'MARKET') { this._unwatch(o); o.triggered = false; }
    o.limit = o.gttLimits ? o.gttLimits[0] : o.limit;
    o.phase = 'rearm';
    const body = T.gttBody(o.row, { limit: o.limit, trigger: o.trigger });
    await this.pacer.acquire(o.account, false);
    const r = await this._call(() => this.broker.placeGtt(o.account, body));
    o.rearming = false;
    if (r.ok) {
      o.gttId = r.id; o.phase = 'gtt'; o.status = 'OPEN'; o.firedAt = undefined; o.firedRowId = null;
      o.gttFyersId = (r.raw && r.raw.id_fyers) || null;
      o.rearms = (o.rearms || 0) + 1;
      this.log('carry_rearmed', { row: o.row.id, dropped: deadId, gtt: r.id });
      return this._report(o.row, { status: 'OPEN', broker_response: { ...(r.raw || {}), gtt_id: r.id, rearmed_from: deadId, rearms: o.rearms },
        note: `fired order ${deadId} dropped at the close unfilled — new GTT ${r.id} at the same prices (R7.17)` });
    }
    if (r.unclear) {                                         // the new GTT may or may not exist: never sent twice (R3.8)
      o.phase = 'gtt'; o.gttId = null;
      return this._alert('CARRY_REARM_UNCLEAR', o, `A WMS overnight order was dropped at the close; placing it again got no clear reply — check the Fyers GTT list (it is NOT sent again).`);
    }
    this._alert('CARRY_REARM_REFUSED', o, `A WMS overnight order was dropped at the close; Fyers refused to place it again (${r.message || r.code}) — the order is no longer resting.`);
    return this._applyStatus(o, status, before);
  }

  /** R7.17.5 — part-filled, then dropped by the close: the unfilled lots go out as a NEW linked order (a `place` row
   *  under the same order, R3.6.5 — the way the chase fallback does it, R4.9), carried on as a new GTT at the same
   *  prices. Each broker order keeps its own fills on its own row, so nothing is counted twice; the order's own row
   *  stays working (PARTIAL) until the linked order ends, then takes its end (_echoEnd). */
  async _carryRest(o, status, before) {
    const deadId = String(o.brokerId);
    const left = o.lots - o.filled;
    o.deadIds = o.deadIds || new Set(); o.deadIds.add(deadId);
    if (o.firedRowId) this._report({ id: o.firedRowId }, { status, broker_order_id: deadId, filled_lots: o.filled,
      note: `dropped by Fyers at the close after ${o.filled} of ${o.lots} lots — the other ${left} placed again as a linked order (R7.17.5)` });
    let newRow = null;
    try { newRow = await this.reporter.replace(o.row, left); } catch (e) { newRow = null; this.log('carry_rest_failed', { row: o.row.id, err: String(e && e.message) }); }
    o.rearming = false;
    if (!newRow) {
      this._alert('CARRY_REARM_REFUSED', o, `A WMS overnight order filled ${o.filled} of ${o.lots} lots and was dropped at the close; WMS could not record the order for the other ${left} lot(s) — they are NOT resting. Decide by hand.`);
      return this._applyStatus(o, status, before);
    }
    // the root order hands over to the linked one: it stops being managed here (late messages for the dropped order are ignored)
    o.phase = 'handed'; o.ended = true; this._unwatch(o); this.orders.delete(o.id);
    const p0 = o.row.payload || {};
    const p = { ...newRow.payload, lots: left };
    if (o.kind === 'LIMIT') { p.price = o.gttLimits ? o.gttLimits[0] : (p0.price ?? p0.limitPrice); if (p0.trigger != null) p.trigger = o.trigger; }
    else p.trigger = o.trigger;                              // the current prices, also after a change to the GTT
    const n = this._newOrder({ ...newRow, payload: p, rule_set: o.rs, contract: o.row.contract }, o.side, left);
    n.echoIds = [...(o.echoIds || []).slice(0, -1), o.row.id, ...((o.echoIds || []).slice(-1))].filter((v, i, a) => a.indexOf(v) === i);
    n.echoBase = (o.echoBase != null ? o.echoBase : 0) + o.filled;
    this.log('carry_rest_placed', { row: o.row.id, linked: n.id, lots: left });
    const r = await this._placeCarry(n);
    if (!r || !r.ok) this._alert('CARRY_REARM_REFUSED', n, `The linked order for the other ${left} lot(s) of a part-filled WMS overnight order was not placed (${(r && (r.message || r.code)) || 'unclear reply'}) — check the Fyers GTT list.`);
    return r;
  }

  /** A day order edited in the Fyers app (C26, extended 07-Dec): price, trigger or quantity. Management
   *  stops (watched only), the row records what is really resting, one 🔴 per change. */
  _outsideDay(o, u) {
    const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-9;
    const diff = {};
    if (u.limitPrice != null && o.limit != null && !near(u.limitPrice, o.limit) && !this._recentChange(o, u.limitPrice)) diff.limit = Number(u.limitPrice);
    if (o.ftype === T.TYPE.STOP_LIMIT && o.trigger != null && Number(o.trigger) > 0 && Number(u.stopPrice || 0) > 0
        && !near(u.stopPrice, o.trigger) && !o.trigChanges.some((c) => near(c, u.stopPrice))) diff.trigger = Number(u.stopPrice);
    const qNow = T.fyersQty(Number(o.lots), o.row.contract);
    if (Number(u.qty) > 0 && !near(u.qty, qNow) && !o.qtyChanges.some((c) => near(c, u.qty))) diff.lots = this._toLots(o, Number(u.qty));
    if (!Object.keys(diff).length) return;
    if (diff.limit != null) o.limit = diff.limit;
    if (diff.trigger != null) o.trigger = diff.trigger;
    if (diff.lots != null) o.lots = diff.lots;
    if (o.managed !== false) { o.managed = false; o.phase = 'outside'; this._unwatch(o); }
    this._outsideRecord(o, diff);
  }

  /** Write what is really resting at Fyers onto the row and raise the 🔴 (once per distinct change). */
  _outsideRecord(o, diff) {
    const now = { limit: o.limit ?? null, trigger: o.trigger ?? null, lots: o.lots ?? null, at: new Date(this.clock.now()).toISOString() };
    if (o.leg2Now) now.leg2 = o.leg2Now;
    this._report(o.row, { status: o.status, changed_outside: now, broker_order_id: o.brokerId || o.gttId });
    const what = Object.entries(diff).map(([k, v]) => `${k} ${v}`).join(', ');
    this._alert('CHANGED_OUTSIDE', o, `Order changed outside WMS (${what}) — no longer managed by the service; the row shows what is resting now`,
      `CHANGED_OUTSIDE:${o.id}:${JSON.stringify(diff)}`);
  }

  // ───────────────────────────── the GTT list (no feed for GTTs) ─────────────────────────────

  /** Read Fyers' GTT list for one account and bring every resting WMS GTT in line with it:
   *  cancelled / expired / gone at Fyers → row CANCELLED + 🔴; rejected → REJECTED + 🔴; triggered but
   *  its order not yet linked → linked from the order book; values changed → recorded + 🔴. */
  _restingGtts(account) {
    return [...this.orders.values()].filter((o) => (account == null || o.account === account) && o.phase === 'gtt' && !FINAL.has(o.status));
  }

  /** 1.0.0 (C7, your call 27-Dec): read the GTT list of every account with a resting WMS GTT — once at the day's open
   *  (catches a GTT cancelled, expired or rejected outside WMS since the last read). Returns the accounts read. */
  gttReadAll(why = 'open') {
    const accts = [...new Set(this._restingGtts(null).map((o) => o.account))];
    for (const a of accts) this.checkGtts(a).catch((e) => this.log('gtt_check_failed', { account: a, err: String(e && e.message) }));
    if (accts.length) this.log('gtt_read_all', { why, accounts: accts.length });
    return accts;
  }

  async checkGtts(account) {
    const mine = () => [...this.orders.values()].filter((o) => o.account === account && o.phase === 'gtt' && !FINAL.has(o.status));
    if (!mine().length || this.gttChecking.has(account)) return;
    this.gttChecking.add(account);
    this.gttCheckedAt.set(account, this.clock.now());
    try {
      const book = await this._call(() => this.broker.gttBook(account));
      if (!book || !book.ok) return;
      const quiet = (o) => !o.gttBusy && !o.cancelRequested && this.clock.now() - (o.lastChangeAt || 0) >= 10000;
      for (const o of mine()) {
        if (!quiet(o)) continue;                                   // our own change in flight / just made
        const g = (book.gtts || []).find((x) => x.id === String(o.gttId));
        if (!g || g.status === 1) {
          this._advance(o, 'CANCELLED');
          await this._report(o.row, { status: 'CANCELLED', broker_order_id: o.gttId, note: g ? 'GTT cancelled at Fyers (not by WMS)' : 'GTT no longer at Fyers (expired or removed)' });
          this._endChase(o, 'cancelled by caller');
          this._alert('GTT_GONE_OUTSIDE', o, g ? 'A WMS overnight order (GTT) was cancelled at Fyers, not through WMS — the row is marked cancelled'
            : 'A WMS overnight order (GTT) is no longer in Fyers\' GTT list (expired or removed) — the row is marked cancelled');
          continue;
        }
        if (g.status === 5) {
          this._advance(o, 'REJECTED');
          await this._report(o.row, { status: 'REJECTED', broker_order_id: o.gttId, error: `GTT rejected at Fyers: ${g.message || ''}`.trim() });
          this._alert('GTT_REJECTED', o, `A WMS overnight order (GTT) was rejected at Fyers: ${g.message || 'no reason given'}`);
          continue;
        }
        if (g.status === 2) {                                      // triggered: link the order it created
          const ob = await this._call(() => this.broker.orderBook(account));
          const x = ob && ob.ok && (ob.orders || []).find((y) => o.gttFyersId && y.fyersId === o.gttFyersId && y.id !== String(o.gttId));
          if (x) await this._gttFired(o, { ...x, source: 'rest' });
          else this._alert('GTT_FIRED_UNLINKED', o, 'A WMS overnight order (GTT) triggered at Fyers but its order was not found — check the Fyers order book');
          continue;
        }
        const diff = {};
        const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-9;
        if (g.trigger != null && o.trigger != null && !near(g.trigger, o.trigger)) diff.trigger = g.trigger;
        if (g.limit != null && o.limit != null && !near(g.limit, o.limit)) diff.limit = g.limit;
        if (g.qty != null && !near(g.qty, T.fyersQty(Number(o.lots), o.row.contract))) diff.lots = this._toLots(o, g.qty);
        const l2 = o.gttLimits && o.gttLimits.length > 1;
        if (l2 && g.limit2 != null && !near(g.limit2, o.gttLimits[1])) diff.leg2_limit = g.limit2;
        if (l2 && g.trigger2 != null && o.leg2Trigger != null && !near(g.trigger2, o.leg2Trigger)) diff.leg2_trigger = g.trigger2;
        if (!Object.keys(diff).length) continue;
        if (diff.trigger != null) o.trigger = diff.trigger;
        if (diff.limit != null) { o.limit = diff.limit; if (o.gttLimits) o.gttLimits[0] = diff.limit; }
        if (diff.lots != null) o.lots = diff.lots;
        if (diff.leg2_limit != null) o.gttLimits[1] = diff.leg2_limit;
        if (diff.leg2_trigger != null) o.leg2Trigger = diff.leg2_trigger;
        if (l2) o.leg2Now = { limit: o.gttLimits[1], trigger: o.leg2Trigger ?? null };
        o.managed = false;                                         // watched only from now on (no chase after it fires)
        this._outsideRecord(o, diff);
      }
    } finally { this.gttChecking.delete(account); }
  }

  _recentChange(o, price) {
    return o.changes.some((c) => Math.abs(c - Number(price)) < 1e-9);
  }

  _advance(o, status) {
    if (RANK[status] >= RANK[o.status] && !(FINAL.has(o.status))) o.status = status;   // forward only (C78)
  }

  _toLots(o, brokerQty) {
    return o.row.contract.exchange === 'MCX' ? brokerQty : brokerQty / (o.row.contract.lot_size || 1);
  }

  _checkFeed(o) {
    const rest = this.restFillCount.get(o.account) || 0;
    if (rest > 0 && !(this.feedCount.get(o.account) > 0)) {
      this._alertKey(`FEED_DEAD:${o.account}`, { code: 'FEED_DEAD', account: o.account, text: 'Fills arriving only through the REST check — the order feed looks dead' });  // C77
    }
  }

  async _cancelOther(o) {
    const b = o.other;
    if (b.cancelling) return;
    b.cancelling = true;
    await this.pacer.acquire(b.account, false);
    const r = await this._call(() => this.broker.cancel(b.account, b.brokerId));
    if (r.code === 'ALREADY_FILLED') return;                       // its fill message will raise C37
    this._logMove(b, 'leg-cancel', b.limit, r.ok ? 'cancel sent' : r.message);
    this._endChase(b, 'other leg filled');
  }

  /** Fyers does not copy our tag onto the order a fired GTT creates (T4, 07-Dec). Match it to a
   *  resting GTT of ours: same account, contract, side, quantity and order price. More than one
   *  match → alert, no guess. */
  _matchFiredGtt(account, u) {
    if (u.fyersId) {                                       // exact: same Fyers ID as the GTT (confirmed live, T4)
      const exact = [...this.orders.values()].find((o) => o.phase === 'gtt' && o.gttFyersId && o.gttFyersId === u.fyersId);
      if (exact) return exact;
    }
    const side = u.side == null ? null : (Number(u.side) === 1 ? 'BUY' : 'SELL');
    const lim = Number(u.limitPrice);
    const hits = [...this.orders.values()].filter((o) => o.phase === 'gtt' && o.account === account
      && (!u.symbol || !o.symbol || u.symbol === o.symbol)
      && (side == null || side === o.side)
      && Number(u.qty) === T.fyersQty(Number(o.lots), o.row.contract)
      && (o.gttLimits || [o.limit]).some((l) => Math.abs(Number(l) - lim) < 1e-6));
    if (hits.length === 1) {                               // backup only — say so
      if (!this.unknown.has(u.id)) this._alert('GTT_LINKED_BY_PRICE', hits[0], `GTT fired (order ${u.id}) and was linked by price, not by Fyers ID — please check`);
      return hits[0];
    }
    if (hits.length > 1 && !this.unknown.has(u.id)) {
      this._alert('GTT_FIRE_AMBIGUOUS', hits[0], `A GTT fired (order ${u.id}) but ${hits.length} resting GTTs match it — not linked; check the Fyers order book`);
    }
    return null;
  }

  _unknownOrder(account, u) {
    if (!u.id || this.unknown.has(u.id)) return;
    const g = this._matchFiredGtt(account, u);
    if (g) { this._gttFired(g, u); return; }
    // 1.0.0 (C7): the GTT list is no longer read on a clock. An order we cannot link, on an account with a resting WMS GTT,
    // may be a GTT that fired — read that account's GTT list once, 3 s later (Fyers updates the GTT list first).
    if (this.gttCheckMs === 0 && this._restingGtts(account).length && !this.gttHints.has(account)) {
      this.gttHints.set(account, this.clock.now() + 3000);
      this.log('gtt_read_asked', { account: String(account).slice(0, 8), order: u.id });
    }
    // Parallel run (Build Plan v2 §2.3.3): wms-live still places MS007 / order-window orders on the
    // same account and already nudges the trade import for them. Orders without a WMS tag of ours
    // are counted and left alone — no "outside WMS" alert, no nudge. After wms-live is retired the
    // service goes back to R7.13 (foreignOrders = 'nudge').
    if (this.foreignOrders === 'ignore' && !(u.tag && /^W[0-9A-Z]{9}$/i.test(u.tag))) {
      this.foreignSeen = (this.foreignSeen || 0) + 1;
      this.log('foreign_order', { id: u.id, tag: u.tag ?? null, symbol: u.symbol ?? null });   // shows which tag Fyers returned
      return;
    }
    this.unknown.set(u.id, { at: this.clock.now(), account, u, nudged: false });       // R7.13, C25
  }

  // ───────────────────────────── prices ─────────────────────────────

  onQuote(symbol, q) {
    const now = this.clock.now();
    this.quotes.set(symbol, { ...q, at: now });
    for (const o of this.orders.values()) {
      if (o.symbol !== symbol || o.managed === false) continue;
      if (q.band) o.band = q.band;                                   // the day's band from the live feed (R3.4.2)
      if (o.phase === 'resting' && !o.triggered && this._past(o, q.last)) this._triggered(o, 'tick touched trigger');  // R4.5, C45
      if (o.staleAlerted) o.staleAlerted = false;
    }
  }

  _triggered(o, why) {
    o.triggered = true;
    const now = this.clock.now();
    this._logMove(o, 'triggered', o.limit, why);
    if (o.phase !== 'resting') return;
    const open = this.sessions.openAt(o.row.contract.exchange, now);
    const gapEnd = open + (o.rs ? o.rs.gap_wait_s : 0) * 1000;
    if (o.rs && o.rs.gap_wait_s > 0 && now < gapEnd) { o.phase = 'gap'; o.gapUntil = gapEnd; return; }   // R4.6 (C59-type)
    o.phase = 'stage1'; o.stage1Until = now + o.rs.wait_s * 1000;
  }

  /** The day's band before the first send, so a price outside it is refused here, not by Fyers
   *  (Fyers live test T3, 07-Dec: the test copy watched no prices, Fyers caught the band error).
   *  Uses a tick already in hand; otherwise listens to the contract for up to `bandWaitMs`. */
  async _ensureBand(o) {
    const c = o.row.contract || {};
    if (c.band || !o.symbol) return;
    const have = () => { const q = this.quotes.get(o.symbol); return q && q.band; };
    if (!have() && this.bandWaitMs > 0) {
      const temp = !o.watching;
      if (temp) this._watch(o);
      const t0 = this.clock.now();
      for (let waited = 0; !have() && waited < this.bandWaitMs; waited += 100) await this.clock.sleep(100);
      if (temp) this._unwatch(o);
      if (o.kind === 'MARKET') this._logMove(o, 'band', null, have() ? 'day\'s band received' : 'no band', { waited_ms: this.clock.now() - t0 });
    }
    const b = have();
    if (b) { o.row.contract = { ...c, band: b }; o.band = b; }
    else if (this.bandWaitMs > 0) this.log('no_band', { row: o.row.id, symbol: o.symbol });
  }

  _watch(o) {
    const n = this.watchers.get(o.symbol) || 0;
    if (n === 0) this.prices.subscribe(o.symbol);                    // C82
    this.watchers.set(o.symbol, n + 1);
    o.watching = true;
  }

  _unwatch(o) {
    if (!o.watching) return;
    o.watching = false;
    const n = (this.watchers.get(o.symbol) || 1) - 1;
    this.watchers.set(o.symbol, n);
    if (n === 0) this.prices.unsubscribe(o.symbol);
  }

  async _quoteFor(o) {
    // up to ~5 s for a first tick; up to ~15 s while the price socket is reconnecting (fix 09-Dec: Fyers closes a
    // price socket with no data for ~2 min and it reconnects in ~5 s — an order arriving then must not be refused)
    const feedUp = typeof this.priceFeedUp === 'function' ? this.priceFeedUp : () => true;
    for (let i = 0, upFor = 0; i < 150; i++) {                      // upFor: 100-ms steps with the socket connected
      const q = this.quotes.get(o.symbol);
      // G1 (12-Dec, your call): a price counts only if it arrived after the order did — never one held from before
      if (q && q.at >= (o.arrivedAt ?? 0) && (q.bid != null || q.ask != null || q.last != null)) return q;
      upFor = feedUp() ? upFor + 1 : 0;
      if (upFor > 50) break;                                         // connected ~5 s and still no tick
      await this.clock.sleep(100);
    }
    throw new T.RefuseBeforeSend('NO_PRICE', 'no live price for this contract — managed market not sent');
  }

  // ───────────────────────────── the clock ─────────────────────────────

  /** Called every ~100–200 ms by the service (and by the tests' fake clock). */
  async tick() {
    const now = this.clock.now();
    this.pacer.pump();
    if (this.gttCheckMs > 0) {
      const accts = new Set([...this.orders.values()].filter((o) => o.phase === 'gtt' && !FINAL.has(o.status)).map((o) => o.account));
      for (const a of accts) {
        if (now - (this.gttCheckedAt.get(a) || 0) >= this.gttCheckMs) this.checkGtts(a).catch((e) => this.log('gtt_check_failed', { account: a, err: String(e && e.message) }));
      }
    }
    for (const o of this.orders.values()) {
      if (o.managed === false || FINAL.has(o.status) || o.kind !== 'MARKET' || o.busy) continue;
      if (o.phase === 'gap' && now >= o.gapUntil) {                  // R4.6.3: straight to stage 2
        o.phase = 'stage2'; o.nextMoveAt = now;
        this._logMove(o, 'gap-end', o.limit, 'hold over → stage 2');
      }
      if (o.phase === 'stage1' && now >= o.stage1Until) {
        if (o.rs.after_wait === 'alert_only') {                      // C69
          o.phase = 'watch';
          await this._alert('NOT_FILLED', o, 'Not filled after the first wait — rule set says alert only');
          continue;
        }
        o.phase = 'stage2'; o.nextMoveAt = now;
      }
      if (o.phase === 'stage2' && now >= o.nextMoveAt) {
        o.busy = true;
        try { await this._move(o); } finally { o.busy = false; }
        o.nextMoveAt = now + o.rs.chase_every_s * 1000;
      }
      if ((o.phase === 'stage2' || o.phase === 'held') && now - o.lastSnapAt >= 60000) {   // C81
        o.lastSnapAt = now;
        this.reporter.snapshot(o.row, o.log.slice());
      }
    }
    for (const [a, at] of this.gttHints) {                           // C7: a GTT read asked for by an unlinked order
      if (now < at) continue;
      this.gttHints.delete(a);
      this.checkGtts(a).catch((e) => this.log('gtt_check_failed', { account: a, err: String(e && e.message) }));
    }
    for (const [id, x] of this.unknown) {                            // R7.13: 20 s, then nudge import
      if (!x.nudged && now - x.at >= 20000) {
        x.nudged = true;
        if (!this.byBrokerId.has(id)) this.reporter.nudgeImport(x.account, id);
      }
    }
  }

  async _move(o) {
    const q = this.quotes.get(o.symbol);
    const now = this.clock.now();
    if (!q || now - q.at > o.rs.stale_price_s * 1000) {              // R4.8.2, C46
      if (!o.staleAlerted) {
        o.staleAlerted = true;
        this._logMove(o, 'stale', o.limit, 'no fresh tick — limit held');
        await this._alert('STALE_PRICE', o, 'No fresh price while chasing — last limit held', `stale:${o.id}:${o.moves}`);
      }
      return;
    }
    const st = { start: o.start, limit: o.limit, moves: o.moves };
    const n = C.stage2Limit(o, o.rs, st, q, o.tick, o.band);
    if (C.reachedAlert(o, o.rs, o.start, n.limit) && !o.alertSent) {    // C31, C56
      o.alertSent = true;
      await this._alert('ALERT_AT', o, `Chase reached ${o.rs.alert_at_pct}% from the start price — still chasing`);
    }
    if (n.atBand) await this._alert('AT_BAND', o, 'Price locked at the day\'s band — limit held at the band');   // C33
    if (!n.changed) {                                                  // C55
      if (n.atMax) this._holdAtMax(o);
      return;
    }
    if (now - o.lastChangeAt < 1000) return;                            // R6.3
    if (!this.pacer.canGo(o.account, true)) return;                     // chase share full — try next step
    this.pacer.take(o.account, true);
    const body = T.modifyBody(o.brokerId, { limit: n.limit }, o.row.contract, o.ftype);
    o.inFlight = true; o.lastChangeAt = now;
    o.changes.push(n.limit);
    const r = await this._call(() => this.broker.modify(o.account, body));
    o.inFlight = false;
    if (r.ok || r.code === 'NO_CHANGE') {
      o.limit = n.limit; o.moves += 1;
      this._logMove(o, 'stage2', n.limit, r.ok ? 'ok' : 'no change');
      if (n.atMax) this._holdAtMax(o);
      return;
    }
    if (r.code === 'ALREADY_FILLED') { await this._refresh(o); return; }
    if (r.code === 'FROZEN') { o.phase = 'frozen'; return this._alert('FROZEN', o, 'Order frozen at Fyers mid-chase. Call the Fyers desk. No second order sent.'); }
    if (r.unclear) { o.phase = 'uncertain'; await this._refresh(o); if (!FINAL.has(o.status)) o.phase = 'stage2'; return; }   // C19
    return this._fallback(o, r);                                        // R4.9, C43
  }

  _holdAtMax(o) {
    if (o.phase === 'held') return;
    o.phase = 'held';
    this._logMove(o, 'max', o.limit, 'held at max_chase');
    this._alert('MAX_CHASE', o, `Chase reached its limit (${o.rs.max_chase_pct}%) — limit held there`);   // C57
  }

  /** Fyers refused the price change: cancel, wait for the confirmation, one new order for the unfilled lots. */
  async _fallback(o, r) {
    this._logMove(o, 'fallback', o.limit, `price change refused: ${r.message}`);
    o.phase = 'fallback';
    await this.pacer.acquire(o.account, false);
    const c = await this._call(() => this.broker.cancel(o.account, o.brokerId));
    if (c.code === 'ALREADY_FILLED') { await this._refresh(o); return; }
    if (!(c.ok || c.code === 'ALREADY_CANCELLED')) { o.phase = 'frozen'; return this._alert('FROZEN', o, 'Fallback cancel refused — no second order sent'); }
    for (let i = 0; i < 100; i++) {                                    // wait for the confirmed cancel
      await this._refresh(o);
      if (FINAL.has(o.status)) break;
      await this.clock.sleep(100);
    }
    if (o.status === 'FILLED') return;
    if (o.status !== 'CANCELLED') return this._alert('FALLBACK_STUCK', o, 'Cancel not confirmed — no second order sent');
    const left = o.lots - o.filled;
    if (left <= 0) return;
    const newRow = await this.reporter.replace(o.row, left);            // a linked place row, same root
    const p = { ...newRow.payload, lots: left };
    const n = this._newOrder({ ...newRow, payload: p, rule_set: o.rs, contract: o.row.contract }, o.side, left);
    n.start = o.start; n.limit = o.limit; n.moves = o.moves; n.triggered = true; n.alertSent = o.alertSent;
    this._watch(n);
    n.phase = 'stage2'; n.nextMoveAt = this.clock.now() + o.rs.chase_every_s * 1000;
    await this._send(n, { limit: n.limit, trigger: null });
  }

  async _refresh(o) {
    const book = await this._call(() => this.broker.orderBook(o.account));
    if (!book.ok) return;
    const x = (book.orders || []).find((y) => y.id === o.brokerId || y.tag === o.row.broker_tag);
    if (x) this._apply(o, { ...x, source: 'rest' });
  }

  _applyPending(o) {
    // a fill that arrived before our own report (C10) was parked under the broker id
    const x = this.unknown.get(o.brokerId);
    if (x) { this.unknown.delete(o.brokerId); this._apply(o, x.u); }
  }

  _endChase(o, why) {
    if (o.ended) return;
    if (!FINAL.has(o.status) && why !== 'other leg filled' && why !== 'cancelled by caller') return;
    o.ended = true;
    this._unwatch(o);
    if (o.kind === 'MARKET' && o.log.length) {
      this.reporter.result(o.row, { chase_log: o.log.slice(), final: true, why });   // R7.12.3: one report at the end
    }
  }

  _logMove(o, stage, limit, ans, extra) {
    o.log.push({ t: new Date(this.clock.now()).toISOString(), stage, limit, ans, ...(extra || {}) });
  }

  // ───────────────────────────── restart, stop ─────────────────────────────

  /** Rebuild working orders from the database rows + the broker's book (R9.3, C27, C51). */
  async recover(rows, account) {
    const book = await this._call(() => this.broker.orderBook(account));
    const orders = book.ok ? book.orders : [];
    for (const row of rows) {
      // R7.17.5: an order whose unfilled lots were handed to a linked order is managed through that order
      if (row.validity === 'CARRY' && rows.some((c) => c.parent_command_id === row.id && c.action === 'place' && c.id !== row.id)) continue;
      const p = row.payload || {};
      const o = this._newOrder(row, T.sideOf(p), Number(p.lots ?? p.qty));
      if (row.validity === 'CARRY' && row.parent_command_id && row.parent_command_id !== row.id) {
        o.echoIds = [row.parent_command_id, row.root_command_id].filter((v, i, a) => v && a.indexOf(v) === i);
        const root = rows.find((r) => r.id === row.root_command_id);
        o.echoBase = root ? Number(root.filled_qty || 0) : null;
      }
      const fid = row.broker_response && row.broker_response.id_fyers;   // a fired GTT's order has no tag, same Fyers ID
      const mine = (y) => y.tag === row.broker_tag || (fid && y.fyersId === fid && y.id !== row.broker_order_id);
      const x = orders.find((y) => mine(y) && ![1, 5, 7].includes(Number(y.status)))
            || orders.find(mine);
      const br = row.broker_response || {};
      if (!x && row.validity === 'CARRY' && br.fired_id && !(Number(row.filled_qty) > 0)) {
        // R7.17: its GTT fired on an earlier day and that order is not in today's book (Fyers dropped it at the
        // close; the service learns it only now, e.g. after the morning restart) → dropped by the close: re-armed
        o.phase = 'sent'; o.status = 'OPEN'; o.gttId = br.gtt_id || row.broker_order_id; o.gttFyersId = fid || null;
        o.trigger = o.trigger ?? Number(p.trigger ?? p.price ?? p.limitPrice);
        if (o.kind === 'MARKET') { o.start = o.trigger; o.limit = this._stage1(o).price; } else o.limit = Number(p.price ?? p.limitPrice);
        o.gttLimits = [o.limit]; o.brokerId = String(br.fired_id); this.byBrokerId.set(o.brokerId, o); o.firedAt = 0;
        try { const res = await this.reporter.fired(row, br.fired_id); o.firedRowId = (res && res.id) || null; } catch (e) { o.firedRowId = null; }
        if (this._carryDrop(o)) { o.rearming = true; await this._carryDropped(o, 'CANCELLED', { status: o.status, filled: 0 }); }
        continue;
      }
      if (!x) { o.phase = 'gtt'; o.gttId = br.gtt_id || row.broker_order_id; o.gttFyersId = fid || null; o.status = 'OPEN'; continue; }
      o.brokerId = x.id; this.byBrokerId.set(x.id, o);
      o.limit = Number(x.limitPrice); o.status = 'OPEN';
      o.ftype = Number(x.type) || (Number(x.stopPrice || 0) ? T.TYPE.STOP_LIMIT : T.TYPE.LIMIT);
      if (row.validity === 'CARRY' && row.broker_order_id && x.id !== row.broker_order_id) {
        // the GTT fired while the service was down: record its `fired` row now (idempotent at the gate)
        o.gttId = (row.broker_response && row.broker_response.gtt_id) || row.broker_order_id;
        o.firedAt = this.clock.now();                        // in today's book → it fired today (R7.17)
        try { const res = await this.reporter.fired(row, x.id); o.firedRowId = (res && res.id) || null; } catch (e) { this.log('fired_record_failed', { row: row.id, err: String(e && e.message) }); }
        if (!br.fired_id || String(br.fired_id) !== String(x.id)) {   // keep which order the GTT created (R7.17 restart path)
          this._report(row, { status: 'OPEN', broker_order_id: x.id, broker_response: { ...br, id_fyers: fid || null, gtt_id: o.gttId, fired_id: String(x.id) } });
        }
      }
      this._apply(o, { ...x, source: 'rest' });
      if (o.kind === 'MARKET' && !FINAL.has(o.status)) {
        const first = (row.chase_log || []).find((m) => m && m.start != null);
        o.start = o.trigger != null ? o.trigger : (first && first.start) || o.limit;
        o.moves = (row.chase_log || []).filter((m) => m.stage === 'stage2').length;
        this._watch(o);
        // already past stage 1 if: part filled, no stop left, no trigger, a logged stage-2 move,
        // or the broker's limit is no longer the stage-1 limit (we had moved it)
        const s1 = this._stage1(o).price;
        const touched = o.filled > 0 || Number(x.stopPrice || 0) === 0 || o.trigger == null || o.moves > 0
          || Math.abs(Number(x.limitPrice) - s1) > 1e-9;
        if (touched) { o.triggered = true; o.phase = 'stage2'; o.nextMoveAt = this.clock.now(); }
        else o.phase = 'resting';
      }
    }
  }

  /** Graceful stop: let running chases finish (≤ 20 s), then write their logs (R9.4, C83). */
  async drain(maxMs = 20000) {
    this.stopping = true;
    const until = this.clock.now() + maxMs;
    const busy = () => [...this.orders.values()].some((o) => o.kind === 'MARKET' && ['stage1', 'stage2', 'gap'].includes(o.phase) && !FINAL.has(o.status));
    while (busy() && this.clock.now() < until) await this.clock.sleep(200);
    for (const o of this.orders.values()) {
      if (o.kind === 'MARKET' && o.log.length && !o.ended) this.reporter.snapshot(o.row, o.log.slice());
    }
  }

  // ───────────────────────────── reporting, alerts, calls ─────────────────────────────

  async _call(fn) {
    try { return await fn(); }
    catch (e) { return { ok: false, unclear: true, message: String(e && e.message), raw: null }; }
  }

  /** Report through the gate; a server error is re-sent after 2, 5, 10, 20 s (R7.10, C28). */
  async _report(row, fields) {
    for (let i = 0; ; i++) {
      try { await this.reporter.result(row, fields); return; }
      catch (e) {
        if (!(e && e.serverError) || i >= BACKOFF.length) { this.log('report_failed', { row: row.id, err: String(e && e.message) }); return; }
        await this.clock.sleep(BACKOFF[i]);
      }
    }
  }

  _alert(code, o, text, key) {
    return this._alertKey(key || `${code}:${o.id}`, { code, row_id: o.row.id, account: o.account, symbol: o.symbol, text });
  }

  async _alertKey(key, evt) {
    if (this.alerted.has(key)) return;                    // once per event (R9.8.4, C56, C84)
    this.alerted.add(key);
    try { await this.reporter.alert(evt); } catch (e) { this.log('alert_failed', { key }); }
  }

  /** Counters for the heartbeat / health page (R9.1, R7.2). */
  health() {
    const working = [...this.orders.values()].filter((o) => !FINAL.has(o.status));
    return {
      working: working.length,
      chasing: working.filter((o) => o.phase === 'stage2').length,
      feed_events: Object.fromEntries(this.feedCount),
      watched_symbols: [...this.watchers].filter(([, n]) => n > 0).map(([s]) => s),
      pacer_peak: { per_sec: this.pacer.maxSecSeen, per_min: this.pacer.maxMinSeen },
      foreign_orders_ignored: this.foreignSeen || 0,
    };
  }
}

module.exports = { Engine, FINAL };
