// wms-fyers/lib/contracts.js — tick size (and lot size) per Fyers symbol, from Fyers' public
// symbol master, loaded once a day (R3.4.1). The WMS master holds lot sizes but not ticks.
// Fyers CSV columns (no header): 0 fytoken · 1 name · 2 instrument type · 3 lot size · 4 tick size ·
// 5 ISIN · 6 session · 7 updated · 8 expiry · 9 symbol ticker (e.g. MCX:SILVERM26FEBFUT) · 10 exchange …

'use strict';

const FILES = { MCX: ['MCX_COM'], NSE: ['NSE_FO', 'NSE_CM'], BSE: ['BSE_FO', 'BSE_CM'] };

class Contracts {
  constructor({ fetchImpl = fetch, base = 'https://public.fyers.in/sym_details', log = () => {} }) {
    Object.assign(this, { fetch: fetchImpl, base, log });
    this.map = new Map(); this.loadedDay = null; this.loading = null;
  }

  async _load() {
    const day = new Date().toISOString().slice(0, 10);
    if (this.loadedDay === day) return;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const next = new Map();
      for (const f of Object.values(FILES).flat()) {
        try {
          const text = await (await this.fetch(`${this.base}/${f}.csv`, { signal: AbortSignal.timeout(60000) })).text();
          for (const line of text.split('\n')) {
            const c = line.split(',');
            if (c.length > 9 && c[9]) next.set(c[9].trim(), { lot: Number(c[3]), tick: Number(c[4]) });
          }
        } catch (e) { this.log('symbol_master_failed', { file: f, err: e.message }); }
      }
      if (next.size) { this.map = next; this.loadedDay = day; }
      this.loading = null;
    })();
    return this.loading;
  }

  /** { tick, lot } for a Fyers symbol, or null if unknown (the order is then refused before sending). */
  async get(symbol) {
    await this._load();
    return this.map.get(symbol) || null;
  }
}

module.exports = { Contracts };
