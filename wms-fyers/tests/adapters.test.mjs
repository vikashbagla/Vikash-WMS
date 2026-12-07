// Real-adapter checks with a fake network: Fyers replies → engine words; gate signing; shadow replay.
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
const { Shadow } = require('../lib/shadow.js');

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

test('Shadow: replays a live stop on paper with live prices; never calls Fyers; logs the comparison', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-'));
  const live = { id: 'L1', iba_id: 'a1', signal_source: 'ms007', leg_role: 'stop', broker_order_id: 'F1', broker_status: 'FILLED', filled_qty: 2, avg_fill_price: 199980,
    payload: { qty: 2, side: -1, type: 3, symbol: 'MCX:SILVERM27FEBFUT', stopPrice: 200000 },
    rule_set: { name: 'TEST-STOP', version: 1, rest_buffer: 0.0075, rest_buffer_unit: 'pct', clock_start: 'triggered', wait_s: 5, after_wait: 'chase',
      step: 0.0075, step_unit: 'pct', step_growth: 1, chase_every_s: 1, alert_at_pct: 1, max_chase_pct: 10, gap_wait_s: 60, stale_price_s: 5 } };
  const gate = { peek: async () => ({ row: live }) };
  const subs = [];
  const sh = new Shadow({ gate, contracts: { get: async () => ({ tick: 1, lot: 5 }) }, prices: { subscribe: (s) => subs.push(s), unsubscribe() {} },
    sessions: { openAt: () => Date.parse('2026-12-07T03:30:00Z') }, dir });
  sh.onQuote('MCX:SILVERM27FEBFUT', { bid: 200500, ask: 200510, last: 200505 });
  await sh.onLiveRow('L1');
  for (let i = 0; i < 5; i++) { await sh.tick(); await new Promise((r) => setImmediate(r)); }
  sh.onQuote('MCX:SILVERM27FEBFUT', { bid: 199990, ask: 200000, last: 199995 });
  for (let i = 0; i < 10; i++) { await sh.tick(); await new Promise((r) => setImmediate(r)); }
  await sh._compare('L1');
  await new Promise((r) => setTimeout(r, 50));
  const day = new Date().toISOString().slice(0, 10);
  const lines = fs.readFileSync(path.join(dir, `shadow-${day}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const cmp = lines.find((l) => l.kind === 'compare');
  assert.equal(cmp.paper.status, 'FILLED'); assert.equal(cmp.live.avg, 199980);
  assert.deepEqual(subs, ['MCX:SILVERM27FEBFUT']);
  assert.equal(sh.paper.calls.filter((c) => c.kind === 'place')[0].body.type, 4, 'paper stop-limit, never a market');
});

test('Shadow → database (07-Dec): every log line also goes to the test event log; a failed write never breaks the shadow', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-db-'));
  const sent = [];
  const id = '77e7791f-7dbb-4b7a-8f09-cfb07f11f9ee';
  const gate = { peek: async () => ({ row: null }), call: async (op, a) => { sent.push({ op, ...a }); if (a.event.code === 'shadow_boom') throw new Error('down'); return { ok: true }; } };
  const logs = [];
  const sh = new Shadow({ gate, contracts: { get: async () => null }, prices: { subscribe() {}, unsubscribe() {} },
    sessions: { openAt: () => 0 }, dir, log: (k, d) => logs.push({ k, ...d }) });
  sh.write('live_row', { id, source: 'ms007', leg: 'stop' });
  sh.write('paper_report', { row: 'S1:r', status: 'OPEN' });
  sh.write('boom', {});
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 3);
  assert.ok(sent.every((x) => x.op === 'alert'));
  assert.deepEqual(sent[0].event, { id, source: 'ms007', leg: 'stop', kind: 'alert', code: 'shadow_live_row', row_id: id });
  assert.equal(sent[1].event.code, 'shadow_paper_report'); assert.equal(sent[1].event.kind, 'alert', 'table accepts only alert / nudge_import / heartbeat'); assert.equal(sent[1].event.row_id, undefined, 'non-uuid ids never sent as row_id');
  assert.ok(logs.some((l) => l.k === 'shadow_db_write_failed'));
  const day = new Date().toISOString().slice(0, 10);
  assert.equal(fs.readFileSync(path.join(dir, `shadow-${day}.jsonl`), 'utf8').trim().split('\n').length, 3, 'disk log unchanged');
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
