// lib/tally.js — keeps the latest price per symbol and works out the test numbers. No network here.

const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

export class Tally {
  /** targets: [{fyers_symbol, exchange, exch_type, scripcode, extra}] already filtered to what is registered. */
  constructor(targets, now = Date.now) {
    this.now = now;
    this.byKey = new Map();
    this.groups = new Map();
    for (const t of targets) {
      const group = t.extra ? 'EXTRA' : t.exchange;
      const s = { sym: t.fyers_symbol, group, ltp: null, prevClose: null, first: null, last: null, n: 0, gaps: [], window: 0 };
      this.byKey.set(t.key, s);
      if (!this.groups.has(group)) this.groups.set(group, []);
      this.groups.get(group).push(s);
    }
    this.index = new Map();          // index packets arrive for every index without asking
    this.packets = 0; this.unknown = 0; this.byType = {};
  }

  add(pk) {
    this.packets++;
    this.byType[pk.type] = (this.byType[pk.type] ?? 0) + 1;
    if (pk.type === 'Index') { this.index.set(pk.key, { value: pk.value, at: this.now() }); return; }
    const s = this.byKey.get(pk.key);
    if (!s) { this.unknown++; return; }
    if (pk.type === 'OHLC' && pk.prevClose > 0) s.prevClose = pk.prevClose;
    if (pk.type !== 'LTP' || !(pk.ltp > 0)) return;
    const t = this.now();
    if (s.last && s.ltp !== pk.ltp && s.gaps.length < 2000) s.gaps.push(t - s.last);
    if (s.ltp !== pk.ltp || !s.last) { s.last = t; s.window++; }
    if (!s.first) s.first = t;
    s.ltp = pk.ltp; s.n++;
  }

  /** Numbers for the last window (since the previous call), then the window restarts. */
  summary() {
    const t = this.now();
    const groups = {};
    for (const [g, list] of this.groups) {
      const gaps = list.flatMap((s) => s.gaps);
      const moved = list.filter((s) => s.window > 0);
      const priced = list.filter((s) => s.ltp > 0);
      const stale = list.filter((s) => s.ltp > 0 && t - s.last > 5 * 60_000).map((s) => s.sym);
      groups[g] = {
        registered: list.length,
        priced_ever: priced.length,
        moved_this_window: moved.length,
        price_changes_this_window: list.reduce((a, s) => a + s.window, 0),
        median_s_between_changes: gaps.length ? Math.round(median(gaps) / 100) / 10 : null,
        never_priced: list.filter((s) => !(s.ltp > 0)).map((s) => s.sym).slice(0, 40),
        no_change_5min: stale.length, no_change_5min_list: stale.slice(0, 25),
      };
      for (const s of list) { s.window = 0; s.gaps = []; }
    }
    return { groups, packets: this.packets, by_type: { ...this.byType }, unknown_symbol_packets: this.unknown, indices_seen: this.index.size };
  }

  sample(n = 8) {
    const out = [];
    for (const s of this.byKey.values()) if (s.ltp > 0 && out.length < n && Math.random() < 0.5) out.push(s);
    return out;
  }
  find(sym) { for (const [k, s] of this.byKey) if (s.sym === sym) return { key: k, ...s }; return null; }
  indexValues() { return [...this.index.entries()].map(([k, v]) => ({ key: k, value: v.value })).sort((a, b) => a.key.localeCompare(b.key)); }
}
