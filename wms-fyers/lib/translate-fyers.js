// wms-fyers/lib/translate-fyers.js — turns a queue row into the Fyers message (Rulebook R3.1–R3.5,
// §3 translation table, register F1–F14). Pure functions; no I/O.
//
// The row the service works with (handed over by the pre-send gate):
//   { id, action, validity, order_kind, broker_symbol, broker_tag,
//     payload: { side: 'BUY'|'SELL' (or 1 / -1 during the transition), lots, price?, trigger?,
//                second_leg?, productType?, exchange?, _meta... },
//     contract: { exchange: 'MCX'|'NSE'|'BSE', lot_size, tick, band?: {low, high} } }

'use strict';

const TYPE = { LIMIT: 1, MARKET: 2, STOP_MARKET: 3, STOP_LIMIT: 4 };   // F1 — 2 and 3 are never sent

class RefuseBeforeSend extends Error {
  constructor(code, msg) { super(msg); this.code = code; }
}

/** BUY / SELL from either the neutral word or today's Fyers number (transition, F11). */
function sideOf(p) {
  const s = p.side;
  if (s === 'BUY' || s === 1 || s === '1') return 'BUY';
  if (s === 'SELL' || s === -1 || s === '-1') return 'SELL';
  throw new RefuseBeforeSend('BAD_SIDE', `side must be BUY or SELL (got ${s})`);
}

/** Lots → what Fyers expects for that exchange (R3.3, F14): MCX in lots; NSE / BSE in units. */
function fyersQty(lots, contract) {
  if (!Number.isInteger(lots) || lots <= 0) {
    throw new RefuseBeforeSend('NOT_WHOLE_LOTS', `lots must be a whole number above 0 (got ${lots})`);
  }
  if (contract.exchange === 'MCX') return lots;
  const size = contract.lot_size || 1;          // equity / ETF: lot 1 → shares (R3.3.5)
  return lots * size;
}

/** A price must sit on the tick and inside the band (R3.4). */
function checkPrice(price, contract, what) {
  if (price == null) return;
  const t = contract.tick || 0;
  if (t > 0) {
    const n = price / t;
    if (Math.abs(n - Math.round(n)) > 1e-6) {
      throw new RefuseBeforeSend('OFF_TICK', `${what} ${price} is not on the tick ${t}`);
    }
  }
  const b = contract.band;
  if (b && ((b.low != null && price < b.low) || (b.high != null && price > b.high))) {
    throw new RefuseBeforeSend('OUTSIDE_BAND', `${what} ${price} is outside the day's band ${b.low}–${b.high}`);
  }
}

/** Product type: the row's own, else MARGIN for futures / options / MCX, CNC (delivery) for listed securities. */
function productOf(row) {
  const p = row.payload || {};
  if (p.productType) return p.productType;
  const sym = String(row.broker_symbol || '');
  return /^MCX:/.test(sym) || /(FUT|CE|PE)$/.test(sym) ? 'MARGIN' : 'CNC';
}

/** Strip every key starting with "_" (R3.1). */
function clean(obj) {
  return Object.fromEntries(Object.entries(obj || {}).filter(([k]) => !k.startsWith('_')));
}

/**
 * Build the Fyers place body for one order. `exec` carries what the service decided:
 *   { limit, trigger }  — for MARKET the stage-1 limit the chase logic chose; for LIMIT the row's price.
 */
/** Placement rule 1.7 (Fyers live test T2): a stop's limit is strictly beyond its trigger — SELL below, BUY above.
 *  Fyers refuses limit = trigger on a stop ("limitPrice should be lesser than stopPrice for side SELL"). */
function limitBeyondTrigger(side, limit, trigger) {
  if (limit == null || trigger == null) return;
  const ok = side === 'SELL' ? Number(limit) < Number(trigger) : Number(limit) > Number(trigger);
  if (!ok) throw new RefuseBeforeSend('LIMIT_NOT_BEYOND_TRIGGER', `${side} limit ${limit} must be ${side === 'SELL' ? 'below' : 'above'} trigger ${trigger} (placement rule 1.7)`);
}

function placeBody(row, exec) {
  const p = row.payload || {};
  const side = sideOf(p);
  const qty = fyersQty(Number(p.lots ?? p.qty), row.contract);
  const trigger = exec.trigger ?? null;
  checkPrice(exec.limit, row.contract, 'limit');
  if (trigger != null) checkPrice(trigger, row.contract, 'trigger');
  limitBeyondTrigger(side, exec.limit, trigger);
  if (!row.broker_symbol) throw new RefuseBeforeSend('NO_SYMBOL', 'row has no broker_symbol');
  return clean({
    symbol: row.broker_symbol,                    // R3.2 — never built here
    qty,
    side: side === 'BUY' ? 1 : -1,
    type: trigger != null ? TYPE.STOP_LIMIT : TYPE.LIMIT,   // never 2 or 3 (R4.2, R4.4)
    limitPrice: exec.limit,
    stopPrice: trigger != null ? trigger : 0,
    productType: productOf(row),
    validity: 'DAY',
    disclosedQty: 0,
    offlineOrder: false,
    orderTag: row.broker_tag,                     // R3.5
  });
}

/** GTT for a CARRY order with a trigger (F3, decision 9): always a LIMIT leg. */
function gttBody(row, exec) {
  const p = row.payload || {};
  const side = sideOf(p);
  const qty = fyersQty(Number(p.lots ?? p.qty), row.contract);
  if (exec.trigger == null) throw new RefuseBeforeSend('GTT_NEEDS_TRIGGER', 'a GTT needs a trigger');
  checkPrice(exec.limit, row.contract, 'limit');
  checkPrice(exec.trigger, row.contract, 'trigger');
  // rule 1.7 only where the engine wrote both (a carried plain LIMIT gets trigger = its price from the service — Fyers accepts that on a GTT, T1)
  if (p.trigger != null && p.price != null) limitBeyondTrigger(side, exec.limit, exec.trigger);
  const body = {
    side: side === 'BUY' ? 1 : -1,
    symbol: row.broker_symbol,
    productType: productOf(row),
    orderTag: row.broker_tag,
    orderInfo: { leg1: { price: exec.limit, triggerPrice: exec.trigger, qty } },
  };
  if (exec.leg2) {
    checkPrice(exec.leg2.limit, row.contract, 'leg 2 limit');
    body.orderInfo.leg2 = { price: exec.leg2.limit, triggerPrice: exec.leg2.trigger, qty };
  }
  return body;
}

/** GTT modify body (Fyers: PATCH /gtt/orders/sync with id + orderInfo). */
function gttModifyBody(gttId, row, exec) {
  checkPrice(exec.limit, row.contract, 'limit');
  checkPrice(exec.trigger, row.contract, 'trigger');
  const qty = fyersQty(Number(exec.lots), row.contract);
  return { id: String(gttId), orderInfo: { leg1: { price: exec.limit, triggerPrice: exec.trigger, qty } } };
}

/** Modify body: price, trigger or quantity — never the kind (R6.1).
 *  Fyers requires `type` on every modify (its docs; T3 07-Dec: without it every change was refused,
 *  "limitPrice does not match: 0"). `currentType` = the type the order was placed with. */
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

/** Fyers order status code → the one status language (F7, R7.7). */
function statusOf(code, filledQty, qty) {
  switch (Number(code)) {
    case 1: return 'CANCELLED';
    case 2: return 'FILLED';
    case 4: return 'PENDING';
    case 5: return 'REJECTED';
    case 6: return filledQty > 0 && filledQty < qty ? 'PARTIAL' : 'OPEN';
    case 7: return 'EXPIRED';
    default: return null;
  }
}

module.exports = { limitBeyondTrigger, gttModifyBody, productOf, TYPE, RefuseBeforeSend, sideOf, fyersQty, checkPrice, clean, placeBody, gttBody, modifyBody, statusOf };
