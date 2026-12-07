// scalp-driver.test.mjs — the wms-scalp driver's pure helpers (Scalp Redo Plan v5 §3.8, tracker 5.1).
// Run: node wms-live/scalp-driver.test.mjs
import { decidePoke, bookPokeState, tickWindowOpen, decideSessionPokes, hmsToSec } from './scalp-poke.js';
let pass = 0, fail = 0;
const T = (n, f) => { try { f(); console.log('PASS  ' + n); pass++; } catch (e) { console.error('FAIL  ' + n + '\n      ' + e.message); fail++; } };
const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((m || '') + ' expected ' + JSON.stringify(b) + ' got ' + JSON.stringify(a)); };
const MCX = { is_open: true, open_time: '09:00:00', close_time: '23:55:00' };
const book = (o = {}) => ({ book_id: 'b1', mode: 'live', symbol: 'MCX:SILVERMIC27FEBFUT', direction: 'long', entry_interval: 1200,
  band_lower: 140000, band_upper: 170000, arm: 152000, arm_epoch: 100, first_entry: false, rearm_trigger: 154400, paper_target: 153500,
  session: MCX, roll_time: '14:00', ...o });
const s = (h, m, x = 0) => h * 3600 + m * 60 + x;

T('per book: its own arm, band, rearm; a live book never watches a target (S16)', () => {
  const st = bookPokeState(book());
  eq([st.trigger, st.bandLo, st.rearm, st.target, st.rollMin], [152000, 140000, 154400, null, 840]);
});
T('paper book watches its nearest target', () => { eq(bookPokeState(book({ mode: 'paper' })).target, 153500); });
T('poke memory survives a re-read (no double poke on the same level)', () => {
  const st = bookPokeState(book());
  const d = decidePoke(st, 151990, 1e6, 3000, true); eq(d.why, 'level-cross'); Object.assign(st, d.set);
  const again = bookPokeState(book(), st);
  eq(decidePoke(again, 151900, 1e6, 3000, true).poke, false);
});
T('arm moved by the engine → the new level pokes', () => {
  const st = bookPokeState(book(), { lastCrossKey: '152000@100' });
  const st2 = bookPokeState(book({ arm: 150800, arm_epoch: 200 }), st);
  eq(decidePoke(st2, 150800, 1e6, 3000, true).why, 'level-cross');
});
T('price up to arm + 2 intervals → rearm poke (the arm steps up — 2.2)', () => {
  eq(decidePoke(bookPokeState(book()), 154400, 1e6, 3000, true).why, 'rearm-cross');
});
T('calendar hours: nothing before open + 30 s, nothing after the close, nothing on a holiday (1.3, 3.12)', () => {
  eq([tickWindowOpen(MCX, s(9, 0, 10)), tickWindowOpen(MCX, s(9, 0, 30)), tickWindowOpen(MCX, s(23, 56)), tickWindowOpen({ ...MCX, is_open: false }, s(12, 0))], [false, true, false, false]);
});
T('session open: bell at 09:00, entries at 09:00:30, each once a day', () => {
  const st = bookPokeState(book());
  let d = decideSessionPokes(st, '2026-12-08', s(9, 0, 5), s(8, 0), '2026-12-08'); eq([d.bell, d.entries], [true, false]); Object.assign(st, d.set);
  d = decideSessionPokes(st, '2026-12-08', s(9, 0, 31), s(8, 0), '2026-12-08'); eq([d.bell, d.entries], [false, true]); Object.assign(st, d.set);
  d = decideSessionPokes(st, '2026-12-08', s(10, 0), s(8, 0), '2026-12-08'); eq([d.bell, d.entries], [false, false]);
});
T('a restart after the bell is not a new open (2.4)', () => {
  const d = decideSessionPokes(bookPokeState(book()), '2026-12-08', s(12, 0), s(11, 59), '2026-12-08'); eq([d.bell, d.entries], [false, false]);
});
T('running since yesterday → today\'s open is poked', () => {
  const d = decideSessionPokes(bookPokeState(book()), '2026-12-08', s(9, 0, 1), s(22, 0), '2026-12-07'); eq(d.bell, true);
});
T('hmsToSec', () => { eq([hmsToSec('09:15:00'), hmsToSec('23:55'), hmsToSec('x')], [33300, 86100, null]); });

console.log(`\n${fail ? '❌' : '✅'} scalp driver helpers: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
