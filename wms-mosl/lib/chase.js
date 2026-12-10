// wms-mosl/lib/chase.js — copy of wms-fyers/lib/chase.js (10-Dec-2026; each service keeps its own code, held to
// the Rulebook by the same scenarios — MOSL Plan D3). Broker-neutral; no change.
// wms-fyers/lib/chase.js — the managed market (Order Service Rulebook v2, R4.3–R4.8).
//
// PURE logic, no I/O: given an order, its rule set, the latest prices and the clock, it says
// what the limit should be now and what to do. The service calls it; the tests call it
// directly. Every number comes from the rule set (Rulebook §5.3) — nothing is hard-coded.
//
// Terms (plain words):
//   start price  = the trigger (order with a trigger) or the best opposite price when sent
//   best opposite = the lowest seller (ask) for a BUY, the highest buyer (bid) for a SELL
//   "aggressive" = towards a fill: higher for a BUY, lower for a SELL

'use strict';

/** Convert a rule-set distance (pct or pts) into price points at a reference price. */
function distance(value, unit, ref) {
  return unit === 'pct' ? (ref * value) / 100 : value;
}

/** Round to the contract tick, in the direction that keeps the order valid and aggressive. */
function roundToTick(price, tick, side, mode = 'aggressive') {
  if (!tick || tick <= 0) return price;
  const n = price / tick;
  // aggressive = round towards a fill (BUY up, SELL down); passive = the other way
  const up = (side === 'BUY') === (mode === 'aggressive');
  const r = (up ? Math.ceil(n - 1e-9) : Math.floor(n + 1e-9)) * tick;
  return Number(r.toFixed(10));
}

/** Clamp a price inside the day's band (R3.4); returns { price, atBand }. */
function clampBand(price, band) {
  if (!band) return { price, atBand: false };
  if (band.low != null && price < band.low) return { price: band.low, atBand: true };
  if (band.high != null && price > band.high) return { price: band.high, atBand: true };
  return { price, atBand: false };
}

const sgn = (side) => (side === 'BUY' ? 1 : -1);
const moreAggressive = (side, a, b) => (side === 'BUY' ? Math.max(a, b) : Math.min(a, b));

/** The start price (R4.3.1). */
function startPrice(order, quote) {
  if (order.trigger != null) return order.trigger;
  const best = order.side === 'BUY' ? quote.ask : quote.bid;
  return best != null ? best : quote.last;
}

/** Stage-1 limit: start price ± rest_buffer, beyond the start in the fill direction (R4.3.2). */
function stage1Limit(order, rs, start, tick, band) {
  const d = distance(rs.rest_buffer, rs.rest_buffer_unit, start);
  const raw = start + sgn(order.side) * d;
  return clampBand(roundToTick(raw, tick, order.side), band);
}

/** The furthest the limit may go (R4.3.5). */
function maxChasePrice(order, rs, start) {
  return start + sgn(order.side) * (start * rs.max_chase_pct) / 100;
}
function alertPrice(order, rs, start) {
  return start + sgn(order.side) * (start * rs.alert_at_pct) / 100;
}

/**
 * Stage-2 move (R4.3.3–R4.3.5, R4.8): the more aggressive of
 *   (a) best opposite ± step (step grows by step_growth each move), and (b) the previous limit;
 * capped at max_chase. Returns { limit, changed, atMax, atBand, usedLast }.
 */
function stage2Limit(order, rs, st, quote, tick, band) {
  let ref = order.side === 'BUY' ? quote.ask : quote.bid;
  let usedLast = false;
  if (ref == null) { ref = quote.last; usedLast = true; }          // R4.8.1: no bid / ask → last ± step
  const step = distance(rs.step, rs.step_unit, st.start) * Math.pow(rs.step_growth, st.moves);
  let cand = ref + sgn(order.side) * step;
  cand = moreAggressive(order.side, cand, st.limit);               // never moves back
  const cap = maxChasePrice(order, rs, st.start);
  let atMax = false;
  if ((order.side === 'BUY' && cand >= cap) || (order.side === 'SELL' && cand <= cap)) {
    cand = cap; atMax = true;
  }
  cand = roundToTick(cand, tick, order.side, atMax ? 'passive' : 'aggressive');  // never past the cap
  const b = clampBand(cand, band);
  const limit = moreAggressive(order.side, b.price, st.limit) === b.price ? b.price : st.limit;
  return { limit, changed: limit !== st.limit, atMax, atBand: b.atBand, usedLast };
}

/** Has the alert distance been reached by this limit? */
function reachedAlert(order, rs, start, limit) {
  const a = alertPrice(order, rs, start);
  return order.side === 'BUY' ? limit >= a : limit <= a;
}

module.exports = {
  distance, roundToTick, clampBand, startPrice, stage1Limit, stage2Limit,
  maxChasePrice, alertPrice, reachedAlert, moreAggressive,
};
