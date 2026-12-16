// Packet layout checks — the expected bytes were produced by MOSL's own Python SDK code (struct.pack) on 16-Dec-2026.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loginPacket, registerPacket, heartbeatReply, parse, feedKey } from '../lib/feed.js';
import { Tally } from '../lib/tally.js';
import { planTargets, chunk, inWindow } from '../service.js';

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
test('tally counts price changes per group; extras grouped apart', () => {
  let now = 1_000_000;
  const T = new Tally([{ fyers_symbol: 'MCX:X', exchange: 'MCX', key: 'M:1' }, { fyers_symbol: 'NSE:Y-EQ', exchange: 'NSE', key: 'N:2', extra: true }], () => now);
  T.add({ type: 'LTP', key: 'M:1', ltp: 100 }); now += 2000;
  T.add({ type: 'LTP', key: 'M:1', ltp: 101 }); now += 2000;
  T.add({ type: 'LTP', key: 'M:1', ltp: 101 });
  T.add({ type: 'LTP', key: 'Z:9', ltp: 5 });
  T.add({ type: 'Index', key: 'N:26000', value: 25000 });
  const s = T.summary();
  assert.equal(s.groups.MCX.price_changes_this_window, 2);
  assert.equal(s.groups.MCX.median_s_between_changes, 2);
  assert.deepEqual(s.groups.EXTRA.never_priced, ['NSE:Y-EQ']);
  assert.equal(s.unknown_symbol_packets, 1); assert.equal(s.indices_seen, 1);
  assert.equal(T.summary().groups.MCX.price_changes_this_window, 0);   // window restarts
});
test('planTargets drops unmapped, expired and duplicates; chunk ≤ size', () => {
  const rows = [
    { fyers_symbol: 'NSE:A-EQ', exchange: 'NSE', exch_type: 'CASH', scripcode: 1 },
    { fyers_symbol: 'NSE:A-BE', exchange: 'NSE', exch_type: 'CASH', scripcode: 1 },
    { fyers_symbol: 'NSE:IDX', exchange: null, scripcode: null },
    { fyers_symbol: 'MCX:OLD', exchange: 'MCX', exch_type: 'DERIVATIVES', scripcode: 5, expiry: '2026-11-30', expired: true },
  ];
  const { live, skipped } = planTargets(rows, '2026-12-16');
  assert.equal(live.length, 1); assert.equal(live[0].key, 'N:1');
  assert.deepEqual(skipped, { unmapped: ['NSE:IDX'], expired: ['MCX:OLD'], duplicate: ['NSE:A-BE'] });
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2).map((c) => c.length), [2, 2, 1]);
});
test('window: weekdays 08:55–23:35 IST only', () => {
  const at = (iso) => Date.parse(iso);
  assert.equal(inWindow(at('2026-12-17T03:25:00Z'), '08:55', '23:35'), true);    // Thu 08:55 IST
  assert.equal(inWindow(at('2026-12-17T03:24:00Z'), '08:55', '23:35'), false);
  assert.equal(inWindow(at('2026-12-17T18:05:00Z'), '08:55', '23:35'), false);   // 23:35 IST
  assert.equal(inWindow(at('2026-12-19T05:00:00Z'), '08:55', '23:35'), false);   // Saturday
});
