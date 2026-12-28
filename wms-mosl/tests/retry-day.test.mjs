// Pings and Checks Review v4 (owner 27-Dec-2026): the retry rule (DP2), the morning calendar (C9 / C34), the order and
// price connections only in market hours (C1, C2), today's counts (C27). Fakes only — no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { Retry } = require('../lib/retry.js');
const { MarketDay } = require('../lib/day.js');
const { MoslBroker, MoslOrderFeed } = require('../broker/mosl.js');
const { MoslPrices } = require('../lib/prices-mosl.js');
const counts = require('../lib/counts.js');

test('DP2: waits 5 s then 10 s; the 3rd failure stops with ONE alert; recovery tries once at a natural point or after 30 min; one recovered alert', () => {
  let now = 0; const ev = [];
  const r = new Retry({ name: 'x', now: () => now, onStop: () => ev.push('stop'), onRecover: (x) => ev.push(`back ${x.down_min}`) });
  assert.equal(r.failed('e1'), 5000);
  assert.equal(r.failed('e2'), 10000);
  assert.equal(r.failed('e3'), null); assert.deepEqual(ev, ['stop']); assert.equal(r.stopped, true);
  assert.equal(r.mayTry('timer'), false, 'not before 30 min');
  now = 10 * 60000; assert.equal(r.mayTry('order'), true, 'an order is a natural point');
  assert.equal(r.mayTry('order'), false, 'one try at a time');
  r.failed('e4'); assert.deepEqual(ev, ['stop'], 'a failed recovery try: no new alert');
  now = 39 * 60000; assert.equal(r.mayTry('timer'), false, '30 min after the LAST try');
  now = 41 * 60000; assert.equal(r.mayTry('timer'), true);
  r.succeeded(); assert.deepEqual(ev, ['stop', 'back 41']); assert.equal(r.stopped, false);
  assert.equal(r.failed('e5'), 5000, 'counting starts again');
});

const mk = (day, open, close) => ({ known: true, day, trading_day: !!open, open_at: open ? `${day}T${open}:00+05:30` : null, close_at: close ? `${day}T${close}:00+05:30` : null });
function fakeDay(at, table) {
  let now = Date.parse(at + '+05:30'); let reads = 0;
  const d = new MarketDay({ now: () => now, read: async (ex, seg) => { reads++; const day = new Date(now + 5.5 * 3600e3).toISOString().slice(0, 10); return table(day, ex, seg); } });
  return { d, set: (iso) => { now = Date.parse(iso + '+05:30'); }, reads: () => reads };
}
const weekday = (day, ex) => ex === 'MCX' ? mk(day, '09:00', '23:55') : mk(day, '09:15', '15:30');

test('C9 / C34: the calendar is read once a day (4 small reads), the window is first open → last close; nothing read again until the next day', async () => {
  const f = fakeDay('2026-12-28T07:00:00', weekday);
  await f.d.tick(); assert.equal(f.reads(), 4);
  assert.equal(f.d.windowText(), '08:55–23:59', 'opens 5 min before the first open, closes 5 min after the last close (capped at midnight)');
  assert.equal(f.d.inWindow(), false, '07:00: before the open');
  f.set('2026-12-28T08:54:00'); assert.equal(f.d.inWindow(), false);
  f.set('2026-12-28T08:55:00'); assert.equal(f.d.inWindow(), true);
  assert.equal(f.d.isOpen('NSE', 'FNO'), false, 'NSE opens at 09:15');
  f.set('2026-12-28T15:31:00'); assert.equal(f.d.isOpen('NSE', 'FNO'), false); assert.equal(f.d.isOpen('MCX', 'COMM'), true);
  for (let i = 0; i < 100; i++) await f.d.tick();
  assert.equal(f.reads(), 4, 'no read every minute (D9 gone)');
  f.set('2026-12-29T00:05:00'); await f.d.tick(); assert.equal(f.reads(), 8, 'a new day: read once');
  await f.d.load('calendar_changed'); assert.equal(f.reads(), 12, 'the calendar was edited: read again');
});

test('C1: a holiday or weekend → no window at all; an unreadable calendar → retried after 5 min, not every tick', async () => {
  const f = fakeDay('2026-12-25T10:00:00', (day) => mk(day, null, null));
  await f.d.tick(); assert.equal(f.d.inWindow(), false, 'Christmas: nothing opens');
  let fail = true; let n = 0;
  const g = new MarketDay({ now: () => Date.parse('2026-12-28T08:00:00+05:30') + n * 60000, read: async (ex, seg) => { if (fail) throw new Error('db down'); return weekday('2026-12-28', ex, seg); } });
  await g.tick(); assert.equal(g.inWindow(), null, 'unknown');
  const before = g.failedAt; n = 2; await g.tick(); assert.equal(g.failedAt, before, 'not again at once');
  fail = false; n = 6; await g.tick(); assert.equal(g.windowText(), '08:55–23:59', 'read again after 5 min');
});

class FakeWS extends EventEmitter {
  constructor() { super(); this.sent = []; FakeWS.all.push(this); }
  send(s) { this.sent.push(JSON.parse(s)); }
  close() { this.emit('close'); }
  terminate() { this.emit('close'); }
}
FakeWS.all = [];

test('C1 / DP2: an order connection that never opens tries 3 times (5 s, 10 s), stops with one alert — no 18-second loop; a drop after open reopens in 3 s', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  FakeWS.all = []; counts.reset(); const ev = [];
  const retry = new Retry({ name: 'o', onStop: () => ev.push('stop'), onRecover: () => ev.push('back') });
  const f = new MoslOrderFeed({ account: 'a1', ctx: { clientId: 'C1' }, broker: new MoslBroker(), WebSocket: FakeWS, onOrder: () => {}, retry, onCount: (k) => counts.add(k) });
  f.start(); FakeWS.all.at(-1).emit('close');                 // 1st try: refused
  t.mock.timers.tick(4999); assert.equal(FakeWS.all.length, 1);
  t.mock.timers.tick(1); assert.equal(FakeWS.all.length, 2, 'waits 5 s');
  FakeWS.all.at(-1).emit('close'); t.mock.timers.tick(10000); assert.equal(FakeWS.all.length, 3, 'then 10 s');
  FakeWS.all.at(-1).emit('close');
  t.mock.timers.tick(3600000); assert.equal(FakeWS.all.length, 3, 'stopped: nothing more for an hour');
  assert.deepEqual(ev, ['stop']); assert.equal(f.state, 'stopped');
  assert.equal(counts.snapshot().order_feed_fails, 3);
  assert.equal(retry.mayTry('login'), true); f.start(); FakeWS.all.at(-1).emit('open');
  assert.deepEqual(ev, ['stop', 'back'], 'recovered: one alert');
  FakeWS.all.at(-1).emit('close'); t.mock.timers.tick(3000); assert.equal(FakeWS.all.length, 5, 'a drop after open: reopened in 3 s, not a failure');
  assert.equal(retry.fails, 0);
  f.stop();
});

test('C1: close() at the end of the window — no retry at night; start() opens it again at the next open', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  FakeWS.all = [];
  const f = new MoslOrderFeed({ account: 'a1', ctx: { clientId: 'C1' }, broker: new MoslBroker(), WebSocket: FakeWS, onOrder: () => {}, retry: new Retry({ name: 'o' }) });
  f.start(); FakeWS.all.at(-1).emit('open');
  f.close(); assert.equal(f.state, 'closed');
  t.mock.timers.tick(8 * 3600000); assert.equal(FakeWS.all.length, 1, 'nothing all night');
  f.start(); assert.equal(FakeWS.all.length, 2, 'opened at the next open');
  f.stop();
});

function fakeOpen() {
  const handles = [];
  const open = ({ on }) => { const h = { on, regs: [], closed: false, register: (ex, seg, scrip, add) => h.regs.push([ex, seg, scrip, add]), close: () => { h.closed = true; } }; handles.push(h); return h; };
  return { open, handles };
}

test('C2: the price connection is open through the window with the keeper registered — an order registers on the open feed (no wait); closed at the close even with an order watching', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fakeOpen();
  const p = new MoslPrices({ clientCode: 'C1', open: f.open, onQuote: () => {}, retry: new Retry({ name: 'p' }) });
  p.openForDay(); assert.equal(f.handles.length, 0, 'no keeper yet → not opened (MOSL would drop an empty feed)');
  p.setKeeper('MCX:458305'); assert.equal(f.handles.length, 1);
  f.handles[0].on({ e: 'open' }); t.mock.timers.tick(400);
  assert.deepEqual(f.handles[0].regs, [['MCX', 'DERIVATIVES', 458305, true]], 'the keeper stays registered');
  p.subscribe('NSEFO:61234'); assert.equal(f.handles.length, 1, 'an order uses the open feed');
  assert.deepEqual(f.handles[0].regs.at(-1), ['NSE', 'DERIVATIVES', 61234, true]);
  p.unsubscribe('NSEFO:61234'); assert.equal(f.handles[0].closed, false, 'stays open after the order (window)');
  p.subscribe('NSEFO:61234'); p.closeForDay(); assert.equal(f.handles[0].closed, true, 'closed at the close (DP1)');
  t.mock.timers.tick(60000); assert.equal(f.handles.length, 1, 'not reopened at night');
});

test('C2 / DP2: a price connection that never opens: 3 tries, one alert, then once at the next order', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fakeOpen(); const ev = [];
  const p = new MoslPrices({ clientCode: 'C1', open: f.open, onQuote: () => {}, retry: new Retry({ name: 'p', onStop: () => ev.push('stop'), onRecover: () => ev.push('back') }) });
  p.setKeeper('MCX:1'); p.openForDay();
  f.handles.at(-1).on({ e: 'refused', http: 403 }); t.mock.timers.tick(5000);
  f.handles.at(-1).on({ e: 'close' }); t.mock.timers.tick(10000);
  f.handles.at(-1).on({ e: 'close' }); t.mock.timers.tick(3600000);
  assert.equal(f.handles.length, 3); assert.deepEqual(ev, ['stop']);
  p.openForDay('window'); assert.equal(f.handles.length, 3, 'the window tick does not retry within 30 min');
  p.subscribe('MCX:2'); assert.equal(f.handles.length, 4, 'an order tries once');
  f.handles.at(-1).on({ e: 'open' }); assert.deepEqual(ev, ['stop', 'back']);
});
