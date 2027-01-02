// wms-mosl/lib/codes-sync.js — the weekly MOSL code refresh (17-Dec-2026).
// MOSL Order Build Plan v3 §5.1, tracker 3.2.3; Order Service Rulebook v4 R3.2.3 (your rule 17-Dec: the weekly sync
// keeps MOSL codes current too — never left stale; design OK'd 17-Dec).
//
//   1. When: Monday 08:35 IST, before the market opens (owner 02-Jan-2027 — MOSL does not log in on a Saturday; the
//      Saturday 10:30 run failed every week). Still after the Saturday 10:00 Fyers sync, so new contracts are in the master.
//      On its own, outside the Saturday sync function. The run's database label stays 'saturday' (the weekly run).
//      Also when you press "MOSL Sync" in Master Data (a database notice on channel wms_mosl_codes).
//   2. Downloads MOSL's lists (MOSL answers only the Droplet, M1): NSE and BSE shares, NSE and BSE F&O, MCX.
//   3. Compares them with the master (read through the signed function securities-mosl-sync) and sends back ONLY
//      the changes; the function writes them (the Droplet cannot write to the database — R11).
//   4. Per row: matched → MOSL code added or updated; no longer in MOSL's list → code kept, row reported;
//      expired contract → skipped (the master read leaves them out); MOSL's list is the only source — Fyers codes
//      are not checked.
//   5. MOSL down → at most 3 tries 30 min apart (DP2, Pings and Checks Review v4 C19 — owner 27-Dec-2026; it made 26 on
//      26-Dec), each with a fresh MOSL login; codes left as they were. After the 3rd: one alert, and the next try once at
//      the next morning login (onLogin) — never a loop. If that try works: one "recovered" alert with the report.
//   6. Report: its own email after each run (sent by the function); MOSL unreachable → one alert, only when it stops.
// Read-only towards MOSL (only /rest/login/ and /rest/report/ — lib/mosl.js refuses anything else here).
'use strict';

const LISTS = ['NSE', 'BSE', 'NSEFO', 'BSEFO', 'MCX'];
const FO_EXCHANGE = { NSEFO: 'NSE', BSEFO: 'BSE', MCX: 'MCX' };
/** BSE index short names in MOSL's BSE F&O list → the master's underlying name (17-Dec; checked by bse_fo in the report). */
const BSE_INDEX = { BSX: 'SENSEX', BKX: 'BANKEX', BIT: 'FOCIT', SX50: 'SENSEX50' };   // BIT = BSE Focused IT (Fyers FOCIT)
const RETRY_MS = 30 * 60000;
const MAX_TRIES = 3;                     // C19 (27-Dec-2026): then stop, one alert, next try at the next morning login
const RUN_DAY = 1;                      // Monday (owner 02-Jan-2027; was Saturday)
const START_MIN = 8 * 60 + 35;           // 08:35 IST, before the market opens
const LAST_MIN = 23 * 60;                // no new try after 23:00 IST; a failure then is final for the day

const MON = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
/** Expiry as YYYY-MM-DD, read from the contract's name (MOSL's own expiry number is unreliable — M11). */
function expiryOf(row) {
  const m = /(\d{1,2})-([A-Za-z]{3})-(\d{4})/.exec(String(row.scripname || '') + ' ' + String(row.expirydate || ''));
  if (!m || MON[m[2].toUpperCase()] == null) return null;
  return new Date(Date.UTC(+m[3], MON[m[2].toUpperCase()], +m[1])).toISOString().slice(0, 10);
}
const isInav = (list, code) => list === 'BSE' && code >= 199000 && code <= 199999;   // BSE indicative-NAV codes (14-Dec)
const sameNum = (a, b) => a != null && b != null && Math.abs(Number(a) - Number(b)) < 1e-6;

/**
 * Pure comparison (tested). lists: { NSE:[rows], BSE:[rows], NSEFO:[…], BSEFO:[…], MCX:[…] } as MOSL sends them.
 * master: { db:[[id, isin, mosl]], nfo:[[id, EX, TYPE, UNDERLYING, expiry, strike, opt, mosl]] } from mosl_codes_rows().
 * Returns { changes:[{t,id,mosl}], counts }.
 */
function compare(lists, master) {
  const changes = [];
  const ids = { no_longer_listed: [], not_matched: [] };      // row ids, so the report can list them (D9 / D11)
  const by = { db: { added: 0, updated: 0, no_longer_listed: 0, not_matched: 0, unchanged: 0 },
               nfo: { added: 0, updated: 0, no_longer_listed: 0, not_matched: 0, unchanged: 0 } };

  // ---- shares: by ISIN, per exchange (NSE, BSE); lowest code wins a duplicate, iNAV codes never used ----
  const eq = { NSE: new Map(), BSE: new Map() };
  for (const list of ['NSE', 'BSE']) {
    for (const x of lists[list] || []) {
      const isin = String(x.scripisinno || '').trim().toUpperCase(); const code = Number(x.scripcode);
      if (isin.length !== 12 || !code || isInav(list, code)) continue;
      const have = eq[list].get(isin);
      if (!have || code < have.code) eq[list].set(isin, { code, symbol: String(x.scripshortname || x.scripname || '').trim() });
    }
  }
  for (const [id, isin, old] of master.db || []) {
    const was = old && typeof old === 'object' ? old : {};
    const next = { ...was };
    let listed = false, dropped = false;
    for (const [list, k] of [['NSE', 'nse'], ['BSE', 'bse']]) {
      const hit = eq[list].get(String(isin || '').toUpperCase());
      if (hit) { listed = true; next[`${k}_code`] = hit.code; next[`${k}_symbol`] = hit.symbol; }
      else if (was[`${k}_code`] != null) dropped = true;                    // kept (rule 4.2), reported
    }
    const changed = ['nse_code', 'bse_code'].some((k) => (was[k] ?? null) !== (next[k] ?? null));
    const hadAny = was.nse_code != null || was.bse_code != null;
    if (changed) { changes.push({ t: 'db', id, mosl: next }); by.db[hadAny ? 'updated' : 'added']++; }
    else if (dropped) { by.db.no_longer_listed++; ids.no_longer_listed.push(id); }
    else if (!listed && !hadAny) { by.db.not_matched++; ids.not_matched.push(id); }
    else by.db.unchanged++;
  }

  // ---- F&O and MCX: exchange + underlying + expiry (+ option type + strike) ----
  // BSE F&O uses BSE's own short names (BSX = SENSEX, AXISBANK options under a BSE asset code), so its underlying is
  // read from MOSL's own lists (tracker 3.2.5, your OK 17-Dec): an index by BSE_INDEX; a stock by its underlying
  // token (ultoken) looked up in MOSL's BSE share list. bse_fo in the report shows how each name was resolved.
  const bseCash = new Map((lists.BSE || []).map((x) => [Number(x.scripcode), String(x.scripshortname || '').trim().toUpperCase()]));
  const bseFo = { index: {}, stock_by_token: 0, unresolved: 0, unresolved_names: {} };
  const underlyingOf = (list, x) => {
    const short = String(x.scripshortname || '').trim().toUpperCase();
    if (list !== 'BSEFO') return short;
    const instr = String(x.instrumentname || '').toUpperCase();
    if (/IDX$/.test(instr)) {
      const name = BSE_INDEX[short] || short;
      if (!bseFo.index[short]) bseFo.index[short] = { as: name, ultoken: x.ultoken ?? null, sample: String(x.scripname || '') };
      return name;
    }
    const viaToken = bseCash.get(Number(x.ultoken));
    if (viaToken) { bseFo.stock_by_token++; return viaToken; }
    bseFo.unresolved++;
    if (Object.keys(bseFo.unresolved_names).length < 40 && !bseFo.unresolved_names[short]) bseFo.unresolved_names[short] = { ultoken: x.ultoken ?? null, sample: String(x.scripname || '') };
    return short;
  };
  const fo = new Map();
  for (const list of ['NSEFO', 'BSEFO', 'MCX']) {
    for (const x of lists[list] || []) {
      const instr = String(x.instrumentname || '').toUpperCase(); const exp = expiryOf(x); const code = Number(x.scripcode);
      if (!exp || !code) continue;
      const base = `${FO_EXCHANGE[list]}|${underlyingOf(list, x)}|${exp}`;
      let key = null;
      if (/^FUT/.test(instr)) key = `${base}|FUT`;
      else if (/^OPT/.test(instr)) key = `${base}|${String(x.optiontype || '').trim().toUpperCase()}|${Number(x.strikeprice)}`;
      if (key && !fo.has(key)) fo.set(key, { exchange: list, code, symbol: String(x.scripname || '').trim() });
    }
  }
  for (const [id, ex, type, und, expiry, strike, opt, old] of master.nfo || []) {
    const was = old && typeof old === 'object' ? old : null;
    const base = `${ex}|${und}|${String(expiry).slice(0, 10)}`;
    let hit = null;
    if (type === 'FUTURES') hit = fo.get(`${base}|FUT`);
    else if (opt && strike != null) {
      hit = fo.get(`${base}|${String(opt).toUpperCase()}|${Number(strike)}`);
      if (!hit) for (const [k, v] of fo) { if (k.startsWith(`${base}|${String(opt).toUpperCase()}|`) && sameNum(k.split('|').pop(), strike)) { hit = v; break; } }
    }
    if (!hit) { const k = was && was.code != null ? 'no_longer_listed' : 'not_matched'; by.nfo[k]++; ids[k].push(id); continue; }
    if (was && Number(was.code) === hit.code && was.exchange === hit.exchange) { by.nfo.unchanged++; continue; }
    changes.push({ t: 'nfo', id, mosl: hit });
    by.nfo[was && was.code != null ? 'updated' : 'added']++;
  }

  const sum = (k) => by.db[k] + by.nfo[k];
  const counts = { added: sum('added'), updated: sum('updated'), no_longer_listed: sum('no_longer_listed'), not_matched: sum('not_matched'),
    unchanged: sum('unchanged'), by, ids, bse_fo: bseFo, lists: Object.fromEntries(LISTS.map((l) => [l, (lists[l] || []).length])) };
  return { changes, counts };
}

const istParts = (ms) => { const t = new Date(ms + 330 * 60000); return { day: t.getUTCDay(), min: t.getUTCHours() * 60 + t.getUTCMinutes(), date: t.toISOString().slice(0, 10) }; };

class CodesSync {
  /** call(op, args) = a signed call to securities-mosl-sync; login() → a fresh MOSL session; post = mosl.post. */
  constructor({ call, login, forget, post, log = () => {}, now = () => Date.now() }) {
    Object.assign(this, { call, login, forget, post, log, now });
    this.running = false; this.doneDay = null; this.lastTry = 0; this.attempts = 0; this.attemptsDay = null; this.pendingButton = false;
    this.pendingLogin = false;            // stopped after MAX_TRIES: try once at the next morning login
    this.last = null;
  }

  /** Once a minute: Monday from 08:35 until it has worked that day, a try every 30 min (5.1); a pressed button at once. */
  async tick() {
    if (this.running) return;
    const p = istParts(this.now());
    if (this.pendingButton) { this.pendingButton = false; return this.run('button'); }
    if (p.day !== RUN_DAY || p.min < START_MIN || p.min > LAST_MIN || this.doneDay === p.date) return;
    if (this.attemptsDay !== p.date) { this.attemptsDay = p.date; this.attempts = 0; this.lastTry = 0; }
    if (this.attempts >= MAX_TRIES) return;                          // stopped for today; the next morning login tries once
    if (this.lastTry && this.now() - this.lastTry < RETRY_MS) return;
    return this.run(this.attempts ? 'retry' : 'saturday');
  }

  /** The Master Data button (database notice). */
  request() { this.pendingButton = true; }

  /** C19 / DP2.4: the morning login is a natural point — a refresh that stopped tries once now. */
  onLogin() {
    if (!this.pendingLogin || this.running) return null;
    this.pendingLogin = false;
    return this.run('retry', { afterStop: true });
  }

  async run(trigger, opts = {}) {
    if (this.running) return null;
    this.running = true; this.lastTry = this.now();
    const p = istParts(this.now());
    if (trigger !== 'button') this.attempts++;
    let runId = null; let ctx = null;
    try {
      const s = await this.call('start', { trigger });
      runId = s && s.run_id;
      ctx = await this.login();                                      // a fresh MOSL login for every try (5.1)
      const lists = {};
      for (const name of LISTS) {
        const r = await this.post(ctx, '/rest/report/v3/getscripsbyexchangename', { clientcode: '', exchangename: name }, 180000);
        const rows = r && r.json && Array.isArray(r.json.data) ? r.json.data : [];
        if (!rows.length) throw new Error(`MOSL list ${name} empty (http ${r && r.http})`);
        lists[name] = rows;
      }
      const master = await this.call('rows', {});
      if (!master || !master.ok) throw new Error(`master read failed: ${(master && master.error) || 'no reply'}`);
      const { changes, counts } = compare(lists, master);
      const a = await this.call('apply', { run_id: runId, trigger, changes, counts, after_stop: !!opts.afterStop });
      if (!a || !a.ok) throw new Error(`write failed: ${(a && a.error) || 'no reply'}`);
      if (trigger !== 'button') this.doneDay = p.date;
      this.last = { at: new Date().toISOString(), ok: true, trigger, counts: { ...counts, by: undefined, ids: undefined, bse_fo: undefined }, written: a.written };
      this.log('mosl_codes_done', this.last);
      return this.last;
    } catch (e) {
      // final = this try ends the retries: the 3rd try of the day, the button (one try), or the day's last half hour.
      // A recovery try at the morning login that fails again stays quiet (no repeat alert, DP2.4).
      const final = !opts.afterStop && (trigger === 'button' || this.attempts >= MAX_TRIES || istParts(this.now()).min >= LAST_MIN - 30);
      if (trigger !== 'button' && (final || opts.afterStop)) this.pendingLogin = true;
      this.last = { at: new Date().toISOString(), ok: false, trigger, error: String(e.message).slice(0, 200), attempt: this.attempts };
      this.log('mosl_codes_failed', this.last);
      try { await this.call('failed', { run_id: runId, trigger, error: this.last.error, attempt: this.attempts, final, next: 'the next morning login' }); } catch (_) {}
      return this.last;
    } finally {
      if (ctx) { try { this.forget(ctx); } catch (_) {} }
      this.running = false;
    }
  }
}

module.exports = { CodesSync, compare, expiryOf, isInav, MAX_TRIES, RUN_DAY, START_MIN };
