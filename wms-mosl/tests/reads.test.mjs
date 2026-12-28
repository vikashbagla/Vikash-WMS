// MOSL reads on request (0.7.0, 21-Dec-2026; MOSL Plan 4.2.3 / 4.2.4 / 3.8): the window's balance, positions and
// trade book are read by this service (MOSL answers only the Droplet — M1) and answered through the gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { handleRead, PATHS, orders } = require('../lib/reads.js');

// MOSL's margin summary as read live on 21-Dec (getreportmarginsummary, Veins), trimmed
const MARGIN = [
  { srno: 103, particulars: 'Total Available Margin for FNO', amount: 161238.13 },
  { srno: 105, particulars: 'Total Available Margin for Comm', amount: 150000 },
  { srno: 201, particulars: 'Cash deposit', amount: 49390 },
  { srno: 220, particulars: 'Non cash deposit', amount: 111848.13 },
  { srno: 321, particulars: 'Margin Usage(B) FO', amount: 0 },
  { srno: 360, particulars: 'Margin Usage(B) Commodity', amount: 11238.13 },
];

function deps(reply, over = {}) {
  const seen = { posts: [], gate: [], sessions: [], logs: [] };
  const d = {
    session: async (iba, key) => { seen.sessions.push([iba, key]); return { ctx: true }; },
    post: async (ctx, path, body) => { seen.posts.push(path); return typeof reply === 'function' ? reply(path) : reply; },
    gate: { call: async (op, args) => { seen.gate.push([op, args]); return { ok: true }; } },
    log: (ev, data) => seen.logs.push([ev, data]),
    ...over,
  };
  return { d, seen };
}
const req = (kind, extra = {}) => JSON.stringify({ id: 'r1', kind, iba: 'acct-1', login_key: 'VEINS', ...extra });

test('balance: margin summary (21-Dec live layout) → F&O and Commodity available, each on its own, answered through the gate', async () => {
  const { d, seen } = deps({ http: 200, json: { status: 'SUCCESS', data: MARGIN } });
  const a = await handleRead(req('funds'), d);
  assert.equal(a.ok, true);
  assert.deepEqual(seen.sessions, [['acct-1', 'VEINS']]);
  assert.deepEqual(seen.posts, [PATHS.funds]);
  const [op, args] = seen.gate[0];
  assert.equal(op, 'read_result'); assert.equal(args.id, 'r1'); assert.equal(args.ok, true);
  assert.equal(args.result.funds.available_fo, 161238.13, 'F&O as MOSL gives it');
  assert.equal(args.result.funds.available_commodity, 150000, 'Commodity as MOSL gives it — not combined with F&O');
  assert.equal(args.result.funds.used_commodity, 11238.13);
  assert.equal(args.result.funds.used_fo, 0);
  assert.equal(args.result.funds.available, undefined, 'no combined figure');
  assert.equal(args.result.funds.cash, 49390);
  assert.equal(args.result.funds.lines.length, 6);
});

test('positions: net = buy − sell per contract; empty book ("NO RECORDS FOUND") is an empty list, not an error', async () => {
  const row = { exchange: 'MCX', clientcode: 'X1', symbol: 'GOLDM 05-Jan-2027', symboltoken: 123, buyquantity: 3, sellquantity: 1, productname: 'NORMAL' };
  let { d, seen } = deps({ http: 200, json: { status: 'SUCCESS', data: [row] } });
  let a = await handleRead(req('positions'), d);
  assert.equal(a.ok, true);
  const p = seen.gate[0][1].result.positions[0];
  assert.equal(p.net_qty, 2); assert.equal(p.code, '123'); assert.equal(p.clientcode, undefined);
  ({ d, seen } = deps({ http: 200, json: { status: 'SUCCESS', message: 'NO RECORDS FOUND' } }));
  a = await handleRead(req('positions'), d);
  assert.equal(a.ok, true);
  assert.deepEqual(seen.gate[0][1].result.positions, []);
});

test('trade book: account codes are never passed back', async () => {
  const { d, seen } = deps({ http: 200, json: { status: 'SUCCESS', data: [{ clientcode: 'X1', uniqueorderid: 'U1', tradeno: 'T1', tradeqty: 1, tradeprice: 100 }] } });
  await handleRead(req('trades'), d);
  const t = seen.gate[0][1].result.trades[0];
  assert.equal(t.clientcode, undefined); assert.equal(t.uniqueorderid, 'U1');
});

test('failures are answered (the window never waits for nothing): MOSL error, login failure, no login key', async () => {
  let { d, seen } = deps({ http: 200, json: { status: 'ERROR', message: 'Session expired' } });
  let a = await handleRead(req('funds'), d);
  assert.equal(a.ok, false); assert.equal(seen.gate[0][1].ok, false); assert.match(seen.gate[0][1].error, /Session expired/);

  ({ d, seen } = deps(null, { session: async () => { throw new Error('login failed: bad TOTP'); } }));
  a = await handleRead(req('funds'), d);
  assert.equal(seen.gate[0][1].ok, false); assert.match(seen.gate[0][1].error, /bad TOTP/);

  ({ d, seen } = deps(null));
  a = await handleRead(req('funds', { login_key: '' }), d);
  assert.equal(seen.sessions.length, 0, 'never logs in without the account\'s own key');
  assert.equal(seen.gate[0][1].ok, false);
});

test('bad notices are ignored without a MOSL call: not JSON, unknown kind, no id', async () => {
  for (const p of ['nope', JSON.stringify({ id: 'r1', kind: 'holdings', iba: 'a', login_key: 'VEINS' }), JSON.stringify({ kind: 'funds', iba: 'a' })]) {
    const { d, seen } = deps({ http: 200, json: { status: 'SUCCESS', data: [] } });
    const a = await handleRead(p, d);
    assert.equal(a.ok, false); assert.equal(seen.posts.length, 0); assert.equal(seen.gate.length, 0);
  }
});

test('a gate that cannot be reached is logged, never thrown', async () => {
  const { d, seen } = deps({ http: 200, json: { status: 'SUCCESS', data: MARGIN } }, { gate: { call: async () => { throw new Error('network'); } } });
  const a = await handleRead(req('funds'), d);
  assert.equal(a.ok, true);
  assert.ok(seen.logs.some(([ev]) => ev === 'read_post_failed'));
});

// MOSL Plan 4.5: the 08:00 daily login moves from the relay to this service
test('daily login: logs in with the account\'s key, proves it with one read, saves today\'s session', async () => {
  const saved = [];
  const { d, seen } = deps({ http: 200, json: { status: 'SUCCESS', data: MARGIN } },
    { session: async (iba, key) => { seen.sessions.push([iba, key]); return { authToken: 'tok', loggedInAt: '2026-12-22T02:30:00.000Z' }; },
      saveSession: async (key, token) => { saved.push([key, token]); return { ok: true }; } });
  const a = await handleRead(req('login'), d);
  assert.equal(a.ok, true);
  assert.deepEqual(saved, [['VEINS', 'tok']]);
  assert.deepEqual(seen.posts, [PATHS.login]);
  assert.equal(seen.gate[0][1].ok, true);
  assert.equal(seen.gate[0][1].result.logged_in_at, '2026-12-22T02:30:00.000Z');
  assert.equal(JSON.stringify(seen.gate[0][1]).includes('tok'), false, 'the session never goes back through the gate');
});

test('daily login: a session that cannot be saved fails the login (broker-login retries and alerts)', async () => {
  const { d, seen } = deps({ http: 200, json: { status: 'SUCCESS', data: MARGIN } },
    { session: async () => ({ authToken: 'tok' }), saveSession: async () => ({ ok: false, error: 'save 500' }) });
  const a = await handleRead(req('login'), d);
  assert.equal(a.ok, false);
  assert.match(seen.gate[0][1].error, /not saved: save 500/);
});

test('orders read (0.8.3): order book path, rows passed on without account codes', () => {
  assert.equal(PATHS.orders, '/rest/book/v5/getorderbook');
  const o = orders([{ clientid: 'X1', uniqueorderid: 'U1', orderqty: 10, lotsize: 10, symboltoken: 123 }]);
  assert.equal(o[0].clientid, undefined);
  assert.equal(o[0].orderqty, 10);
});

test('positions carry the R13.3 standard fields: MOSL code as key, MCX in lots, NSE F&O in units (0.9.2)', () => {
  const { positions } = require('../lib/reads.js');
  const p = positions([{ exchange: 'MCX', symbol: 'GOLDM 05-Jan-2027', symboltoken: 578779, buyquantity: 2, sellquantity: 0 },
                       { exchange: 'NSEFO', symbol: 'RELIANCE 30-Dec-2026', symboltoken: 111, buyquantity: 0, sellquantity: 500 },
                       { exchange: 'NSE', symbol: 'RELIANCE', symboltoken: 2885, buyquantity: 5, sellquantity: 0 }]);
  assert.deepEqual([p[0].key, p[0].key_type, p[0].qty, p[0].unit], ['578779', 'code', 2, 'lots']);
  assert.deepEqual([p[1].key, p[1].qty, p[1].unit], ['111', -500, 'units']);
  assert.equal(p[2].unit, null, 'shares: not confirmed, no lots given');
  assert.equal(p[0].code, '578779', 'older field kept for the live window');
});

// 0.9.1 (24-Dec-2026): a login made after midnight was ended by MOSL overnight but kept as "today's"; 08:00 / 08:05 failed
test('daily login always logs in afresh (never reuses a held session)', async () => {
  const opts = [];
  const { d } = deps({ http: 200, json: { status: 'SUCCESS', data: MARGIN } },
    { session: async (iba, key, o) => { opts.push(o); return { authToken: 'tok' }; }, saveSession: async () => ({ ok: true }) });
  const a = await handleRead(req('login'), d);
  assert.equal(a.ok, true);
  assert.deepEqual(opts, [{ fresh: true, why: 'login' }]);
});

test('a read answered "Invalid Token" logs in again once and retries', async () => {
  const opts = []; let n = 0;
  const { d, seen } = deps((path) => (++n === 1 ? { http: 200, json: { status: 'ERROR', message: 'Invalid Token' } } : { http: 200, json: { status: 'SUCCESS', data: [] } }),
    { session: async (iba, key, o) => { opts.push(o); return { ctx: n }; } });
  const a = await handleRead(req('trades'), d);
  assert.equal(a.ok, true);
  assert.deepEqual(opts, [{ fresh: false, why: 'read' }, { fresh: true, why: 'read' }]);
  assert.equal(seen.posts.length, 2);
  assert.ok(seen.logs.some(([ev]) => ev === 'read_relogin'));
});

test('still "Invalid Token" after the fresh login → answered as an error (no loop)', async () => {
  const { d, seen } = deps({ http: 200, json: { status: 'ERROR', message: 'Invalid Token' } });
  const a = await handleRead(req('funds'), d);
  assert.equal(a.ok, false);
  assert.equal(seen.posts.length, 2, 'one retry only');
  assert.match(seen.gate[0][1].error, /Invalid Token/);
});

test('deadSession: Invalid Token / 401 / expired session yes; other MOSL errors no', async () => {
  const { deadSession } = require('../lib/reads.js');
  assert.equal(deadSession({ http: 200, json: { message: 'Invalid Token' } }), true);
  assert.equal(deadSession({ http: 401, json: null }), true);
  assert.equal(deadSession({ http: 200, json: { message: 'Session expired' } }), true);
  assert.equal(deadSession({ http: 200, json: { message: 'NO RECORDS FOUND' } }), false);
  assert.equal(deadSession({ http: 500, raw: 'Bad gateway' }), false);
});
