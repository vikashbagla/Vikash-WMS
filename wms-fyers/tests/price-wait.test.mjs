// Fix 09-Dec (Build Plan 3.8.13): a first price is awaited up to ~5 s, or up to ~15 s while the price socket is
// reconnecting (Fyers drops an idle price socket every ~2 min; it is back in ~5 s). Runs the engine's own _quoteFor.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { Engine } = require('../lib/engine.js');

function engineAt({ feedUp, tickAtMs }) {
  let now = 0;
  const e = new Engine({ clock: { sleep: async (ms) => { now += ms; if (tickAtMs != null && now >= tickAtMs) e.quotes.set('MCX:X', { last: 100, at: now }); } },
    priceFeedUp: () => feedUp(now) });
  return { e, elapsed: () => now };
}

test('feed up, no tick → refused after ~5 s (as before)', async () => {
  const { e, elapsed } = engineAt({ feedUp: () => true });
  await assert.rejects(e._quoteFor({ symbol: 'MCX:X' }), /no live price/);
  assert.ok(elapsed() >= 5000 && elapsed() < 5300);
});

test('feed reconnecting, first tick at 9 s → order goes ahead', async () => {
  const { e } = engineAt({ feedUp: (t) => t >= 8000, tickAtMs: 9000 });
  const q = await e._quoteFor({ symbol: 'MCX:X' });
  assert.equal(q.last, 100);
});

test('feed never comes back → refused after ~15 s', async () => {
  const { e, elapsed } = engineAt({ feedUp: () => false });
  await assert.rejects(e._quoteFor({ symbol: 'MCX:X' }), /no live price/);
  assert.ok(elapsed() >= 14900 && elapsed() < 15300);
});

test('G1 (12-Dec): a price held from before the order is never used — waits for a fresh one', async () => {
  let now = 10000;
  const e = new Engine({ clock: { sleep: async (ms) => { now += ms; if (now >= 10800) e.quotes.set('MCX:X', { last: 105, at: now }); } }, priceFeedUp: () => true });
  e.quotes.set('MCX:X', { last: 90, at: 1000 });            // 9 s old when the order arrives
  const q = await e._quoteFor({ symbol: 'MCX:X', arrivedAt: 10000 });
  assert.equal(q.last, 105, 'the fresh price, not the held one');
  assert.ok(now >= 10800);
});

test('G1: only a stale held price and no new tick → refused, nothing sent on the old price', async () => {
  let now = 10000;
  const e = new Engine({ clock: { sleep: async (ms) => { now += ms; } }, priceFeedUp: () => true });
  e.quotes.set('MCX:X', { last: 90, at: 9000 });
  await assert.rejects(e._quoteFor({ symbol: 'MCX:X', arrivedAt: 10000 }), /no live price/);
});
