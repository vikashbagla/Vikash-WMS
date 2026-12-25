// 0.9.3 (25-Dec-2026): MOSL contract lists loaded in the background once a session exists; one download per list per day;
// only the fields get() uses are kept.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { MoslContracts } = require('../lib/contracts-mosl.js');

function fake() {
  const calls = [];
  const post = async (ctx, path, body) => {
    calls.push(body.exchangename);
    await new Promise((r) => setTimeout(r, 20));
    return { http: 200, json: { data: [{ scripcode: 38620, ticksize: 0.1, marketlot: 75, lowercircuitprice: 6400, uppercircuitprice: 7800,
      maxqtyperorder: 1800, scripname: 'POLYCAB 25-Jan-2027', scripshortname: 'POLYCAB', isbanscrip: 'N', facevalue: 10, scripisinno: '' }] } };
  };
  const logs = [];
  return { calls, logs, c: new MoslContracts({ post, ctx: async () => ({}), log: (e, d) => logs.push([e, d]) }) };
}

test('warm loads MCX and NSE F&O in the background; an order mid-load waits for the same download', async () => {
  const { calls, logs, c } = fake();
  c.warm();
  const k = await c.get('NSEFO:38620');                  // arrives while the warm-up is still loading
  assert.equal(k.token, 38620); assert.equal(k.moslLot, 75); assert.equal(k.exchange, 'NSE'); assert.equal(k.segment, 'FNO');
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(calls.sort(), ['MCX', 'NSEFO'], 'one download per list');
  await c.get('NSEFO:38620'); await c.get('MCX:1');
  assert.equal(calls.length, 2, 'no second download the same day');
  assert.ok(logs.some(([e, d]) => e === 'contract_list_ready' && d.list === 'NSEFO'));
});

test('only the fields used are kept in memory', async () => {
  const { c } = fake();
  await c.get('NSEFO:38620');
  const row = c.lists.get('NSEFO').map.get(38620);
  assert.deepEqual(Object.keys(row).sort(), ['lowercircuitprice', 'marketlot', 'maxqtyperorder', 'scripcode', 'scripname', 'scripshortname', 'ticksize', 'uppercircuitprice']);
  const k = await c.get('NSEFO:38620');
  assert.deepEqual(k.band, { low: 6400, high: 7800 }); assert.equal(k.maxQty, 1800); assert.equal(k.tick, 0.1);
});
