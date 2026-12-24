// Rulebook R13 (23-Dec-2026): account reads on request — positions. Every request is answered (ok or error).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { handleRead, positions } = require('../lib/reads.js');

const mk = ({ token = null, session = 'TOK', net = [], fail = null } = {}) => {
  const calls = []; const tokens = new Map(token ? [['A1', token]] : []);
  return {
    calls, tokens,
    deps: {
      log: () => {},
      broker: { tokens, setSession: (a, t) => tokens.set(a, t),
        positions: async (a) => (fail ? { ok: false, message: fail } : { ok: true, netPositions: net }) },
      gate: { call: async (op, args) => { calls.push([op, args]); return op === 'read_session' ? { ok: true, sessions: session ? { A1: session } : {} } : { ok: true }; } },
    },
  };
};
const req = (kind = 'positions') => JSON.stringify({ id: 'r1', kind, iba: 'A1', login_key: 'VEINS' });

test('positions: Fyers symbol is the key; MCX in lots, NSE in units', () => {
  assert.deepEqual(positions([{ symbol: 'MCX:GOLDM27JANFUT', netQty: 2 }, { symbol: 'NSE:RELIANCE26DECFUT', netQty: -1000 }, { symbol: 'NSE:X', qty: 3, side: -1 }]), [
    { key: 'MCX:GOLDM27JANFUT', key_type: 'symbol', exchange: 'MCX', qty: 2, unit: 'lots' },
    { key: 'NSE:RELIANCE26DECFUT', key_type: 'symbol', exchange: 'NSE', qty: -1000, unit: 'units' },
    { key: 'NSE:X', key_type: 'symbol', exchange: 'NSE', qty: -3, unit: 'units' },
  ]);
});

test('no session held → asks the gate once, then reads and answers', async () => {
  const m = mk({ net: [{ symbol: 'MCX:GOLDM27JANFUT', netQty: 1 }] });
  const a = await handleRead(req(), m.deps);
  assert.equal(a.ok, true);
  assert.deepEqual(m.calls.map((c) => c[0]), ['read_session', 'read_result']);
  assert.equal(m.tokens.get('A1'), 'TOK');
  assert.equal(m.calls[1][1].result.positions[0].unit, 'lots');
});

test('session already held → no session call', async () => {
  const m = mk({ token: 'OLD' });
  await handleRead(req(), m.deps);
  assert.deepEqual(m.calls.map((c) => c[0]), ['read_result']);
});

test('not logged in today, Fyers error, or a read not offered → answered as an error, never silent', async () => {
  for (const [opts, kind, re] of [[{ session: null }, 'positions', /not logged in today/], [{ token: 'T', fail: 'boom' }, 'positions', /Fyers positions: boom/], [{ token: 'T' }, 'funds', /not offered by wms-fyers/]]) {
    const m = mk(opts);
    const a = await handleRead(req(kind), m.deps);
    assert.equal(a.ok, false); assert.match(a.error, re);
    const last = m.calls[m.calls.length - 1];
    assert.equal(last[0], 'read_result'); assert.equal(last[1].ok, false);
  }
});

test('bad notice → ignored, no broker call', async () => {
  const m = mk({ token: 'T' });
  for (const p of ['nope', JSON.stringify({ kind: 'positions' })]) assert.equal((await handleRead(p, m.deps)).ok, false);
  assert.equal(m.calls.length, 0);
});
