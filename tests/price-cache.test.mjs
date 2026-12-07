// price-cache.test.mjs — saved prices on this device (Phone Prices Plan v1, Phase 1, 07-Dec-2026).
// Runs the REAL wms-shared.js in a sandbox:
//   1. prices saved earlier are loaded on start, marked _saved, and the time stamp says "Saved · date" in red;
//   2. a saved price never counts as live (wmsPxLive) — fetch gates still fetch it;
//   3. only live prices are written back;
//   4. time stamp: green when live, amber when the last live update is over a minute old in market hours.
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import vm from 'vm';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

let pass = 0, fail = 0;
function ok(name, cond) { if (cond) pass++; else { fail++; console.log('FAIL', name); } }

const savedAt = new Date('2026-12-06T18:26:00Z').getTime();   // 06-Dec 23:56 IST
const store = { wms_px_cache_v1: JSON.stringify({ at: savedAt, p: { INFY: { lp: 1500, ch: 10, chp: 0.67 }, ZERO: { lp: 0 } } }) };
const el = { textContent: '', style: {}, title: '' };
const sandbox = {
  SUPABASE_URL: '', SUPABASE_ANON_KEY: '', window: {},
  document: { addEventListener() {}, hidden: true, getElementById: (id) => (id === 'fyers-refresh-time' ? el : null) },
  localStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } },
  console, Date, Math, JSON, Object, Array, String, Number, Boolean,
  parseInt, parseFloat, isNaN, isFinite, fetch: () => Promise.resolve({ ok: false }),
  setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {}
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(readFileSync(join(ROOT, 'wms-shared.js'), 'utf8'), sandbox, { filename: 'wms-shared.js' });
const S = sandbox, W = sandbox.window;

// 1. restore
ok('saved price loaded', S.wmsLivePrices.INFY && S.wmsLivePrices.INFY.lp === 1500);
ok('saved price marked', S.wmsLivePrices.INFY._saved === true);
ok('zero price not loaded', !S.wmsLivePrices.ZERO);
ok('savedAt set', W.wmsPxState.savedAt === savedAt);
S.wmsUpdateFyersTime();
ok('red saved label', /^Saved · 06-Dec 23:56$/.test(el.textContent) && el.style.color === '#dc2626');

// 2. live test
ok('saved is not live', S.wmsPxLive(S.wmsLivePrices.INFY) === false);
ok('missing is not live', S.wmsPxLive(undefined) === false);
ok('fresh is live', S.wmsPxLive({ lp: 10 }) === true);

// 3. save writes only live prices
S.wmsLivePrices.TCS = { lp: 3500, ch: -5, chp: -0.14 };
W.wmsPxState.lastLiveAt = Date.now();
S.wmsPxSave(true);
const saved = JSON.parse(store.wms_px_cache_v1);
ok('live price saved', saved.p.TCS && saved.p.TCS.lp === 3500);
ok('stale saved price not re-saved', !saved.p.INFY);
ok('save time = last live time', saved.at === W.wmsPxState.lastLiveAt);

// 4. time stamp colours
S.wmsIsRefreshWindow = () => true;
S.wmsUpdateFyersTime();
ok('green when live', el.style.color === '#059669');
W.wmsPxState.lastLiveAt = Date.now() - 90000;
S.wmsUpdateFyersTime();
ok('amber when overdue in market hours', el.style.color === '#d97706' && / ago$/.test(el.textContent));
S.wmsIsRefreshWindow = () => false;
S.wmsUpdateFyersTime();
ok('green after market close', el.style.color === '#059669');

console.log(`price-cache: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
