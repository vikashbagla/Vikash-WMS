// R7.18 (28-Dec-2026): fill price travels with its lot count; an order ending with fills is reported with the
// broker's FINAL average read once from the order book (28-Dec PNBHOUSING roll: 12 lots reported with the average
// of the first 4 trades).
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeRow, flush } from './harness.mjs';

const SYM = 'MCX:458305';
async function resting(h, lots = 3) {
  h.quote(SYM, { bid: 199400, ask: 199500, last: 199450 });          // away from the limit: the order rests
  const row = makeRow({ order_kind: 'LIMIT', rule_set: null, payload: { side: 'BUY', lots, price: 199000 } });
  h.engine.handle(row); await h.advance(300);
  const o = h.engine.orders.get(row.id);
  assert.equal(o.status, 'OPEN');
  return { row, o, b: h.broker.orders.get(o.brokerId) };
}
const msg = (o, row, f) => ({ id: o.brokerId, tag: row.broker_tag, limitPrice: 199000, source: 'feed', ...f });

test('R7.18 feed average lags the lot count → the final report carries the book\'s average', async () => {
  const h = setup();
  const { row, o, b } = await resting(h);
  h.engine.onOrderUpdate('acct1', msg(o, row, { status: 'Partial', qty: 3, filledQty: 1, avgPrice: 198990 }));
  Object.assign(b, { status: 'Traded', filledQty: 3, avgPrice: 198993 });   // the broker's true final
  h.engine.onOrderUpdate('acct1', msg(o, row, { status: 'Traded', qty: 3, filledQty: 3, avgPrice: 198991 }));   // lagging average
  await flush();
  const fin = h.reports.filter((r) => r.row === row.id && r.status === 'FILLED');
  assert.equal(fin.length, 1);
  assert.equal(fin[0].filled_lots, 3);
  assert.equal(fin[0].avg_price, 198993);
  assert.equal(h.calls('orderBook').length, 1);
});

test('R7.18 book not readable → the feed\'s average is kept, the fill is still reported', async () => {
  const h = setup();
  const { row, o } = await resting(h);
  h.broker.orderBook = async () => ({ ok: false, message: 'down' });
  h.engine.onOrderUpdate('acct1', msg(o, row, { status: 'Traded', qty: 3, filledQty: 3, avgPrice: 198991 }));
  await flush();
  const fin = h.reports.filter((r) => r.row === row.id && r.status === 'FILLED');
  assert.equal(fin.length, 1);
  assert.equal(fin[0].avg_price, 198991);
});

test('R7.18 book shows other lots → its price is not taken', async () => {
  const h = setup();
  const { row, o, b } = await resting(h);
  Object.assign(b, { status: 'Traded', filledQty: 2, avgPrice: 198000 });
  h.engine.onOrderUpdate('acct1', msg(o, row, { status: 'Traded', qty: 3, filledQty: 3, avgPrice: 198991 }));
  await flush();
  assert.equal(h.reports.find((r) => r.row === row.id && r.status === 'FILLED').avg_price, 198991);
});

test('R7.18 a price-only correction (same lots) is kept; the book is read once, only at the end', async () => {
  const h = setup();
  const { row, o, b } = await resting(h, 4);
  h.engine.onOrderUpdate('acct1', msg(o, row, { status: 'Partial', qty: 4, filledQty: 2, avgPrice: 198990 }));
  h.engine.onOrderUpdate('acct1', msg(o, row, { status: 'Partial', qty: 4, filledQty: 2, avgPrice: 198996 }));
  assert.equal(o.avg, 198996);
  assert.equal(h.reports.filter((r) => r.row === row.id && r.filled_lots === 2).length, 1);   // no extra report
  assert.equal(h.calls('orderBook').length, 0);
  Object.assign(b, { status: 'Traded', filledQty: 4, avgPrice: 198997 });
  h.engine.onOrderUpdate('acct1', msg(o, row, { status: 'Traded', qty: 4, filledQty: 4, avgPrice: 198997 }));
  h.engine.onOrderUpdate('acct1', msg(o, row, { status: 'Traded', qty: 4, filledQty: 4, avgPrice: 198997 }));   // repeat
  await flush();
  assert.equal(h.calls('orderBook').length, 1);
  assert.equal(h.reports.filter((r) => r.row === row.id && r.status === 'FILLED').length, 1);
});
