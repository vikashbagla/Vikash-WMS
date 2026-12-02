// check-mf-redemption.test.mjs — a mutual-fund REDEMPTION posts with its FIFO cost and
// capital gain, using the REAL shared FIFO (wms-shared.js) + the real engine.
// Bug 2026-12-02: acctProcessMfTrades handed the shared FIFO pseudo-trades with no
// symbol / short_symbol; the engine keys lots by short_symbol || symbol and SKIPS a row
// with neither, so every MF lot was dropped and a redemption found 0 units of cost basis
// ("MF redemption with no cost basis") and was never posted. First real case: AJ,
// MIRAELMDIR, 13,467.864 units redeemed 03-Nov-2026 for 23,10,981.55 against 55
// purchases 2020-05-28 .. 2024-12-30 costing 13,74,993.75 (the real mf_trades rows).
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { readFileSync } from 'fs';
import vm from 'vm';
const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..');
const sandbox = {
  SUPABASE_URL: '', SUPABASE_ANON_KEY: '', window: {}, document: { addEventListener() {}, hidden: true },
  console, Date, Math, JSON, Object, Array, String, Number, Boolean,
  parseInt, parseFloat, isNaN, isFinite, fetch: () => Promise.resolve({ ok: false }),
  setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {}
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(readFileSync(join(ROOT, 'wms-shared.js'), 'utf8'), sandbox, { filename: 'wms-shared.js' });
const fifo = sandbox.wmsCalcFifoCost;
const { acctProcessMfTrades, voucherBalances } = require(join(ROOT, process.env.ACCT_ENGINE || 'accounting-engine.js'));

let pass = 0, fail = 0;
function ok(name, cond) { if (cond) pass++; else { fail++; console.log('FAIL', name); } }
const r2 = (n) => Math.round(n * 100) / 100;
const amt = (v, pred) => r2(v.lines.filter((l) => pred(l.ref || {})).reduce((a, l) => a + (l.debit || 0) - (l.credit || 0), 0));

const SEC = 'MIRAE';
const ctx = {
  securityById: { [SEC]: { security_type: 'MF', symbol: 'MIRAELMDIR', capital_gains: { ltcg: 'CG_LT', stcg: 'CG_ST_STT', lt_months: 12 } },
                  OTHER: { security_type: 'MF', symbol: 'OTHERMF', capital_gains: { ltcg: 'CG_LT', stcg: 'CG_ST_STT', lt_months: 12 } } },
  investorById: { AJ: { stt_accounting_method: true } }, brokerById: {}, book: { id: 'AJ' },
  fifo: fifo,
};
// AJ's real MIRAELMDIR purchases [date, units, amount]
const P = [['2020-05-28',498.912,25000],['2020-06-29',452.677,25000],['2020-07-28',424.182,24998.74],['2020-08-28',390.526,24998.74],['2020-10-28',388.499,24998.75],['2020-12-01',346.589,24998.77],['2020-12-28',331.46,24998.71],['2021-01-28',322.919,24998.77],['2021-03-01',292.024,24998.71],['2021-03-30',294.786,24998.74],['2021-04-28',290.663,24998.76],['2021-05-28',272.62,24998.71],['2021-06-28',263.283,24998.72],['2021-07-28',253.614,24998.73],['2021-08-30',242.196,24998.74],['2021-09-28',235.875,24998.74],['2021-10-28',232.346,24998.8],['2021-11-29',241.089,24998.76],['2021-12-28',236.163,24998.8],['2022-01-28',237.717,24998.8],['2022-02-28',247.905,24998.74],['2022-03-28',245.76,24998.71],['2022-04-28',241.503,24998.7],['2022-05-30',252.021,24998.72],['2022-06-28',263.339,24998.77],['2022-07-28',245.565,24998.76],['2022-08-29',240.632,24998.78],['2022-09-28',247.743,24998.76],['2022-10-28',239.452,24998.79],['2022-11-28',230.475,24998.7],['2022-12-28',235.653,24998.78],['2023-01-30',241.812,24998.77],['2023-02-28',244.386,24998.73],['2023-03-28',251.229,24998.79],['2023-04-28',235.316,24998.8],['2023-05-29',228.681,24998.72],['2023-06-28',218.49,24998.75],['2023-07-28',208.446,24998.72],['2023-08-28',205.55,24998.79],['2023-09-29',200.051,24998.77],['2023-10-30',206.822,24998.78],['2023-11-28',196.059,24998.7],['2023-12-28',180.567,24998.78],['2024-01-29',177.804,24998.71],['2024-02-28',174.335,24998.77],['2024-03-28',174.436,24998.77],['2024-04-29',167.69,24998.72],['2024-05-28',163.573,24998.7],['2024-06-28',154.309,24998.68],['2024-07-29',147.923,24998.69],['2024-08-28',146.36,24998.73],['2024-09-30',143.761,24998.74],['2024-10-28',154.109,24998.79],['2024-11-28',153.321,24998.68],['2024-12-30',154.646,25058.97]];
const rows = P.map((p, i) => ({ id: 'B' + String(i).padStart(3, '0'), investor_id: 'AJ', security_id: SEC, txn_type: 'PURCHASE', txn_date: p[0], units: p[1], amount: p[2] }));
rows.push({ id: 'R1', investor_id: 'AJ', security_id: SEC, txn_type: 'REDEMPTION', txn_date: '2026-11-03', units: 13467.864, amount: 2310981.55 });

const res = acctProcessMfTrades(rows, ctx);
const sell = res.vouchers.find((v) => v.mfId === 'R1');
ok('redemption is posted (was skipped: no cost basis)', !!sell && sell.type === 'PMS-MF-SELL');
ok('no "no cost basis" exception', !res.exceptions.some((e) => /no_cost_basis/.test(e.key || e.condition_key || e.title || '')) && !res.skipped.some((s) => s.id === 'R1'));
ok('Dr PMS Settlement = proceeds 23,10,981.55', sell && amt(sell, (r) => r.role === 'PMS_SETTLEMENT') === 2310981.55);
ok('Cr Investment = FIFO cost 13,74,993.75', sell && amt(sell, (r) => r.security_id === SEC) === -1374993.75);
const cg = sell ? r2(sell.lines.filter((l) => l.ref && l.ref.role && l.ref.role !== 'PMS_SETTLEMENT').reduce((a, l) => a + (l.credit || 0) - (l.debit || 0), 0)) : null;
ok('capital gain = 9,35,987.80', cg === 935987.8);
ok('voucher balances', sell && voucherBalances(sell.lines));
ok('purchases still post (55 buy vouchers)', res.vouchers.filter((v) => v.type === 'PMS-MF-BUY').length === 55);

// Two schemes in one book must NOT share lots: OTHER has no purchases → its redemption has no basis.
const res2 = acctProcessMfTrades(rows.concat([{ id: 'R2', investor_id: 'AJ', security_id: 'OTHER', txn_type: 'REDEMPTION', txn_date: '2026-11-04', units: 10, amount: 1000 }]), ctx);
ok('other scheme cannot borrow MIRAE lots', res2.skipped.some((s) => s.id === 'R2') && res2.vouchers.some((v) => v.mfId === 'R1'));

console.log(`check-mf-redemption: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
