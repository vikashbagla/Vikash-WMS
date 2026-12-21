// The MOSL adapter (broker/mosl.js) against recorded MOSL reply shapes (Test Results v1–v3) — no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { MoslBroker, MoslOrderFeed } = require('../broker/mosl.js');
const mosl = require('../lib/mosl.js');

const ORDER = { symbol: 'MCX:458305', exchange: 'MCX', token: 458305, qty: 1, side: -1, type: 4, limitPrice: 12900, stopPrice: 12950, orderTag: 'W00000001A' };

function fakePost(replies) {
  const calls = [];
  const post = async (ctx, path, body) => {
    calls.push({ path, body });
    const r = replies[path];
    const v = typeof r === 'function' ? r(body, calls) : r;
    if (v instanceof Error) throw v;
    return v === undefined ? { http: 200, json: { status: 'SUCCESS', data: [] } } : v;
  };
  return { post, calls };
}
const brokerWith = (replies) => { const f = fakePost(replies); const b = new MoslBroker({ post: f.post }); b.setSession('a1', { clientId: 'X' }); return { b, calls: f.calls }; };
const detail = (over = {}) => ({ http: 200, json: { status: 'SUCCESS', data: [{ uniqueorderid: 'U1', orderstatus: 'Confirm', ordertype: 'Stop Loss', price: 12900,
  triggerprice: 12950, quantityinlot: 1, totalqtytraded: 0, lastmodifiedtime: '10-Dec-2026 14:00:01', ...over }] } });

test('place: MOSL wire body to placeorder; SUCCESS → id; refusal → definite with code; unreadable reply → unclear (thrown)', async () => {
  let { b, calls } = brokerWith({ '/rest/trans/v2/placeorder': { http: 200, json: { status: 'SUCCESS', uniqueorderid: 'U1' } } });
  const r = await b.place('a1', ORDER);
  assert.deepEqual([r.ok, r.id], [true, 'U1']);
  assert.equal(calls[0].path, '/rest/trans/v2/placeorder');
  assert.deepEqual({ ...calls[0].body }, { clientcode: '', exchange: 'MCX', symboltoken: 458305, buyorsell: 'SELL', ordertype: 'STOPLOSS', producttype: 'NORMAL',
    orderduration: 'DAY', price: 12900, triggerprice: 12950, quantityinlot: 1, disclosedquantity: 0, amoorder: 'N', algoid: '', goodtilldate: '', participantcode: '', tag: 'W00000001A' });
  ({ b } = brokerWith({ '/rest/trans/v2/placeorder': { http: 200, json: { status: 'FAILED', errorcode: 'MO3035', message: 'rate' } } }));
  const x = await b.place('a1', ORDER);
  assert.deepEqual([x.ok, x.definite, x.code], [false, true, 'RATE']);
  ({ b } = brokerWith({ '/rest/trans/v2/placeorder': { http: 502, json: null, raw: '<html>' } }));
  await assert.rejects(b.place('a1', ORDER), /not readable/);
  ({ b } = brokerWith({ '/rest/trans/v2/placeorder': new Error('timeout') }));
  await assert.rejects(b.place('a1', ORDER), /timeout/);
});

test('modify: fresh read first, every field repeated with the change and the read\'s lastmodifiedtime (M6)', async () => {
  const { b, calls } = brokerWith({ '/rest/book/v5/getorderdetailbyuniqueorderid': detail(), '/rest/trans/v5/modifyorder': { http: 200, json: { status: 'SUCCESS' } } });
  const r = await b.modify('a1', { id: 'U1', type: 4, stopPrice: 12960, limitPrice: 12910 });
  assert.equal(r.ok, true);
  assert.deepEqual(calls.map((c) => c.path), ['/rest/book/v5/getorderdetailbyuniqueorderid', '/rest/trans/v5/modifyorder']);
  assert.deepEqual(calls[1].body, { clientcode: '', uniqueorderid: 'U1', newordertype: 'STOPLOSS', neworderduration: 'DAY', newquantityinlot: 1,
    newdisclosedquantity: 0, newprice: 12910, newtriggerprice: 12960, newgoodtilldate: '', lastmodifiedtime: '10-Dec-2026 14:00:01', qtytradedtoday: 0 });
});

test('modify: MO1089 (time not current) → read again and retry once; nothing changed → no call; already traded → no call', async () => {
  let n = 0;
  let { b, calls } = brokerWith({ '/rest/book/v5/getorderdetailbyuniqueorderid': () => detail({ lastmodifiedtime: `t${++n}` }),
    '/rest/trans/v5/modifyorder': (body) => ({ http: 200, json: body.lastmodifiedtime === 't1' ? { status: 'FAILED', errorcode: 'MO1089', message: 'stale' } : { status: 'SUCCESS' } }) });
  assert.equal((await b.modify('a1', { id: 'U1', type: 4, limitPrice: 12910 })).ok, true);
  assert.equal(calls.filter((c) => c.path.includes('modifyorder')).length, 2);
  ({ b, calls } = brokerWith({ '/rest/book/v5/getorderdetailbyuniqueorderid': detail() }));
  assert.equal((await b.modify('a1', { id: 'U1', type: 4, limitPrice: 12900 })).code, 'NO_CHANGE');
  ({ b, calls } = brokerWith({ '/rest/book/v5/getorderdetailbyuniqueorderid': detail({ orderstatus: 'Traded' }) }));
  assert.equal((await b.modify('a1', { id: 'U1', type: 4, limitPrice: 12910 })).code, 'ALREADY_FILLED');
  assert.ok(!calls.some((c) => c.path.includes('modifyorder')));
  ({ b } = brokerWith({ '/rest/book/v5/getorderdetailbyuniqueorderid': detail(), '/rest/trans/v5/modifyorder': { http: 200, json: { status: 'FAILED', errorcode: '1000310', message: 'frozen' } } }));
  assert.equal((await b.modify('a1', { id: 'U1', type: 4, limitPrice: 12910 })).code, 'FROZEN');
});

test('cancel: refused because already traded / cancelled → read, right code back', async () => {
  const { b } = brokerWith({ '/rest/trans/v2/cancelorder': { http: 200, json: { status: 'FAILED', message: 'cannot cancel' } }, '/rest/book/v5/getorderdetailbyuniqueorderid': detail({ orderstatus: 'Traded' }) });
  assert.equal((await b.cancel('a1', 'U1')).code, 'ALREADY_FILLED');
  const c = brokerWith({ '/rest/trans/v2/cancelorder': { http: 200, json: { status: 'FAILED', message: 'x' } }, '/rest/book/v5/getorderdetailbyuniqueorderid': detail({ orderstatus: 'Cancel' }) });
  assert.equal((await c.b.cancel('a1', 'U1')).code, 'ALREADY_CANCELLED');
});

test('order book: fills and average price from the trade book; Traded with no trade yet → held as Confirm', async () => {
  const { b } = brokerWith({
    '/rest/book/v4/gettradebook': { http: 200, json: { status: 'SUCCESS', data: [
      { tradeno: 'T1', uniqueorderid: 'U1', tradeqty: 1, tradeprice: 12900 }, { tradeno: 'T2', uniqueorderid: 'U1', tradeqty: 1, tradeprice: 12910 }] } },
    '/rest/book/v5/getorderbook': { http: 200, json: { status: 'SUCCESS', data: [
      { uniqueorderid: 'U1', tag: 'W1', orderstatus: 'Traded', orderqty: 2, qtytradedtoday: 2, averageprice: 0, price: 12950, triggerprice: 0, ordertype: 'Limit', buyorsell: 'BUY' },
      { uniqueorderid: 'U2', tag: 'W2', orderstatus: 'Traded', orderqty: 1, qtytradedtoday: 1, averageprice: 0, price: 12950, triggerprice: 0, ordertype: 'Limit', buyorsell: 'BUY' }] } },
  });
  const r = await b.orderBook('a1');
  const u1 = r.orders.find((o) => o.id === 'U1'); const u2 = r.orders.find((o) => o.id === 'U2');
  assert.deepEqual([u1.status, u1.filledQty, u1.avgPrice, u1.tag, u1.side, u1.type], ['Traded', 2, 12905, 'W1', 1, 1]);
  assert.deepEqual([u2.status, u2.filledQty], ['CONFIRM', 0]);
});

class FakeWS extends EventEmitter {
  constructor() { super(); this.sent = []; FakeWS.last = this; }
  send(s) { this.sent.push(JSON.parse(s)); }
  close() { this.emit('close'); }
  terminate() { this.emit('close'); }
}

test('order + trade feed: in-band login, both subscriptions, heartbeat; order then trade → fill with price; duplicate trade once; no tokens in updates', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const b = new MoslBroker({ post: async () => ({ json: {} }) });
  const got = [];
  const f = new MoslOrderFeed({ account: 'a1', ctx: { clientId: 'C1', authToken: 'secret-auth', apiKey: 'secret-key' }, broker: b, WebSocket: FakeWS,
    onOrder: (a, u) => got.push(u) });
  f.start(); const ws = FakeWS.last; ws.emit('open');
  assert.deepEqual(ws.sent[0], { clientid: 'C1', authtoken: 'secret-auth', apikey: 'secret-key' });
  t.mock.timers.tick(600);
  assert.deepEqual(ws.sent.slice(1, 3).map((m) => m.action), ['OrderSubscribe', 'TradeSubscribe']);
  t.mock.timers.tick(30000);
  assert.equal(ws.sent.at(-1).action, 'heartbeat');
  ws.emit('message', JSON.stringify({ status: 'SUCCESS', message: 'Auth success' }));
  ws.emit('message', JSON.stringify({ uniqueorderid: 'U1', tag: 'W1', orderstatus: 'CONFIRM', orderqty: 1, price: 12950, ordertype: 'LIMIT', buyorsell: 'BUY' }));
  ws.emit('message', JSON.stringify({ uniqueorderid: 'U1', tag: 'W1', orderstatus: 'TRADED', orderqty: 1, qtytradedtoday: 1, averageprice: 0, price: 12950, ordertype: 'LIMIT', buyorsell: 'BUY' }));
  ws.emit('message', JSON.stringify({ tradeno: '240104192', uniqueorderid: 'U1', orderid: '62892', tradeqty: 1, tradeprice: 12941, tradetime: '10-Dec-2026 14:01:02' }));
  ws.emit('message', JSON.stringify({ tradeno: '240104192', uniqueorderid: 'U1', orderid: '62892', tradeqty: 1, tradeprice: 12941 }));
  assert.deepEqual(got.map((u) => [u.status, u.filledQty, u.avgPrice]), [['CONFIRM', 0, null], ['CONFIRM', 0, null], ['TRADED', 1, 12941]]);
  assert.ok(!JSON.stringify(got).includes('secret'));
  f.stop();
});

test('order feed: quiet 45 s → onStale (books read) and reopened → onReconnect (gap-fill)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const ev = [];
  const f = new MoslOrderFeed({ account: 'a1', ctx: { clientId: 'C1' }, broker: new MoslBroker(), WebSocket: FakeWS, onOrder: () => {},
    onStale: () => ev.push('stale'), onReconnect: () => ev.push('reconnect') });
  f.start(); FakeWS.last.emit('open');
  t.mock.timers.tick(50000);
  assert.deepEqual(ev, ['stale']);
  t.mock.timers.tick(3000); FakeWS.last.emit('open');
  assert.deepEqual(ev, ['stale', 'reconnect']);
  f.stop();
});

test('order calls are off unless the service is in live mode (test mode removed 0.6.0)', async () => {
  mosl.allowOrders('idle');
  await assert.rejects(mosl.post({}, '/rest/trans/v2/placeorder', {}), /order calls are off/);
  assert.equal(mosl.allowOrders('test'), false, 'test mode no longer exists');
  assert.equal(mosl.allowOrders('live'), true, 'live mode sends orders');
  await assert.rejects(mosl.post({}, '/rest/trans/v9/other', {}), /not an order call/);
  mosl.allowOrders('idle');
});

test('MO5002 ("network issue") on a modify is an unclear reply, never a refusal (MOSL T5, 17-Dec)', async () => {
  const { MoslBroker } = require('../broker/mosl.js');
  const b = new MoslBroker({ post: async (_c, path) => path.includes('orderdetail') || path.includes('OrderDetail')
    ? { http: 200, json: { status: 'SUCCESS', data: [{ uniqueorderid: 'U1', orderstatus: 'Confirm', ordertype: 'Limit', price: 12353, triggerprice: 0, quantityinlot: 1, totalqtytraded: 0, lastmodifiedtime: '17-Dec-2026 14:17:00' }] } }
    : { http: 200, json: { status: 'ERROR', message: 'Response Receive Failed Due to Some Network Issue', errorcode: 'MO5002' } } });
  b.setSession('a1', { clientId: 'X' });
  const r = await b.modify('a1', { id: 'U1', type: 1, limitPrice: 12352 });
  assert.equal(r.unclear, true); assert.equal(r.code, 'UNCLEAR');
});

test('cancel reply "Success" (title case, MOSL T8 17-Dec) counts as accepted', async () => {
  const { MoslBroker } = require('../broker/mosl.js');
  const b = new MoslBroker({ post: async () => ({ http: 200, json: { status: 'Success', message: 'Cancel Order Request Sent', errorcode: '' } }) });
  b.setSession('a1', { clientId: 'X' });
  assert.equal((await b.cancel('a1', 'U1')).ok, true);
});

test('C50 a trade message (MOSL puts no tag on trades) arriving before any order message → still carries the MOSL order id, with lots and price', () => {
  const b = new MoslBroker({ post: async () => ({ json: {} }) });
  const got = [];
  const f = new MoslOrderFeed({ account: 'a1', ctx: { clientId: 'C1' }, broker: b, WebSocket: FakeWS, onOrder: (a, u) => got.push(u) });
  f.handle(JSON.stringify({ tradeno: '9001', uniqueorderid: 'U7', orderid: '777', tradeqty: 2, tradeprice: 12600 }));
  assert.equal(got.length, 1);
  assert.equal(got[0].id, 'U7');
  assert.equal(got[0].tag, null);
  assert.deepEqual([got[0].filledQty, got[0].avgPrice], [2, 12600]);
});

test('C79 MOSL messages with wrong dates (1980, yesterday) → no time is taken from them; the update holds no date of MOSL\'s except lastmodifiedtime (sent back on a modify, M6)', () => {
  const b = new MoslBroker({ post: async () => ({ json: {} }) });
  const got = [];
  const f = new MoslOrderFeed({ account: 'a1', ctx: { clientId: 'C1' }, broker: b, WebSocket: FakeWS, onOrder: (a, u) => got.push(u) });
  f.handle(JSON.stringify({ uniqueorderid: 'U8', tag: 'W000000008', orderstatus: 'CONFIRM', orderqty: 1, price: 12600, ordertype: 'LIMIT', buyorsell: 'BUY',
    ordertime: '01-Jan-1980 00:00:00', exchangetime: '17-Dec-2026 23:59:59', recordinserttime: '01-Jan-1980 00:00:00', lastmodifiedtime: '01-Jan-1980 00:00:00' }));
  f.handle(JSON.stringify({ tradeno: '9002', uniqueorderid: 'U8', tradeqty: 1, tradeprice: 12598, tradetime: '01-Jan-1980 00:00:00' }));
  assert.equal(got.length, 2);
  for (const u of got) {
    const dated = Object.keys(u).filter((k) => /time|date|_at$/i.test(k));
    assert.deepEqual(dated, ['lastmodifiedtime']);
    assert.equal(u.tag, 'W000000008');
  }
  assert.deepEqual([got[1].filledQty, got[1].avgPrice], [1, 12598]);
});

test('C6 / R9.1.1 listen line (same code as wms-fyers): the probe is echoed and the MOSL heartbeat runs on the same connection', async () => {
  const { startListening } = require('../lib/listen.js');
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
  const l = startListening({ Client: FakeClient, pgConfig: {}, channels: ['wms_live_commands_new'], probeChannel: 'wms_probe_mosl_live', onNotify() {}, onConnect() {} });
  await assert.rejects(l.query('select 1'), /not connected/, 'no beat before the line is up');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(l.state.connected, true);
  assert.ok(l.state.probe && l.state.probe.okAt, 'first probe echoed');
  await l.query('select public.wms_mosl_beat($1::jsonb)', ['{}']);
  assert.ok(ran.some((x) => x.text.startsWith('select public.wms_mosl_beat')));
  l.stop();
});
