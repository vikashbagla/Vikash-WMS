// Real-adapter checks with a fake network: Fyers replies → engine words; gate signing.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { FyersBroker, readOrder } = require('../broker/fyers.js');
const { Gate, wire } = require('../lib/gate.js');

const reply = (status, body) => async () => ({ status, ok: status < 300, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

test('Fyers adapter: accept, refusal codes, unclear replies, no session', async () => {
  const mk = (f) => { const b = new FyersBroker({ appId: 'APP', fetchImpl: f }); b.setSession('a1', 'tok'); return b; };
  assert.deepEqual((await mk(reply(200, { s: 'ok', id: 123 })).place('a1', {})).id, '123');
  assert.equal((await mk(reply(400, { s: 'error', code: -50, message: 'No fields changed' })).modify('a1', {})).code, 'NO_CHANGE');
  assert.equal((await mk(reply(400, { s: 'error', code: -52, message: 'Order is already filled' })).cancel('a1', 1)).code, 'ALREADY_FILLED');
  assert.equal((await mk(reply(400, { s: 'error', code: -99, message: 'Insufficient funds' })).place('a1', {})).code, 'REFUSED');
  assert.equal((await mk(reply(403, '<html>WAF</html>')).place('a1', {})).unclear, true);
  assert.equal((await mk(async () => { throw new Error('ETIMEDOUT'); }).place('a1', {})).unclear, true);
  const none = new FyersBroker({ appId: 'APP', fetchImpl: reply(200, {}) });
  assert.equal((await none.place('zz', {})).code, 'NO_SESSION');
});

test('Fyers adapter: sends app-id:session auth, right method and path', async () => {
  const seen = [];
  const b = new FyersBroker({ appId: 'APP-100', fetchImpl: async (url, o) => { seen.push([o.method, url, o.headers.Authorization]); return { status: 200, ok: true, text: async () => '{"s":"ok","id":"1"}' }; } });
  b.setSession('a1', 'SESSION');
  await b.place('a1', {}); await b.modify('a1', {}); await b.cancel('a1', 1); await b.placeGtt('a1', {});
  assert.deepEqual(seen.map((s) => s[0]), ['POST', 'PATCH', 'DELETE', 'POST']);
  assert.ok(seen[3][1].endsWith('/api/v3/gtt/orders/sync'));
  assert.equal(seen[0][2], 'APP-100:SESSION');
});

test('Fyers order fields: REST and feed names both read; tag found', () => {
  assert.deepEqual(readOrder({ id: 'X', orderTag: 'W000000001', status: 6, qty: 2, filledQty: 1, tradedPrice: 10, limitPrice: 9 }).tag, 'W000000001');
  const f = readOrder({ id: 'X', org_ord_status: 2, qty_filled: 2, price_traded: 10, ordertag: 'W1' });
  assert.equal(f.status, 2); assert.equal(f.filledQty, 2); assert.equal(f.tag, 'W1');
});

test('Gate: HMAC matches the live gates\' format; session never sent back; 5xx marked for retry', async () => {
  let got;
  const g = new Gate({ url: 'https://x/functions/v1/osr-test-gate', anonKey: 'anon', secret: 'S3CRET',
    fetchImpl: async (u, o) => { got = o; return { ok: true, status: 200, text: async () => '{"ok":true}' }; } });
  await g.reporter().result({ id: 'r1' }, { status: 'OPEN', broker_response: { access_token: 'leak' } });
  const h = got.headers;
  const hash = crypto.createHash('sha256').update(got.body).digest('hex');
  const want = crypto.createHmac('sha256', 'S3CRET').update(['POST', h['X-WMS-Timestamp'], h['X-WMS-Nonce'], hash].join('\n')).digest('hex');
  assert.equal(h['X-WMS-Signature'], want);
  assert.ok(!got.body.includes('leak'));
  const bad = new Gate({ url: 'u', anonKey: 'a', secret: 's', fetchImpl: async () => ({ ok: false, status: 503, text: async () => 'down' }) });
  await assert.rejects(bad.call('ping'), (e) => e.serverError === true);
  assert.deepEqual(wire({ status: 'DONE', note: 'modified' }), { status: 'DONE', note: 'modified' });
});

test('Fyers tag prefix (live 07-Dec): "1:W…" read as our tag; "2:Untagged" → none; Fyers ID read', () => {
  assert.equal(readOrder({ id: 'X', orderTag: '1:W00000002H', status: 6 }).tag, 'W00000002H');
  assert.equal(readOrder({ id: 'X', orderTag: '2:Untagged', status: 6 }).tag, null);
  assert.equal(readOrder({ id: 'X', orderTag: '2:ABC123', status: 6 }).tag, 'ABC123');
  assert.equal(readOrder({ id: 'X', id_fyers: '9f60e8a0-e7dd', status: 6 }).fyersId, '9f60e8a0-e7dd');
});

test('Heartbeat line (R9.1.1, 07-Dec): the listen line exposes the probe state and runs the beat on the same connection', async () => {
  const { startListening } = require('../lib/listen.js');
  const { EventEmitter } = require('node:events');
  const ran = [];
  class FakeClient extends EventEmitter {
    async connect() {}
    async query(text, params) {
      ran.push({ text, params });
      const m = /^NOTIFY (\w+), '(.+)'$/.exec(text);
      if (m) setImmediate(() => this.emit('notification', { channel: m[1], payload: m[2] }));
      return { rows: [] };
    }
    async end() { this.emit('end'); }
  }
  const l = startListening({ Client: FakeClient, pgConfig: {}, channels: ['c1'], probeChannel: 'probe_x', onNotify() {}, onConnect() {} });
  await assert.rejects(l.query('select 1'), /not connected/, 'no beat before the line is up');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(l.state.connected, true);
  assert.ok(l.state.probe && l.state.probe.okAt, 'first probe echoed');
  await l.query('select public.wms_fyers_beat($1::jsonb)', ['{}']);
  assert.ok(ran.some((x) => x.text.startsWith('select public.wms_fyers_beat')));
  l.stop();
});
