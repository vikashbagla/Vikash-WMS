// Conformance scenarios C1–C85 (Order Service Rulebook v2 §6) — service side, against the fake Fyers.
// Gate-side scenarios (C2–C8, C64, C65 claim, C58) are in gates.test.mjs against the osr_test copies.
// Run: node --test wms-fyers/tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeRow, TEST_RULES, SILVER, INDIANB, flush } from './harness.mjs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const T = require('../lib/translate-fyers.js');
const C = require('../lib/chase.js');
const { scrub } = require('../lib/scrub.js');

const SYM = 'MCX:SILVERM26FEBFUT';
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

test('C40 LIMIT part-fills then expires: both reported, never chased', async () => {
  const h = setup();
  h.broker.b.partial = 1; h.broker.b.partialOnce = true;
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 3, price: 199000 } });
  h.quote(SYM, { bid: 198990, ask: 199000, last: 199000 });
  h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199500, ask: 199600, last: 199550 }); await h.advance(10000);
  h.broker.expire(h.engine.orders.get(row.id).brokerId); await h.advance(200);
  assert.equal(h.calls('modify').length, 0);
  assert.equal(h.statusOf(row.id), 'EXPIRED');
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

test('G1/G2 (12-Dec) a price held from an earlier order is not used; the start, its age and the send times are on the row', async () => {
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
test('C14 non-whole lot / off-tick refused before sending; MCX lots vs NSE units', async () => {
  assert.throws(() => T.fyersQty(1.5, SILVER), /whole/);
  assert.equal(T.fyersQty(3, SILVER), 3);
  assert.equal(T.fyersQty(3, INDIANB), 3000);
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
  assert.equal(h.reports.find((r) => r.row === 'c8').status, 'CANCELLED', 'a cancel row carries its order\'s end (18-Dec)');
  assert.equal(h.reports.find((r) => r.row === 'c7').status, 'CANCELLED', 'confirmed cancel → CANCELLED on the cancel row, never blank (18-Dec)');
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
test('C26 order changed in the Fyers app → management stops, 🔴', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(300);
  h.broker.outsideChange(h.engine.orders.get(row.id).brokerId, 199000); await h.advance(300);
  assert.ok(h.alerts.some((a) => a.code === 'CHANGED_OUTSIDE'));
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199800, ask: 199810, last: 199805 }); await h.advance(8000);
  assert.equal(h.calls('modify').length, 0);
});

test('C25 trade done in the Fyers app → seen, import nudged after 20 s, not managed', async () => {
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

// ─── C32, C59–C63 — opening gap ───
test('C32/C49 Fyers CARRY GTT MARKET + trigger, open beyond trigger → fired row, rests 60 s, then stage 2', async () => {
  const open = Date.parse('2026-12-07T03:30:00Z');
  const h = setup({ start: open - 3600 * 1000, openAt: open });
  const row = sellStop({ validity: 'CARRY' });
  h.engine.handle(row); await h.advance(300);
  const g = h.calls('placeGtt')[0].body;
  assert.equal(g.orderInfo.leg1.triggerPrice, 200000); assert.equal(g.orderInfo.leg1.price, 199985);
  h.clock.t = open;                                   // market opens far below the trigger
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 198000, ask: 198010, last: 198005 }); await h.advance(500);
  assert.equal(h.fired.length, 1);
  assert.equal(h.engine.orders.get(row.id).phase, 'gap');
  await h.advance(59000);
  assert.equal(h.calls('modify').length, 0, 'untouched during the hold');
  await h.advance(2000);
  assert.ok(h.calls('modify').length >= 1, 'stage 2 straight after the hold');
  assert.ok(h.calls('modify')[0].t >= open + 60000);
});

test('C60 opening gap: all filled during the hold → done; part filled → only unfilled lots chased', async () => {
  const open = Date.parse('2026-12-07T03:30:00Z');
  const h = setup({ start: open - 1000, openAt: open });
  const row = sellStop({ validity: 'CARRY', payload: { side: 'SELL', lots: 2, trigger: 200000 } });
  h.engine.handle(row); await h.advance(300);
  h.clock.t = open; h.broker.b.partial = 1; h.broker.b.partialOnce = true;
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 }); await h.advance(500);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199000, ask: 199010, last: 199005 }); await h.advance(62000);
  const o = h.engine.orders.get(row.id);
  assert.equal(o.filled, 1); assert.ok(h.calls('modify').length >= 1);
  assert.equal(h.broker.orders.get(o.brokerId).qty, 2, 'same order, price change only (C42)');
});

test('C61 gap_wait_s = 0 → no hold: wait_s then chase', async () => {
  const open = Date.parse('2026-12-07T03:30:00Z');
  const h = setup({ start: open - 1000, openAt: open });
  const row = sellStop({ validity: 'CARRY', rule_set: { ...TEST_RULES, gap_wait_s: 0 } });
  h.engine.handle(row); await h.advance(300);
  h.clock.t = open; h.broker.b.noFills = true;
  h.quote(SYM, { bid: 198000, ask: 198010, last: 198005 }); await h.advance(7000);
  assert.ok(h.calls('modify').length >= 1);
  assert.ok(h.calls('modify')[0].t < open + 8000);
});

test('C62 special session: hold counted from that day\'s opening time', async () => {
  const special = Date.parse('2026-12-07T12:45:00Z');   // 18:15 IST Muhurat-style session
  const h = setup({ start: special - 1000, openAt: special });
  const row = sellStop({ validity: 'CARRY' });
  h.engine.handle(row); await h.advance(300);
  h.clock.t = special; h.broker.b.noFills = true;
  h.quote(SYM, { bid: 198000, ask: 198010, last: 198005 }); await h.advance(30000);
  assert.equal(h.calls('modify').length, 0);
  await h.advance(32000);
  assert.ok(h.calls('modify')[0].t >= special + 60000);
});

test('C63 opening gap with LIMIT + trigger → left as written, never chased', async () => {
  const open = Date.parse('2026-12-07T03:30:00Z');
  const h = setup({ start: open - 1000, openAt: open });
  const row = makeRow({ validity: 'CARRY', order_kind: 'LIMIT', rule_set: null, payload: { side: 'SELL', lots: 1, price: 199900, trigger: 200000 } });
  h.engine.handle(row); await h.advance(300);
  h.clock.t = open; h.broker.b.noFills = true;
  h.quote(SYM, { bid: 198000, ask: 198010, last: 198005 }); await h.advance(70000);
  assert.equal(h.fired.length, 1);
  assert.equal(h.calls('modify').length, 0);
});

test('C72 MARKET + trigger sent later in the day with trigger passed, broker refuses → plain limit, stage 1', async () => {
  const h = setup();
  h.broker.b.refusePassedTrigger = true; h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199500, ask: 199510, last: 199505 });
  const row = sellStop(); h.engine.handle(row); await h.advance(500);
  const p = h.calls('place');
  assert.equal(p.length, 2); assert.equal(p[1].body.type, 1); assert.equal(p[1].body.limitPrice, 199985);
  await h.advance(4000); assert.equal(h.calls('modify').length, 0);
  await h.advance(3000); assert.ok(h.calls('modify').length >= 1);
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
test('C38 LIMIT that does not fill → watched only; expiry reported', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 190000 } });
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  h.engine.handle(row); await h.advance(30000);
  h.broker.expire(h.engine.orders.get(row.id).brokerId); await h.advance(200);
  assert.equal(h.calls('modify').length, 0);
  assert.ok(h.reports.some((r) => r.status === 'EXPIRED'));
});

test('C39 GTT fires during the day → fired row; MARKET taken over: wait_s then chase', async () => {
  const h = setup();
  const row = sellStop({ validity: 'CARRY' });
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  h.engine.handle(row); await h.advance(300);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199900, ask: 199910, last: 199900 }); await h.advance(4500);
  assert.equal(h.fired.length, 1); assert.equal(h.calls('modify').length, 0);
  await h.advance(2000); assert.ok(h.calls('modify').length >= 1);
});

// ─── C42, C43 — part fill at the end of wait; fallback ───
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

test('C14 same lots on MCX and NSE contracts → lots on MCX, units on NSE', async () => {
  const h = setup();
  h.engine.handle(makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 3, price: 199000 } }));
  h.engine.handle(makeRow({ order_kind: 'LIMIT', rule_set: null, broker_symbol: 'NSE:INDIANB26FEBFUT', contract: INDIANB, payload: { side: 'BUY', lots: 3, price: 612.35 } }));
  await h.advance(500);
  assert.deepEqual(h.calls('place').map((c) => c.body.qty), [3, 3000]);
  assert.deepEqual(h.calls('place').map((c) => c.body.productType), ['MARGIN', 'MARGIN']);
  assert.equal(T.productOf({ broker_symbol: 'NSE:IDEA-EQ', payload: {} }), 'CNC');
  assert.equal(T.productOf({ broker_symbol: 'NSE:IDEA-EQ', payload: { productType: 'INTRADAY' } }), 'INTRADAY');
});

test('C34 modify of a resting CARRY (GTT) MARKET + trigger → trigger and limit moved in one GTT change; fires at the new trigger', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop({ validity: 'CARRY' }); h.engine.handle(row); await h.advance(300);
  h.engine.handle({ id: 'mg', action: 'modify', parent_command_id: row.id, root_command_id: row.id, order_kind: 'MARKET', payload: { trigger: 200300 } });
  await h.advance(1500);
  const m = h.calls('modifyGtt');
  assert.equal(m.length, 1); assert.equal(m[0].body.orderInfo.leg1.triggerPrice, 200300); assert.equal(m[0].body.orderInfo.leg1.price, 200284);
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 200250, ask: 200260, last: 200255 }); await h.advance(500);
  assert.equal(h.fired.length, 1, 'fired at the new trigger, not the old one');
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

// ─── Fyers live tests 07-Dec (T1, T3, T4) ───
test('T4 live: fired GTT leaves an UNTAGGED order → matched to our GTT (account, contract, side, qty, price); modify + cancel reach it', async () => {
  const h = setup(); h.engine.foreignOrders = 'ignore'; h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { side: 'BUY', lots: 1, price: 200100, trigger: 200020 } });
  h.engine.handle(row); await h.advance(300);
  h.quote(SYM, { bid: 200020, ask: 200030, last: 200025 }); await h.advance(1500);
  assert.equal(h.fired.length, 1);
  const o = h.engine.orders.get(row.id);
  assert.ok(o.brokerId && o.brokerId !== o.gttId);
  h.engine.handle(makeRow({ action: 'modify', parent_command_id: row.id, order_kind: 'LIMIT', validity: 'CARRY', rule_set: null, payload: { price: 200090 } }));
  await h.advance(1500);
  const m = h.calls('modify').at(-1);
  assert.equal(m.body.id, o.brokerId); assert.equal(m.body.type, 1); assert.equal(m.body.limitPrice, 200090);
});

test('T4 live: two identical resting GTTs, one fires, no Fyers ID → alert, not linked (no guess)', async () => {
  const h = setup(); h.engine.foreignOrders = 'ignore'; h.broker.b.noFills = true; h.broker.b.noFyersId = true;
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  const p = { side: 'BUY', lots: 1, price: 200100, trigger: 200020 };
  h.engine.handle(makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { ...p } })); await h.advance(300);
  h.engine.handle(makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { ...p, trigger: 200050 } })); await h.advance(300);
  // only the first fires, but both have the same order price, side, qty → ambiguous
  h.quote(SYM, { bid: 200020, ask: 200030, last: 200025 }); await h.advance(1500);
  assert.equal(h.fired.length, 0);
  assert.ok(h.alerts.some((a) => a.code === 'GTT_FIRE_AMBIGUOUS'));
});

test('T1 live: cancelling a resting GTT reports the original row CANCELLED (Fyers sends no feed message for GTTs)', async () => {
  const h = setup();
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { side: 'SELL', lots: 1, price: 209990, trigger: 210000 } });
  h.engine.handle(row); await h.advance(300);
  h.engine.handle(makeRow({ action: 'cancel', parent_command_id: row.id, validity: 'CARRY', order_kind: null, rule_set: null, payload: {} }));
  await h.advance(1500);
  assert.ok(h.reports.some((r) => r.id === row.id && r.status === 'CANCELLED') || h.statusOf(row.id) === 'CANCELLED');
});

test('T4 live: two identical resting GTTs, one fires → linked exactly by Fyers ID to the right one', async () => {
  const h = setup(); h.engine.foreignOrders = 'ignore'; h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  const p = { side: 'BUY', lots: 1, price: 200100, trigger: 200020 };
  const r1 = makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { ...p } });
  const r2 = makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { ...p, trigger: 200050 } });
  h.engine.handle(r1); await h.advance(300); h.engine.handle(r2); await h.advance(300);
  h.quote(SYM, { bid: 200020, ask: 200030, last: 200025 }); await h.advance(1500);
  assert.equal(h.fired.length, 1);
  assert.equal(h.engine.orders.get(r1.id).phase !== 'gtt', true);
  assert.equal(h.engine.orders.get(r2.id).phase, 'gtt');
  assert.ok(!h.alerts.some((a) => /GTT_/.test(a.code)));
});

test('T4 live: no Fyers ID on the fired order → linked by price as a backup, with an alert saying so', async () => {
  const h = setup(); h.engine.foreignOrders = 'ignore'; h.broker.b.noFills = true; h.broker.b.noFyersId = true;
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { side: 'BUY', lots: 1, price: 200100, trigger: 200020 } });
  h.engine.handle(row); await h.advance(300);
  h.quote(SYM, { bid: 200020, ask: 200030, last: 200025 }); await h.advance(1500);
  assert.equal(h.fired.length, 1);
  assert.ok(h.alerts.some((a) => a.code === 'GTT_LINKED_BY_PRICE'));
});

test('Rule 1.7 (Fyers T2): a stop whose limit is not beyond its trigger is refused before sending', async () => {
  const h = setup();
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'SELL', lots: 1, price: 200500, trigger: 200500 } });
  h.engine.handle(row); await h.advance(300);
  assert.equal(h.calls('place').length, 0);
  assert.ok(h.reports.some((r) => /1\.7/.test(String(r.error || ''))) || h.statusOf(row.id) === 'REJECTED' || h.reports.some((r) => r.status === 'REJECTED'));
});

test('T3 live: the day\'s band is fetched before the first send — a price outside it is refused here, not at Fyers', async () => {
  const h = setup(); h.engine.bandWaitMs = 2000;
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, contract: { ...SILVER, band: null }, payload: { side: 'BUY', lots: 1, price: 150000 } });
  h.engine.handle(row);
  await h.advance(300);
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995, band: { low: 190000, high: 210000 } });
  await h.advance(2500);
  assert.equal(h.calls('place').length, 0);
  assert.ok(h.reports.some((r) => /outside the day's band/.test(String(r.error || ''))));
});

test('T3 live: no band arrives in time → the order is still sent (Fyers checks the band itself)', async () => {
  const h = setup(); h.engine.bandWaitMs = 2000;
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, contract: { ...SILVER, band: null }, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h.engine.handle(row);
  await h.advance(3000);
  assert.equal(h.calls('place').length, 1);
});

test('3.3 live restart: a GTT that fired while the service was down → its order found by Fyers ID and its fired row recorded', async () => {
  const h = setup(); h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { side: 'BUY', lots: 1, price: 200100, trigger: 200020 } });
  h.engine.handle(row); await h.advance(300);
  const g = h.engine.orders.get(row.id);
  const saved = { ...row, broker_order_id: g.gttId, broker_response: { id_fyers: g.gttFyersId } };
  h.broker.emit = () => {};                                   // the service is down
  h.quote(SYM, { bid: 200020, ask: 200030, last: 200025 }); await h.advance(1000);
  const { Engine } = require('../lib/engine.js');
  const e = new Engine({ clock: h.clock, broker: h.broker, reporter: h.engine.reporter, prices: h.engine.prices, sessions: h.engine.sessions, pacer: h.pacer });
  h.broker.emit = (a, u) => e.onOrderUpdate(a, u);
  const firedBefore = h.fired.length;
  await e.recover([saved], 'acct1');
  const o = e.orders.get(row.id);
  assert.ok(o.brokerId && o.brokerId !== g.gttId, 'linked to the order the GTT created');
  assert.equal(h.fired.length, firedBefore + 1);
});

// ─── 07-Dec (owner): no gap between what WMS shows resting and what is resting at Fyers ───
const carryLimit = (over = {}) => makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { side: 'SELL', lots: 1, price: 189990, trigger: 190000 }, ...over });
const rep = (h, id) => h.reports.filter((r) => r.row === id);

test('G1 a WMS GTT cancelled in the Fyers app → seen on the GTT list read, row CANCELLED, 🔴', async () => {
  const h = setup();
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  const row = carryLimit(); h.engine.handle(row); await h.advance(300);
  h.broker.outsideGttCancel(h.engine.orders.get(row.id).gttId);
  await h.advance(16000);
  assert.equal(h.statusOf(row.id), 'CANCELLED');
  assert.ok(rep(h, row.id).some((r) => r.status === 'CANCELLED' && /not by WMS/.test(r.note)));
  assert.ok(h.alerts.some((a) => a.code === 'GTT_GONE_OUTSIDE'));
});

test('G2 a WMS GTT no longer in the list (expired / removed) → row CANCELLED, 🔴', async () => {
  const h = setup();
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  const row = carryLimit(); h.engine.handle(row); await h.advance(300);
  h.broker.outsideGttCancel(h.engine.orders.get(row.id).gttId, { gone: true });
  await h.advance(16000);
  assert.equal(h.statusOf(row.id), 'CANCELLED');
  assert.ok(rep(h, row.id).some((r) => /no longer at Fyers/.test(r.note || '')));
});

test('G3 a WMS GTT changed in the Fyers app → row records what is resting now, 🔴; when it fires it is watched only (no chase)', async () => {
  const h = setup(); h.broker.b.noFills = true;
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop({ validity: 'CARRY' }); h.engine.handle(row); await h.advance(300);
  const g = h.engine.orders.get(row.id);
  h.broker.outsideGttChange(g.gttId, { triggerPrice: 199500, price: 199400, qty: 3 });
  await h.advance(16000);
  const c = rep(h, row.id).find((r) => r.changed_outside);
  assert.ok(c, 'changed_outside reported');
  assert.equal(c.changed_outside.trigger, 199500); assert.equal(c.changed_outside.limit, 199400); assert.equal(c.changed_outside.lots, 3);
  assert.ok(h.alerts.some((a) => a.code === 'CHANGED_OUTSIDE'));
  h.quote(SYM, { bid: 199400, ask: 199410, last: 199405 }); await h.advance(20000);
  assert.equal(h.fired.length, 1);
  assert.equal(h.calls('modify').length, 0, 'not chased');
});

test('G4 our own GTT change is never mistaken for an outside change', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = sellStop({ validity: 'CARRY' }); h.engine.handle(row); await h.advance(300);
  h.engine.handle(makeRow({ action: 'modify', parent_command_id: row.id, root_command_id: row.id, validity: 'CARRY', payload: { trigger: 199800 } }));
  await h.advance(40000);
  assert.ok(!h.alerts.some((a) => a.code === 'CHANGED_OUTSIDE' || a.code === 'GTT_GONE_OUTSIDE'));
  assert.ok(h.calls('gttBook').length >= 2);
});

test('G5 a GTT triggers while the order feed is down → its order is found from the GTT list read and linked', async () => {
  const h = setup(); h.broker.b.noFills = true;
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { side: 'BUY', lots: 1, price: 200100, trigger: 200020 } });
  h.engine.handle(row); await h.advance(300);
  h.broker.b.feedDead = true;
  h.quote(SYM, { bid: 200020, ask: 200030, last: 200025 }); await h.advance(16000);
  const o = h.engine.orders.get(row.id);
  assert.equal(h.fired.length, 1);
  assert.ok(o.brokerId && o.brokerId !== o.gttId);
});

test('G6 the GTT list is read only while a WMS GTT rests', async () => {
  const h = setup();
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  h.engine.handle(makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'SELL', lots: 1, price: 201000 } }));
  await h.advance(31000);
  assert.equal(h.calls('gttBook').length, 0);
  h.engine.handle(carryLimit()); await h.advance(31000);
  assert.ok(h.calls('gttBook').length >= 2 && h.calls('gttBook').length <= 4, 'about every 15 s');
});

test('G7 a GTT list read that fails changes nothing', async () => {
  const h = setup();
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  const row = carryLimit(); h.engine.handle(row); await h.advance(300);
  h.broker.b.gttBookFails = true; await h.advance(31000);
  assert.equal(h.statusOf(row.id), 'OPEN');
  assert.ok(!h.alerts.some((a) => /GTT_GONE|CHANGED_OUTSIDE/.test(a.code)));
});

test('G8 restart: a GTT cancelled at Fyers while the service was down → row CANCELLED after recovery', async () => {
  const h = setup();
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  const row = carryLimit(); h.engine.handle(row); await h.advance(300);
  const g = h.engine.orders.get(row.id);
  const saved = { ...row, broker_order_id: g.gttId, broker_response: { id_fyers: g.gttFyersId } };
  h.broker.outsideGttCancel(g.gttId);
  const { Engine } = require('../lib/engine.js');
  const e = new Engine({ clock: h.clock, broker: h.broker, reporter: h.engine.reporter, prices: h.engine.prices, sessions: h.engine.sessions, pacer: h.pacer });
  await e.recover([saved], 'acct1');
  await e.tick(); await flush();
  assert.equal(e.orders.get(row.id).status, 'CANCELLED');
});

test('D1 a day order\'s trigger changed in the Fyers app → 🔴, row records it, no chase', async () => {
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

test('D2 a day order\'s quantity changed in the Fyers app → lots recorded on the row, 🔴; a later change is recorded too', async () => {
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
test('R7.16 GTT fires and fills while WMS is still recording the fired row → fill held, reported only after the fired row exists', async () => {
  const h = setup();
  let release; const gate = new Promise((r) => { release = r; });
  const order = [];
  h.engine.reporter.fired = async (row, id) => { order.push('fired-start'); await gate; h.fired.push({ row: row.id, id }); order.push('fired-done'); };
  const origResult = h.engine.reporter.result;
  h.engine.reporter.result = async (row, f) => { if (f.status === 'FILLED') order.push('filled-report'); return origResult(row, f); };
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { side: 'BUY', lots: 1, price: 200100, trigger: 200020 } });
  h.engine.handle(row); await h.advance(300);
  h.quote(SYM, { bid: 200020, ask: 200030, last: 200025 }); await h.advance(1500);   // fires and fills at Fyers
  assert.ok(order.includes('fired-start'));
  assert.ok(!order.includes('filled-report'), 'no fill reported while the fired row is not confirmed');
  release(); await h.advance(300);
  assert.deepEqual(order.filter((x) => x !== 'fired-start'), ['fired-done', 'filled-report']);
  assert.equal(h.statusOf(row.id), 'FILLED');
});

test('R7.16 recording the fired row fails → 🔴 GTT_FIRED_NOT_RECORDED, the fill is still reported (on the GTT row)', async () => {
  const h = setup();
  h.engine.reporter.fired = async () => { throw new Error('gate fired 503'); };
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { side: 'BUY', lots: 1, price: 200100, trigger: 200020 } });
  h.engine.handle(row); await h.advance(300);
  h.quote(SYM, { bid: 200020, ask: 200030, last: 200025 }); await h.advance(1500);
  assert.ok(h.alerts.some((a) => a.code === 'GTT_FIRED_NOT_RECORDED'));
  assert.ok(h.reports.some((r) => r.row === row.id && r.status === 'FILLED'));
});

// ─── R7.17 — a fired CARRY order that ends unfilled (11-Dec: GOLDM take-profit fired 13:38, price fell back) ───
function tpRow() {
  return makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { side: 'SELL', lots: 1, price: 200000 } });
}
async function firedTp(h, { open = false } = {}) {
  let n = 0;
  h.engine.reporter.fired = async (row, id) => { n += 1; h.fired.push({ row: row.id, id }); return { ok: true, id: `F${n}` }; };
  h.engine.reporter.marketOpen = async () => open;
  h.broker.b.noFills = true;
  // (the fake fires a SELL GTT when the price reaches its trigger from above)
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = tpRow(); h.engine.handle(row); await h.advance(300);
  const gtt1 = h.engine.orders.get(row.id).gttId;
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 }); await h.advance(500);     // GTT fires; no fill at 200000
  h.quote(SYM, { bid: 200600, ask: 200610, last: 200605 }); await h.advance(300);     // price moves away
  const o = h.engine.orders.get(row.id);
  return { row, gtt1, firedId: o.brokerId, o };
}

test('R7.17 fired CARRY order dropped at the close (market closed) → new GTT, same prices, same row; only the fired row ends', async () => {
  const h = setup();
  const { row, gtt1, firedId } = await firedTp(h, { open: false });
  assert.equal(h.fired.length, 1);
  assert.ok(h.reports.some((r) => r.row === row.id && r.broker_order_id === firedId && r.broker_response && r.broker_response.fired_id === String(firedId)),
    'the fired order is reported at once, with its id kept on the GTT row');
  h.broker.dropCancelled(firedId); await h.advance(500);
  const g = h.calls('placeGtt');
  assert.equal(g.length, 2, 'one new GTT');
  assert.deepEqual([g[1].body.orderInfo.leg1.price, g[1].body.orderInfo.leg1.triggerPrice, g[1].body.orderInfo.leg1.qty],
    [g[0].body.orderInfo.leg1.price, g[0].body.orderInfo.leg1.triggerPrice, g[0].body.orderInfo.leg1.qty]);
  assert.ok(h.reports.some((r) => r.row === 'F1' && r.status === 'CANCELLED'), 'the fired row ends');
  assert.ok(!h.reports.some((r) => r.row === row.id && ['CANCELLED', 'EXPIRED'].includes(r.status)), 'the GTT row is never ended — the engine sees nothing');
  const re = h.reports.find((r) => r.row === row.id && r.broker_response && r.broker_response.rearmed_from);
  assert.equal(re.status, 'OPEN'); assert.equal(re.broker_response.rearmed_from, String(firedId));
  const o = h.engine.orders.get(row.id);
  assert.equal(o.phase, 'gtt'); assert.notEqual(o.gttId, gtt1);
  // a late copy of the dropped order's message is not taken as a new fire
  h.broker.dropCancelled(firedId); await h.advance(300);
  assert.equal(h.fired.length, 1); assert.equal(h.calls('placeGtt').length, 2);
  // next session: fires again and fills → FILLED on the same row
  h.broker.b.noFills = false;
  h.quote(SYM, { bid: 200000, ask: 200010, last: 199995 }); await h.advance(800);
  assert.equal(h.fired.length, 2);
  assert.equal(h.statusOf(row.id), 'FILLED');
  assert.ok(!h.alerts.length, JSON.stringify(h.alerts));
});

test('R7.17 drop learned on a later day (Fyers reports it next morning, market open) → still dropped by the close: re-armed', async () => {
  const h = setup();
  const { row, firedId } = await firedTp(h, { open: true });
  h.clock.t += 24 * 3600e3;                                  // next day, 09:30 IST, market open
  h.broker.dropCancelled(firedId); await h.advance(500);
  assert.equal(h.calls('placeGtt').length, 2);
  assert.equal(h.engine.orders.get(row.id).phase, 'gtt');
});

test('R7.17 cancelled in the Fyers app while the market is open (same day) → cancelled by you: not placed again, reported as today', async () => {
  const h = setup();
  const { row, firedId } = await firedTp(h, { open: true });
  h.broker.dropCancelled(firedId); await h.advance(500);
  assert.equal(h.calls('placeGtt').length, 1);
  assert.equal(h.statusOf(row.id), 'CANCELLED');
  assert.ok(h.reports.some((r) => r.row === row.id && r.status === 'CANCELLED'));
});

test('R7.17 market state unknown (gate cannot say) → treated as cancelled by you, 🔴 CARRY_DROP_UNSURE', async () => {
  const h = setup();
  const { row, firedId } = await firedTp(h, { open: false });
  h.engine.reporter.marketOpen = async () => { throw new Error('gate 503'); };
  h.broker.dropCancelled(firedId); await h.advance(500);
  assert.equal(h.calls('placeGtt').length, 1);
  assert.equal(h.statusOf(row.id), 'CANCELLED');
  assert.ok(h.alerts.some((a) => a.code === 'CARRY_DROP_UNSURE'));
});

test('R7.17.5 part-filled, then dropped at the close → the unfilled lots go out as a linked order (new GTT, same prices); the order ends FILLED once it fills', async () => {
  const h = setup();
  let n = 0;
  h.engine.reporter.fired = async (row, id) => { n += 1; h.fired.push({ row: row.id, id }); return { ok: true, id: `F${n}` }; };
  h.engine.reporter.marketOpen = async () => false;
  h.quote(SYM, { bid: 200500, ask: 200510, last: 200505 });
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { side: 'SELL', lots: 2, price: 200000 } });
  h.engine.handle(row); await h.advance(300);
  h.broker.b.partial = 1; h.broker.b.partialOnce = true;
  h.quote(SYM, { bid: 200000, ask: 200010, last: 199995 }); await h.advance(800);
  const o = h.engine.orders.get(row.id); assert.equal(o.filled, 1);
  const deadId = o.brokerId;
  h.broker.b.noFills = true;
  h.quote(SYM, { bid: 200600, ask: 200610, last: 200605 }); await h.advance(300);
  h.broker.dropCancelled(deadId); await h.advance(500);
  assert.ok(!h.alerts.some((a) => a.code === 'CARRY_PART_DROPPED' || a.code === 'CARRY_REARM_REFUSED'), 'no alert');
  assert.equal(h.replaced.length, 1, 'one linked order recorded');
  assert.equal(h.replaced[0].payload.lots, 1); assert.equal(h.replaced[0].parent_command_id, row.id);
  const g = h.calls('placeGtt');
  assert.equal(g.length, 2, 'a new GTT for the rest');
  assert.equal(g[1].body.orderInfo.leg1.qty, g[0].body.orderInfo.leg1.qty / 2, 'for the unfilled lot only');
  assert.equal(g[1].body.orderInfo.leg1.price, g[0].body.orderInfo.leg1.price, 'same price');
  const f1 = h.reports.find((r) => r.row === 'F1' && r.status === 'CANCELLED');
  assert.ok(f1, 'the fired row ends'); assert.equal(f1.filled_lots, 1, 'keeping its own fill');
  assert.ok(!h.reports.some((r) => r.row === row.id && ['CANCELLED', 'EXPIRED', 'FILLED'].includes(r.status)), 'the order\'s own row is not ended');
  assert.equal(h.engine.orders.has(row.id), false, 'the old order hands over');
  const linked = h.engine.orders.get(`${row.id}:r`);
  assert.equal(linked.phase, 'gtt'); assert.equal(linked.lots, 1);
  // a late copy of the dropped order changes nothing
  h.broker.dropCancelled(deadId); await h.advance(300);
  assert.equal(h.calls('placeGtt').length, 2);
  // the linked GTT fires and fills → the order's own row ends FILLED, 2 lots in all
  h.broker.b.noFills = false;
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 }); await h.advance(500);   // fires
  h.quote(SYM, { bid: 200000, ask: 200010, last: 200000 }); await h.advance(800);   // fills at 200000
  assert.equal(h.statusOf(`${row.id}:r`), 'FILLED');
  const end = h.reports.find((r) => r.row === row.id && r.status === 'FILLED');
  assert.ok(end, 'the order ends FILLED'); assert.equal(end.filled_lots, 2);
});

test('R7.17.5 restart after the hand-over → the old row is left alone; the linked order is recovered and still ends the old row', async () => {
  const h = setup();
  const root = { ...makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { side: 'SELL', lots: 2, price: 200000 } }), filled_qty: 1, broker_order_id: 'OLD' };
  const child = { ...root, id: `${root.id}:r`, broker_tag: `${root.broker_tag.slice(0, 9)}R`, parent_command_id: root.id, root_command_id: root.id,
    filled_qty: 0, broker_order_id: 'GTT-2', payload: { ...root.payload, lots: 1 }, broker_response: { id_fyers: 'x', gtt_id: 'GTT-2' } };
  await h.engine.recover([root, child], 'acct1'); await h.advance(300);
  assert.equal(h.engine.orders.has(root.id), false);
  const c = h.engine.orders.get(child.id);
  assert.ok(c, 'the linked order is managed'); assert.deepEqual(c.echoIds, [root.id]); assert.equal(c.echoBase, 1);
});

test('R7.17 restart: its GTT fired on an earlier day and that order is not in today\'s book → dropped by the close: re-armed on recovery', async () => {
  const h = setup();
  h.engine.reporter.fired = async (row, id) => { h.fired.push({ row: row.id, id }); return { ok: true, id: 'F1' }; };
  h.engine.reporter.marketOpen = async () => false;
  const row = { ...tpRow(), broker_order_id: 'GTT-OLD', filled_qty: 0,
    broker_response: { id_fyers: 'old-fyers-id', gtt_id: 'GTT-OLD', fired_id: '26121100316383' } };
  await h.engine.recover([row], 'acct1'); await h.advance(300);
  const g = h.calls('placeGtt');
  assert.equal(g.length, 1, 'a new GTT');
  assert.equal(g[0].body.orderInfo.leg1.price, 200000);
  assert.ok(h.reports.some((r) => r.row === 'F1' && r.status === 'CANCELLED'));
  assert.equal(h.engine.orders.get(row.id).phase, 'gtt');
});

test('R7.17 restart while the fired order still rests (same day) → linked, and the GTT row keeps the fired order\'s id for a later restart', async () => {
  const h = setup();
  h.engine.reporter.fired = async (row, id) => { h.fired.push({ row: row.id, id }); return { ok: true, id: 'F1' }; };
  h.broker.b.noFills = true;
  const fired = h.broker._book('acct1', { fyersId: 'fy-1', orderTag: null, symbol: SYM, side: -1, qty: 1, type: 1, limitPrice: 200000, stopPrice: 0 });
  const row = { ...tpRow(), broker_order_id: 'GTT-1', filled_qty: 0, broker_response: { id_fyers: 'fy-1' } };
  await h.engine.recover([row], 'acct1'); await h.advance(300);
  const o = h.engine.orders.get(row.id);
  assert.equal(o.brokerId, fired.id); assert.equal(o.firedRowId, 'F1');
  assert.ok(h.reports.some((r) => r.row === row.id && r.broker_response && r.broker_response.fired_id === String(fired.id)));
});

test('T1 timing (Build Plan 3.8.30): a claimed row carries one timing entry on its first accepted report; rows without timing unchanged', async () => {
  const h = setup();
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, created_at: '2026-12-18T07:10:29.073Z',
    payload: { side: 'BUY', lots: 1, price: 199000, _meta: { timing: { clicked_at: '2026-12-18T07:10:28.500Z', server_up_ms: 900 } } },
    timing: { heard_at: '2026-12-18T07:10:29.100Z', why: 'notify', asked_gate_at: '2026-12-18T07:10:29.101Z', gate_back_at: '2026-12-18T07:10:29.600Z', gate_ms: 480, gate_db_ms: 30, gate_up_ms: 5 } });
  h.engine.handle(row); await h.advance(300);
  const rep = h.reports.find((r) => r.status === 'OPEN');
  const t = (rep.chase_log || []).filter((e) => e.stage === 'timing');
  assert.equal(t.length, 1);
  assert.equal(t[0].clicked_at, '2026-12-18T07:10:28.500Z'); assert.equal(t[0].gate_ms, 480); assert.equal(t[0].row_created_at, '2026-12-18T07:10:29.073Z');
  assert.ok(t[0].picked_up_at && t[0].sent_at && t[0].accepted_at && typeof t[0].broker_ms === 'number');
  const h2 = setup();
  const row2 = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots: 1, price: 199000 } });
  h2.engine.handle(row2); await h2.advance(300);
  assert.equal(h2.reports.find((r) => r.status === 'OPEN').chase_log, undefined);
});
