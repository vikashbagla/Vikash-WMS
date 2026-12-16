// scalp-broker-back.test.mjs — "broker back" poke decision (Scalp Open Items 3.5, mig 209). Run: node wms-live/scalp-broker-back.test.mjs
import { decideBrokerBack, BROKER_STALE_S } from './scalp-poke.js';
let pass = 0, fail = 0;
const T = (n, f) => { try { f(); console.log('PASS  ' + n); pass++; } catch (e) { console.error('FAIL  ' + n + '\n      ' + e.message); fail++; } };
const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((m || '') + ' expected ' + JSON.stringify(b) + ' got ' + JSON.stringify(a)); };
const cur = (o = {}) => ({ status: 'subscribed', stale_s: 20, live_books: ['g', 'r', 'u'], down_books: [], ...o });
const run = (mem, c) => { const d = decideBrokerBack(mem, c); Object.assign(mem, d.set); return d; };

T('steady up, nothing marked, no start pending -> no poke', () => { eq(decideBrokerBack({}, cur()).poke, false); });
T('down (status) -> remembered, no poke', () => { const d = decideBrokerBack({}, cur({ status: 'down' })); eq([d.poke, d.set.wasDown], [false, true]); });
T('stale row (3 min) counts as down', () => { eq(decideBrokerBack({}, cur({ stale_s: BROKER_STALE_S })).set.wasDown, true); });
T('down -> up: one poke for every live book', () => {
  const mem = {}; run(mem, cur({ status: 'down' }));
  const d = run(mem, cur()); eq([d.poke, d.why, d.book_ids], [true, 'broker-back', ['g', 'r', 'u']]);
  eq(run(mem, cur()).poke, false, 'second minute: no repeat');
});
T('down -> starting -> up: pokes once when up', () => {
  const mem = {}; run(mem, cur({ status: 'down' }));
  eq(run(mem, cur({ status: 'starting' })).poke, false);
  eq(run(mem, cur()).poke, true);
});
T('stale -> fresh: pokes once', () => { const mem = {}; run(mem, cur({ stale_s: 400 })); eq(run(mem, cur()).poke, true); });
T('down -> up with no live books -> no poke, memory cleared', () => {
  const mem = {}; run(mem, cur({ status: 'down', live_books: [] })); const d = run(mem, cur({ live_books: [] })); eq([d.poke, mem.wasDown], [false, false]);
});
T('starting alone (a routine restart of the order service) is not an outage', () => {
  const mem = {}; run(mem, cur({ status: 'starting' })); eq(run(mem, cur()).poke, false);
});
T('driver start, service up, marked rungs -> one poke for the marked books only', () => {
  const mem = { startupPending: true };
  const d = run(mem, cur({ down_books: ['r'] })); eq([d.poke, d.why, d.book_ids], [true, 'start-marked', ['r']]);
  eq(run(mem, cur({ down_books: ['r'] })).poke, false, 'never again on a timer');
});
T('driver start, nothing marked -> no poke, start cleared', () => {
  const mem = { startupPending: true }; eq(run(mem, cur()).poke, false); eq(mem.startupPending, false);
});
T('driver start while the service is still down -> waits, then the down->up poke covers it', () => {
  const mem = { startupPending: true }; run(mem, cur({ status: 'down', down_books: ['r'] }));
  const d = run(mem, cur({ down_books: ['r'] })); eq([d.poke, d.book_ids], [true, ['g', 'r', 'u']]); eq(mem.startupPending, false);
});
T('a broker still failing after the poke is not retried every minute', () => {
  const mem = {}; run(mem, cur({ status: 'down' })); run(mem, cur());
  for (let i = 0; i < 5; i++) eq(run(mem, cur({ down_books: ['g'] })).poke, false);
});
T('no health row -> nothing', () => { eq(decideBrokerBack({}, { status: null }).poke, false); eq(decideBrokerBack({}, null).poke, false); });

console.log('\n  Passed: ' + pass + '\n  Failed: ' + fail);
if (fail) process.exit(1);
