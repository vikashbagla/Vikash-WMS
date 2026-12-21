// 20-Dec-2026 (owner: log ingest) — heartbeat row 5 straight to the database on one kept-open connection; any failure →
// false, so the service falls back to its Edge Function; tokens never reach the row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeBeatWriter, redact } from '../lib/beat.js';

function fakeClient(opts = {}) {
  const made = [];
  class C { constructor(cfg) { this.cfg = cfg; this.q = []; made.push(this); }
    on() {} async connect() { if (opts.failConnect) throw new Error('no db'); }
    async query(sql, p) { if (opts.failQuery) throw new Error('boom'); this.q.push({ sql, p }); return { rows: [] }; }
    async end() {} }
  return { C, made };
}
const cfg = { host: 'h', user: 'u', password: 'p', database: 'd', port: 5432 };

test('one connection kept for every beat; the statement is wms_prices_beat', async () => {
  const { C, made } = fakeClient();
  const w = makeBeatWriter(cfg, { Client: C });
  assert.equal(await w.write({ status: 'idle' }), true);
  assert.equal(await w.write({ status: 'idle' }), true);
  assert.equal(made.length, 1, 'no new connection per beat');
  assert.match(made[0].q[0].sql, /wms_prices_beat/);
});

test('database unreachable or the write fails → false (caller uses the Edge Function)', async () => {
  for (const o of [{ failConnect: true }, { failQuery: true }]) {
    const { C } = fakeClient(o);
    assert.equal(await makeBeatWriter(cfg, { Client: C }).write({ status: 'idle' }), false);
  }
  assert.equal(await makeBeatWriter({}, {}).write({}), false, 'no PG settings → false');
});

test('tokens are redacted before the row is written', () => {
  const s = redact(JSON.stringify({ last_error: 'login eyJhbGciOiJIUzI1.eyJzdWIiOiIx.abcDEF_ghi failed, key ' + 'a'.repeat(48) }));
  assert.ok(!s.includes('eyJhbGci'));
  assert.ok(!s.includes('a'.repeat(48)));
});
