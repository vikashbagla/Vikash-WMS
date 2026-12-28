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

// ── per service (migration 235: cur.books) ──
const bk = (id, service, o = {}) => ({ book_id: id, service, up: true, status: 'subscribed', stale_s: 20, found: true, down: false, ...o });
const curB = (books) => ({ status: 'subscribed', stale_s: 20, live_books: books.map((b) => b.book_id), down_books: [], books });
const F = (id, o) => bk(id, 'wms-fyers', o), M = (id, o) => bk(id, 'wms-mosl', o);
T('per service: steady, nothing marked -> no poke', () => { const mem = {}; run(mem, curB([F('g'), M('m')])); eq(run(mem, curB([F('g'), M('m')])).poke, false); });
T('per service: MOSL down -> up pokes only the MOSL books', () => {
  const mem = {}; run(mem, curB([F('g'), F('r'), M('m')]));
  eq(run(mem, curB([F('g'), F('r'), M('m', { up: false, status: 'down' })])).poke, false);
  const d = run(mem, curB([F('g'), F('r'), M('m')])); eq([d.poke, d.book_ids], [true, ['m']]);
  eq(run(mem, curB([F('g'), F('r'), M('m')])).poke, false, 'no repeat');
});
T('per service: Fyers stale -> fresh pokes only the Fyers books', () => {
  const mem = {}; run(mem, curB([F('g'), M('m')])); run(mem, curB([F('g', { stale_s: 400, up: false }), M('m')]));
  eq(run(mem, curB([F('g'), M('m')])).book_ids, ['g']);
});
T('per service: a missing heartbeat counts as down', () => {
  const mem = {}; run(mem, curB([M('m')])); run(mem, curB([M('m', { found: false, up: false, status: null, stale_s: null })]));
  eq(run(mem, curB([M('m')])).book_ids, ['m']);
});
T('per service: starting alone is not an outage', () => {
  const mem = {}; run(mem, curB([M('m')])); run(mem, curB([M('m', { up: false, status: 'starting' })])); eq(run(mem, curB([M('m')])).poke, false);
});
T('per service: driver start pokes only marked books, per service, once', () => {
  const mem = { startupPending: true };
  const d = run(mem, curB([F('g', { down: true }), F('r'), M('m', { down: true })])); eq([d.poke, d.book_ids], [true, ['g', 'm']]);
  eq(run(mem, curB([F('g', { down: true }), M('m', { down: true })])).poke, false, 'never again on a timer');
});
T('per service: a service down at the driver start -> its marked books wait for the down -> up poke', () => {
  const mem = { startupPending: true };
  const d = run(mem, curB([F('g'), M('m', { down: true, up: false, status: 'down' })])); eq(d.poke, false);
  eq(run(mem, curB([F('g'), M('m', { down: true })])).book_ids, ['m']);
});
T('per service: both services back at once -> one poke for all', () => {
  const mem = {}; run(mem, curB([F('g', { up: false, status: 'down' }), M('m', { up: false, status: 'down' })]));
  eq(run(mem, curB([F('g'), M('m')])).book_ids, ['g', 'm']);
});
T('per service (27-Dec, C13): retry_stopped counts as down; its return pokes its books once', () => {
  const mem = {}; run(mem, curB([F('g'), M('m', { up: false, status: 'retry_stopped' })]));
  eq(mem.services['wms-mosl'].wasDown, true);
  eq(run(mem, curB([F('g'), M('m')])).book_ids, ['m']);
});
T('per service (27-Dec, C13): idle (outside the window) is neither down nor up', () => {
  const mem = {}; run(mem, curB([F('g'), M('m', { up: false, status: 'idle' })]));
  eq(!!(mem.services['wms-mosl'] && mem.services['wms-mosl'].wasDown), false);
  eq(run(mem, curB([F('g'), M('m')])).poke, false);
});
T('per service (27-Dec, C13): a "was silent" notice marks the service down -> its next up pokes once', () => {
  const mem = { services: { 'wms-fyers': { wasDown: true, started: true } } };
  eq(run(mem, curB([F('g'), M('m')])).book_ids, ['g']);
});
T('per service: no live books -> nothing', () => { eq(decideBrokerBack({}, curB([])).poke, false); });

console.log('\n  Passed: ' + pass + '\n  Failed: ' + fail);
if (fail) process.exit(1);
