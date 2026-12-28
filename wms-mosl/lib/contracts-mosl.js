// wms-mosl/lib/contracts-mosl.js — scrip code, tick, MOSL lot, band and per-order cap per contract, from MOSL's own
// contract lists (getscripsbyexchangename; T10, register M13). Loaded once a day per exchange list, in memory only.
//
// The row's `broker_symbol` for MOSL is "<MOSL exchange>:<scrip code>" (e.g. "MCX:458305", "NSEFO:61234",
// "NSE:14309") in this version — exact, no name matching. The final form kept in the securities master is set by
// B2 (MOSL Plan 3.2.1, for your review); only `get()` changes then.

'use strict';

const LISTS = { MCX: 'MCX', NSEFO: 'NSEFO', NSE: 'NSE', BSE: 'BSE' };
const SEGMENT = { MCX: 'COMM', NSEFO: 'FNO', NSE: 'EQ', BSE: 'EQ' };
const EXCHANGE = { MCX: 'MCX', NSEFO: 'NSE', NSE: 'NSE', BSE: 'BSE' };   // WMS exchange (market hours, R4.6)

class MoslContracts {
  constructor({ post, ctx, log = () => {} }) {
    Object.assign(this, { post, ctx, log });            // ctx: a function returning a logged-in MOSL session
    this.lists = new Map();                               // list → { day, map: scripcode → row }
    this.loading = new Map();
  }

  async _list(name) {
    const day = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
    const have = this.lists.get(name);
    if (have && have.day === day) return have.map;
    if (this.loading.has(name)) return this.loading.get(name);
    const p = (async () => {
      try {
        const r = await this.post(await this.ctx(), '/rest/report/v3/getscripsbyexchangename', { clientcode: '', exchangename: name }, 120000);
        const rows = (r.json && Array.isArray(r.json.data)) ? r.json.data : [];
        if (!rows.length) throw new Error(`empty list (http ${r.http})`);
        // 0.9.3: only the fields get() uses are kept (the NSE F&O list is ~87,000 rows of ~25 fields each)
        const map = new Map(rows.map((x) => [Number(x.scripcode), {
          scripcode: x.scripcode, ticksize: x.ticksize, marketlot: x.marketlot, lowercircuitprice: x.lowercircuitprice,
          uppercircuitprice: x.uppercircuitprice, maxqtyperorder: x.maxqtyperorder, scripname: x.scripname, scripshortname: x.scripshortname }]));
        this.lists.set(name, { day, map });
        return map;
      } catch (e) {
        this.log('contract_list_failed', { list: name, err: String(e.message).slice(0, 160) });
        return have ? have.map : new Map();               // yesterday's list rather than nothing
      } finally { this.loading.delete(name); }
    })();
    this.loading.set(name, p);
    return p;
  }

  /** 0.9.3 (24-Dec finding: the day's first NSE order waited 7–8 s while the NSE F&O list downloaded): load the lists
   *  in the background as soon as a MOSL session exists, so no order waits for a download. An order arriving mid-load
   *  waits for that same load (never a second download). */
  warm(names = ['MCX', 'NSEFO']) {
    for (const n of names) {
      const t0 = Date.now();
      this._list(n).then((m) => this.log('contract_list_ready', { list: n, rows: m.size, ms: Date.now() - t0 })).catch(() => {});
    }
  }

  /** C2 (27-Dec-2026): the contract the price feed keeps registered all day — the nearest-expiry GOLDM future (liquid all
   *  MCX session), else the nearest MCX future. From the MCX list already in memory; null until it is loaded. */
  keeper(nowMs = Date.now()) {
    const have = this.lists.get('MCX'); if (!have) return null;
    const today = new Date(nowMs + 5.5 * 3600e3).toISOString().slice(0, 10);
    const MON = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
    let best = null, any = null;
    for (const x of have.map.values()) {
      const m = /^(\S+)\s+(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(String(x.scripname || '').trim());   // a future: name + expiry, no strike
      if (!m || MON[m[3].toUpperCase()] == null) continue;
      const exp = new Date(Date.UTC(+m[4], MON[m[3].toUpperCase()], +m[2])).toISOString().slice(0, 10);
      if (exp < today) continue;
      const c = { symbol: `MCX:${Number(x.scripcode)}`, exp };
      if (m[1].toUpperCase() === 'GOLDM' && (!best || exp < best.exp)) best = c;
      if (!any || exp < any.exp) any = c;
    }
    return (best || any || {}).symbol || null;
  }

  /** { token, tick, moslLot, band, maxQty, wireExchange, exchange, segment, name } or null (then refused before sending). */
  async get(symbol) {
    const m = /^([A-Z]+):(\d+)$/.exec(String(symbol || ''));
    if (!m || !LISTS[m[1]]) return null;
    const x = (await this._list(LISTS[m[1]])).get(Number(m[2]));
    if (!x) return null;
    const lo = Number(x.lowercircuitprice), hi = Number(x.uppercircuitprice);
    return {
      token: Number(x.scripcode), tick: Number(x.ticksize) || 0, moslLot: Number(x.marketlot) || null,
      band: lo > 0 && hi > 0 ? { low: lo, high: hi } : undefined,    // stale intraday (M13): the feed's band replaces it
      maxQty: Number(x.maxqtyperorder) || null,                     // unit to confirm in T7
      wireExchange: m[1], exchange: EXCHANGE[m[1]], segment: SEGMENT[m[1]], name: x.scripname || x.scripshortname || null,
    };
  }
}

/** 0.9.4: should a service start load the lists now? Only between the 08:00 daily login and 23:55 IST — a login made after
 *  midnight is ended by MOSL between 06:13 and 06:43 (0.9.1), so a night start waits for the 08:00 login instead. */
function startWarmDue(nowMs = Date.now()) {
  const d = new Date(nowMs + 5.5 * 3600e3), m = d.getUTCHours() * 60 + d.getUTCMinutes();
  return m >= 8 * 60 && m < 23 * 60 + 55;
}

module.exports = { MoslContracts, SEGMENT, EXCHANGE, startWarmDue };
