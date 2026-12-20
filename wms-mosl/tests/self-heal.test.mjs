// C105 (Rulebook R9.3 — the 14-Dec Fyers case): the service starts, follows no order, and the queue has working orders
// (e.g. the start came before the day's login) → within 5 minutes one ORDERS_NOT_FOLLOWED alert and a clean self-restart,
// which rebuilds every working order. Never mid-chase, not in the first 4 minutes, not in idle mode.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { checkFollowed } = require('../lib/self-heal.js');

function deps(over = {}) {
  const seen = { alerts: [], stops: [], logs: [] };
  const d = { mode: 'live', startedAt: 0, now: () => 5 * 60000, followed: () => 0, readWorking: async () => [{ id: 'r1' }, { id: 'r2' }],
    chasing: () => false, alert: async (e) => seen.alerts.push(e), stop: (why) => seen.stops.push(why), log: (ev) => seen.logs.push(ev), ...over };
  return { d, seen };
}

test('C105 working orders in the queue, none followed → one ORDERS_NOT_FOLLOWED alert, then a clean restart', async () => {
  const { d, seen } = deps();
  assert.equal(await checkFollowed(d), 'restarted');
  assert.equal(seen.alerts.length, 1);
  assert.equal(seen.alerts[0].code, 'ORDERS_NOT_FOLLOWED');
  assert.match(seen.alerts[0].text, /0 of 2 working orders/);
  assert.deepEqual(seen.stops, ['health-orders-not-followed']);
});

test('C105 no restart: idle mode, first 4 minutes, orders followed, nothing working, or the queue cannot be read', async () => {
  for (const [over, want] of [
    [{ mode: 'idle' }, 'off'],
    [{ now: () => 3 * 60000 }, 'starting'],
    [{ followed: () => 2 }, 'following'],
    [{ readWorking: async () => ({ rows: [] }) }, 'nothing_working'],
    [{ readWorking: async () => { throw new Error('gate down'); } }, 'check_failed'],
  ]) {
    const { d, seen } = deps(over);
    assert.equal(await checkFollowed(d), want);
    assert.equal(seen.alerts.length + seen.stops.length, 0, want);
  }
});

test('C105 a chase is running → waits (checked again in 5 minutes), no alert, no restart', async () => {
  const { d, seen } = deps({ chasing: () => true });
  assert.equal(await checkFollowed(d), 'waiting');
  assert.equal(seen.alerts.length + seen.stops.length, 0);
});

test('C105 the alert cannot be sent → still restarts (the restart is what rebuilds the orders)', async () => {
  const { d, seen } = deps({ alert: async () => { throw new Error('gate down'); } });
  assert.equal(await checkFollowed(d), 'restarted');
  assert.equal(seen.stops.length, 1);
});

test('C105 the working count read on the listen line (a number, 20-Dec) works the same as rows from the gate', async () => {
  const { d, seen } = deps({ readWorking: async () => 2 });
  assert.equal(await checkFollowed(d), 'restarted');
  assert.match(seen.alerts[0].text, /0 of 2 working orders/);
  const z = deps({ readWorking: async () => 0 });
  assert.equal(await checkFollowed(z.d), 'nothing_working');
});
