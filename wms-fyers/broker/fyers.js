// wms-fyers/broker/fyers.js — the real Fyers adapter (REST + order feed), same interface as broker/fake.js.
//
// Replies are mapped to the engine's words (ok / definite refusal with a code / unclear). The exact
// Fyers texts for "no change", "already filled", "trigger passed" are to be confirmed in the Fyers
// live tests (Build Plan 2.7–2.11, register F9 / F10 / F13); until then they match on wording, and
// anything unknown is a plain refusal — never treated as a success (R3.8, R3.9).
// Sessions arrive from the gate per account and stay in memory only (R11.2).

'use strict';

const BASE = process.env.FYERS_BASE || 'https://api-t1.fyers.in';
const ORDER_WS = process.env.FYERS_ORDER_WS_URL || 'wss://socket.fyers.in/trade/v3';

const PATTERNS = [
  ['NO_CHANGE',         /no (fields|changes?)|nothing to modify|same as existing/i],
  ['ALREADY_FILLED',    /filled|traded|executed|complete/i],
  ['ALREADY_CANCELLED', /already cancel|order (is )?cancel/i],
  ['TRIGGER_PASSED',    /trigger price.*(crossed|passed|greater|less)|stop.*(crossed|passed)|ltp.*trigger/i],
  ['FROZEN',            /frozen|locked|under process/i],
];

function classify(json, httpStatus) {
  const msg = String((json && json.message) || '');
  for (const [code, re] of PATTERNS) if (re.test(msg)) return { code, message: msg };
  return { code: 'REFUSED', message: msg || `HTTP ${httpStatus}` };
}

class FyersBroker {
  constructor({ appId, fetchImpl = fetch, log = () => {} }) {
    this.appId = appId; this.fetch = fetchImpl; this.log = log;
    this.tokens = new Map();                 // account → today's session (memory only)
  }

  setSession(account, token) { this.tokens.set(account, token); }

  async _call(account, method, path, body) {
    const token = this.tokens.get(account);
    if (!token) return { ok: false, definite: true, code: 'NO_SESSION', message: 'no session for this account', raw: null };
    let res, text;
    try {
      res = await this.fetch(`${BASE}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `${this.appId}:${token}` },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(8000),
      });
      text = await res.text();
    } catch (e) {
      return { ok: false, unclear: true, message: `no reply: ${e.message}`, raw: null };   // R3.8
    }
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* HTML / WAF page */ }
    if (!json) return { ok: false, unclear: true, message: `HTTP ${res.status} non-JSON reply`, raw: { raw: text.slice(0, 300) } };
    if (res.ok && json.s === 'ok') return { ok: true, id: json.id != null ? String(json.id) : undefined, raw: json };
    if (json.s === 'error' || json.code) return { ok: false, definite: true, ...classify(json, res.status), raw: json };
    return { ok: false, unclear: true, message: `HTTP ${res.status}`, raw: json };
  }

  place(account, body)      { return this._call(account, 'POST', '/api/v3/orders/sync', body); }
  modify(account, body)     { return this._call(account, 'PATCH', '/api/v3/orders/sync', body); }
  cancel(account, id)       { return this._call(account, 'DELETE', '/api/v3/orders/sync', { id: String(id) }); }
  placeGtt(account, body)   { return this._call(account, 'POST', '/api/v3/gtt/orders/sync', body); }
  modifyGtt(account, body)  { return this._call(account, 'PATCH', '/api/v3/gtt/orders/sync', body); }
  cancelGtt(account, id)    { return this._call(account, 'DELETE', '/api/v3/gtt/orders/sync', { id: String(id) }); }

  /** The GTT list (Fyers sends no feed message for GTTs — T1/T4, 07-Dec — so it is read on a timer). */
  async gttBook(account) {
    const r = await this._call(account, 'GET', '/api/v3/gtt/orders');
    if (!r.ok) return { ok: false, message: r.message };
    return { ok: true, gtts: (r.raw.orderBook || []).map(readGtt) };
  }

  /** Net positions for one account (Rulebook R13, read on request — lib/reads.js). */
  async positions(account) {
    const r = await this._call(account, 'GET', '/api/v3/positions');
    if (!r.ok) return { ok: false, message: r.message };
    return { ok: true, netPositions: r.raw.netPositions || [] };
  }

  async orderBook(account) {
    const r = await this._call(account, 'GET', '/api/v3/orders');
    if (!r.ok) return { ok: false, message: r.message };
    return { ok: true, orders: (r.raw.orderBook || []).map(readOrder) };
  }
}

/** Fyers returns a tag with a prefix: "1:W00000002H" (ours), "2:…" (Fyers' own), "2:Untagged". */
function plainTag(t) {
  if (t == null || t === '') return null;
  const s = String(t).replace(/^[12]:/, '');
  return s === '' || /^untagged$/i.test(s) ? null : s;
}

/** One Fyers order (REST or feed, raw or friendly names) → the engine's shape. */
function readOrder(o) {
  return {
    id: String(o.id ?? o.broker_order_id ?? ''),
    tag: plainTag(o.orderTag ?? o.order_tag ?? o.ordertag ?? null),
    fyersId: o.id_fyers ?? o.idFyers ?? null,   // shared by a GTT and the order it creates (T4, 07-Dec)
    status: Number(o.status ?? o.org_ord_status),
    qty: Number(o.qty ?? o.quantity ?? 0),
    filledQty: Number(o.filledQty ?? o.qty_filled ?? 0),
    avgPrice: o.tradedPrice ?? o.price_traded ?? null,
    limitPrice: o.limitPrice ?? o.limit_price ?? null,
    stopPrice: o.stopPrice ?? o.stop_price ?? null,
    symbol: o.symbol ?? o.sym ?? null,
    side: o.side ?? o.transaction_type ?? null,   // 1 BUY / -1 SELL — needed to match a fired GTT (no tag)
    type: o.type ?? o.order_type ?? null,
  };
}

/** One Fyers GTT (gtt order book): ord_status 1 cancelled · 2 triggered · 4 transit · 5 rejected · 6 pending. */
function readGtt(g) {
  const num = (v) => (v == null || v === '' ? null : Number(v));
  return {
    id: String(g.id ?? ''), fyersId: g.id_fyers ?? null, status: Number(g.ord_status ?? g.status),
    trigger: num(g.price_trigger), limit: num(g.price_limit), qty: num(g.qty),
    trigger2: num(g.price2_trigger), limit2: num(g.price2_limit), qty2: num(g.qty2),
    message: g.oms_msg ?? g.report_type ?? null,
  };
}

/**
 * The Fyers order feed for one account (R7.1, R7.3, F8): text "ping" every 10 s; no message for
 * 45 s → stale (onStale) and reconnect; every (re)connect → onReconnect (gap-fill, R7.4).
 */
class FyersOrderFeed {
  constructor({ appId, account, token, WebSocket, onOrder, onStale, onReconnect, log = () => {} }) {
    Object.assign(this, { appId, account, token, WebSocket, onOrder, onStale, onReconnect, log });
    this.events = 0; this.state = 'idle'; this.attempts = 0; this.stopped = false;
  }

  start() {
    if (this.stopped) return;
    this.state = 'connecting';
    const ws = new this.WebSocket(ORDER_WS, { headers: { Authorization: `${this.appId}:${this.token}` }, handshakeTimeout: 15000 });
    this.ws = ws;
    ws.on('open', () => {
      this.state = 'open'; this.attempts = 0; this.lastMsg = Date.now();
      ws.send(JSON.stringify({ T: 'SUB_ORD', SLIST: ['orders', 'trades'], SUB_T: 1 }));
      this.ping = setInterval(() => { try { ws.send('ping'); } catch (_) {} }, 10000);
      this.watch = setInterval(() => {
        if (Date.now() - this.lastMsg > 45000) { this.state = 'stale'; this.onStale(this.account); try { ws.terminate(); } catch (_) {} }
      }, 5000);
      this.onReconnect(this.account);
    });
    ws.on('message', (buf) => {
      this.lastMsg = Date.now();
      const text = buf.toString('utf8');
      if (text === 'pong' || text === 'ping') return;
      let m; try { m = JSON.parse(text); } catch (_) { return; }
      if (m && m.orders) { this.events += 1; this.onOrder(this.account, { ...readOrder(m.orders), source: 'feed' }); }
    });
    ws.on('close', () => {
      clearInterval(this.ping); clearInterval(this.watch);
      if (this.stopped) return;
      this.state = 'reconnecting'; this.attempts += 1;
      setTimeout(() => this.start(), Math.min(30000, 1000 * 2 ** Math.min(this.attempts, 5)));
    });
    ws.on('error', (e) => this.log('order_feed_error', { account: this.account, err: e.message }));
  }

  stop() { this.stopped = true; try { this.ws && this.ws.close(); } catch (_) {} }
}

module.exports = { readGtt, FyersBroker, FyersOrderFeed, readOrder, classify, plainTag };
