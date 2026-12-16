// price-engine.test.mjs — Phase 4 price engine (Phone Prices Plan, 16-Dec-2026).
// Runs the REAL wms-shared.js in a sandbox with a fake price service:
//   1. refreshes started together join one request;
//   2. timer groups: only the asked-for group is requested;
//   3. green only when most of the asked-for prices came back; a near-empty reply pauses requests;
//   4. per-device daily count; remembered daily login.
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import vm from 'vm';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

let pass = 0, fail = 0;
function ok(name, cond) { if (cond) pass++; else { fail++; console.log('FAIL', name); } }

const store = {};
const el = { textContent: '', style: {}, title: '' };
let calls = [], reply = null;
const sandbox = {
  SUPABASE_URL: '', SUPABASE_ANON_KEY: '', window: {},
  document: { addEventListener() {}, hidden: false, getElementById: (id) => (id === 'fyers-refresh-time' ? el : null) },
  localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } },
  console: { log() {}, warn() {}, error() {} }, Date, Math, JSON, Object, Array, String, Number, Boolean, Promise,
  parseInt, parseFloat, isNaN, isFinite, Infinity, fetch: () => Promise.resolve({ ok: false }),
  setInterval: () => 0, clearInterval: () => {}, setTimeout: (f) => 0, clearTimeout: () => {}
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(readFileSync(join(ROOT, 'wms-shared.js'), 'utf8'), sandbox, { filename: 'wms-shared.js' });
const S = sandbox, W = sandbox.window;

W.fyersToken = 'db';
W.fyersCall = async (p) => {
  calls.push(p.symbols.slice());
  S.wmsPxCountRequests(p.symbols.length);
  await new Promise((r) => setImmediate(r));
  return reply ? reply(p) : { s: 'ok', d: p.symbols.map((s) => ({ v: { symbol: s, short_name: s.replace(/^[A-Z]+:/, ''), lp: 100, ch: 1, chp: 1 } })) };
};
S.wmsRefreshRender = () => {};
S.wmsIsRefreshWindow = () => true;
vm.runInContext(`wmsRefreshSymbols = [
  { fyersKey: 'NSE:AAA-EQ', cacheKey: 'AAA', tier: 'core' },
  { fyersKey: 'NSE:BBB-EQ', cacheKey: 'BBB', tier: 'core' },
  { fyersKey: 'NSE:CCC-EQ', cacheKey: 'CCC', tier: 'watch' },
  { fyersKey: 'NSE:DDD-EQ', cacheKey: 'DDD', tier: 'slow' },
  { fyersKey: 'NSE:EEE-EQ', cacheKey: 'EEE', tier: 'core' },
  { fyersKey: 'NSE:FFF-EQ', cacheKey: 'FFF', tier: 'core' },
  { fyersKey: 'NSE:GGG-EQ', cacheKey: 'GGG', tier: 'core' }];
  wmsRefreshFirstDone = true;`, sandbox);

// 1. joined refreshes
const a = S.wmsStandardRefresh(true), b = S.wmsStandardRefresh(true), c = S.wmsStandardRefresh(false);
await Promise.all([a, b, c]);
ok('three refreshes started together → one request', calls.length === 1);
ok('full refresh asked for every symbol', calls[0].length === 7);
ok('green after a full reply', W.wmsPxState.lastLiveAt > 0 && W.wmsPxState.lastCover === 1);
ok('every price carries its time', S.wmsLivePrices.AAA.at > 0);
await S.wmsStandardRefresh(true);
ok('a full refresh just done is reused (no new request)', calls.length === 1);

// 2. groups
calls = [];
await S.wmsStandardRefresh(true, { tiers: ['core'] });
ok('core tick asks only core symbols', calls.length === 1 && calls[0].length === 5 && calls[0].indexOf('NSE:CCC-EQ') < 0 && calls[0].indexOf('NSE:DDD-EQ') < 0);

// 3. near-empty reply → not green, requests paused
W.wmsPxState.lastLiveAt = 0;
reply = (p) => ({ s: 'ok', d: [{ v: { symbol: p.symbols[0], short_name: p.symbols[0].replace(/^[A-Z]+:/, ''), lp: 100 } }] });
await S.wmsStandardRefresh(true, { tiers: ['core'] });
ok('1 of 5 priced → not green', W.wmsPxState.lastLiveAt === 0 && W.wmsPxState.lastCover === 0.2);
ok('near-empty reply pauses price requests', S.wmsPxCoolingDown() === true);
reply = null;

// 4. daily count + remembered login
ok('requests counted for today', S.wmsPxRequestsToday() >= 3);
ok('no login remembered yet', S.wmsPxRememberedLogin() === false);
S.wmsPxRememberLogin(true);
ok('today\'s login remembered', S.wmsPxRememberedLogin() === true);
store.wms_login_day_v1 = JSON.stringify({ day: '2000-01-01', ok: true });
ok('an old day\'s login is not used', S.wmsPxRememberedLogin() === false);

console.log(`price-engine: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
