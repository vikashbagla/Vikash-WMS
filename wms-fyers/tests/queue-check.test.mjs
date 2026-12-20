// 20-Dec-2026 (owner: log ingest) — the minute queue check asks the database on the listen line and calls the gate only
// when a row waits; the line down → the gate, as before (a missed notice still waits at most 60 s, Rulebook R2.3).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { minuteCheck, workingCount } = require('../lib/queue-check.js');

const line = (q) => ({ query: async (sql, params) => { line.last = { sql, params }; if (q instanceof Error) throw q; return { rows: [{ q }] }; } });

test('nothing waiting → no gate call', async () => {
  const drained = [];
  assert.equal(await minuteCheck({ listener: line({ waiting: false, working: 3 }), broker: 'x', drain: (w) => drained.push(w) }), 'none');
  assert.deepEqual(drained, []);
  assert.match(line.last.sql, /wms_service_queue/);
});

test('a row waiting → the gate claims it', async () => {
  const drained = [];
  assert.equal(await minuteCheck({ listener: line({ waiting: true }), broker: 'x', drain: (w) => drained.push(w) }), 'claimed');
  assert.deepEqual(drained, ['safety-poll']);
});

test('listen line down (or no line yet) → falls back to the gate', async () => {
  for (const listener of [line(new Error('listen line not connected')), null]) {
    const drained = [];
    assert.equal(await minuteCheck({ listener, broker: 'x', drain: (w) => drained.push(w) }), 'fallback');
    assert.deepEqual(drained, ['safety-poll-fallback']);
  }
});

test('self-heal count read on the line; unreadable → null (the caller asks the gate)', async () => {
  assert.equal(await workingCount(line({ working: 4, working_with_session: 2 }), 'x', false), 4);
  assert.equal(await workingCount(line({ working: 4, working_with_session: 2 }), 'x', true), 2);
  assert.equal(await workingCount(line(new Error('down')), 'x', true), null);
  assert.equal(await workingCount(null, 'x', true), null);
});
