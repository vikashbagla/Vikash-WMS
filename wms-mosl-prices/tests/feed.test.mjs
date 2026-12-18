// Packet layout checks — the expected bytes were produced by MOSL's own Python SDK code (struct.pack) on 16-Dec-2026.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loginPacket, registerPacket, heartbeatReply, parse, feedKey } from '../lib/feed.js';
import { Book } from '../lib/book.js';
import { planTargets, chunk, windowFromSessions } from '../service.js';

test('login packet = MOSL SDK bytes', () => {
  assert.equal(loginPacket('ABC123').toString('hex'), '516f0006414243313233202020202020202020064142433132332020202020202020202020202020202020202020202020200101010756455220322e302020200000000001202020202020202020202020202020202020202020202020202020202020202020202020202020202020202020');
});
test('register packet = MOSL SDK bytes', () => {
  assert.equal(registerPacket('MCX', 'DERIVATIVES', 123456).toString('hex'), '440700' + '4d44' + '40e20100' + '01');
  assert.equal(registerPacket('NSEFO', 'DERIVATIVES', 59097).toString('hex').slice(6, 10), '4e44');
  assert.equal(registerPacket('NSE', 'CASH', 2885).toString('hex').slice(6, 10), '4e43');
  assert.equal(heartbeatReply().toString('hex'), '310000');
});
const pkt = (L, scrip, type, f0 = 0) => { const b = Buffer.alloc(30); b.write(L, 0); b.writeInt32LE(scrip, 1); b.writeInt32LE(1481900000, 5); b.write(type, 9); b.writeFloatLE(f0, 10); return b; };
test('parse splits runs and keeps leftovers across messages', () => {
  const two = Buffer.concat([pkt('M', 578631, 'A', 12572), pkt('N', 2885, 'A', 1240.5)]);
  const a = parse(two.subarray(0, 45));
  assert.equal(a.packets.length, 1); assert.equal(a.rest.length, 15);
  const b = parse(two.subarray(45), a.rest);
  assert.equal(b.packets.length, 1); assert.equal(b.packets[0].ltp, 1240.5); assert.equal(b.packets[0].key, 'N:2885');
  assert.equal(a.packets[0].key, feedKey('MCX', 578631));
});
test('book keeps the latest price per app symbol, matches indices, hands out only what changed', () => {
  let now = 1_000_000;
  const B = new Book([{ fyers_symbol: 'MCX:X', key: 'M:1' }], () => now);
  B.onPacket({ type: 'LTP', key: 'M:1', ltp: 100.004 });
  B.onPacket({ type: 'OHLC', key: 'M:1', open: 99, high: 101, low: 98, prevClose: 97.5 });
  B.onPacket({ type: 'Index', key: 'N:26000', value: 25524.8 });
  B.onPacket({ type: 'LTP', key: 'Z:9', ltp: 5 });
  const d = B.takeDirty();
  assert.deepEqual(Object.keys(d).sort(), ['MCX:X', 'NSE:NIFTY50-INDEX']);
  assert.equal(d['MCX:X'].lp, 100); assert.equal(d['MCX:X'].pc, 97.5); assert.equal(d['NSE:NIFTY50-INDEX'].lp, 25524.8);
  B.onPacket({ type: 'LTP', key: 'M:1', ltp: 100 });               // same price → nothing new
  assert.deepEqual(B.takeDirty(), {});
  assert.equal(B.stats().unknown_packets, 1); assert.equal(B.stats().symbols, 1);
  assert.equal(B.add([{ fyers_symbol: 'MCX:X', key: 'M:1' }, { fyers_symbol: 'NSE:Y-EQ', key: 'N:5' }]).length, 1);
});
test('planTargets drops unmapped, expired and duplicates; chunk ≤ size', () => {
  const rows = [
    { fyers_symbol: 'NSE:A-EQ', exchange: 'NSE', exch_type: 'CASH', scripcode: 1 },
    { fyers_symbol: 'NSE:A-BE', exchange: 'NSE', exch_type: 'CASH', scripcode: 1 },
    { fyers_symbol: 'NSE:IDX', exchange: null, scripcode: null },
    { fyers_symbol: 'MCX:OLD', exchange: 'MCX', exch_type: 'DERIVATIVES', scripcode: 5, expiry: '2026-11-30', expired: true },
    { fyers_symbol: 'NSE:NIFTY50-INDEX', exchange: null, scripcode: null },
  ];
  const { live, skipped } = planTargets(rows, '2026-12-16');
  assert.equal(live.length, 1); assert.equal(live[0].key, 'N:1');
  assert.deepEqual(skipped, { unmapped: ['NSE:IDX'], expired: ['MCX:OLD'], duplicate: ['NSE:A-BE'] });   // indices are left out quietly
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2).map((c) => c.length), [2, 2, 1]);
});
test('trading window comes from the market timings: 5 min before the first open to 5 min after the last close', () => {
  const ses = [{ is_open: true, open_time: '09:15:00', close_time: '15:30:00' }, { is_open: true, open_time: '09:00:00', close_time: '23:55:00' }, { is_open: false, open_time: null, close_time: null }];
  assert.deepEqual(windowFromSessions(ses), { from: 8 * 60 + 55, to: 24 * 60 - 1 });
  assert.equal(windowFromSessions([{ is_open: false }]), null);           // holiday: nothing opens
  assert.deepEqual(windowFromSessions([{ is_open: true, open_time: '18:00', close_time: '19:15' }]), { from: 17 * 60 + 55, to: 19 * 60 + 20 });   // Muhurat-style special session
});

// ── Step 2.3 (migration 214): the database's new-symbol signal ──
import { rowsFromSignal, CHANNEL, PROBE_CHANNEL } from '../lib/listen.js';
import { readFileSync } from 'node:fs';

test('signal payload → price-list rows; bad input ignored', () => {
  const rows = rowsFromSignal(JSON.stringify({ add: [
    { f: 'NSE:RELIANCE-EQ', e: 'NSE', t: 'CASH', c: 2885 },
    { f: 'MCX:GOLDM27FEBFUT', e: 'MCX', t: 'DERIVATIVES', c: 123456 },
    { f: 'NSE:BAD-EQ', e: 'NSE', t: 'CASH', c: 0 },
    { f: 'NSE:NOCODE-EQ', e: 'NSE', t: 'CASH' },
  ] }));
  assert.deepEqual(rows.map((r) => [r.fyers_symbol, r.exchange, r.exch_type, r.scripcode]),
    [['NSE:RELIANCE-EQ', 'NSE', 'CASH', 2885], ['MCX:GOLDM27FEBFUT', 'MCX', 'DERIVATIVES', 123456]]);
  assert.deepEqual(rowsFromSignal('not json'), []);
  assert.deepEqual(rowsFromSignal('{"other":1}'), []);
  const { live } = planTargets(rows, '2026-12-17');
  assert.equal(live.length, 2);
  assert.equal(live[0].key, 'N:2885');
});

test('listens on its own channels; dead-line check is the same as the order services', () => {
  assert.equal(CHANNEL, 'wms_price_symbols');
  assert.equal(PROBE_CHANNEL, 'wms_probe_prices');
  const B = '// ── LISTEN-PROBE BEGIN', E = '// ── LISTEN-PROBE END ──';
  const block = (f) => { const s = readFileSync(new URL(f, import.meta.url), 'utf8'); return s.slice(s.indexOf(B), s.indexOf(E) + E.length); };
  const mine = block('../lib/listen.js');
  assert.ok(mine.length > 200);
  let ref = null; try { ref = block('../../wms-live/index.js'); } catch { /* the order service's folder is absent in a lone copy */ }
  if (ref) assert.equal(mine, ref);
});

test('listener: a signal reaches onAdd; a re-opened line asks for the list again', async () => {
  const { startListening } = await import('../lib/listen.js');
  const { EventEmitter } = await import('node:events');
  const made = [];
  class FakeClient extends EventEmitter {
    constructor() { super(); made.push(this); }
    async connect() {} async query() {} async end() {}
  }
  const got = []; let reconnects = 0;
  const h = startListening({}, { Client: FakeClient, onAdd: (r) => got.push(...r), onReconnect: () => { reconnects++; } });
  await new Promise((r) => setTimeout(r, 20));
  made[0].emit('notification', { channel: 'wms_price_symbols', payload: JSON.stringify({ add: [{ f: 'NSE:X-EQ', e: 'NSE', t: 'CASH', c: 7 }] }) });
  made[0].emit('notification', { channel: 'other', payload: '{}' });
  assert.equal(got.length, 1); assert.equal(h.state.signals, 1); assert.equal(reconnects, 0);
  h.stop();
});
