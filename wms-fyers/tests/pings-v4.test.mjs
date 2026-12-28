// Pings and Checks Review v4 (27-Dec-2026, owner's go): wms-fyers 1.0.0 — C3, C4, C5, C7, C27.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setup, makeRow } from './harness.mjs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { FyersOrderFeed, FyersBroker } = require('../broker/fyers.js');
const { FyersPrices } = require('../lib/prices.js');
const { Contracts } = require('../lib/contracts.js');
const { Retry } = require('../lib/retry.js');

const SYM = 'MCX:SILVERM26FEBFUT';
const carry = () => makeRow({ order_kind: 'LIMIT', rule_set: null, validity: 'CARRY', payload: { side: 'SELL', lots: 1, price: 189990, trigger: 190000 } });

// ─── C7: no GTT clock ───
test('C7.1 with the GTT clock off, a resting GTT is not read on a timer', async () => {
  const h = setup(); h.engine.gttCheckMs = 0;
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  h.engine.handle(carry()); await h.advance(61000);
  assert.equal(h.calls('gttBook').length, 0);
});

test('C7.2 the read at the open catches a GTT cancelled in the Fyers app overnight', async () => {
  const h = setup(); h.engine.gttCheckMs = 0;
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  const row = carry(); h.engine.handle(row); await h.advance(300);
  h.broker.outsideGttCancel(h.engine.orders.get(row.id).gttId);
  await h.advance(30000);
  assert.equal(h.statusOf(row.id), 'OPEN', 'not seen before the open (your call 27-Dec)');
  assert.deepEqual(h.engine.gttReadAll('open'), ['acct1']);
  await h.advance(500);
  assert.equal(h.calls('gttBook').length, 1);
  assert.equal(h.statusOf(row.id), 'CANCELLED');
  assert.ok(h.alerts.some((a) => a.code === 'GTT_GONE_OUTSIDE'));
});

test('C7.3 no resting GTT → the open read makes no call', async () => {
  const h = setup(); h.engine.gttCheckMs = 0;
  assert.deepEqual(h.engine.gttReadAll('open'), []);
  await h.advance(500);
  assert.equal(h.calls('gttBook').length, 0);
});

test('C7.4 an order we cannot link, on an account with a resting GTT → one GTT read 3 s later', async () => {
  const h = setup(); h.engine.gttCheckMs = 0;
  h.quote(SYM, { bid: 199990, ask: 200000, last: 199995 });
  h.engine.handle(carry()); await h.advance(300);
  h.engine.onOrderUpdate('acct1', { id: 'X-UNLINKED', tag: null, status: 6, qty: 1, filledQty: 0, symbol: SYM, source: 'feed' });
  h.engine.onOrderUpdate('acct1', { id: 'X-UNLINKED-2', tag: null, status: 6, qty: 1, filledQty: 0, symbol: SYM, source: 'feed' });
  await h.advance(2000);
  assert.equal(h.calls('gttBook').length, 0);
  await h.advance(1500);
  assert.equal(h.calls('gttBook').length, 1, 'one read for both messages');
});

test('C7.5 an unlinked order on an account with no resting GTT asks for no read', async () => {
  const h = setup(); h.engine.gttCheckMs = 0;
  h.engine.onOrderUpdate('acct1', { id: 'X1', tag: null, status: 6, qty: 1, filledQty: 0, symbol: SYM, source: 'feed' });
  await h.advance(5000);
  assert.equal(h.calls('gttBook').length, 0);
});

// ─── C4: the order connection — window only, retries stop ───
class FakeWS extends EventEmitter {
  constructor() { super(); FakeWS.all.push(this); this.sent = []; }
  send(x) { this.sent.push(x); }
  close() { this.emit('close'); }
  terminate() { this.emit('close'); }
}
FakeWS.all = [];

test('C4.1 a try that never opens: waits, then stops after 3 with ONE alert; a drop after open just reopens', async () => {
  FakeWS.all = []; const stops = []; let t = 0;
  const retry = new Retry({ name: 'x', waits: [5, 10], now: () => t, onStop: (x) => stops.push(x) });
  const counts = [];
  const f = new FyersOrderFeed({ appId: 'A', account: 'acct1', token: 'T', WebSocket: FakeWS, retry, onCount: (k) => counts.push(k),
    onOrder() {}, onStale() {}, onReconnect() {} });
  f.start(); FakeWS.all[0].emit('close');                      // did not open
  assert.equal(f.state, 'reconnecting');
  await new Promise((r) => setTimeout(r, 15)); FakeWS.all[1].emit('close');
  await new Promise((r) => setTimeout(r, 25)); FakeWS.all[2].emit('close');
  assert.equal(f.state, 'stopped');
  assert.equal(stops.length, 1);
  assert.equal(counts.filter((k) => k === 'order_feed_fails').length, 3);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(FakeWS.all.length, 3, 'no further tries by itself');
  // a natural point (an order) lets it try once; it opens → recovered
  assert.equal(retry.mayTry('order'), true);
  f.start(); FakeWS.all[3].emit('open');
  assert.equal(f.state, 'open'); assert.equal(retry.state, 'ok');
  f.close(); assert.equal(f.state, 'closed');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(FakeWS.all.length, 4, 'closed for the day: no reopen');
});

test('C4.2 a drop after it was open reopens without counting a failure', async () => {
  FakeWS.all = [];
  const retry = new Retry({ name: 'x', waits: [5, 10] });
  const f = new FyersOrderFeed({ appId: 'A', account: 'acct1', token: 'T', WebSocket: FakeWS, retry, onOrder() {}, onStale() {}, onReconnect() {} });
  f.start(); FakeWS.all[0].emit('open'); FakeWS.all[0].emit('close');
  assert.equal(f.state, 'reconnecting'); assert.equal(retry.fails, 0);
  f.stop();
});

// ─── C3: the price connection — keeper, close for the day, retry alert ───
class FakeDataSocket extends EventEmitter {
  constructor() { super(); this.subs = []; this.unsubs = []; this.connects = 0; this.closed = 0; }
  subscribe(a) { this.subs.push(...a); } unsubscribe(a) { this.unsubs.push(...a); }
  autoreconnect(n) { this.auto = n; } connect() { this.connects += 1; } close() { this.closed += 1; }
}

test('C3.1 the keeper stays when the last order on another contract ends; the library retries 3 times', () => {
  const sock = new FakeDataSocket();
  const p = new FyersPrices({ appId: 'A', token: 'T', fyersDataSocket: { getInstance: () => sock }, onQuote() {} });
  p.setKeeper('MCX:GOLDM26FEBFUT'); p.subscribe(SYM);
  p.start(); sock.emit('connect');
  assert.equal(sock.auto, 3);
  assert.deepEqual(sock.subs.sort(), ['MCX:GOLDM26FEBFUT', SYM].sort());
  p.unsubscribe(SYM); assert.deepEqual(sock.unsubs, [SYM]);
  p.subscribe('MCX:GOLDM26FEBFUT'); p.unsubscribe('MCX:GOLDM26FEBFUT');
  assert.ok(!sock.unsubs.includes('MCX:GOLDM26FEBFUT'), 'keeper never dropped');
});

test('C3.2 three closes with no connect between them → one alert; a connect → recovered; closed for the day = no alert', () => {
  const sock = new FakeDataSocket(); const ev = [];
  const retry = new Retry({ name: 'price', onStop: () => ev.push('stop'), onRecover: () => ev.push('back') });
  const p = new FyersPrices({ appId: 'A', token: 'T', fyersDataSocket: { getInstance: () => sock }, onQuote() {}, retry });
  p.start(); sock.emit('connect');
  sock.emit('close'); sock.emit('close'); sock.emit('close');
  assert.deepEqual(ev, ['stop']);
  sock.emit('close'); assert.deepEqual(ev, ['stop'], 'no repeat alert');
  p.retryNow(); assert.equal(sock.connects, 2);
  sock.emit('connect'); assert.deepEqual(ev, ['stop', 'back']);
  p.closeForDay(); sock.emit('close');
  assert.equal(retry.fails, 0); assert.equal(sock.closed, 1); assert.equal(p.connected, false);
  p.retryNow(); assert.equal(sock.connects, 2, 'nothing after the close');
});

// ─── C5: contract lists + keeper ───
test('C5.1 warm() loads the lists once; keeper = nearest GOLDM future that has not expired', async () => {
  const now = Date.parse('2026-12-28T04:00:00Z'); const s = (d) => String(Date.parse(d) / 1000);
  const csv = [
    `1,GOLDM,FUT,1,1,,,,${s('2026-12-03T00:00:00Z')},MCX:GOLDM26DECFUT,MCX`,
    `2,GOLDM,FUT,1,1,,,,${s('2027-02-05T00:00:00Z')},MCX:GOLDM27FEBFUT,MCX`,
    `3,GOLDM,FUT,1,1,,,,${s('2027-01-05T00:00:00Z')},MCX:GOLDM27JANFUT,MCX`,
    `4,SILVERM,FUT,1,1,,,,${s('2027-01-01T00:00:00Z')},MCX:SILVERM27JANFUT,MCX`,
  ].join('\n');
  let fetches = 0;
  const c = new Contracts({ fetchImpl: async () => { fetches += 1; return { text: async () => csv }; } });
  await c.warm(); await c.warm();
  assert.equal(fetches, 5, 'one read of each of the 5 files, once a day');
  assert.equal(c.keeper(now), 'MCX:GOLDM27JANFUT');
  assert.deepEqual(await c.get('MCX:GOLDM27JANFUT'), { lot: 1, tick: 1, expiry: Date.parse('2027-01-05T00:00:00Z') / 1000 });
});

// ─── C27: counts ───
test('C27.1 REST calls, failures and GTT reads are counted', async () => {
  const counts = [];
  const b = new FyersBroker({ appId: 'A', onCount: (k) => counts.push(k), fetchImpl: async (url) => {
    if (url.endsWith('/gtt/orders')) return { ok: true, status: 200, text: async () => JSON.stringify({ s: 'ok', orderBook: [] }) };
    throw new Error('timeout');
  } });
  b.setSession('a', 't');
  await b.gttBook('a'); await b.orderBook('a');
  assert.deepEqual(counts, ['rest_calls', 'gtt_reads', 'rest_calls', 'rest_fails']);
});
