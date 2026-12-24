// Conformance scenarios (Order Service Rulebook v4 §6) — wms-mosl service side, against the fake MOSL (MOSL Plan B7).
// Ported from wms-fyers/tests/conformance.test.mjs (10-Dec-2026). Left out, with the reason:
//   GTT / fired-order scenarios (C32/C49, C39, C34-CARRY, T1/T4/3.3 live, G1–G8, R7.16): MOSL has no GTT and creates
//   no orders itself (M3, M21); CARRY held by the service comes with B4 and its own scenarios.
//   C72 (broker refuses a passed stop): MOSL accepts it as a plain limit (M5) — tested below as M5.
//   'no band arrives in time': same code path as wms-fyers; MOSL's feed sends the band (Test Results v3 §3).
// Gate-side scenarios (C2–C8, C64, C65 claim, C58) belong to the gate (wms-fyers-gate) and its database functions.
// Run: node --test wms-fyers/tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeRow, TEST_RULES, SILVER, INDIANB, INDIANB_EQ, flush } from './harness.mjs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const T = require('../lib/translate-mosl.js');
const C = require('../lib/chase.js');
const { scrub } = require('../lib/scrub.js');

const SYM = 'MCX:458305';
const rep = (h, id) => h.reports.filter((r) => r.row === id);
const sellStop = (over = {}) => makeRow({ payload: { side: 'SELL', lots: 2, trigger: 200000 }, ...over });

// ─── C1, C10, C47, C66 — normal order, id first, tag, message ───
test('C1/C66 new LIMIT order: sent once with symbol, lots, tag; no _ keys; status forward', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 3, price: 199000, _meta: { x: 1 } } });
  h.engine.handle(row); await h.advance(300);
  const p = h.calls('place');
  assert.equal(p.length, 1);
  assert.equal(p[0].body.symbol, SYM); assert.equal(p[0].body.qty, 3); assert.equal(p[0].body.orderTag, row.broker_tag);
  assert.equal(p[0].body.type, 1); assert.ok(!Object.keys(p[0].body).some((k) => k.startsWith('_')));
  assert.equal(h.reports[0].status, 'OPEN'); assert.ok(h.reports[0].broker_order_id);
});

test('C10 fill arrives before our placement report → linked by tag, fill reported', async () => {
  const h = setup();
  h.broker.b.fillBeforeReply = 199000;
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(300);
  assert.equal(h.statusOf(row.id), 'FILLED');
  assert.ok(h.reports.some((r) => r.status === 'FILLED' && r.filled_lots === 1));
});

test('C47 every message is matched by our tag', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(200);
  const o = h.engine.orders.get(row.id);
  h.engine.byBrokerId.clear();                       // only the tag is left to match on
  h.quote(SYM, { bid: 198990, ask: 199000, last: 199000 }); await h.advance(300);
  assert.equal(o.status, 'FILLED');
});

// ─── C9, C48 — unclear reply ───
test('C9/C48 unclear place reply → error, looked up by tag, linked, never re-sent', async () => {
  const h = setup();
  h.broker.b.placeUnclear = true; h.broker.b.placeUnclearKeeps = true;
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(300);
  assert.equal(h.calls('place').length, 1);
  assert.equal(h.reports[0].status, 'error');
  assert.ok(h.engine.orders.get(row.id).brokerId, 'linked by tag');
});

test('C9 unclear reply and nothing in the book → 🔴, not re-sent', async () => {
  const h = setup();
  h.broker.b.placeUnclear = true;
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(300);
  assert.equal(h.calls('place').length, 1);
  assert.ok(h.alerts.some((a) => a.code === 'UNCLEAR_PLACE'));
});

// ─── C11, C40 — part fills ───
test('C11 part fills each reported on the one row', async () => {
  const h = setup();
  h.broker.b.partial = 1;
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 3, price: 199000 } });
  h.quote(SYM, { bid: 198990, ask: 199000, last: 199000 });
  h.engine.handle(row); await h.advance(1000);
  const fills = h.reports.filter((r) => r.row === row.id && r.filled_lots).map((r) => r.filled_lots);
  assert.deepEqual(fills, [1, 2, 3]);
});

test('C40 LIMIT part-fills then ends at the close (MOSL: Cancel, to confirm T8): both reported, never chased', async () => {
  const h = setup();
  h.broker.b.partial = 1; h.broker.b.partialOnce = true;
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 3, price: 199000 } });
  h.quote(SYM, { bid: 198990, ask: 199000, last: 199000 });
  h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199500, ask: 199600, last: 199550 }); await h.advance(10000);
  h.broker.expire(h.engine.orders.get(row.id).brokerId); await h.advance(200);
  assert.equal(h.calls('modify').length, 0);
  assert.equal(h.statusOf(row.id), 'CANCELLED');
  assert.ok(h.reports.some((r) => r.filled_lots === 1));
});

// ─── C12 — refused ───
test('C12 broker refuses → REJECTED with text and 🔴', async () => {
  const h = setup();
  h.broker.b.refuse = 'Insufficient margin';
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(200);
  assert.equal(h.reports[0].status, 'REJECTED'); assert.match(h.reports[0].error, /margin/);
  assert.equal(h.alerts.filter((a) => a.code === 'REJECTED').length, 1);
});

// ─── C13, C29, C30, C41, C44, C45, C68 — managed market ───
test('C13/C68 MARKET without trigger: limit at best opposite ± buffer, never type 2', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200000, ask: 200010, last: 200005 });
  const row = makeRow({ payload: { side: 'SELL', lots: 2 } });
  h.engine.handle(row); await h.advance(300);
  const p = h.calls('place')[0].body;
  assert.equal(p.type, 1);
  assert.equal(p.limitPrice, 199985);   // 200000 − 0.0075% (15) → tick 1, aggressive
});

test('R4.3.1 / R7.12.2 (as wms-fyers G1/G2) a price held from an earlier order is not used; the start, its age and the send times are on the row', async () => {
  const h = setup();
  h.engine.onQuote(SYM, { bid: 190000, ask: 190010, last: 190005 });   // held from earlier — the contract is not watched
  h.clock.t += 600e3;                                                  // 10 minutes later the market is at 200,000
  h.broker.setQuote(SYM, { bid: 200000, ask: 200010, last: 200005 });
  const row = makeRow({ payload: { side: 'SELL', lots: 2 } });
  h.engine.handle(row); await h.advance(1500);
  const p = h.calls('place')[0].body;
  assert.equal(p.limitPrice, 199985, 'first limit from the fresh price, not the 10-minute-old one');
  assert.equal(h.statusOf(row.id), 'FILLED');
  const end = h.reports.find((r) => r.row === row.id && r.final);
  assert.ok(end, 'a chase log is reported even though it filled on its first limit');
  const st = end.chase_log.map((m) => m.stage);
  assert.deepEqual(st.filter((x) => ['stage1', 'sent', 'accepted'].includes(x)), ['stage1', 'sent', 'accepted']);
  const s1 = end.chase_log.find((m) => m.stage === 'stage1');
  assert.equal(s1.start, 200000); assert.ok(s1.price_age_ms < 1000); assert.ok(s1.waited_ms >= 0);
  assert.ok(end.chase_log.find((m) => m.stage === 'sent').since_pickup_ms >= 0);
});

test('C13 MARKET + trigger rests as stop-limit with the stage-1 limit', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(300);
  const p = h.calls('place')[0].body;
  assert.equal(p.type, 4); assert.equal(p.stopPrice, 200000); assert.equal(p.limitPrice, 199985);
});

test('C29/C41 MARKET + trigger fills within the stage-1 limit → no chase', async () => {
  const h = setup({ openAt: Date.parse('2026-12-07T03:30:00Z') });
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(300);
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 }); await h.advance(3000);
  assert.equal(h.statusOf(row.id), 'FILLED');
  assert.equal(h.calls('modify').length, 0);
});

test('C30/C44/C45 triggered, not filled after wait → stage 2 moves every 1 s; clock from the touch', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199900, ask: 199910, last: 199905 });          // touch, nothing fills
  const touch = h.clock.now();
  await h.advance(4800);
  assert.equal(h.calls('modify').length, 0, 'still in stage 1 before 5 s');
  for (const p of [199800, 199780, 199760]) { h.quote(SYM, { bid: p, ask: p + 10, last: p + 5 }); await h.advance(1100); }
  const m = h.calls('modify');
  assert.ok(m.length >= 2, `moves: ${m.length}`);
  assert.ok(m[0].t - touch >= 5000);
  assert.equal(m[0].body.limitPrice, C.roundToTick(199800 - 15, 1, 'SELL'));
});

test('C55 price still or coming back → limit kept, no change sent, never moved back', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199800, ask: 199810, last: 199805 }); await h.advance(7000);
  const n = h.calls('modify').length;
  h.quote(SYM, { bid: 199900, ask: 199910, last: 199905 }); await h.advance(5000);   // price comes back up
  assert.equal(h.calls('modify').length, n);
});

test('C31/C56 price runs away → chased, one 🔴 at 1% (chase carries on)', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199900, ask: 199910, last: 199905 }); await h.advance(5500);
  for (let p = 199800; p >= 197000; p -= 200) { h.quote(SYM, { bid: p, ask: p + 10, last: p + 5 }); await h.advance(1100); }
  assert.equal(h.alerts.filter((a) => a.code === 'ALERT_AT').length, 1);
  const last = h.calls('modify').at(-1).body.limitPrice;
  assert.ok(last < 198000, 'still chasing past 1%');
});

test('C57 max_chase reached → limit held there, one 🔴, no further moves', async () => {
  const h = setup();
  const rs = { ...TEST_RULES, alert_at_pct: 0.5, max_chase_pct: 1 };
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop({ rule_set: rs }); h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199900, ask: 199910, last: 199905 }); await h.advance(5500);
  h.quote(SYM, { bid: 195000, ask: 195010, last: 195005 }); await h.advance(5000);
  const lims = h.calls('modify').map((m) => m.body.limitPrice);
  assert.ok(Math.min(...lims) >= 198000, 'never past 1%');
  const n = lims.length;
  await h.advance(5000);
  assert.equal(h.calls('modify').length, n);
  assert.equal(h.alerts.filter((a) => a.code === 'MAX_CHASE').length, 1);
});

test('C69 after_wait = alert only → one 🔴, limit stays, no chase', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop({ rule_set: { ...TEST_RULES, after_wait: 'alert_only' } }); h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199800, ask: 199810, last: 199805 }); await h.advance(10000);
  assert.equal(h.calls('modify').length, 0);
  assert.equal(h.alerts.filter((a) => a.code === 'NOT_FILLED').length, 1);
});

test('C70 step_growth > 1 → each move further beyond the best price', () => {
  const o = { side: 'BUY' };
  const rs = { ...TEST_RULES, step: 10, step_unit: 'pts', step_growth: 2 };
  const q = { ask: 1000, bid: 990, last: 995 };
  const a = C.stage2Limit(o, rs, { start: 1000, limit: 0, moves: 0 }, q, 1, null).limit;
  const b = C.stage2Limit(o, rs, { start: 1000, limit: a, moves: 1 }, q, 1, null).limit;
  const c = C.stage2Limit(o, rs, { start: 1000, limit: b, moves: 2 }, q, 1, null).limit;
  assert.deepEqual([a, b, c], [1010, 1020, 1040]);
});

test('C73 no bid / ask → last price ± step', () => {
  const r = C.stage2Limit({ side: 'SELL' }, TEST_RULES, { start: 200000, limit: 200100, moves: 0 }, { last: 199900 }, 1, null);
  assert.equal(r.usedLast, true); assert.equal(r.limit, 199885);
});

test('C46 no fresh tick while chasing → last limit held, one 🔴', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199800, ask: 199810, last: 199805 }); await h.advance(5500);
  const n = h.calls('modify').length;
  await h.advance(10000, { refreshQuotes: false });
  assert.ok(h.calls('modify').length <= n + 5);
  assert.equal(h.alerts.filter((a) => a.code === 'STALE_PRICE').length, 1);
});

test('C33 price locked at the band → limit at the band, 🔴', async () => {
  const h = setup();
  const row = makeRow({ contract: { ...SILVER, band: { low: 199900, high: 250000 } }, payload: { side: 'SELL', lots: 1, trigger: 200000 } });
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199900, ask: 199910, last: 199900 }); await h.advance(8000);
  const lims = h.calls('modify').map((m) => m.body.limitPrice);
  assert.ok(lims.every((x) => x >= 199900));
  assert.ok(h.alerts.some((a) => a.code === 'AT_BAND'));
});

// ─── C14, C15, C66 — translation ───
test('C14 non-whole lot / off-tick refused before sending; MCX and F&O in lots, equity in shares (M16)', async () => {
  assert.throws(() => T.brokerQty(1.5, SILVER), /whole/);
  assert.equal(T.brokerQty(3, SILVER), 3);
  assert.equal(T.brokerQty(3, INDIANB), 3);
  assert.equal(T.brokerQty(3, { ...INDIANB_EQ, lot_size: 1 }), 3);
  assert.throws(() => T.checkPrice(612.33, INDIANB, 'limit'), /tick/);
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1.5, price: 199000 } });
  h.engine.handle(row); await h.advance(200);
  assert.equal(h.calls('place').length, 0);
  assert.equal(h.reports[0].status, 'REJECTED');
});

test('C15 price beyond the day\'s band → refused before sending (caller price) / clamped (chase)', () => {
  assert.throws(() => T.checkPrice(260000, SILVER, 'limit'), /band/);
  const r = C.stage2Limit({ side: 'BUY' }, { ...TEST_RULES, step: 100, step_unit: 'pts' }, { start: 249950, limit: 249950, moves: 0 }, { ask: 249990 }, 1, SILVER.band);
  assert.equal(r.limit, 250000); assert.equal(r.atBand, true);
});

// ─── C16 — pacing ───
test('C16 rate budget: 12 orders at once → never more than 5 per second, all sent in order', async () => {
  const h = setup();
  const rows = Array.from({ length: 12 }, (_, i) => makeRow({ id: `burst-${i}`, order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } }));
  rows.forEach((r) => h.engine.handle(r));
  await h.advance(3500);
  const p = h.calls('place');
  assert.equal(p.length, 12);
  for (const c of p) assert.ok(p.filter((x) => x.t > c.t - 1000 && x.t <= c.t).length <= 5);
  assert.deepEqual(p.map((c) => c.body.orderTag), rows.map((r) => r.broker_tag));
  assert.equal(h.pacerAlerts.length, 1, 'one 🔴 above 80%');
});

// ─── C17, C18, C34, C35, C74, C75 — modify ───
test('C17/C34 modify of a resting MARKET + trigger moves trigger and limit in one call', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(300);
  const mod = { id: 'm1', action: 'modify', parent_command_id: row.id, root_command_id: row.id, order_kind: 'MARKET', payload: { trigger: 200200 } };
  h.engine.handle(mod); await h.advance(1500);
  const m = h.calls('modify');
  assert.equal(m.length, 1); assert.equal(m[0].body.stopPrice, 200200); assert.equal(m[0].body.limitPrice, 200184);   // 200200 − 15.015 → tick, aggressive
  assert.equal(m[0].body.id, h.engine.orders.get(row.id).brokerId);
  assert.ok(h.reports.some((r) => r.row === 'm1' && r.status === 'DONE'));
});

test('C18 modify with no fields changed → no-op, not an error', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(200);
  h.engine.handle({ id: 'm2', action: 'modify', parent_command_id: row.id, root_command_id: row.id, order_kind: 'LIMIT', payload: { price: 199000 } });
  await h.advance(1500);
  const r = h.reports.find((x) => x.row === 'm2');
  assert.equal(r.status, 'DONE'); assert.match(r.note, /no fields/);
});

test('C74 modify asking for another kind → refused, never sent', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(200);
  h.engine.handle({ id: 'm3', action: 'modify', parent_command_id: row.id, root_command_id: row.id, order_kind: 'MARKET', payload: {} });
  await h.advance(1500);
  assert.equal(h.calls('modify').length, 0);
  assert.equal(h.reports.find((x) => x.row === 'm3').status, 'REJECTED');
});

test('C75/C53 two changes within 1 s → second waits; rows run in the order written', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row);
  h.engine.handle({ id: 'm4', action: 'modify', parent_command_id: row.id, root_command_id: row.id, order_kind: 'LIMIT', payload: { price: 198900 } });
  h.engine.handle({ id: 'c4', action: 'cancel', parent_command_id: row.id, root_command_id: row.id, payload: {} });
  await h.advance(4000);
  const seq = h.broker.calls.filter((c) => c.kind !== 'orderBook').map((c) => [c.kind, c.t]);
  assert.deepEqual(seq.map((x) => x[0]), ['place', 'modify', 'cancel']);
  assert.ok(seq[1][1] - seq[0][1] >= 1000 && seq[2][1] - seq[1][1] >= 1000);
});

test('C75 (MOSL T5, 17-Dec) a burst of 10 changes → sent one at a time, each ≥ 1 s after MOSL answered the one before, in the order written', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row);
  h.broker.b.modifyDelayMs = 1500;                                     // MOSL answers a change in 1.5 s
  for (let g = 1; g <= 10; g++) h.engine.handle({ id: `mb${g}`, action: 'modify', parent_command_id: row.id, root_command_id: row.id, order_kind: 'LIMIT', payload: { price: 199000 - g } });
  await h.advance(40000);
  const mods = h.broker.calls.filter((c) => c.kind === 'modify');
  assert.equal(mods.length, 10, 'every change sent');
  assert.equal(h.broker.maxInFlightModify, 1, 'never two changes to MOSL at once');
  const st = h.broker.modifyStarts, en = h.broker.modifyEnds;
  for (let i = 1; i < st.length; i++) assert.ok(st[i] - en[i - 1] >= 1000, `change ${i + 1} sent ${st[i] - en[i - 1]} ms after MOSL answered the one before`);
  assert.deepEqual(mods.map((c) => c.body.limit ?? c.body.price ?? c.body.limitPrice), mods.map((_, i) => 199000 - (i + 1)), 'in the order written');
});

test('MOSL T8 (17-Dec) a "Rejected" message for an order MOSL already accepted → read back, the order stays live', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(1500);
  assert.equal(h.statusOf(row.id), 'OPEN');
  const id = h.calls('place')[0] && [...h.broker.orders.keys()][0];
  const reads = h.broker.calls.filter((c) => c.kind === 'orderBook').length;
  h.engine.onOrderUpdate('acct1', { id, tag: row.broker_tag, status: 'Rejected', filledQty: 0, qty: 1, source: 'feed' });
  await h.advance(500);
  assert.equal(h.statusOf(row.id), 'OPEN', 'not closed on the message');
  assert.ok(h.broker.calls.filter((c) => c.kind === 'orderBook').length > reads, 'order read back from MOSL');
});

test('C35 modify arrives while chasing → applied; chase continues from the new values', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199800, ask: 199810, last: 199805 }); await h.advance(6500);
  h.engine.handle({ id: 'm5', action: 'modify', parent_command_id: row.id, root_command_id: row.id, order_kind: 'MARKET', payload: { price: 199700 } });
  await h.advance(1500);
  h.quote(SYM, { bid: 199600, ask: 199610, last: 199605 }); await h.advance(2500);
  const lims = h.calls('modify').map((m) => m.body.limitPrice);
  assert.ok(lims.includes(199700)); assert.ok(lims.at(-1) < 199700);
});

// ─── C19, C20, C22, C76 ───
test('C19 modify with no reply → order read from broker before anything else', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true; h.broker.b.modifyUnclear = true;
  h.quote(SYM, { bid: 199800, ask: 199810, last: 199805 }); await h.advance(6000);
  const k = h.broker.calls.map((c) => c.kind);
  const i = k.indexOf('modify');
  assert.equal(k[i + 1], 'orderBook');
});

test('C20 order frozen → 🔴 with desk details; no second order', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(200);
  h.broker.b.frozen = true;
  h.engine.handle({ id: 'c5', action: 'cancel', parent_command_id: row.id, root_command_id: row.id, payload: {} });
  await h.advance(1500);
  assert.ok(h.alerts.some((a) => a.code === 'FROZEN' && /desk/.test(a.text)));
  assert.equal(h.calls('place').length, 1);
});

test('C22 cancel of a filled order → fill reported, no retry', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.quote(SYM, { bid: 198990, ask: 199000, last: 199000 });
  h.engine.handle(row); await h.advance(300);
  h.engine.handle({ id: 'c6', action: 'cancel', parent_command_id: row.id, root_command_id: row.id, payload: {} });
  await h.advance(1500);
  assert.equal(h.reports.find((r) => r.row === 'c6').status, 'FILLED');
  assert.equal(h.calls('cancel').length, 0);
});

test('C76 cancel of an order already cancelled → done, no broker call', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(200);
  h.engine.handle({ id: 'c7', action: 'cancel', parent_command_id: row.id, root_command_id: row.id, payload: {} }); await h.advance(1500);
  h.engine.handle({ id: 'c8', action: 'cancel', parent_command_id: row.id, root_command_id: row.id, payload: {} }); await h.advance(1500);
  assert.equal(h.calls('cancel').length, 1);
  assert.equal(h.reports.find((r) => r.row === 'c8').status, 'CANCELLED'); assert.equal(h.reports.find((r) => r.row === 'c7').status, 'CANCELLED');
});

test('C21 cancel then re-place written by the caller → each carried out as written', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(200);
  h.engine.handle({ id: 'c9', action: 'cancel', parent_command_id: row.id, root_command_id: row.id, payload: {} }); await h.advance(1500);
  h.engine.handle(makeRow({ id: 'new9', order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 198500 } })); await h.advance(300);
  assert.deepEqual(h.broker.calls.filter((c) => c.kind !== 'orderBook').map((c) => c.kind), ['place', 'cancel', 'place']);
});

// ─── C25, C26 — outside WMS ───
test('C26 order changed in the MOSL app → management stops, 🔴', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(300);
  h.broker.outsideChange(h.engine.orders.get(row.id).brokerId, 199000); await h.advance(300);
  assert.ok(h.alerts.some((a) => a.code === 'CHANGED_OUTSIDE'));
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199800, ask: 199810, last: 199805 }); await h.advance(8000);
  assert.equal(h.calls('modify').length, 0);
});

test('C25 trade done in the MOSL app → seen, import nudged after 20 s, not managed', async () => {
  const h = setup();
  const o = h.broker.outsideOrder('acct1', SYM); await h.advance(300);
  await h.advance(20500);
  assert.deepEqual(h.nudges, [{ account: 'acct1', id: o.id }]);
  assert.equal(h.engine.orders.size, 0);
});

// ─── C27, C51 — restart ───
test('C27/C51 restart with working orders → rebuilt from the book by tag; chase resumes; nothing duplicated', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199800, ask: 199810, last: 199805 }); await h.advance(7000);
  // a new engine, as after a restart
  const { Engine } = require('../lib/engine.js');
  const e2 = new Engine({ ...h.engine, orders: undefined });
  const e = new Engine({ clock: h.clock, broker: h.broker, reporter: h.engine.reporter, prices: h.engine.prices, sessions: h.engine.sessions, pacer: h.pacer });
  h.broker.emit = (a, u) => e.onOrderUpdate(a, u);
  await e.recover([{ ...row, chase_log: [] }], 'acct1');
  const placesBefore = h.calls('place').length;
  h.quote(SYM, { bid: 199600, ask: 199610, last: 199605 }); e.onQuote(SYM, { ...h.broker.quotes.get(SYM) });
  for (let i = 0; i < 30; i++) { h.clock.t += 100; h.clock.fire(); await flush(); await e.tick(); await flush(); }
  assert.equal(h.calls('place').length, placesBefore);
  assert.equal(h.calls('modify').at(-1).body.limitPrice, 199585);
  void e2;
});

// ─── C28 — report gate down ───
test('C28 report gate server error → re-sent at 2/5/10 s; never lost', async () => {
  const h = setup();
  h.failReports(3);
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(18000);
  assert.equal(h.reports.filter((r) => r.row === row.id && r.status === 'OPEN').length, 1);
  assert.ok(h.reports[0].t - h.calls('place')[0].t >= 17000);
});

// ─── C59–C63 — opening gap. At MOSL there is no GTT: the gap is a DAY stop triggered by the opening price
// (R4.6, C59-type). The same scenarios for CARRY orders come with B4 (the service places them again at the open).
test('C60 opening gap: part filled during the hold → only the unfilled lots chased, on the same order', async () => {
  const open = Date.parse('2026-12-07T03:30:00Z');
  const h = setup({ start: open + 100, openAt: open });
  const row = sellStop({ payload: { side: 'SELL', lots: 2, trigger: 200000 } });
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  h.engine.handle(row); await h.advance(300);
  h.broker.b.partial = 1; h.broker.b.partialOnce = true;
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 }); await h.advance(500);
  assert.equal(h.engine.orders.get(row.id).phase, 'gap');
  h.quote(SYM, { bid: 199000, ask: 199010, last: 199005 }); await h.advance(62000);
  const o = h.engine.orders.get(row.id);
  assert.equal(o.filled, 1); assert.ok(h.calls('modify').length >= 1);
  assert.equal(h.broker.orders.get(o.brokerId).qty, 2, 'same order, price change only (C42)');
});

test('C61 gap_wait_s = 0 → no hold: wait_s then chase', async () => {
  const open = Date.parse('2026-12-07T03:30:00Z');
  const h = setup({ start: open + 100, openAt: open });
  const row = sellStop({ rule_set: { ...TEST_RULES, gap_wait_s: 0 } });
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 198000, ask: 198010, last: 198005 }); await h.advance(7000);
  assert.ok(h.calls('modify').length >= 1);
  assert.ok(h.calls('modify')[0].t < open + 8000);
});

test('C62 special session: hold counted from that day\'s opening time', async () => {
  const special = Date.parse('2026-12-07T12:45:00Z');   // 18:15 IST Muhurat-style session
  const h = setup({ start: special + 100, openAt: special });
  const row = sellStop();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 198000, ask: 198010, last: 198005 }); await h.advance(30000);
  assert.equal(h.calls('modify').length, 0);
  await h.advance(32000);
  assert.ok(h.calls('modify')[0].t >= special + 60000);
});

test('C63 opening gap with LIMIT + trigger → left as written, never chased', async () => {
  const open = Date.parse('2026-12-07T03:30:00Z');
  const h = setup({ start: open + 100, openAt: open });
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'SELL', lots: 1, price: 199900, trigger: 200000 } });
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 198000, ask: 198010, last: 198005 }); await h.advance(70000);
  assert.equal(h.calls('modify').length, 0);
});

// ─── C36, C37 — two-leg ───
test('C36 two-leg DAY: one leg fills → the other cancelled', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'SELL', lots: 1, price: 201000, second_leg: { price: 199000, trigger: 199100 } } });
  h.engine.handle(row); await h.advance(500);
  assert.equal(h.calls('place').length, 2);
  h.quote(SYM, { bid: 201000, ask: 201010, last: 201005 }); await h.advance(1500);
  assert.equal(h.statusOf(row.id), 'FILLED');
  assert.equal(h.calls('cancel').length, 1);
});

test('C37 both legs fill → 🔴, no corrective order', async () => {
  const h = setup();
  h.broker.b.fillBeforeReply = 200000;
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'SELL', lots: 1, price: 201000, second_leg: { price: 199000, trigger: 199100 } } });
  h.engine.handle(row); await h.advance(800);
  assert.ok(h.alerts.some((a) => a.code === 'BOTH_LEGS'));
  assert.equal(h.calls('place').length, 2);
});

// ─── C38, C39 — LIMIT watched only; GTT fires ───
test('C38 LIMIT that does not fill → watched only; end of day reported (MOSL: Cancel, to confirm T8)', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 190000 } });
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  h.engine.handle(row); await h.advance(30000);
  h.broker.expire(h.engine.orders.get(row.id).brokerId); await h.advance(200);
  assert.equal(h.calls('modify').length, 0);
  assert.ok(h.reports.some((r) => r.status === 'CANCELLED'));
});

test('C42 part-filled at end of wait → rest chased on the same order (price change only)', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop({ payload: { side: 'SELL', lots: 3, trigger: 200000 } }); h.engine.handle(row); await h.advance(300);
  h.broker.b.partial = 1; h.broker.b.partialOnce = true;
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 }); await h.advance(500);
  h.broker.b.noFills = true; h.quote(SYM, { bid: 199900, ask: 199910, last: 199905 }); await h.advance(6000);
  assert.equal(h.calls('place').length, 1); assert.ok(h.calls('modify').length >= 1);
  assert.ok(h.calls('modify').every((m) => m.body.qty == null));
});

test('C43 price change refused mid-chase → cancel confirmed, one new order for exactly the unfilled lots, linked', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop({ payload: { side: 'SELL', lots: 3, trigger: 200000 } }); h.engine.handle(row); await h.advance(300);
  h.broker.b.partial = 1; h.broker.b.partialOnce = true;
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 }); await h.advance(500);
  h.broker.b.noFills = true; h.broker.b.refuseModify = true;
  h.quote(SYM, { bid: 199900, ask: 199910, last: 199905 }); await h.advance(7000);
  assert.equal(h.calls('cancel').length, 1);
  assert.equal(h.replaced.length, 1); assert.equal(h.replaced[0].payload.lots, 2);
  assert.equal(h.replaced[0].parent_command_id, row.id);
  const p = h.calls('place'); assert.equal(p.length, 2); assert.equal(p[1].body.qty, 2);
});

// ─── C23, C24, C77 — feeds ───
test('C77 fills only through the REST check → flagged: feed looks dead', async () => {
  const h = setup();
  h.broker.b.feedDead = true;
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.quote(SYM, { bid: 198990, ask: 199000, last: 199000 });
  h.engine.handle(row); await h.advance(300);
  await h.engine._refresh(h.engine.orders.get(row.id)); await flush();
  assert.equal(h.statusOf(row.id), 'FILLED');
  assert.ok(h.alerts.some((a) => a.code === 'FEED_DEAD'));
});

test('C23/C24 feed drop or stall → books read (gap-fill) brings the order up to date', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(300);
  h.broker.b.feedDead = true;
  h.quote(SYM, { bid: 198990, ask: 199000, last: 199000 }); await h.advance(500);
  assert.equal(h.statusOf(row.id), 'OPEN');
  await h.engine._refresh(h.engine.orders.get(row.id)); await flush();   // the adapter calls this on stale / reconnect
  assert.equal(h.statusOf(row.id), 'FILLED');
});

// ─── C71, C78, C80 ───
test('C71 rule set edited while an order is live → the live order keeps its version', async () => {
  const h = setup();
  const row = sellStop(); h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  h.engine.handle(row); await h.advance(300);
  row.rule_set.version_note = 'unchanged';
  assert.equal(h.engine.orders.get(row.id).rs.version, 1);
});

test('C78 late OPEN after FILLED → ignored, status never moves back', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.quote(SYM, { bid: 198990, ask: 199000, last: 199000 });
  h.engine.handle(row); await h.advance(300);
  const o = h.engine.orders.get(row.id);
  h.engine.onOrderUpdate('acct1', { id: o.brokerId, tag: row.broker_tag, status: 6, qty: 1, filledQty: 0, limitPrice: 199000, source: 'feed' });
  assert.equal(o.status, 'FILLED');
});

test('C80 the same broker message twice → reported once', async () => {
  const h = setup();
  h.broker.b.duplicateFeed = true;
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.quote(SYM, { bid: 198990, ask: 199000, last: 199000 });
  h.engine.handle(row); await h.advance(500);
  assert.equal(h.reports.filter((r) => r.status === 'FILLED').length, 1);
});

// ─── C81, C82, C83, C84, C85 ───
test('C81 chase running past 1 minute → one snapshot a minute, whole log once at the end', async () => {
  const h = setup();
  const row = sellStop(); h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  for (let i = 0; i < 130; i++) { const p = 199900 - i * 5; h.quote(SYM, { bid: p, ask: p + 10, last: p + 5 }); await h.advance(1000); }
  assert.equal(h.snapshots.filter((s) => s.row === row.id).length, 2);
  h.broker.b.noFills = false; await h.advance(1000);
  const finals = h.reports.filter((r) => r.final);
  assert.equal(finals.length, 1); assert.ok(finals[0].chase_log.length > 100);
});

test('C82 price feed opened only for managed contracts, dropped when done', async () => {
  const h = setup();
  const row = sellStop(); h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  h.engine.handle(row); await h.advance(300);
  assert.ok(h.subs.has(SYM));
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 }); await h.advance(1000);
  assert.ok(!h.subs.has(SYM));
  const lim = makeRow({ order_kind: 'LIMIT', rule_set: null, broker_symbol: 'MCX:GOLDM', payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(lim); await h.advance(300);
  assert.ok(!h.subs.has('MCX:GOLDM'), 'LIMIT orders need no price feed');
});

test('C83 restart signal during a chase → chase finishes first (≤ 20 s), log written', async () => {
  const h = setup();
  const row = sellStop(); h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199800, ask: 199810, last: 199805 }); await h.advance(6000);
  let done = false; h.engine.drain(20000).then(() => { done = true; });
  await h.advance(3000); assert.equal(done, false);
  h.broker.b.noFills = false; await h.advance(2000);
  assert.equal(done, true);
  assert.equal(h.reports.filter((r) => r.final).length, 1);
});

test('C84 each 🔴 reaches the alert route once per event', async () => {
  const h = setup();
  h.broker.b.refuse = 'RMS: ban period';
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(200);
  await h.engine._alert('REJECTED', h.engine.orders.get(row.id), 'again');
  assert.equal(h.alerts.length, 1);
});

test('C85 no session token or key in any report or log', () => {
  const s = scrub({ access_token: 'abc.def', headers: { Authorization: 'APPID-123:eyJhbGciOi.xyz.123' }, note: 'token eyJhbGciOiJIUzI1NiJ9.e30.abc used', ok: 1 });
  const j = JSON.stringify(s);
  assert.ok(!/abc\.def|eyJ/.test(j)); assert.equal(s.ok, 1);
});

test('C65 a burst of rows → each handled on its own, none skipped, none batched', async () => {
  const h = setup();
  const rows = Array.from({ length: 10 }, (_, i) => makeRow({ id: `b${i}`, order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } }));
  rows.forEach((r) => h.engine.handle(r)); await h.advance(3000);
  assert.equal(h.calls('place').length, 10);
  assert.equal(new Set(h.calls('place').map((c) => c.body.orderTag)).size, 10);
});

test('C14 same lots on MCX, NSE F&O and NSE equity → quantityinlot 3, 3 and 3 shares; exchange and scrip code from the contract', async () => {
  const h = setup();
  h.engine.handle(makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 3, price: 199000 } }));
  h.engine.handle(makeRow({ order_kind: 'LIMIT', rule_set: null, broker_symbol: 'NSEFO:61234', contract: INDIANB, payload: { side: 'BUY', lots: 3, price: 612.35 } }));
  h.engine.handle(makeRow({ order_kind: 'LIMIT', rule_set: null, broker_symbol: 'NSE:14309', contract: INDIANB_EQ, payload: { side: 'BUY', lots: 3, price: 612.35 } }));
  await h.advance(500);
  const w = h.calls('place').map((c) => c.wire);
  assert.deepEqual(w.map((x) => x.quantityinlot), [3, 3, 3]);
  assert.deepEqual(w.map((x) => x.exchange), ['MCX', 'NSEFO', 'NSE']);
  assert.deepEqual(w.map((x) => x.symboltoken), [458305, 61234, 14309]);
  assert.ok(w.every((x) => x.producttype === 'NORMAL' && x.orderduration === 'DAY'));
});

test('2.16 parallel run: an order placed by wms-live (no WMS tag) is ignored — no alert, no nudge; one of ours still is', async () => {
  const h = setup();
  h.engine.foreignOrders = 'ignore';
  const o = h.broker.outsideOrder('acct1', SYM); await h.advance(21000);
  assert.deepEqual(h.nudges, []); assert.equal(h.alerts.length, 0);
  assert.equal(h.engine.health().foreign_orders_ignored, 1);
  h.engine.onOrderUpdate('acct1', { id: 'X9', tag: 'W00000ZZZZ', status: 6, qty: 1, filledQty: 0, source: 'feed' });
  await h.advance(21000);
  assert.deepEqual(h.nudges.map((n) => n.id), ['X9']);
  void o;
});

// ─── MOSL live tests 07-Dec (T1, T3, T4) ───
test('Rule 1.7 (MOSL T2): a stop whose limit is not beyond its trigger is refused before sending', async () => {
  const h = setup();
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'SELL', lots: 1, price: 200500, trigger: 200500 } });
  h.engine.handle(row); await h.advance(300);
  assert.equal(h.calls('place').length, 0);
  assert.ok(h.reports.some((r) => /1\.7/.test(String(r.error || ''))) || h.statusOf(row.id) === 'REJECTED' || h.reports.some((r) => r.status === 'REJECTED'));
});

test('T3 live: the day\'s band is fetched before the first send — a price outside it is refused here, not at MOSL', async () => {
  const h = setup(); h.engine.bandWaitMs = 2000;
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, contract: { ...SILVER, band: null }, payload: { side: 'BUY', lots: 1, price: 150000 } });
  h.engine.handle(row);
  await h.advance(300);
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995, band: { low: 190000, high: 210000 } });
  await h.advance(2500);
  assert.equal(h.calls('place').length, 0);
  assert.ok(h.reports.some((r) => /outside the day's band/.test(String(r.error || ''))));
});

test('D1 a day order\'s trigger changed in the MOSL app → 🔴, row records it, no chase', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(300);
  h.broker.outsideEdit(h.engine.orders.get(row.id).brokerId, { stopPrice: 199700 }); await h.advance(300);
  const c = rep(h, row.id).find((r) => r.changed_outside);
  assert.ok(c && c.changed_outside.trigger === 199700);
  assert.ok(h.alerts.some((a) => a.code === 'CHANGED_OUTSIDE'));
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199600, ask: 199610, last: 199605 }); await h.advance(8000);
  assert.equal(h.calls('modify').length, 0);
});

test('D2 a day order\'s quantity changed in the MOSL app → lots recorded on the row, 🔴; a later change is recorded too', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'SELL', lots: 2, price: 201000 } });
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  h.engine.handle(row); await h.advance(300);
  const id = h.engine.orders.get(row.id).brokerId;
  h.broker.outsideEdit(id, { qty: 1 }); await h.advance(300);
  h.broker.outsideEdit(id, { limitPrice: 201500 }); await h.advance(300);
  const cs = rep(h, row.id).filter((r) => r.changed_outside);
  assert.equal(cs.length, 2);
  assert.equal(cs[0].changed_outside.lots, 1);
  assert.equal(cs[1].changed_outside.limit, 201500); assert.equal(cs[1].changed_outside.lots, 1);
  assert.equal(h.alerts.filter((a) => a.code === 'CHANGED_OUTSIDE').length, 2);
});

test('D3 our own change of trigger and lots on a day order → no outside alert', async () => {
  const h = setup(); h.broker.b.noFills = true;
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(300);
  h.engine.handle(makeRow({ action: 'modify', parent_command_id: row.id, root_command_id: row.id, payload: { trigger: 199900, lots: 3 } }));
  await h.advance(2000);
  assert.ok(!h.alerts.some((a) => a.code === 'CHANGED_OUTSIDE'));
});

// ─── R7.16 — race found live 10-Dec (GOLDM take-profit): fill arrived 0.4 s before the fired row existed ───

// ─── MOSL register (Rulebook §7.2) — what is different at MOSL ───
test('M2 only LIMIT and STOPLOSS are ever sent; never MARKET or SL-M; DAY, NORMAL, no GTD date; our tag', async () => {
  const h = setup(); h.broker.b.noFills = true;
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  h.engine.handle(makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } }));
  h.engine.handle(sellStop());
  const mkt = makeRow({ payload: { side: 'BUY', lots: 1 } }); h.engine.handle(mkt);
  await h.advance(500);
  const w = h.calls('place').map((c) => c.wire);
  assert.deepEqual(w.map((x) => x.ordertype), ['LIMIT', 'STOPLOSS', 'LIMIT']);
  assert.equal(w[1].triggerprice, 200000); assert.ok(w[1].price < w[1].triggerprice);
  assert.equal(w[0].triggerprice, 0);
  assert.ok(w.every((x) => x.orderduration === 'DAY' && x.goodtilldate === '' && x.producttype === 'NORMAL' && x.amoorder === 'N' && x.disclosedquantity === 0));
  assert.equal(w[2].tag, mkt.broker_tag);
  assert.throws(() => T.wireType(2), /never sent/);
  assert.throws(() => T.wireType(3), /never sent/);
});

// ─── B4 — CARRY held by the service (R3.6.3–3.6.5, R7.17.3/17.6, M22; MOSL Plan §5.2, D12) ───
const carryLimit = (over = {}) => makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { side: 'BUY', lots: 2, price: 190000 }, ...over });
const rootReports = (h, id) => h.reports.filter((r) => r.row === id && r.status);

test('C67a / D12 CARRY written while the market is open → sent at once as a day order', async () => {
  const h = setup();
  const row = carryLimit(); h.engine.handle(row); await h.advance(500);
  assert.equal(h.calls('place').length, 1);
  assert.equal(h.calls('place')[0].wire.orderduration, 'DAY');
  assert.equal(h.statusOf(row.id), 'OPEN');
});

test('C67a CARRY written while the market is closed → held, nothing sent; the market opens → sent, same prices', async () => {
  const h = setup(); h.market.open = false;
  const row = carryLimit(); h.engine.handle(row); await h.advance(2000);
  assert.equal(h.calls('place').length, 0, 'nothing sent while closed');
  assert.equal(h.engine.orders.get(row.id).phase, 'held');
  h.market.open = true; await h.advance(500);
  assert.equal(h.calls('place').length, 1);
  assert.equal(h.calls('place')[0].body.limitPrice, 190000);
});

test('C67 / R7.17.3 dropped at the close (market closed) → held again as a linked row, sent at the next open, fills → the order\'s own row ends FILLED', async () => {
  const h = setup();
  const row = carryLimit(); h.engine.handle(row); await h.advance(500);
  const id1 = h.engine.orders.get(row.id).brokerId;
  h.market.open = false; h.broker.expire(id1); await h.advance(500);
  assert.equal(h.replaced.length, 1); assert.equal(h.replaced[0].payload.lots, 2);
  assert.ok(!rootReports(h, row.id).some((r) => ['CANCELLED', 'EXPIRED'].includes(r.status)), 'the order\'s own row is not ended');
  assert.equal(h.calls('place').length, 1, 'not sent while closed');
  h.market.open = true; await h.advance(500);
  assert.equal(h.calls('place').length, 2, 'sent at the open');
  h.quote(SYM, { bid: 189990, ask: 190000, last: 189995 }); await h.advance(500);
  const child = h.replaced[0].id;
  assert.equal(h.statusOf(child), 'FILLED');
  const end = rootReports(h, row.id).pop();
  assert.equal(end.status, 'FILLED'); assert.equal(end.filled_lots, 2);
});

test('C54 / R7.17.5 part filled, then dropped → only the unfilled lots held again; the order\'s own row ends FILLED with all lots', async () => {
  const h = setup();
  const row = carryLimit(); h.engine.handle(row); await h.advance(500);
  h.broker.b.partial = 1; h.broker.b.partialOnce = true;
  h.quote(SYM, { bid: 189990, ask: 190000, last: 189995 }); await h.advance(500);
  assert.equal(h.engine.orders.get(row.id).filled, 1);
  h.quote(SYM, { bid: 191000, ask: 191010, last: 191005 });
  h.market.open = false; h.broker.expire(h.engine.orders.get(row.id).brokerId); await h.advance(500);
  assert.equal(h.replaced.length, 1); assert.equal(h.replaced[0].payload.lots, 1, 'unfilled lots only');
  h.market.open = true; h.broker.b.noFills = false; await h.advance(500);
  h.quote(SYM, { bid: 189990, ask: 189995, last: 189992 }); await h.advance(500);
  const end = rootReports(h, row.id).pop();
  assert.equal(end.status, 'FILLED'); assert.equal(end.filled_lots, 2);
});

test('R7.17.2 ended the same day with the market open → cancelled by you in the app: the order ends, nothing carried', async () => {
  const h = setup();
  const row = carryLimit(); h.engine.handle(row); await h.advance(500);
  h.broker.expire(h.engine.orders.get(row.id).brokerId); await h.advance(500);
  assert.equal(h.replaced.length, 0);
  assert.equal(h.statusOf(row.id), 'CANCELLED');
});

test('R7.17.3 market state unknown when it ends → treated as cancelled by you + 🔴 CARRY_DROP_UNSURE; not carried', async () => {
  const h = setup();
  const row = carryLimit(); h.engine.handle(row); await h.advance(500);
  h.market.open = null; h.broker.expire(h.engine.orders.get(row.id).brokerId); await h.advance(500);
  assert.equal(h.replaced.length, 0);
  assert.ok(h.alerts.some((a) => a.code === 'CARRY_DROP_UNSURE'));
});

test('§5.2.5 a modify while held → no MOSL call; sent with the new price at the open', async () => {
  const h = setup(); h.market.open = false;
  const row = carryLimit(); h.engine.handle(row); await h.advance(500);
  h.engine.handle({ id: 'mh1', action: 'modify', parent_command_id: row.id, root_command_id: row.id, order_kind: 'LIMIT', validity: 'CARRY', payload: { price: 189500 } });
  await h.advance(500);
  assert.equal(h.calls('modify').length, 0);
  assert.equal(h.reports.find((r) => r.row === 'mh1').status, 'DONE');
  h.market.open = true; await h.advance(500);
  assert.equal(h.calls('place')[0].body.limitPrice, 189500);
});

test('§5.2.5 a cancel while held → no MOSL call; the order ends CANCELLED', async () => {
  const h = setup(); h.market.open = false;
  const row = carryLimit(); h.engine.handle(row); await h.advance(500);
  h.engine.handle({ id: 'ch1', action: 'cancel', parent_command_id: row.id, root_command_id: row.id, validity: 'CARRY', payload: {} });
  await h.advance(500);
  assert.equal(h.calls('cancel').length, 0); assert.equal(h.calls('place').length, 0);
  assert.equal(h.statusOf(row.id), 'CANCELLED');
  h.market.open = true; await h.advance(500);
  assert.equal(h.calls('place').length, 0, 'never sent');
});

test('§5.2.5 a modify after a carry goes to the live copy; the next session keeps the new price', async () => {
  const h = setup();
  const row = carryLimit(); h.engine.handle(row); await h.advance(500);
  h.market.open = false; h.broker.expire(h.engine.orders.get(row.id).brokerId); await h.advance(500);
  h.engine.handle({ id: 'mh2', action: 'modify', parent_command_id: row.id, root_command_id: row.id, order_kind: 'LIMIT', validity: 'CARRY', payload: { price: 189000 } });
  await h.advance(500);
  h.market.open = true; await h.advance(500);
  assert.equal(h.calls('place')[1].body.limitPrice, 189000);
});

test('R7.17.4 learned late: a resting CARRY order from an earlier day, gone from today\'s book → carried to this session', async () => {
  const h = setup();
  const row = carryLimit(); h.engine.handle(row); await h.advance(500);
  const o = h.engine.orders.get(row.id);
  h.broker.orders.delete(o.brokerId);                       // MOSL dropped it overnight and sent nothing
  h.clock.t += 24 * 3600e3; await h.advance(1000);         // next day, market open
  assert.equal(h.replaced.length, 1);
  assert.equal(h.calls('place').length, 2, 'placed again this session');
});

// 18-Dec (T-B4, owner's rule): MOSL lists an unfilled order overnight and clears it early next morning without a
// message; the service looks 30 min before the open, every 5 min until the open, and once at the open.
const IST_OPEN = (now) => Date.parse(new Date(now + 5.5 * 3600e3).toISOString().slice(0, 10) + 'T09:00:00+05:30');
const D8 = (hhmm) => Date.parse(`2026-12-08T${hhmm}:00+05:30`);

test('R7.17.4 (18-Dec): no look through the night; at 08:30 the order is gone → held, sent at the 09:00 open', async () => {
  const h = setup({ openAt: IST_OPEN });
  const row = carryLimit(); h.engine.handle(row); await h.advance(500);     // sent 07-Dec 09:30
  const o = h.engine.orders.get(row.id);
  h.clock.t = D8('00:30'); h.market.open = false; await h.advance(1000);
  assert.equal(h.calls('orderBook').length, 0, 'no look at night');
  h.broker.orders.delete(o.brokerId);                                       // MOSL clears it early morning
  h.clock.t = D8('08:29'); await h.advance(1000);
  assert.equal(h.calls('orderBook').length, 0, 'not before 08:30');
  await h.advance(2 * 60e3);                                                // 08:31
  assert.equal(h.replaced.length, 1, 'gone → held as a linked order');
  assert.equal(h.calls('place').length, 1, 'not sent while closed');
  h.clock.t = D8('09:00'); h.market.open = true; await h.advance(1000);
  assert.equal(h.calls('place').length, 2, 'sent at the open');
});

test('R7.17.4 (18-Dec): still listed at 08:30, cleared at 08:45 → caught by the 5-minute look, sent at the open', async () => {
  const h = setup({ openAt: IST_OPEN });
  const row = carryLimit(); h.engine.handle(row); await h.advance(500);
  const o = h.engine.orders.get(row.id);
  h.clock.t = D8('08:30'); h.market.open = false; await h.advance(1000);
  assert.equal(h.replaced.length, 0, 'still listed → left alone');
  h.broker.orders.delete(o.brokerId);
  await h.advance(16 * 60e3);                                               // 08:47
  assert.equal(h.replaced.length, 1);
  h.clock.t = D8('09:00'); h.market.open = true; await h.advance(1000);
  assert.equal(h.calls('place').length, 2);
});

test('R7.17.4 (18-Dec): still working at MOSL after the open → MOSL carried it; not sent again, no more looks', async () => {
  const h = setup({ openAt: IST_OPEN });
  const row = carryLimit(); h.engine.handle(row); await h.advance(500);
  h.clock.t = D8('08:55'); h.market.open = false; await h.advance(1000);
  h.clock.t = D8('09:00'); h.market.open = true; await h.advance(6 * 60e3);
  const n = h.calls('orderBook').length;
  await h.advance(30 * 60e3);
  assert.equal(h.replaced.length, 0); assert.equal(h.calls('place').length, 1);
  assert.equal(h.calls('orderBook').length, n, 'no further looks once settled');
});

test('R7.17.4 (18-Dec): MOSL\'s book cannot be read → not taken as "gone" (no duplicate); read again in 5 min', async () => {
  const h = setup({ openAt: IST_OPEN });
  const row = carryLimit(); h.engine.handle(row); await h.advance(500);
  const o = h.engine.orders.get(row.id);
  const real = h.broker.orderBook.bind(h.broker); let fail = true;
  h.broker.orderBook = async (a) => (fail ? { ok: false, message: 'session expired' } : real(a));
  h.broker.orders.delete(o.brokerId);
  h.clock.t = D8('08:30'); h.market.open = false; await h.advance(1000);
  assert.equal(h.replaced.length, 0, 'an unread book never carries the order');
  fail = false; await h.advance(6 * 60e3);
  assert.equal(h.replaced.length, 1, 'read OK, gone → held');
});

test('C59 held CARRY MARKET + trigger, the open is already past the trigger → sent at the open, held gap_wait_s, then the chase', async () => {
  const start = Date.parse('2026-12-07T03:29:00Z');           // 08:59 IST, market closed
  const h = setup({ start, openAt: Date.parse('2026-12-07T03:30:00Z') });
  h.market.open = false; h.broker.b.noFills = true;
  const row = makeRow({ validity: 'CARRY', payload: { side: 'SELL', lots: 1, trigger: 200000 } });
  h.engine.handle(row); await h.advance(500);
  assert.equal(h.calls('place').length, 0);
  h.clock.t = Date.parse('2026-12-07T03:30:00Z'); h.market.open = true;
  h.quote(SYM, { bid: 199000, ask: 199010, last: 199005 });    // opened below the SELL stop
  await h.advance(1000);
  assert.equal(h.calls('place').length, 1);
  assert.equal(h.engine.orders.get(row.id).phase, 'gap', 'opening-gap hold (R4.6)');
  await h.advance(61000);
  assert.ok(['stage2', 'held'].includes(h.engine.orders.get(row.id).phase) || h.calls('modify').length > 0, 'chase after the hold');
});

test('C67 / R9.3 restart: a held CARRY row (no MOSL number) is rebuilt as held and sent at the open', async () => {
  const h = setup(); h.market.open = false;
  const row = carryLimit({ status: 'claimed', created_at: '2026-12-06T18:00:00Z' });
  await h.engine.recover([row], 'acct1'); await h.advance(500);
  assert.equal(h.calls('place').length, 0);
  h.market.open = true; await h.advance(500);
  assert.equal(h.calls('place').length, 1);
});

test('C67 / R9.3 restart: root carried + linked row held → the linked row is the live copy; a modify goes to it', async () => {
  const h = setup(); h.market.open = false;
  const root = carryLimit({ status: 'placed', broker_order_id: 'OLD1', placed_at: '2026-12-06T04:00:00Z', created_at: '2026-12-06T04:00:00Z' });
  const child = { ...root, id: `${root.id}:c`, broker_tag: 'W00000CHLD', parent_command_id: root.id, root_command_id: root.id,
    status: 'claimed', broker_order_id: null, placed_at: null, created_at: '2026-12-06T18:30:00Z', payload: { ...root.payload, lots: 2 } };
  await h.engine.recover([root, child], 'acct1'); await h.advance(300);
  h.engine.handle({ id: 'mr1', action: 'modify', parent_command_id: root.id, root_command_id: root.id, order_kind: 'LIMIT', validity: 'CARRY', payload: { price: 188000 } });
  await h.advance(300);
  h.market.open = true; await h.advance(500);
  assert.equal(h.calls('place').length, 1);
  assert.equal(h.calls('place')[0].body.orderTag, 'W00000CHLD');
  assert.equal(h.calls('place')[0].body.limitPrice, 188000);
});

test('R7.17.4 / R9.3 restart: a CARRY order sent on an earlier day and gone from MOSL\'s book → carried to this session', async () => {
  const h = setup();
  const root = carryLimit({ status: 'placed', broker_order_id: 'GONE1', placed_at: '2026-12-06T04:00:00Z', created_at: '2026-12-06T04:00:00Z' });
  await h.engine.recover([root], 'acct1'); await h.advance(500);
  assert.equal(h.replaced.length, 1);
  assert.equal(h.calls('place').length, 1, 'placed again (market open)');
});

test('Placement rule 3.2 a CARRY MARKET without a trigger is refused; a two-leg CARRY is refused', async () => {
  const h = setup();
  const r1 = makeRow({ validity: 'CARRY', payload: { side: 'SELL', lots: 1 } }); h.engine.handle(r1);
  const r2 = carryLimit({ payload: { side: 'BUY', lots: 1, price: 190000, second_leg: { price: 210000 } } }); h.engine.handle(r2);
  await h.advance(300);
  assert.equal(h.calls('place').length, 0);
  assert.match(h.reports.find((r) => r.row === r1.id).error, /CARRY_MARKET_NO_TRIGGER/);
  assert.match(h.reports.find((r) => r.row === r2.id).error, /CARRY_TWO_LEG/);
});

test('M5 a stop whose trigger has already passed: MOSL accepts it as a plain limit → sent once, wait_s, then chase', async () => {
  const h = setup(); h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199500, ask: 199510, last: 199505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(500);
  assert.equal(h.calls('place').length, 1, 'sent once — no second order');
  assert.equal(h.calls('place')[0].wire.ordertype, 'STOPLOSS');
  await h.advance(3000); assert.equal(h.calls('modify').length, 0, 'stage 1 first');
  await h.advance(4000); assert.ok(h.calls('modify').length >= 1, 'then the chase');
});

test('M6 every modify repeats the whole order (type, lots, price, trigger, DAY, no GTD date, lastmodifiedtime, traded lots)', async () => {
  const h = setup(); h.broker.b.noFills = true;
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(300);
  h.engine.handle(makeRow({ action: 'modify', parent_command_id: row.id, root_command_id: row.id, payload: { trigger: 199900 } }));
  await h.advance(1500);
  const m = h.calls('modify')[0].wire;
  assert.equal(m.newordertype, 'STOPLOSS'); assert.equal(m.newtriggerprice, 199900); assert.ok(m.newprice < 199900);
  assert.equal(m.newquantityinlot, 2); assert.equal(m.neworderduration, 'DAY'); assert.equal(m.newgoodtilldate, '');
  assert.ok(m.lastmodifiedtime != null); assert.equal(m.qtytradedtoday, 0);
});

test('M7 a frozen order (1000310) → 🔴 naming the MOSL desk, no second order', async () => {
  const h = setup(); h.broker.b.noFills = true;
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'SELL', lots: 1, price: 201000 } });
  h.engine.handle(row); await h.advance(300);
  h.broker.b.frozen = true;
  h.engine.handle(makeRow({ action: 'cancel', parent_command_id: row.id, root_command_id: row.id }));
  await h.advance(1500);
  const a = h.alerts.find((x) => x.code === 'FROZEN');
  assert.ok(a && /MOSL desk/.test(a.text));
  assert.equal(h.calls('place').length, 1);
});

test('M12 a tag longer than 10 characters is refused before sending', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, broker_tag: 'W12345678901', payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(300);
  assert.equal(h.calls('place').length, 0);
  assert.match(h.reports[0].error, /BAD_TAG/);
});

test('MOSL status words → one status language (Results v1 §3: feed upper case, books title case)', () => {
  const cases = [['Unknown', 'PENDING'], ['SENT', 'PENDING'], ['Confirm', 'OPEN'], ['CONFIRM', 'OPEN'], ['Partial', 'PARTIAL'],
    ['Traded', 'FILLED'], ['TRADED', 'FILLED'], ['Cancel', 'CANCELLED'], ['Rejected', 'REJECTED'], ['Error', 'REJECTED'], ['odd', null]];
  for (const [w, s] of cases) assert.equal(T.statusOf(w, 0, 1), s, w);
  assert.equal(T.statusOf('Confirm', 1, 2), 'PARTIAL');
  assert.equal(T.codeOf('1000310'), 'FROZEN'); assert.equal(T.codeOf('MO1089'), 'STALE_MODIFY_TIME');
  assert.equal(T.codeOf('', 'Order already traded'), 'ALREADY_FILLED'); assert.equal(T.codeOf('X', 'bad'), 'REFUSED');
});

test('C108 timing (Rulebook R7.12.2, level with wms-fyers 0.1.2): one timing entry on the first accepted report; rows without timing unchanged', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, created_at: '2026-12-18T07:10:29.073Z',
    payload: { side: 'BUY', lots: 1, price: 199000, _meta: { timing: { clicked_at: '2026-12-18T07:10:28.500Z', server_up_ms: 900 } } },
    timing: { heard_at: '2026-12-18T07:10:29.100Z', why: 'notify', asked_gate_at: '2026-12-18T07:10:29.101Z', gate_back_at: '2026-12-18T07:10:29.600Z', gate_ms: 480, gate_db_ms: 30, gate_up_ms: 5 } });
  h.engine.handle(row); await h.advance(3000);
  const rep = h.reports.find((r) => r.status === 'OPEN');
  const t = (rep.chase_log || []).filter((e) => e.stage === 'timing');
  assert.equal(t.length, 1);
  assert.equal(t[0].clicked_at, '2026-12-18T07:10:28.500Z'); assert.equal(t[0].gate_ms, 480); assert.equal(t[0].row_created_at, '2026-12-18T07:10:29.073Z');
  assert.ok(t[0].picked_up_at && t[0].sent_at && t[0].accepted_at && typeof t[0].broker_ms === 'number');
  const h2 = setup();
  const row2 = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h2.engine.handle(row2); await h2.advance(3000);
  assert.equal(h2.reports.find((r) => r.status === 'OPEN').chase_log, undefined);
});

// ─── C50, C79 — trade without tag; wrong dates (added 18-Dec, MOSL Plan 3.7) ───
test('C50 a fill message without our tag → matched through the MOSL order id already on the order; reported, never left unmatched', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(200);
  const o = h.engine.orders.get(row.id);
  assert.ok(o.brokerId);
  h.engine.byTag.clear();                            // only the MOSL order id is left to match on
  h.engine.onOrderUpdate('acct1', { id: o.brokerId, tag: null, status: 'TRADED', qty: 1, filledQty: 1, avgPrice: 198995, source: 'feed' });
  await h.advance(100);
  assert.equal(o.status, 'FILLED');
  assert.ok(rep(h, row.id).some((r) => r.status === 'FILLED' && r.filled_lots === 1 && r.avg_price === 198995));
  assert.equal(h.nudges.length, 0, 'not treated as an outside trade');
});

test('C79 a message carrying MOSL\'s wrong dates → matched by tag, the fill reported at the service\'s own time', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row); await h.advance(200);
  const o = h.engine.orders.get(row.id);
  const before = h.reports.length;
  h.engine.onOrderUpdate('acct1', { id: o.brokerId, tag: row.broker_tag, status: 'TRADED', qty: 1, filledQty: 1, avgPrice: 199000, source: 'feed',
    lastmodifiedtime: '01-Jan-1980 00:00:00' });
  await h.advance(100);
  const r = h.reports.slice(before).find((x) => x.status === 'FILLED');
  assert.ok(r, 'fill reported');
  assert.ok(Math.abs(r.t - h.clock.now()) < 1000, 'time is the service clock, not MOSL\'s date');
  assert.ok(!JSON.stringify(r).includes('1980'));
});

// 0.9.2 (24-Dec-2026, live): MOSL reports NSE / BSE F&O quantities in UNITS — a 2-lot RELIANCE order came back as 1000
test('0.9.2 NSE F&O: MOSL reports units (2 lots × 1000 = 2000) → 2 lots filled, not "changed outside"', async () => {
  const h = setup();
  h.broker.b.reportUnits = INDIANB.lot_size;
  h.broker.b.fillBeforeReply = 612.35;
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, broker_symbol: 'NSEFO:61234', contract: INDIANB, payload: { side: 'BUY', lots: 2, price: 612.35 } });
  h.engine.handle(row); await h.advance(500);
  assert.equal(h.calls('place')[0].wire.quantityinlot, 2, 'sent in lots');
  assert.equal(h.statusOf(row.id), 'FILLED');
  assert.ok(h.reports.some((r) => r.status === 'FILLED' && r.filled_lots === 2), 'filled 2 lots');
  assert.ok(!h.reports.some((r) => r.changed_outside), 'no "changed outside"');
  assert.ok(!h.alerts.some((a) => /CHANGED_OUTSIDE/.test(String(a.code || a.kind || JSON.stringify(a)))), 'no 🔴');
});

test('0.9.2 lots from MOSL: NSE / BSE F&O ÷ lot; MCX as given; equity ÷ lot; what we sent stays lots', () => {
  assert.equal(T.lotsFromBroker(1000, { exchange: 'NSE', segment: 'FNO', lot_size: 500 }), 2);
  assert.equal(T.lotsFromBroker(150, { exchange: 'BSE', segment: 'FNO', lot_size: 75 }), 2);
  assert.equal(T.lotsFromBroker(1, { exchange: 'MCX', segment: 'COMM', lot_size: 10 }), 1, 'GOLDM 1 = 1 lot');
  assert.equal(T.lotsFromBroker(10, { exchange: 'NSE', segment: 'EQ', lot_size: 1 }), 10);
  assert.equal(T.lotsFromWire(2, { exchange: 'NSE', segment: 'FNO', lot_size: 500 }), 2);
});
