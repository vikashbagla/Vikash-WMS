import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const mosl = require('../lib/mosl.js');
const feed = require('../lib/feed.js');
const { scrub } = require('../lib/signed.js');
const { mcxOpen, expiryOf } = require('../probes/run.js');

test('no order path: anything outside login / report / book is refused before any network call', async () => {
  for (const p of ['/rest/trans/v2/placeorder', '/rest/trans/v5/modifyorder', '/rest/trans/v2/cancelorder', '/rest/other']) {
    await assert.rejects(mosl.post({}, p, {}), /refuses/);
  }
});

test('feed login packet: 114 bytes, Q, 111, client code twice, version', () => {
  const b = feed.loginPacket('ABC123');
  assert.equal(b.length, 114);
  assert.equal(b.toString('ascii', 0, 1), 'Q');
  assert.equal(b.readUInt16LE(1), 111);
  assert.equal(b.readUInt8(3), 6);
  assert.equal(b.toString('ascii', 4, 10), 'ABC123');
  assert.equal(b.readUInt8(19), 6);
  assert.equal(b.toString('ascii', 20, 26), 'ABC123');
  assert.equal(b.readUInt8(53), 5);
  assert.equal(b.toString('ascii', 54, 59), '1.0.0');
});

test('feed register packet: 10 bytes, D, 7, M, D, scrip', () => {
  const b = feed.registerPacket('MCX', 'DERIVATIVES', 123456);
  assert.equal(b.length, 10);
  assert.deepEqual([b.toString('ascii', 0, 1), b.readUInt16LE(1), b.toString('ascii', 3, 5), b.readInt32LE(5), b[9]], ['D', 7, 'MD', 123456, 1]);
});

test('feed frames decode: LTP, depth, band', () => {
  const fr = (type, fill) => { const b = Buffer.alloc(30); b.write('M', 0); b.writeInt32LE(4242, 1); b.writeInt32LE(99, 5); b.write(type, 9); fill(b.subarray(10)); return b; };
  const a = fr('A', (x) => { x.writeFloatLE(12800.5, 0); x.writeInt32LE(1, 4); x.writeInt32LE(500, 8); });
  const d = fr('B', (x) => { x.writeFloatLE(12800, 0); x.writeInt32LE(3, 4); x.writeFloatLE(12801, 10); x.writeInt32LE(2, 14); });
  const w = fr('W', (x) => { x.writeFloatLE(13000, 0); x.writeFloatLE(12000, 4); });
  const { frames, rest } = feed.decode(Buffer.concat([a, d, w]));
  assert.equal(rest, 0);
  assert.equal(frames[0].ltp, 12800.5); assert.equal(frames[0].scrip, 4242);
  assert.equal(frames[1].bid, 12800); assert.equal(frames[1].ask, 12801);
  assert.deepEqual([frames[2].lower, frames[2].upper], [12000, 13000]);
});

test('scrub hides tokens and keys at any depth', () => {
  const s = scrub({ a: 1, authtoken: 'x', nested: { apiKey: 'k', ok: true }, list: [{ access_token: 'y' }] });
  assert.equal(s.authtoken, '[hidden]'); assert.equal(s.nested.apiKey, '[hidden]'); assert.equal(s.list[0].access_token, '[hidden]'); assert.equal(s.nested.ok, true);
});

test('MCX hours (IST) and expiry from the contract name', () => {
  assert.equal(mcxOpen(new Date('2026-12-09T14:00:00Z')), true);    // Wed 19:30 IST
  assert.equal(mcxOpen(new Date('2026-12-09T20:00:00Z')), false);   // Thu 01:30 IST
  assert.equal(mcxOpen(new Date('2026-12-12T08:00:00Z')), false);   // Saturday
  assert.equal(expiryOf({ scripname: 'GOLDPETAL 31-DEC-2026' }), Date.UTC(2026, 11, 31));
});
