// lib/book.js — the latest price of every streamed symbol, keyed by the app's (Fyers) symbol. No network here.
//
// Fed by feed packets (lib/feed.js). Keeps, per symbol: last price, previous close, day open / high / low and the
// time of the last price change. Remembers which symbols changed since the last push ("dirty"), so the service
// sends only those to the Cloudflare store every 2 s.

// MOSL sends every NSE / BSE index on its own (no registering). The three the app shows, matched 17-Dec-2026 by
// value against the market: NIFTY 50 = NSE 26000, NIFTY BANK = NSE 26009, SENSEX = BSE 999901.
export const INDEX_KEYS = { 'N:26000': 'NSE:NIFTY50-INDEX', 'N:26009': 'NSE:NIFTYBANK-INDEX', 'B:999901': 'BSE:SENSEX-INDEX' };

const r2 = (x) => Math.round(x * 100) / 100;

export class Book {
  /** targets: [{fyers_symbol, key}] — the symbols registered on the feed. */
  constructor(targets = [], now = Date.now) {
    this.now = now;
    this.byKey = new Map();          // feed key → fyers symbol
    this.px = new Map();             // fyers symbol → { lp, pc, o, h, l, t }
    this.dirty = new Set();
    this.packets = 0; this.unknown = 0; this.lastPacketAt = 0;
    for (const [k, sym] of Object.entries(INDEX_KEYS)) this.byKey.set(k, sym);
    this.add(targets);
  }

  /** Register more symbols (start of day, or a new symbol mid-day). Returns the ones that were new. */
  add(targets) {
    const fresh = [];
    for (const t of targets) {
      if (!t || !t.key || !t.fyers_symbol || this.byKey.has(t.key)) continue;
      this.byKey.set(t.key, t.fyers_symbol); fresh.push(t);
    }
    return fresh;
  }

  has(key) { return this.byKey.has(key); }
  get size() { return this.byKey.size - Object.keys(INDEX_KEYS).length; }

  onPacket(pk) {
    this.packets++; this.lastPacketAt = this.now();
    const sym = this.byKey.get(pk.key);
    if (!sym) { this.unknown++; return; }
    const cur = this.px.get(sym) ?? { lp: null, pc: null, o: null, h: null, l: null, t: null };
    let changed = false;
    if (pk.type === 'LTP' && pk.ltp > 0 && pk.ltp !== cur.lp) { cur.lp = r2(pk.ltp); cur.t = this.now(); changed = true; }
    else if (pk.type === 'Index' && pk.value > 0 && pk.value !== cur.lp) { cur.lp = r2(pk.value); cur.t = this.now(); changed = true; }
    else if (pk.type === 'OHLC') {
      for (const [f, v] of [['o', pk.open], ['h', pk.high], ['l', pk.low], ['pc', pk.prevClose]]) {
        if (v > 0 && r2(v) !== cur[f]) { cur[f] = r2(v); changed = true; }
      }
    }
    if (changed) { this.px.set(sym, cur); this.dirty.add(sym); }
  }

  /** The changed symbols since the last call (and clears the list). */
  takeDirty() {
    const out = {};
    for (const s of this.dirty) out[s] = this.px.get(s);
    this.dirty.clear();
    return out;
  }
  /** Everything (for a full refresh of the store, e.g. after the store restarts). */
  all() { return Object.fromEntries(this.px); }

  stats() {
    let priced = 0;
    for (const v of this.px.values()) if (v.lp > 0) priced++;
    return { symbols: this.size, priced, packets: this.packets, unknown_packets: this.unknown };
  }
}
