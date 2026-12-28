// wms-mosl/lib/engine.js — the order engine of wms-mosl (Order Service Rulebook v4).
//
// Its own copy of wms-fyers' engine (10-Dec-2026; MOSL Plan D3: each service keeps its own code and is held
// to the Rulebook by the same scenarios). Differences from wms-fyers, all from the MOSL register (§7.2):
//   • no GTT: MOSL has no carry-over on MCX (M3). A CARRY order is held by the service and sent as a day order
//     at each session (B4, 17-Dec — MOSL Plan §5.2, Rulebook R3.6.3–3.6.5, R7.17.6, M22): see "CARRY" below.
//   • no broker-created orders (M21), so no fired rows and no R7.16 hold; two-leg CARRY likewise refused.
//   • a passed stop is accepted by MOSL and becomes a plain limit (M5) — no "trigger passed" refusal path.
//   • quantity: F&O and MCX in lots, equity in shares (M16) — translate-mosl.js.
// Everything it touches is injected (clock, broker, reporter, prices, sessions, pacer), as in wms-fyers.

'use strict';

const C = require('./chase');
const T = require('./translate-mosl');

/** Placement rule 1.7 for a held order's change (the database checks the row; this keeps the held copy valid). */
function limitCheck(side, limit, trigger) {
  if (limit == null || trigger == null) return;
  T.limitBeyondTrigger(side, Number(limit), Number(trigger));
}

const RANK = { PENDING: 0, OPEN: 1, PARTIAL: 2, FILLED: 9, CANCELLED: 9, REJECTED: 9, EXPIRED: 9 };
const FINAL = new Set(['FILLED', 'CANCELLED', 'REJECTED', 'EXPIRED']);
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
    T.brokerQty(lots, row.contract);            // refuses non-whole lots before anything else (C14)
    if (row.validity === 'CARRY') return this._placeCarry(row, side, lots);   // B4 (R3.6.3)
    const o = this._newOrder(row, side, lots);
    if (p.second_leg) return this._placeTwoLeg(o);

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
      this._logMove(o, 'stage1', o.limit, 'rests as a stop-limit', { start: o.start, from: 'trigger' });   // R7.12.2 (as wms-fyers fe3ac97)
      return this._send(o, { limit: o.limit, trigger: o.trigger });   // a passed stop: MOSL accepts it as a plain limit (M5)
    }
    const q = await this._quoteFor(o);
    o.start = C.startPrice(o, q);
    o.limit = this._stage1(o).price;
    {                                                         // R7.12.2: the start of every managed order is on its row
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
      arrivedAt: this.clock.now(),                          // R4.3.1 / R8.5: only a price received after this counts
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
    if (o.kind === 'MARKET') this._logMove(o, 'sent', exec.limit, 'to MOSL', { since_pickup_ms: sentAt - o.arrivedAt });   // R7.12.2 step times
    const r = await this._call(() => this.broker.place(o.account, body));
    o.lastReply = r;
    if (o.kind === 'MARKET') this._logMove(o, r.ok ? 'accepted' : 'reply', exec.limit, r.ok ? 'accepted by MOSL' : (r.message || r.code || 'no clear reply'),
      { broker_ms: this.clock.now() - sentAt });
    if (r.ok) {
      o.brokerId = r.id; this.byBrokerId.set(r.id, o);
      o.ftype = body.type;                                   // the type is repeated on every modify (M6)
      this._advance(o, 'OPEN');
      const extra = {};
      if (o.row.timing && !o.timed) {                        // timing (Rulebook R7.12.2, C108 — level with wms-fyers 0.1.2)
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
    return this._rejected(o, r);
  }

  async _rejected(o, r) {
    o.status = 'REJECTED'; o.phase = 'done';
    this._unwatch(o);
    await this._report(o.row, { status: 'REJECTED', broker_response: r.raw, error: r.message });
    await this._alert('REJECTED', o, `Order refused by MOSL: ${r.message}`);   // R3.9, C12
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
      await this._alert('UNCLEAR_PLACE', o, 'Unclear reply from MOSL and no order with our tag in the book — not re-sent');
    }
    return r;                                                  // never re-sent (C9, C48)
  }

  async _findByTag(o) {
    const book = await this._call(() => this.broker.orderBook(o.account));
    if (!book.ok) return null;
    return (book.orders || []).find((x) => x.tag === o.row.broker_tag) || null;
  }

  _past(o, price) {
    if (price == null || o.trigger == null) return false;
    return o.side === 'BUY' ? price >= o.trigger : price <= o.trigger;
  }

  // ───────────────────────────── two-leg (R4.7) ─────────────────────────────

  async _placeTwoLeg(o) {
    const p = o.row.payload;
    const leg2 = p.second_leg;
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


  // ───────────────────────────── CARRY — held by the service (B4) ─────────────────────────────
  // MOSL keeps nothing overnight on MCX (M3). Rulebook R3.6.3–3.6.5, R7.17.3/17.6, M22; MOSL Plan §5.2, D12.
  //   • written while the market is open → sent at once as a day order; while closed → held (row stays claimed,
  //     no MOSL order number) and sent when the contract's session opens (calendar from the gate).
  //   • MOSL ends it unfilled: while the market is closed or on a later day → dropped at the close → the unfilled
  //     lots are held again as a new linked row (gate `replace`), the order's own row stays working; the same day
  //     with the market open → cancelled by you in the app → the order ends; state unknown → treated as yours + 🔴.
  //   • the order's own row (the root) takes the end of the last linked row; changes from WMS follow the chain.

  async _placeCarry(row, side, lots) {
    const p = row.payload || {};
    if (p.second_leg) throw new T.RefuseBeforeSend('CARRY_TWO_LEG', 'a two-leg CARRY order is not offered on MOSL (R4.7, M14)');
    if (row.order_kind === 'MARKET' && p.trigger == null && !p.stopPrice) {
      throw new T.RefuseBeforeSend('CARRY_MARKET_NO_TRIGGER', 'a CARRY MARKET order needs a trigger (Placement rule 3.2)');
    }
    const o = this._newOrder(row, side, lots);
    o.carry = true; o.root = o; o.rootLots = lots; o.chainFilled = 0; o.chainCost = 0;
    return this._carryStart(o);
  }

  /** Send now if the contract's market is open; otherwise hold until it opens (D12). */
  async _carryStart(o) {
    const open = this._marketOpen(o);
    if (open === true) return this._carrySend(o);
    o.phase = 'held';
    this._logMove(o, 'held', null, open === false ? 'market closed — held for the next session' : 'market state unknown — held until it opens');
    this.log('carry_held', { row: o.row.id, lots: o.lots });
    return null;
  }

  async _carrySend(o) {
    if (o.sending) return null;
    o.sending = true;
    try {
      if (typeof this.ensureSession === 'function') await this.ensureSession(o.account);   // the day's MOSL login (R10.4)
      o.sentDay = this._istDay(this.clock.now());
      o.phase = 'sent'; o.arrivedAt = this.clock.now();
      this._logMove(o, 'session', null, 'sent for this session');
      return await this._placeSimple(o);
    } catch (e) {
      if (e instanceof T.RefuseBeforeSend) {
        o.status = 'REJECTED'; o.phase = 'done';
        await this._report(o.row, { status: 'REJECTED', error: `${e.code}: ${e.message}`, refused_before_send: true });
        return this._carryEnd(o);
      }
      o.phase = 'held';                                    // could not send (no session yet …): try again next tick
      this.log('carry_send_failed', { row: o.row.id, err: String(e && e.message) });
      return null;
    } finally { o.sending = false; }
  }

  _istDay(ms) { return new Date(ms + 5.5 * 3600e3).toISOString().slice(0, 10); }

  /** true / false / null (not known) for the order's contract, from the market calendar (sessions.isOpen). */
  _marketOpen(o) {
    const c = o.row.contract || {};
    if (typeof this.sessions.isOpen !== 'function') return true;
    const v = this.sessions.isOpen(c.exchange, c.segment, this.clock.now());
    return v === true ? true : v === false ? false : null;
  }

  /** The broker order of a CARRY order ended unfilled (or part filled): dropped at the close, or cancelled by you? */
  _carryEnded(o, status) {
    if (o.cancelRequested) return false;                   // our own cancel: the normal path
    const now = this.clock.now();
    const later = o.sentDay && this._istDay(now) > o.sentDay;
    const open = this._marketOpen(o);
    if (later || open === false) { this._carryDropped(o, status); return true; }   // R7.17.3: dropped at the close
    if (open === null) this._alert('CARRY_DROP_UNSURE', o, 'A held CARRY order ended and the market state is not known — treated as cancelled by you; not placed again (R7.17.3)');
    return false;                                          // same day, market open → cancelled by you (R7.17.2)
  }

  async _carryDropped(o, status) {
    if (o.dropped) return;
    o.dropped = true; o.phase = 'carried'; o.managed = false;
    this._unwatch(o);
    const root = o.root;
    root.chainFilled += o.filled; root.chainCost += (o.avg || 0) * o.filled;
    const left = root.rootLots - root.chainFilled;
    this._logMove(o, 'dropped', o.limit, `dropped by MOSL at the close (${status}) — ${left} lot(s) held for the next session`);
    if (o !== root) {                                      // a linked row ends with what it filled (as Fyers R7.17.5)
      await this._report(o.row, { status: 'EXPIRED', filled_lots: o.filled, avg_price: o.avg, note: 'dropped at the close — carried to the next session' });
    }
    if (o.kind === 'MARKET' && o.log.length) this.reporter.result(o.row, { chase_log: o.log.slice() });
    if (left <= 0) return this._carryEnd(o);
    let nrow;
    try { nrow = await this.reporter.replace(root.row, left); }
    catch (e) { nrow = null; this.log('carry_replace_failed', { row: root.row.id, err: String(e && e.message) }); }
    if (!nrow) return this._alert('CARRY_REARM_REFUSED', o, 'A held CARRY order was dropped at the close and could not be recorded for the next session — not placed again');
    const n = this._newOrder({ ...nrow, contract: root.row.contract, rule_set: root.row.rule_set, account_id: root.account,
      payload: { ...root.row.payload, ...this._heldChanges(root), lots: left } }, root.side, left);
    n.carry = true; n.root = root; root.current = n;
    return this._carryStart(n);
  }

  /** Values changed by WMS while the order was carried (modify on the chain) — applied to the next session's copy. */
  _heldChanges(root) {
    const c = {};
    if (root.carryLimit != null) c.price = root.carryLimit;
    if (root.carryTrigger != null) c.trigger = root.carryTrigger;
    return c;
  }

  /** The chain has ended (filled, cancelled by you or by WMS, refused): the order's own row takes that end. */
  async _carryEnd(o) {
    const root = o.root || o;
    if (root.carryEnded) return;
    root.carryEnded = true;
    if (o === root) return;                                // the root's own report already says it
    const filled = root.chainFilled + (o.dropped ? 0 : o.filled);
    const cost = root.chainCost + (o.dropped ? 0 : (o.avg || 0) * o.filled);
    const status = filled >= root.rootLots ? 'FILLED' : o.status;
    root.status = status;
    await this._report(root.row, { status, filled_lots: filled, avg_price: filled ? cost / filled : null,
      note: `ended with linked order ${o.row.id}` });
  }

  /** Every tick: send held orders whose market has opened; catch a resting order left from an earlier day. */
  async _carryTick(now) {
    const today = this._istDay(now);
    for (const o of [...this.orders.values()]) {
      if (!o.carry || o.dropped || FINAL.has(o.status)) continue;
      if (o.phase === 'held' && !o.sending && this._marketOpen(o) === true) await this._carrySend(o);
      else if (o.brokerId && o.sentDay && o.sentDay < today && !o.dayDone && now >= (o.dayCheckAt || 0)) {
        // R7.17.4 (owner's rule, 18-Dec): MOSL keeps an unfilled order listed overnight and clears it early next
        // morning without a message (T-B4). So the next-day look is made 30 min before the open, again every
        // 5 min until the open, and a last time at the open — never through the night.
        const open = this.sessions.openAt(o.row.contract.exchange, now);
        const firstLook = open - 30 * 60000;
        if (now < firstLook) { o.dayCheckAt = firstLook; continue; }
        o.dayCheckAt = now + 5 * 60000;
        await this._refresh(o);
        if (FINAL.has(o.status) || o.dropped) continue;
        const book = await this._call(() => this.broker.orderBook(o.account));
        if (!book.ok) { this.log('carry_book_unread', { row: o.row.id, err: book.message }); continue; }   // not "gone": no duplicate
        const there = (book.orders || []).some((y) => y.id === o.brokerId && !FINAL.has(T.statusOf(y.status, y.filledQty, y.qty)));
        if (!there) { o.dayDone = true; await this._carryDropped(o, 'cleared by MOSL overnight'); continue; }
        if (this._marketOpen(o) === true) {               // still working at MOSL after the open: MOSL carried it
          o.dayDone = true; this.log('carry_kept_by_mosl', { row: o.row.id, broker_order_id: o.brokerId });
        } else this.log('carry_still_listed', { row: o.row.id, broker_order_id: o.brokerId });
      }
    }
  }

  // ───────────────────────────── modify / cancel ─────────────────────────────

  _target(row) {
    let o = this.orders.get(row.parent_command_id) || this.orders.get(row.root_command_id);
    while (o && o.carry && o.root && o.root.current && o !== o.root.current && o.dropped) o = o.root.current;   // B4: the live copy
    if (o && o.carry && o === o.root && o.current) o = o.current;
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
    if (o.carry && o.phase === 'held') return this._modifyHeld(o, row, p);   // B4: nothing at MOSL yet
    const ch = {};
    if (p.trigger != null) ch.trigger = Number(p.trigger);
    if (p.price != null) ch.limit = Number(p.price);
    if (p.lots != null) ch.qty = T.brokerQty(Number(p.lots), o.row.contract);
    if (o.kind === 'MARKET' && ch.trigger != null && ch.limit == null) {
      o.start = ch.trigger;                                   // the stage-1 limit follows the new trigger (C34)
      ch.limit = C.stage1Limit({ side: o.side }, o.rs, ch.trigger, o.tick, o.band).price;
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
    o.inFlight = false; o.lastChangeAt = this.clock.now();   // R6.3 (MOSL T5, 17-Dec): the next change waits 1 s from MOSL's answer, not from this send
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
      if (o.carry) this._carryRemember(o, ch);                // B4: the next session's copy uses the new values
      return this._report(row, { status: 'DONE', broker_order_id: o.brokerId, note: r.ok ? 'modified' : 'no fields changed', broker_response: r.raw });
    }
    if (r.code === 'ALREADY_FILLED') { await this._refresh(o); return this._report(row, { status: 'FILLED', note: 'already filled', filled_lots: o.filled, avg_price: o.avg }); }
    if (r.unclear) { o.phase = 'uncertain'; await this._refresh(o); return this._report(row, { status: 'error', error: 'modify unclear — order read from broker', broker_response: r.raw }); }
    if (r.code === 'FROZEN') return this._frozen(o, row, r);
    await this._report(row, { status: 'REJECTED', error: r.message, broker_response: r.raw });
    return this._alert('MODIFY_REFUSED', o, `Modify refused: ${r.message}`);
  }

  /** B4: a change for a held order (nothing at MOSL) is applied to the held copy (§5.2 point 5). */
  async _modifyHeld(o, row, p) {
    const pay = { ...o.row.payload };
    if (p.price != null && o.kind === 'LIMIT') pay.price = Number(p.price);
    if (p.trigger != null) { pay.trigger = Number(p.trigger); o.trigger = Number(p.trigger); }
    if (p.lots != null) { T.brokerQty(Number(p.lots), o.row.contract); pay.lots = Number(p.lots); o.lots = Number(p.lots); }
    limitCheck(o.side, o.kind === 'LIMIT' ? pay.price : null, pay.trigger);
    o.row = { ...o.row, payload: pay };
    this._carryRemember(o, { limit: o.kind === 'LIMIT' ? pay.price : null, trigger: p.trigger != null ? Number(p.trigger) : null });
    this._logMove(o, 'modify', null, 'applied to the held order');
    return this._report(row, { status: 'DONE', note: 'applied to the held order — sent with these values at the next open' });
  }

  _carryRemember(o, ch) {
    const root = o.root || o;
    if (o.kind === 'LIMIT' && ch.limit != null) root.carryLimit = Number(ch.limit);
    if (ch.trigger != null) root.carryTrigger = Number(ch.trigger);
  }

  async _cancel(row) {
    const o = this._target(row);
    if (!o) throw new T.RefuseBeforeSend('NO_ORDER', 'order to cancel is not managed by this service');
    if (o.status === 'CANCELLED' || o.status === 'EXPIRED') {          // C76
      return this._report(row, { status: o.status, note: `already ${o.status.toLowerCase()}` });   // a cancel row carries its order's end (18-Dec, as wms-fyers)
    }
    if (o.status === 'FILLED') return this._report(row, { status: 'FILLED', note: 'already filled', filled_lots: o.filled, avg_price: o.avg });
    if (o.carry && o.phase === 'held') {                     // B4: nothing at MOSL — the held copy ends
      o.status = 'CANCELLED'; o.phase = 'done';
      await this._report(row, { status: 'CANCELLED', note: 'held order cancelled — nothing was at MOSL' });
      await this._report(o.row, { status: 'CANCELLED', note: 'cancelled while held' });
      return this._carryEnd(o);
    }
    await this._waitChangeGap(o);
    await this.pacer.acquire(o.account, false);
    o.lastChangeAt = this.clock.now();
    o.cancelRequested = true;
    const r = await this._call(() => this.broker.cancel(o.account, o.brokerId));
    o.lastChangeAt = this.clock.now();                       // R6.3: counted from MOSL's answer
    if (r.ok || r.code === 'ALREADY_CANCELLED') {
      this._endChase(o, 'cancelled by caller');
      return this._report(row, { status: 'CANCELLED', broker_order_id: o.brokerId, note: 'cancel accepted', broker_response: r.raw });   // 18-Dec: never blank
    }
    if (r.code === 'ALREADY_FILLED') { await this._refresh(o); return this._report(row, { status: 'FILLED', note: 'already filled', filled_lots: o.filled, avg_price: o.avg }); }  // C22
    if (r.code === 'FROZEN') return this._frozen(o, row, r);
    if (r.unclear) { await this._refresh(o); return this._report(row, { status: 'error', error: 'cancel unclear — order read from broker' }); }
    return this._report(row, { status: 'REJECTED', error: r.message, broker_response: r.raw });
  }

  async _frozen(o, row, r) {
    o.phase = 'frozen';
    await this._report(row, { status: 'REJECTED', error: 'order frozen at MOSL', broker_response: r.raw });
    return this._alert('FROZEN', o, 'Order frozen at MOSL — no change or cancel accepted. Call the MOSL desk. No second order sent.');   // C20
  }

  async _waitChangeGap(o) {
    while (this.clock.now() - o.lastChangeAt < 1000) await this.clock.sleep(1000 - (this.clock.now() - o.lastChangeAt));
  }

  // ───────────────────────────── following the order ─────────────────────────────

  /** One order message from the feed or the REST check (MOSL fields already mapped by broker/mosl.js). */
  onOrderUpdate(account, u) {
    if (u.source === 'feed') this.feedCount.set(account, (this.feedCount.get(account) || 0) + 1);
    let o = (u.tag && this.byTag.get(u.tag)) || this.byBrokerId.get(u.id);
    if (o && o.leg === 1 && u.id && o.brokerId && u.id !== o.brokerId && o.other && o.other.brokerId === u.id) o = o.other;
    if (!o) return this._unknownOrder(account, u);
    this._apply(o, u);
  }

  _apply(o, u) {
    if (u.id && o.brokerId && u.id !== o.brokerId) return;     // a message for an older order of this row
    const status = T.statusOf(u.status, u.filledQty, u.qty);
    if (!status) return;
    // MOSL T8 (17-Dec, your rule — check the order is still live before assuming): MOSL's feed reports a refused CHANGE
    // (e.g. a price change in the MOSL app, "Exchange connectivity failed") as "Rejected" on the order itself. An order
    // the exchange has accepted cannot become rejected, so the message is not taken: the order is read back from MOSL
    // and its real state is used (one read per message; a REST row saying Rejected again is ignored the same way).
    if (status === 'REJECTED' && ['OPEN', 'PARTIAL'].includes(o.status)) {
      this.log('rejected_after_accept', { row: o.row.id, broker_order_id: o.brokerId, source: u.source || null });
      if (u.source !== 'rest') this._refresh(o).catch(() => {});
      return;
    }
    const lotsFilled = this._toLots(o, u.filledQty || 0);
    // changed outside WMS? (C26) — a working order whose price, trigger or quantity is not what we last set
    if (!FINAL.has(status) && !o.inFlight) this._outsideDay(o, u);
    const before = { status: o.status, filled: o.filled };
    if (lotsFilled > o.filled) {
      o.filled = lotsFilled; o.avg = u.avgPrice ?? o.avg;
      if (u.source === 'rest') this.restFillCount.set(o.account, (this.restFillCount.get(o.account) || 0) + 1);
      if (o.trigger != null && !o.triggered) this._triggered(o, 'first fill');   // R4.5
    } else if (lotsFilled > 0 && lotsFilled === o.filled && u.avgPrice != null) {
      o.avg = u.avgPrice;                                       // R7.18 (28-Dec): a price-only correction is kept
    }
    if (o.carry && (status === 'CANCELLED' || status === 'EXPIRED') && o.filled < o.lots && this._carryEnded(o, status)) return;   // B4
    this._advance(o, status);
    if (o.status !== before.status || o.filled !== before.filled) {   // only real changes (R7.9, C80)
      // R7.18: an order ending with fills reports MOSL's final average from the book (a held CARRY order's own end
      // is worked out from its legs by _carryEnd, so it is not re-read here)
      if (FINAL.has(o.status) && o.filled > 0 && !o.carry && !o.priceChecked) this._finalPrice(o);
      else this._report(o.row, { status: o.status, filled_lots: o.filled, avg_price: o.avg, broker_order_id: o.brokerId });
      this._checkFeed(o);
    }
    if (o.status === 'FILLED' && o.other && !FINAL.has(o.other.status)) this._cancelOther(o);
    if (o.status === 'FILLED' && o.other && o.other.status === 'FILLED') this._alert('BOTH_LEGS', o, 'Both legs of a two-leg order filled — no corrective order sent');  // C37
    if (FINAL.has(o.status)) this._endChase(o, o.status.toLowerCase());
    if (o.carry && FINAL.has(o.status)) this._carryEnd(o);
  }

  /** R7.18 (28-Dec-2026): an order that ends with fills is reported with the broker's FINAL average, read once from
   *  the order book — a fill report can land late and the feed can miss a trade (28-Dec PNBHOUSING roll on Fyers).
   *  Book not readable, or its lots differ → the feed's average is kept. Its lots never change here; only the price. */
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

  /** A day order edited in the MOSL app (C26, extended 07-Dec): price, trigger or quantity. Management
   *  stops (watched only), the row records what is really resting, one 🔴 per change. */
  _outsideDay(o, u) {
    const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-9;
    const diff = {};
    if (u.limitPrice != null && o.limit != null && !near(u.limitPrice, o.limit) && !this._recentChange(o, u.limitPrice)) diff.limit = Number(u.limitPrice);
    if (o.ftype === T.TYPE.STOP_LIMIT && o.trigger != null && Number(o.trigger) > 0 && Number(u.stopPrice || 0) > 0
        && !near(u.stopPrice, o.trigger) && !o.trigChanges.some((c) => near(c, u.stopPrice))) diff.trigger = Number(u.stopPrice);
    // 0.9.2: compared in lots — MOSL reports NSE / BSE F&O in units, we send lots (translate-mosl lotsFromBroker)
    const uLots = this._toLots(o, Number(u.qty));
    if (Number(u.qty) > 0 && !near(uLots, Number(o.lots)) && !o.qtyChanges.some((c) => near(T.lotsFromWire(c, o.row.contract), uLots))) diff.lots = uLots;
    if (!Object.keys(diff).length) return;
    if (diff.limit != null) o.limit = diff.limit;
    if (diff.trigger != null) o.trigger = diff.trigger;
    if (diff.lots != null) o.lots = diff.lots;
    if (o.managed !== false) { o.managed = false; o.phase = 'outside'; this._unwatch(o); }
    this._outsideRecord(o, diff);
  }

  /** Write what is really resting at MOSL onto the row and raise the 🔴 (once per distinct change). */
  _outsideRecord(o, diff) {
    const now = { limit: o.limit ?? null, trigger: o.trigger ?? null, lots: o.lots ?? null, at: new Date(this.clock.now()).toISOString() };
    this._report(o.row, { status: o.status, changed_outside: now, broker_order_id: o.brokerId });
    const what = Object.entries(diff).map(([k, v]) => `${k} ${v}`).join(', ');
    this._alert('CHANGED_OUTSIDE', o, `Order changed outside WMS (${what}) — no longer managed by the service; the row shows what is resting now`,
      `CHANGED_OUTSIDE:${o.id}:${JSON.stringify(diff)}`);
  }

  _recentChange(o, price) {
    return o.changes.some((c) => Math.abs(c - Number(price)) < 1e-9);
  }

  _advance(o, status) {
    if (RANK[status] >= RANK[o.status] && !(FINAL.has(o.status))) o.status = status;   // forward only (C78)
  }

  _toLots(o, brokerQty) {
    return T.lotsFromBroker(brokerQty, o.row.contract);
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

  _unknownOrder(account, u) {
    if (!u.id || this.unknown.has(u.id)) return;
    // Parallel run (as wms-fyers, Build Plan v2 §2.3.3): wms-live still places MS007 / order-window orders on the
    // same account and already nudges the trade import for them. Orders without a WMS tag of ours
    // are counted and left alone — no "outside WMS" alert, no nudge. After wms-live is retired the
    // service goes back to R7.13 (foreignOrders = 'nudge').
    if (this.foreignOrders === 'ignore' && !(u.tag && /^W[0-9A-Z]{9}$/i.test(u.tag))) {
      this.foreignSeen = (this.foreignSeen || 0) + 1;
      this.log('foreign_order', { id: u.id, tag: u.tag ?? null, symbol: u.symbol ?? null });   // shows which tag MOSL returned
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

  /** The day's band before the first send, so a price outside it is refused here, not by MOSL
   *  (as wms-fyers, Fyers live test T3; MOSL's feed sends the band — Test Results v3 §3).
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
    // up to ~5 s for a first tick; up to ~15 s while the price socket is reconnecting (R8.5)
    const feedUp = typeof this.priceFeedUp === 'function' ? this.priceFeedUp : () => true;
    for (let i = 0, upFor = 0; i < 150; i++) {                      // upFor: 100-ms steps with the socket connected
      const q = this.quotes.get(o.symbol);
      // R4.3.1 / R8.5 (wms-fyers G1, 12-Dec): a price counts only if it arrived after the order did — never one held from before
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
    await this._carryTick(now);                                       // B4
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
    o.inFlight = false; o.lastChangeAt = this.clock.now();            // R6.3 (T5, 17-Dec): 1 s counted from MOSL's answer
    if (r.ok || r.code === 'NO_CHANGE') {
      o.limit = n.limit; o.moves += 1;
      this._logMove(o, 'stage2', n.limit, r.ok ? 'ok' : 'no change');
      if (n.atMax) this._holdAtMax(o);
      return;
    }
    if (r.code === 'ALREADY_FILLED') { await this._refresh(o); return; }
    if (r.code === 'FROZEN') { o.phase = 'frozen'; return this._alert('FROZEN', o, 'Order frozen at MOSL mid-chase. Call the MOSL desk. No second order sent.'); }
    if (r.unclear) { o.phase = 'uncertain'; await this._refresh(o); if (!FINAL.has(o.status)) o.phase = 'stage2'; return; }   // C19
    return this._fallback(o, r);                                        // R4.9, C43
  }

  _holdAtMax(o) {
    if (o.phase === 'held') return;
    o.phase = 'held';
    this._logMove(o, 'max', o.limit, 'held at max_chase');
    this._alert('MAX_CHASE', o, `Chase reached its limit (${o.rs.max_chase_pct}%) — limit held there`);   // C57
  }

  /** MOSL refused the price change: cancel, wait for the confirmation, one new order for the unfilled lots. */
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
    const carryRows = rows.filter((r) => r.validity === 'CARRY');
    if (carryRows.length) await this._recoverCarry(carryRows, orders);
    for (const row of rows.filter((r) => r.validity !== 'CARRY')) {
      const p = row.payload || {};
      const o = this._newOrder(row, T.sideOf(p), Number(p.lots ?? p.qty));
      const mine = (y) => y.tag === row.broker_tag || (row.broker_order_id && y.id === row.broker_order_id);
      const x = orders.find((y) => mine(y) && !FINAL.has(T.statusOf(y.status, y.filledQty, y.qty))) || orders.find(mine);
      if (!x) {                                              // not in MOSL's book today: nothing to rebuild — say so
        this.orders.delete(o.id); this.byTag.delete(row.broker_tag);
        this._alert('RECOVER_NOT_FOUND', o, 'Restart: a working WMS order is not in MOSL\'s order book — check it in the MOSL app');
        continue;
      }
      o.brokerId = x.id; this.byBrokerId.set(x.id, o);
      o.limit = Number(x.limitPrice); o.status = 'OPEN';
      o.ftype = Number(x.type) || (Number(x.stopPrice || 0) ? T.TYPE.STOP_LIMIT : T.TYPE.LIMIT);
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

  /** B4 restart (R9.3): held orders rebuilt from the queue (no MOSL number yet); a resting one from MOSL's book;
   *  one sent on an earlier day and gone from the book → carried to this session (R7.17.4). One chain per root. */
  async _recoverCarry(rows, orders) {
    const chains = new Map();
    for (const r of rows) { const k = r.root_command_id || r.id; if (!chains.has(k)) chains.set(k, []); chains.get(k).push(r); }
    for (const [rootId, list] of chains) {
      list.sort((x, y) => String(x.created_at || '').localeCompare(String(y.created_at || '')));
      const rootRow = list.find((r) => r.id === rootId) || list[0];
      const active = list[list.length - 1];
      const rp = rootRow.payload || {};
      const root = this._newOrder(rootRow, T.sideOf(rp), Number(rp.lots ?? rp.qty));
      root.carry = true; root.root = root; root.rootLots = root.lots;
      const ap = active.payload || {};
      const activeLots = Number(ap.lots ?? ap.qty);
      root.chainFilled = Math.max(0, root.rootLots - activeLots); root.chainCost = (Number(rootRow.avg_fill_price) || 0) * root.chainFilled;
      let o = root;
      if (active !== rootRow) {
        root.dropped = true; root.phase = 'carried'; root.managed = false;
        o = this._newOrder({ ...active, contract: active.contract || rootRow.contract, rule_set: active.rule_set || rootRow.rule_set }, root.side, activeLots);
        o.carry = true; o.root = root; root.current = o;
      }
      if (!active.broker_order_id) { await this._carryStart(o); this.log('recovered_held', { row: o.row.id }); continue; }
      o.sentDay = active.placed_at ? this._istDay(Date.parse(active.placed_at)) : null;
      const x = orders.find((y) => y.id === active.broker_order_id || y.tag === active.broker_tag);
      const live = x && !FINAL.has(T.statusOf(x.status, x.filledQty, x.qty));
      if (!live) {
        o.brokerId = active.broker_order_id; o.filled = Number(active.filled_qty) || 0; o.status = 'OPEN';
        if (x) { this.byBrokerId.set(x.id, o); this._apply(o, { ...x, source: 'rest' }); }   // ended: the time rule decides
        else await this._carryDropped(o, 'not in today\'s book');
        continue;
      }
      o.brokerId = x.id; this.byBrokerId.set(x.id, o);
      o.limit = Number(x.limitPrice); o.status = 'OPEN';
      o.ftype = Number(x.type) || (Number(x.stopPrice || 0) ? T.TYPE.STOP_LIMIT : T.TYPE.LIMIT);
      this._apply(o, { ...x, source: 'rest' });
      if (o.kind === 'MARKET' && !FINAL.has(o.status)) { o.start = o.trigger; this._watch(o); o.phase = 'resting'; }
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
