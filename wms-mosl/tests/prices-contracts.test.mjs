// MOSL's own price feed (D1) and contract lists, with the feed and REST replaced by fakes — no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { MoslPrices } = require('../lib/prices-mosl.js');
const { MoslContracts } = require('../lib/contracts-mosl.js');

function fakeOpen() {
  const handles = [];
  const open = ({ on }) => { const h = { on, regs: [], closed: false, register: (ex, seg, scrip, add) => h.regs.push([ex, seg, scrip, add]), close: () => { h.closed = true; } }; handles.push(h); return h; };
  return { open, handles };
}

test('price feed: opened only when a contract is watched; registered on open; last, bid / ask and band per contract; closed when nothing is watched', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fakeOpen(); const quotes = [];
  const p = new MoslPrices({ clientCode: 'C1', open: f.open, onQuote: (s, q) => quotes.push([s, q]) });
  assert.equal(f.handles.length, 0, 'no feed while nothing is watched (MOSL drops an empty feed after ~15 s, T2)');
  p.subscribe('MCX:458305');
  assert.equal(f.handles.length, 1);
  const h = f.handles[0];
  h.on({ e: 'open' }); t.mock.timers.tick(400);
  assert.deepEqual(h.regs[0], ['MCX', 'DERIVATIVES', 458305, true]);
  h.on({ e: 'frames', frames: [{ ex: 'M', scrip: 458305, type: 'A', ltp: 12951 }, { ex: 'M', scrip: 458305, type: 'B', bid: 12950, ask: 12952 },
    { ex: 'M', scrip: 458305, type: 'W', upper: 13600, lower: 12300 }, { ex: 'M', scrip: 999, type: 'A', ltp: 1 }] });
  assert.deepEqual(quotes.at(-1), ['MCX:458305', { last: 12951, bid: 12950, ask: 12952, band: { low: 12300, high: 13600 } }]);
  assert.equal(quotes.length, 3, 'a contract not watched is ignored');
  p.unsubscribe('MCX:458305');
  assert.equal(h.closed, true);
});

test('price feed: any close → reopened in ~1 s and the contracts registered again (R8.6)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fakeOpen(); const states = [];
  const p = new MoslPrices({ clientCode: 'C1', open: f.open, onQuote: () => {}, onState: (s) => states.push(s) });
  p.subscribe('NSEFO:61234');
  f.handles[0].on({ e: 'open' }); f.handles[0].on({ e: 'close', code: 1006 });
  assert.equal(p.connected, false);
  t.mock.timers.tick(1100);
  assert.equal(f.handles.length, 2);
  f.handles[1].on({ e: 'open' }); t.mock.timers.tick(400);
  assert.deepEqual(f.handles[1].regs[0], ['NSE', 'DERIVATIVES', 61234, true]);
  assert.deepEqual(states, ['up', 'down', 'up']);
});

test('contracts: "<exchange>:<scrip code>" → scrip code, tick, band, segment; unknown → null; one list read a day', async () => {
  let reads = 0;
  const post = async (_ctx, _p, body) => { reads += 1; return { http: 200, json: { data: body.exchangename === 'MCX'
    ? [{ scripcode: 458305, scripname: 'GOLDPETAL 31-Dec-2026', ticksize: 1, marketlot: 1, lowercircuitprice: 12300, uppercircuitprice: 13600, maxqtyperorder: 500 }] : [] } }; };
  const c = new MoslContracts({ post, ctx: async () => ({}) });
  const k = await c.get('MCX:458305');
  assert.deepEqual([k.token, k.tick, k.segment, k.exchange, k.wireExchange, k.band.low, k.maxQty], [458305, 1, 'COMM', 'MCX', 'MCX', 12300, 500]);
  assert.equal(await c.get('MCX:1'), null);
  assert.equal(await c.get('MCX:SILVERM26FEBFUT'), null);
  assert.equal(await c.get('XYZ:1'), null);
  assert.equal(reads, 1);
});
