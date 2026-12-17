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

// 4b. After the NSE / BSE close (15:30 IST) only MCX stays on the shared copy (official closing prices from Fyers).
ok('before 15:30 a share is read from the copy', S.wmsPxShareable('NSE:AAA-EQ', 929) === true);
ok('from 15:30 a share goes to Fyers', S.wmsPxShareable('NSE:AAA-EQ', 930) === false && S.wmsPxShareable('NSE:X26DECFUT', 1000) === false);
ok('MCX stays on the copy after 15:30', S.wmsPxShareable('MCX:GOLDM27JANFUT', 1300) === true);
// The rest of these checks run as if in market hours, whatever the clock says.
vm.runInContext('var _wmsPxShareableReal = wmsPxShareable; wmsPxShareable = function (k) { return _wmsPxShareableReal(k, 600); };', sandbox);

// 5. Shared MOSL copy (Live Prices Stream Plan v3, phase 4): a switched user's symbols come from the copy,
//    the rest still go to Fyers; a stale copy (over 2 min) sends them back to Fyers.
S._wmsPxCoolUntil = 0; vm.runInContext('_wmsPxCoolUntil = 0; _wmsPxLastFullAt = 0; _wmsAuthToken = "jwt";', sandbox);
W.WMS_PRICE_WORKER_URL = 'https://w';
vm.runInContext(`wmsRefreshSymbols = [
  { fyersKey: 'NSE:AAA-EQ', cacheKey: 'AAA', tier: 'core', user: 'holdings' },
  { fyersKey: 'NSE:BBB-EQ', cacheKey: 'BBB', tier: 'core', user: 'holdings' },
  { fyersKey: 'NSE:CCC-EQ', cacheKey: 'CCC', tier: 'core', user: 'watchlist' }];
  WMS_PX_SHARED_USERS.holdings = true;`, sandbox);
let sharedAt = Date.now(), sharedReads = 0;
S.fetch = async (url) => { sharedReads++; return { ok: true, json: async () => ({ ok: true, updated_at: sharedAt,
  prices: { 'NSE:AAA-EQ': { lp: 110, pc: 100, h: 111, l: 99 }, 'NSE:BBB-EQ': { lp: 50, pc: 0 } } }) }; };
calls = [];
await S.wmsStandardRefresh(true, { manual: true });
ok('holdings switched: only the watchlist symbol goes to Fyers', calls.length === 1 && calls[0].length === 1 && calls[0][0] === 'NSE:CCC-EQ');
ok('shared price used, with change from previous close', S.wmsLivePrices.AAA.lp === 110 && S.wmsLivePrices.AAA.ch === 10 && S.wmsLivePrices.AAA.chp === 10 && S.wmsLivePrices.AAA.src === 'mosl');
ok('shared copy read once', sharedReads === 1);
sharedAt = Date.now() - 180000; vm.runInContext('_wmsPxShared.readAt = 0;', sandbox);
calls = [];
await S.wmsStandardRefresh(true, { manual: true });
ok('copy over 2 min old → holdings go back to Fyers', calls.length === 1 && calls[0].length === 3);
vm.runInContext('WMS_PX_SHARED_USERS.holdings = false;', sandbox);

// 6. Any price request (fyersCall): answered from the fresh copy; only missing symbols reported for Fyers.
vm.runInContext('WMS_PX_SHARED_ALL = true; _wmsPxShared.readAt = 0;', sandbox);
sharedAt = Date.now();
const q = await S.wmsPxQuotesFromShared(['NSE:AAA-EQ', 'NSE:ZZZ-EQ']);
ok('copy answers what it has, in Fyers shape', q.d.length === 1 && q.d[0].n === 'NSE:AAA-EQ' && q.d[0].v.lp === 110 && q.d[0].v.chp === 10 && q.d[0].v.symbol === 'NSE:AAA-EQ');
ok('missing symbols left for Fyers', q.missing.length === 1 && q.missing[0] === 'NSE:ZZZ-EQ');
sharedAt = Date.now() - 180000; vm.runInContext('_wmsPxShared.readAt = 0;', sandbox);
const q2 = await S.wmsPxQuotesFromShared(['NSE:AAA-EQ']);
ok('stale copy → everything to Fyers', q2.d.length === 0 && q2.missing.length === 1);
vm.runInContext('WMS_PX_SHARED_ALL = false;', sandbox);

console.log(`price-engine: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
