// codes-sync.test — the weekly MOSL code refresh (MOSL Plan §5.1, Rulebook R3.2.3), on fake MOSL lists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { compare, CodesSync, expiryOf } = require('../lib/codes-sync.js');

const lists = {
  NSE: [{ scripcode: 2885, scripisinno: 'INE002A01018', scripshortname: 'RELIANCE' },
        { scripcode: 9999, scripisinno: 'INE999Z01011', scripshortname: 'NEWCO' }],
  BSE: [{ scripcode: 500325, scripisinno: 'INE002A01018', scripshortname: 'RELIANCE' },
        { scripcode: 532215, scripisinno: 'INE238A01034', scripshortname: 'AXISBANK' },
        { scripcode: 199105, scripisinno: 'INF346A01034', scripshortname: 'ICICSENNAV' },    // iNAV — never used
        { scripcode: 555555, scripisinno: 'INF346A01034', scripshortname: 'SENSEXIETF' }],
  NSEFO: [{ scripcode: 59097, scripshortname: 'RELIANCE', scripname: 'RELIANCE 29-Dec-2026', instrumentname: 'FUTSTK' },
          { scripcode: 35346, scripshortname: 'NIFTY', scripname: 'NIFTY 28-Dec-2027 CE 30000', instrumentname: 'OPTIDX', optiontype: 'CE', strikeprice: 30000 }],
  BSEFO: [{ scripcode: 825283, scripshortname: 'BSX', scripname: 'BSX 24-DEC-2026 PE 80100', instrumentname: 'OPTIDX', optiontype: 'PE', strikeprice: 80100, ultoken: 1 },
          { scripcode: 840001, scripshortname: 'AXSB', scripname: 'AXSB 28-JAN-2027 CE 1140', instrumentname: 'OPTSTK', optiontype: 'CE', strikeprice: 1140, ultoken: 532215 },
          { scripcode: 840002, scripshortname: 'ZZZQ', scripname: 'ZZZQ 28-JAN-2027 CE 10', instrumentname: 'OPTSTK', optiontype: 'CE', strikeprice: 10, ultoken: 999999 }],
  MCX: [{ scripcode: 578779, scripshortname: 'GOLDM', scripname: 'GOLDM 05-Jan-2027', instrumentname: 'FUTCOM' }],
};
const master = {
  db: [
    ['a', 'INE002A01018', { nse_code: 2885, nse_symbol: 'RELIANCE', bse_code: 500325, bse_symbol: 'RELIANCE' }],   // unchanged
    ['b', 'INE999Z01011', null],                                                                                 // added (NSE only)
    ['c', 'INF346A01034', null],                                                                                 // added — BSE, iNAV skipped
    ['d', 'INE111A01011', { nse_code: 1, nse_symbol: 'GONE' }],                                                   // no longer listed → kept
    ['e', 'INE222A01011', null],                                                                                 // not matched
  ],
  nfo: [
    ['f', 'NSE', 'FUTURES', 'RELIANCE', '2026-12-29', null, null, { exchange: 'NSEFO', code: 59097, symbol: 'old name' }],  // unchanged (code same)
    ['g', 'MCX', 'FUTURES', 'GOLDM', '2027-01-05', null, null, { exchange: 'MCX', code: 1, symbol: 'x' }],                 // updated
    ['h', 'NSE', 'OPTIONS', 'NIFTY', '2027-12-28', '30000', 'CE', null],                                                    // added
    ['i', 'BSE', 'OPTIONS', 'SENSEX', '2026-12-24', 80100, 'PE', null],                                                    // added — BSX = SENSEX
    ['j', 'BSE', 'OPTIONS', 'AXISBANK', '2027-01-28', '1140', 'CE', null],                                                 // added — via underlying token
    ['k', 'BSE', 'OPTIONS', 'BANKEX', '2027-01-28', '62000', 'CE', null],                                                  // not matched (not in the list)
  ],
};

test('expiry is read from the contract name', () => {
  assert.equal(expiryOf({ scripname: 'GOLDM 05-Jan-2027' }), '2027-01-05');
  assert.equal(expiryOf({ scripname: 'BSX 24-DEC-2026 PE 80100' }), '2026-12-24');
  assert.equal(expiryOf({ scripname: 'RELIANCE' }), null);
});

test('only changes are sent; not-listed codes are kept; iNAV codes never used', () => {
  const { changes, counts } = compare(lists, master);
  const byId = Object.fromEntries(changes.map((c) => [c.id, c]));
  assert.deepEqual(Object.keys(byId).sort(), ['b', 'c', 'g', 'h', 'i', 'j']);
  assert.equal(byId.i.mosl.code, 825283);
  assert.deepEqual(byId.j.mosl, { exchange: 'BSEFO', code: 840001, symbol: 'AXSB 28-JAN-2027 CE 1140' });
  assert.deepEqual(byId.b.mosl, { nse_code: 9999, nse_symbol: 'NEWCO' });
  assert.deepEqual(byId.c.mosl, { bse_code: 555555, bse_symbol: 'SENSEXIETF' });
  assert.deepEqual(byId.g.mosl, { exchange: 'MCX', code: 578779, symbol: 'GOLDM 05-Jan-2027' });
  assert.equal(byId.h.mosl.code, 35346);
  assert.equal(byId.d, undefined, 'a code no longer listed is kept (rule 4.2)');
  assert.deepEqual(counts.by.db, { added: 2, updated: 0, no_longer_listed: 1, not_matched: 1, unchanged: 1 });
  assert.deepEqual(counts.by.nfo, { added: 3, updated: 1, no_longer_listed: 0, not_matched: 1, unchanged: 1 });
  assert.equal(counts.bse_fo.stock_by_token, 1);
  assert.equal(counts.bse_fo.unresolved, 1);
  assert.deepEqual(counts.bse_fo.index.BSX, { as: 'SENSEX', ultoken: 1, sample: 'BSX 24-DEC-2026 PE 80100' });
  assert.equal(counts.lists.NSEFO, 2);
  assert.deepEqual(counts.ids, { no_longer_listed: ['d'], not_matched: ['e', 'k'] });
});

test('a share listed on one exchange only keeps its other exchange code', () => {
  const m = { db: [['x', 'INE002A01018', { nse_code: 2885, nse_symbol: 'RELIANCE', bse_code: 500325, bse_symbol: 'RELIANCE' }]], nfo: [] };
  const { changes, counts } = compare({ NSE: lists.NSE, BSE: [] }, m);
  assert.equal(changes.length, 0);
  assert.equal(counts.by.db.no_longer_listed, 1);
});

function fakeSync({ failLogin = 0, at }) {
  const calls = []; let logins = 0; let now = at;
  const s = new CodesSync({
    now: () => now,
    call: async (op, args) => { calls.push({ op, args }); if (op === 'start') return { ok: true, run_id: 7 }; if (op === 'rows') return { ok: true, ...master }; return { ok: true, written: { db: 2, nfo: 2 } }; },
    login: async () => { logins++; if (logins <= failLogin) throw new Error('login failed: 502'); return { s: logins }; },
    forget: () => {}, post: async (_c, _p, b) => ({ http: 200, json: { data: lists[b.exchangename] } }),
  });
  return { s, calls, set: (ms) => { now = ms; }, logins: () => logins };
}
const ist = (iso) => Date.parse(iso + '+05:30');

test('Monday 08:35 (owner 02-Jan-2027): one run, then nothing more that day', async () => {
  const f = fakeSync({ at: ist('2026-12-21T08:34:00') });
  await f.s.tick(); assert.equal(f.calls.length, 0, 'not before 08:35');
  f.set(ist('2026-12-21T08:35:00')); await f.s.tick();
  assert.deepEqual(f.calls.map((c) => c.op), ['start', 'rows', 'apply']);
  assert.equal(f.calls[0].args.trigger, 'saturday');
  assert.equal(f.calls[2].args.changes.length, 6);
  f.set(ist('2026-12-21T12:00:00')); await f.s.tick();
  assert.equal(f.calls.length, 3, 'done for the day');
});

test('Saturday (old day) and other weekdays: no run unless the button is pressed', async () => {
  const sat = fakeSync({ at: ist('2027-01-02T10:30:00') });
  await sat.s.tick(); assert.equal(sat.calls.length, 0, 'no Saturday run any more');
  sat.set(ist('2027-01-02T08:35:00')); await sat.s.tick(); assert.equal(sat.calls.length, 0);
  const f = fakeSync({ at: ist('2026-12-17T10:30:00') });
  await f.s.tick(); assert.equal(f.calls.length, 0);
  f.s.request(); await f.s.tick();
  assert.equal(f.calls[0].args.trigger, 'button');
});

test('MOSL down: retried every 30 min with a fresh login; failure reported each time', async () => {
  const f = fakeSync({ failLogin: 2, at: ist('2026-12-21T08:35:00') });
  await f.s.tick();
  assert.deepEqual(f.calls.map((c) => c.op), ['start', 'failed']);
  assert.equal(f.calls[1].args.final, false);
  f.set(ist('2026-12-21T08:50:00')); await f.s.tick(); assert.equal(f.calls.length, 2, 'waits 30 min');
  f.set(ist('2026-12-21T09:05:00')); await f.s.tick();
  assert.equal(f.calls[2].args.trigger, 'retry');
  f.set(ist('2026-12-21T09:35:00')); await f.s.tick();
  assert.deepEqual(f.calls.slice(-3).map((c) => c.op), ['start', 'rows', 'apply']);
  assert.equal(f.logins(), 3, 'a fresh login for every try');
});

test('C19 (27-Dec): MOSL down all Monday — 3 tries, the 3rd is final (one alert), then nothing more that day', async () => {
  const f = fakeSync({ failLogin: 99, at: ist('2026-12-28T08:35:00') });
  for (const t of ['08:35', '09:05', '09:35', '10:05', '15:00', '22:30']) { f.set(ist(`2026-12-28T${t}:00`)); await f.s.tick(); }
  const failed = f.calls.filter((c) => c.op === 'failed');
  assert.equal(failed.length, 3, 'at most 3 tries (26-Dec made 26)');
  assert.deepEqual(failed.map((c) => c.args.final), [false, false, true], 'only the 3rd ends the retries');
  assert.equal(f.logins(), 3);
});

test('C19: after a stop, the next morning login tries once; works → recovered (after_stop); fails → quiet, waits for the next login', async () => {
  const f = fakeSync({ failLogin: 4, at: ist('2026-12-28T08:35:00') });
  for (const t of ['08:35', '09:05', '09:35']) { f.set(ist(`2026-12-28T${t}:00`)); await f.s.tick(); }
  f.set(ist('2026-12-29T07:00:00')); await f.s.tick();
  assert.equal(f.logins(), 3, 'Tuesday before the login: no try (not Monday, no login)');
  f.set(ist('2026-12-29T08:00:00')); await f.s.onLogin();
  let last = f.calls.at(-1);
  assert.equal(last.op, 'failed'); assert.equal(last.args.final, false, 'a failed recovery try raises no new alert');
  assert.equal(await f.s.onLogin() === null, false, 'still pending: the next login tries again');
  last = f.calls.at(-1);
  assert.equal(last.op, 'apply'); assert.equal(last.args.after_stop, true, 'the function sends the recovered alert');
  assert.equal(f.s.onLogin(), null, 'nothing pending after it worked');
});
