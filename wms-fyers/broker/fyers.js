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
  constructor({ appId, fetchImpl = fetch, log = () => {}, onCount = () => {} }) {
    this.appId = appId; this.fetch = fetchImpl; this.log = log; this.onCount = onCount;   // onCount: today's calls (C27)
    this.tokens = new Map();                 // account → today's session (memory only)
  }

  setSession(account, token) { this.tokens.set(account, token); }

  async _call(account, method, path, body) {
    const token = this.tokens.get(account);
    if (!token) return { ok: false, definite: true, code: 'NO_SESSION', message: 'no session for this account', raw: null };
    let res, text;
    this.onCount('rest_calls');
    if (path === '/api/v3/gtt/orders') this.onCount('gtt_reads');
    try {
      res = await this.fetch(`${BASE}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `${this.appId}:${token}` },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(8000),
      });
      text = await res.text();
    } catch (e) {
      this.onCount('rest_fails');
      return { ok: false, unclear: true, message: `no reply: ${e.message}`, raw: null };   // R3.8
    }
    if (!res.ok) this.onCount('rest_fails');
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
 * The Fyers order feed for one account (R7.1, R7.3, F8): text "ping" every 10 s; no message for 45 s → stale (onStale)
 * and reconnect; every open → onReconnect (gap-fill, R7.4).
 * 1.0.0 (Pings and Checks Review v4, C4 / DP2): opened only inside the trading window and closed at its end (close());
 * a try that never opens counts as a failure — waits 5 s, 10 s, then the retries STOP with one alert (lib/retry.js);
 * after a stop the service lets it try once at each natural point (an order, a login, 30 min in market hours).
 * A drop after it was open reopens in 2 s (the normal Fyers reconnect).
 */
class FyersOrderFeed {
  constructor({ appId, account, token, WebSocket, onOrder, onStale, onReconnect, log = () => {}, retry = null, onCount = () => {} }) {
    Object.assign(this, { appId, account, token, WebSocket, onOrder, onStale, onReconnect, log, retry, onCount });
    this.events = 0; this.state = 'closed'; this.stopped = false; this.paused = false; this.opens = 0;
    this.openedThisTry = false; this.timer = null;
  }

  start() {
    if (this.stopped) return;
    if (this.ws && (this.state === 'connecting' || this.state === 'open')) return;
    clearTimeout(this.timer); this.timer = null;
    this.paused = false; this.state = 'connecting'; this.openedThisTry = false;
    if (this.retry) this.retry.trying();
    const ws = new this.WebSocket(ORDER_WS, { headers: { Authorization: `${this.appId}:${this.token}` }, handshakeTimeout: 15000 });
    this.ws = ws;
    ws.on('open', () => {
      if (ws !== this.ws) return;
      this.state = 'open'; this.opens += 1; this.openedThisTry = true; this.lastMsg = Date.now();
      this.onCount('order_feed_opens');
      if (this.retry) this.retry.succeeded();
      ws.send(JSON.stringify({ T: 'SUB_ORD', SLIST: ['orders', 'trades'], SUB_T: 1 }));
      this.ping = setInterval(() => { try { ws.send('ping'); } catch (_) {} }, 10000);
      this.watch = setInterval(() => {
        if (Date.now() - this.lastMsg > 45000) { this.state = 'stale'; this.onStale(this.account); try { ws.terminate(); } catch (_) {} }
      }, 5000);
      this.onReconnect(this.account);
    });
    ws.on('message', (buf) => {
      if (ws !== this.ws) return;
      this.lastMsg = Date.now();
      const text = buf.toString('utf8');
      if (text === 'pong' || text === 'ping') return;
      let m; try { m = JSON.parse(text); } catch (_) { return; }
      if (m && m.orders) { this.events += 1; this.onOrder(this.account, { ...readOrder(m.orders), source: 'feed' }); }
    });
    ws.on('close', () => { if (ws === this.ws) this._closed(); });
    ws.on('error', (e) => { this.lastError = String(e && e.message).slice(0, 160); this.log('order_feed_error', { account: this.account, err: this.lastError }); });
  }

  _closed() {
    clearInterval(this.ping); clearInterval(this.watch);
    this.state = 'closed';
    if (this.stopped || this.paused) return;
    if (this.openedThisTry) { this.state = 'reconnecting'; this.timer = setTimeout(() => this.start(), 2000); return; }   // a drop after it was open
    this.onCount('order_feed_fails');
    const wait = this.retry ? this.retry.failed(this.lastError || 'did not open') : 5000;
    if (wait == null) { this.state = 'stopped'; this.log('order_feed_retries_stopped', { account: String(this.account).slice(0, 8) }); return; }
    this.state = 'reconnecting';
    this.timer = setTimeout(() => this.start(), wait);
  }

  /** The trading window closed (C4): close without retrying; start() opens it again in the next window. */
  close() {
    this.paused = true; clearTimeout(this.timer); this.timer = null; clearInterval(this.ping); clearInterval(this.watch);
    const ws = this.ws; this.ws = null; this.state = 'closed';
    try { if (ws) ws.close(); } catch (_) {}
  }

  stop() { this.stopped = true; this.close(); }
}

module.exports = { readGtt, FyersBroker, FyersOrderFeed, readOrder, classify, plainTag };
