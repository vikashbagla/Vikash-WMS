// lib/listen.js — hears the database's "new symbol" signal (Live Prices Stream Plan v3, step 2.3; migration 214).
//
// A new trade, an Indian-watchlist add, or a book given a contract sends pg_notify('wms_price_symbols',
// {"add":[{f,e,t,c}, …]}) — the Fyers code plus MOSL exchange / type / code, worked out by the database in the
// same step. This keeps one listen-only connection open (the same listen-only login the order services use,
// PG_* in the Droplet .env), hands each signal's symbols to onAdd(), and calls onReconnect() whenever the line
// is re-opened after the first time — the only moment a signal could have been missed, so the caller re-reads
// the list then. A dead-line check (the same LISTEN-PROBE the order services use) reconnects a silently dead line.
// It reads nothing and writes nothing; it never touches an order channel.

// pg is loaded when listening starts, so a missing package (before the installer is re-run) never stops the service.
let pgMod = null;
async function loadPg() { if (!pgMod) pgMod = (await import('pg')).default; return pgMod; }

export const CHANNEL = 'wms_price_symbols';
export const PROBE_CHANNEL = 'wms_probe_prices';   // private to this program

/** Signal payload → price-list rows (the same shape as the Edge Function's op targets). Bad input → []. */
export function rowsFromSignal(payload) {
  let j; try { j = JSON.parse(payload); } catch { return []; }
  const add = Array.isArray(j?.add) ? j.add : [];
  return add.filter((x) => x && typeof x.f === 'string' && x.e && x.t && Number.isInteger(x.c) && x.c > 0)
    .map((x) => ({ fyers_symbol: x.f, exchange: x.e, exch_type: x.t, scripcode: x.c, expiry: null, expired: false }));
}

// ── LISTEN-PROBE BEGIN ─ identical copy in wms-live/index.js, wms-mosl.js, wms-scalp-ws.js (test: listen-probe.test.mjs) ──
// WHY (26-Nov-2026): on 25-Nov ~22:52 IST the Supabase database crashed and restarted.
// The connection pooler kept OUR side of the line open, so no error ever arrived: the
// LISTEN was gone and this program heard nothing until a manual restart next morning.
// Every `everyMs` we NOTIFY our own private channel on this same connection and expect
// to hear it back within `waitMs`. No echo (or the NOTIFY itself fails) = dead line ->
// onDead(reason) once -> the caller drops the connection and reconnects.
// Cost: one tiny statement a minute on the already-open connection. No new connection,
// no Edge Function call, and Postgres does not log it (log_statement = ddl).
function armListenProbe(client, channel, onDead, opts = {}) {
  const everyMs = opts.everyMs ?? 60_000;
  const waitMs  = opts.waitMs  ?? 15_000;
  const st = { okAt: null, checks: 0, dead: false, reason: null };
  let pending = null;
  let stopped = false;
  const onNote = (msg) => {
    if (!pending || msg.channel !== channel || msg.payload !== pending.nonce) return;
    clearTimeout(pending.timer); pending = null; st.okAt = Date.now();
  };
  function stop() {
    stopped = true; clearInterval(iv);
    if (pending) { clearTimeout(pending.timer); pending = null; }
    if (typeof client.removeListener === 'function') client.removeListener('notification', onNote);
  }
  const fail = (reason) => {
    if (stopped) return;
    st.dead = true; st.reason = reason; stop();
    try { onDead(reason); } catch (_) { /* never throw out of a timer */ }
  };
  const tick = () => {
    if (stopped || pending) return;
    st.checks++;
    const nonce = `p${process.pid}x${Date.now().toString(36)}`;
    pending = { nonce, timer: setTimeout(() => fail(`no echo within ${waitMs / 1000}s`), waitMs) };
    Promise.resolve().then(() => client.query(`NOTIFY ${channel}, '${nonce}'`))
      .catch((e) => fail(`probe failed: ${String((e && e.message) || e).slice(0, 120)}`));
  };
  client.on('notification', onNote);
  const iv = setInterval(tick, everyMs);
  return { stop, state: st, tick };
}
// ── LISTEN-PROBE END ──

/**
 * Start listening. cfg = { host, port, database, user, password }. Returns a handle:
 *   { stop(), state: { connected, opens, signals, symbols, lastAt, lastError, probeOkAt } }.
 * onAdd(rows) gets each signal's rows; onReconnect() is called on every re-open after the first.
 */
export function startListening(cfg, { onAdd, onReconnect, log = () => {}, Client = null } = {}) {
  const state = { connected: false, opens: 0, signals: 0, symbols: 0, lastAt: null, lastError: null, probeOkAt: null };
  let client = null, probe = null, stopped = false, timer = null, backoff = 5_000;

  const drop = (why) => {
    state.connected = false; state.lastError = why;
    try { probe?.stop(); } catch { /* ignore */ }
    const c = client; client = null; probe = null;
    try { c?.removeAllListeners('notification'); c?.end().catch(() => {}); } catch { /* ignore */ }
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(connect, backoff);
    backoff = Math.min(60_000, backoff * 2);
  };

  async function connect() {
    if (stopped) return;
    if (!Client) {
      try { Client = (await loadPg()).Client; }
      catch { state.lastError = 'pg package missing — re-run the installer'; log(state.lastError); return; }
    }
    const c = new Client({ ...cfg, ssl: { rejectUnauthorized: false }, keepAlive: true, application_name: 'wms-mosl-prices' });
    client = c;
    c.on('error', (e) => { if (client === c) drop(`pg error: ${String(e?.message ?? e).slice(0, 120)}`); });
    c.on('end', () => { if (client === c) drop('pg connection ended'); });
    c.on('notification', (msg) => {
      if (msg.channel !== CHANNEL) return;
      const rows = rowsFromSignal(msg.payload);
      state.signals++; state.lastAt = Date.now(); state.symbols += rows.length;
      if (rows.length) { try { onAdd?.(rows); } catch (e) { state.lastError = `onAdd: ${e.message}`; } }
    });
    try {
      await c.connect();
      await c.query(`LISTEN ${CHANNEL}`);
      await c.query(`LISTEN ${PROBE_CHANNEL}`);
      if (client !== c) return;
      state.connected = true; state.opens++; backoff = 5_000;
      probe = armListenProbe(c, PROBE_CHANNEL, (why) => drop(`listen line dead: ${why}`));
      log(`listening on ${CHANNEL} (open #${state.opens})`);
      if (state.opens > 1) { try { onReconnect?.(); } catch (e) { state.lastError = `onReconnect: ${e.message}`; } }
    } catch (e) {
      if (client === c) drop(`connect: ${String(e?.message ?? e).slice(0, 120)}`);
    }
  }

  connect();
  return {
    state: new Proxy(state, { get: (s, k) => (k === 'probeOkAt' ? probe?.state?.okAt ?? null : s[k]) }),
    stop() { stopped = true; clearTimeout(timer); drop('stopped'); },
  };
}
