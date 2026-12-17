// price-wait — a managed order waits for a fresh price (R4.3.1, R8.5; brought across from wms-fyers fe3ac97, tracker 3.3.4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { Engine } = require('../lib/engine.js');

test('a price held from before the order is never used — waits for a fresh one', async () => {
  let now = 10000;
  const e = new Engine({ clock: { sleep: async (ms) => { now += ms; if (now >= 10800) e.quotes.set('MCX:X', { last: 105, at: now }); } }, priceFeedUp: () => true });
  e.quotes.set('MCX:X', { last: 90, at: 1000 });            // 9 s old when the order arrives
  const q = await e._quoteFor({ symbol: 'MCX:X', arrivedAt: 10000 });
  assert.equal(q.last, 105, 'the fresh price, not the held one');
  assert.ok(now >= 10800);
});

test('only a stale held price and no new tick → refused, nothing sent on the old price', async () => {
  let now = 10000;
  const e = new Engine({ clock: { sleep: async (ms) => { now += ms; } }, priceFeedUp: () => true });
  e.quotes.set('MCX:X', { last: 90, at: 9000 });
  await assert.rejects(e._quoteFor({ symbol: 'MCX:X', arrivedAt: 10000 }), /no live price/);
});
