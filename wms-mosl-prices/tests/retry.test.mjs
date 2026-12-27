// C21 / DP2 (Pings and Checks Review v4, owner 27-Dec-2026): a failed start waits 5 min, then 10 min; the 3rd failure stops
// the retries ("retry_stopped"); then one try every 30 min.
import test from 'node:test';
import assert from 'node:assert/strict';
import { nextStartTry } from '../service.js';

test('start retries: 5 min, 10 min, then stopped → every 30 min', () => {
  const t0 = 1_000_000;
  assert.deepEqual(nextStartTry(1, false, t0), { at: t0 + 5 * 60_000, stopped: false });
  assert.deepEqual(nextStartTry(2, false, t0), { at: t0 + 10 * 60_000, stopped: false });
  assert.deepEqual(nextStartTry(3, false, t0), { at: t0 + 30 * 60_000, stopped: true });
  assert.deepEqual(nextStartTry(4, true, t0), { at: t0 + 30 * 60_000, stopped: true });
});
