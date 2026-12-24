// wms-mosl/lib/translate-mosl.js — turns a queue row into what MOSL is sent, and MOSL's replies back into the
// one status language (Order Service Rulebook v4 R3.1–R3.5, register M1–M21). Pure functions; no I/O.
//
// Two layers, so the engine stays the same shape as wms-fyers' (held to the same scenarios C1–C95):
//   1. the ORDER the engine works with — { symbol, exchange, token, qty, side 1|-1, type 1|4, limitPrice,
//      stopPrice, orderTag } — built by placeBody / modifyBody here;
//   2. the MOSL WIRE body — built from (1) by placeWire / modifyWire / cancelWire, only inside the adapter
//      (broker/mosl.js) and the fake broker's checks. MARKET and SL-M can never be produced (M2).
//
// The row the service works with (handed over by the pre-send gate):
//   { id, action, validity, order_kind, broker_symbol, broker_tag, payload: { side, lots, price?, trigger?, ... },
//     contract: { exchange: 'MCX'|'NSE'|'BSE', segment: 'COMM'|'FNO'|'EQ', lot_size, tick, band?, token, wireExchange } }

'use strict';

const TYPE = { LIMIT: 1, STOP_LIMIT: 4 };          // the only two kinds ever sent (R4.2, R4.4; M2)

class RefuseBeforeSend extends Error {
  constructor(code, msg) { super(msg); this.code = code; }
}

function sideOf(p) {
  const s = p.side;
  if (s === 'BUY' || s === 1 || s === '1') return 'BUY';
  if (s === 'SELL' || s === -1 || s === '-1') return 'SELL';
  throw new RefuseBeforeSend('BAD_SIDE', `side must be BUY or SELL (got ${s})`);
}

/** Lots → MOSL's `quantityinlot` (M16): F&O and MCX in lots; equity in shares (lot 1 → shares, R3.3.5). */
function brokerQty(lots, contract) {
  if (!Number.isInteger(lots) || lots <= 0) {
    throw new RefuseBeforeSend('NOT_WHOLE_LOTS', `lots must be a whole number above 0 (got ${lots})`);
  }
  return contract.segment === 'EQ' ? lots * (contract.lot_size || 1) : lots;
}

/** What MOSL REPORTS (order book, order feed, trades: orderqty / qtytradedtoday / tradeqty) → lots.
 *  0.9.2 (24-Dec-2026, live RELIANCE Jan 2-lot order): MOSL takes `quantityinlot` in lots but reports NSE / BSE F&O
 *  quantities in UNITS (1000 = 2 × 500); MCX is reported in lots (GOLDM 1, GOLDPETAL 1); equity in shares. */
function reportedInUnits(contract) {
  return contract.segment === 'EQ' || ((contract.exchange === 'NSE' || contract.exchange === 'BSE') && contract.segment === 'FNO');
}
function lotsFromBroker(qty, contract) {
  return reportedInUnits(contract) ? Number(qty) / (contract.lot_size || 1) : Number(qty);
}

/** What WE SENT in `quantityinlot` (brokerQty) → lots: lots for F&O and MCX, shares for equity. */
function lotsFromWire(qty, contract) {
  return contract.segment === 'EQ' ? Number(qty) / (contract.lot_size || 1) : Number(qty);
}

function checkPrice(price, contract, what) {
  if (price == null) return;
  const t = contract.tick || 0;
  if (t > 0) {
    const n = price / t;
    if (Math.abs(n - Math.round(n)) > 1e-6) throw new RefuseBeforeSend('OFF_TICK', `${what} ${price} is not on the tick ${t}`);
  }
  const b = contract.band;
  if (b && ((b.low != null && price < b.low) || (b.high != null && price > b.high))) {
    throw new RefuseBeforeSend('OUTSIDE_BAND', `${what} ${price} is outside the day's band ${b.low}–${b.high}`);
  }
}

/** Placement rule 1.7: a stop's limit strictly beyond its trigger — SELL below, BUY above. MOSL itself allows
 *  equal (M4, MO1078 only when the wrong side); WMS requires strictly beyond on every broker. */
function limitBeyondTrigger(side, limit, trigger) {
  if (limit == null || trigger == null) return;
  const ok = side === 'SELL' ? Number(limit) < Number(trigger) : Number(limit) > Number(trigger);
  if (!ok) throw new RefuseBeforeSend('LIMIT_NOT_BEYOND_TRIGGER', `${side} limit ${limit} must be ${side === 'SELL' ? 'below' : 'above'} trigger ${trigger} (placement rule 1.7)`);
}

function clean(obj) {
  return Object.fromEntries(Object.entries(obj || {}).filter(([k]) => !k.startsWith('_')));
}

/** The order for one place. `exec` = what the service decided: { limit, trigger } (R3.1–R3.5). */
function placeBody(row, exec) {
  const p = row.payload || {};
  const side = sideOf(p);
  const c = row.contract || {};
  const qty = brokerQty(Number(p.lots ?? p.qty), c);
  const trigger = exec.trigger ?? null;
  checkPrice(exec.limit, c, 'limit');
  if (trigger != null) checkPrice(trigger, c, 'trigger');
  limitBeyondTrigger(side, exec.limit, trigger);
  if (!row.broker_symbol) throw new RefuseBeforeSend('NO_SYMBOL', 'row has no broker_symbol');
  if (c.token == null) throw new RefuseBeforeSend('NO_TOKEN', `no MOSL scrip code for ${row.broker_symbol}`);
  if (!row.broker_tag || String(row.broker_tag).length > 10) throw new RefuseBeforeSend('BAD_TAG', 'MOSL tags are at most 10 characters (M12)');
  return clean({
    symbol: row.broker_symbol, exchange: c.wireExchange || c.exchange, token: Number(c.token),
    qty, side: side === 'BUY' ? 1 : -1,
    type: trigger != null ? TYPE.STOP_LIMIT : TYPE.LIMIT,
    limitPrice: exec.limit, stopPrice: trigger != null ? trigger : 0,
    orderTag: row.broker_tag,
  });
}

/** A change: price, trigger or quantity — never the kind (R6.1). The adapter merges it with a fresh read of
 *  the order (MOSL needs every field repeated, plus lastmodifiedtime and traded quantity — M6). */
function modifyBody(brokerOrderId, change, contract, currentType) {
  if (change.limit != null) checkPrice(change.limit, contract, 'limit');
  if (change.trigger != null) checkPrice(change.trigger, contract, 'trigger');
  if (currentType == null) throw new RefuseBeforeSend('NO_TYPE', 'order type unknown — modify not sent');
  const b = { id: String(brokerOrderId), type: Number(currentType) };
  if (change.limit != null) b.limitPrice = change.limit;
  if (change.trigger != null) b.stopPrice = change.trigger;
  if (change.trigger === 0) { b.stopPrice = 0; b.type = TYPE.LIMIT; }   // takeover: drop the stop, plain limit
  if (change.qty != null) b.qty = change.qty;
  return b;
}

// ───────────────────────── the MOSL wire (adapter only) ─────────────────────────

const WIRE_TYPE = { [TYPE.LIMIT]: 'LIMIT', [TYPE.STOP_LIMIT]: 'STOPLOSS' };

function wireType(type) {
  const t = WIRE_TYPE[Number(type)];
  if (!t) throw new RefuseBeforeSend('BAD_TYPE', `order type ${type} is never sent to MOSL (only LIMIT / STOPLOSS — M2)`);
  return t;
}

/** MOSL place body (/rest/trans/v2/placeorder; Test Results v1–v2). DAY only — CARRY is held by the service (M3). */
function placeWire(o) {
  return {
    clientcode: '', exchange: o.exchange, symboltoken: Number(o.token),
    buyorsell: Number(o.side) === 1 ? 'BUY' : 'SELL',
    ordertype: wireType(o.type), producttype: 'NORMAL', orderduration: 'DAY',
    price: Number(o.limitPrice), triggerprice: Number(o.type) === TYPE.STOP_LIMIT ? Number(o.stopPrice) : 0,
    quantityinlot: Number(o.qty), disclosedquantity: 0, amoorder: 'N',
    algoid: '', goodtilldate: '', participantcode: '', tag: o.orderTag,
  };
}

/** MOSL modify body (/rest/trans/v5/modifyorder): every field repeated from `cur` (a fresh read, MOSL field
 *  names) with the change applied. A DAY order sends no GTD date ('' — "0" is refused, M01085; M6). */
function modifyWire(change, cur) {
  const type = change.type != null ? Number(change.type) : (/STOP/i.test(cur.ordertype) ? TYPE.STOP_LIMIT : TYPE.LIMIT);
  return {
    clientcode: '', uniqueorderid: String(cur.uniqueorderid),
    newordertype: wireType(type), neworderduration: 'DAY',
    newquantityinlot: Number(change.qty ?? cur.quantityinlot ?? cur.orderqty),
    newdisclosedquantity: 0,
    newprice: Number(change.limitPrice ?? cur.price),
    newtriggerprice: type === TYPE.STOP_LIMIT ? Number(change.stopPrice ?? cur.triggerprice) : 0,
    newgoodtilldate: '',
    lastmodifiedtime: cur.lastmodifiedtime, qtytradedtoday: Number(cur.totalqtytraded ?? cur.qtytradedtoday ?? 0),
  };
}

function cancelWire(id) { return { clientcode: '', uniqueorderid: String(id) }; }

// ───────────────────────── MOSL replies → one language ─────────────────────────

/** MOSL order status (title case in the books, upper case on the feed — Results v1 §3) → R7.7 status. */
function statusOf(text, filled, qty) {
  switch (String(text || '').trim().toUpperCase()) {
    case 'UNKNOWN': case 'SENT': return 'PENDING';
    case 'CONFIRM': return filled > 0 && filled < qty ? 'PARTIAL' : 'OPEN';
    case 'PARTIAL': return 'PARTIAL';
    case 'TRADED': return 'FILLED';
    case 'CANCEL': case 'CANCELLED': return 'CANCELLED';
    case 'EXPIRED': return 'EXPIRED';
    case 'REJECTED': case 'ERROR': return 'REJECTED';
    default: return null;
  }
}

/** Known MOSL refusal codes → the engine's codes (register M2–M8). Anything else is a plain refusal. */
const CODES = {
  '1000310': 'FROZEN',          // M7 — after an unanswered modify, nothing more accepted
  MO5002: 'UNCLEAR',            // M7 (T5, 17-Dec) — "Response Receive Failed Due to Some Network Issue": the change may or may not have gone through
  MO1089: 'STALE_MODIFY_TIME',  // M6 — lastmodifiedtime not current: read again, retry once
  MO3035: 'RATE',               // M8
  MO1078: 'REFUSED',            // M4 — stop limit on the wrong side of the trigger (caught before send, rule 1.7)
  M01108: 'REFUSED',            // M2 — MARKET refused (never sent)
  MO1072: 'REFUSED',            // M2 — SL-M refused (never sent)
  M01085: 'REFUSED',            // M6 — bad GTD date on a modify
};
function codeOf(errorcode, message) {
  const c = String(errorcode || '').trim();
  if (CODES[c]) return CODES[c];
  if (/already.*(traded|executed|filled)/i.test(message || '')) return 'ALREADY_FILLED';
  if (/already.*cancel/i.test(message || '')) return 'ALREADY_CANCELLED';
  return 'REFUSED';
}

module.exports = { TYPE, RefuseBeforeSend, sideOf, brokerQty, lotsFromBroker, lotsFromWire, reportedInUnits, checkPrice, limitBeyondTrigger, clean,
  placeBody, modifyBody, placeWire, modifyWire, cancelWire, wireType, statusOf, codeOf };
