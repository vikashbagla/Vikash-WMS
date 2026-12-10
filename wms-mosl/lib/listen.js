// wms-mosl/lib/listen.js — copy of wms-fyers/lib/listen.js (10-Dec-2026); connection named wms-mosl.
// wms-fyers/lib/listen.js — push first (R2.1): LISTEN for new rows, prove the line every minute
// (R2.2, the listen probe), gap-fill on every (re)connect. Uses the Droplet's listen-only database
// role (no data rights) — the same one wms-live uses.

'use strict';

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
 * Keep one LISTEN connection alive. onNotify(channel, payload); onConnect() after every (re)connect.
 * Returns { state, stop }.
 */
function startListening({ Client, pgConfig, channels, probeChannel, onNotify, onConnect, log = () => {} }) {
  const state = { connected: false, reconnects: 0, lastFail: null, notifications: 0 };
  let running = true; let client = null;
  (async () => {
    let attempts = 0;
    while (running) {
      attempts += 1;
      try {
        client = new Client({ ...pgConfig, ssl: { rejectUnauthorized: false }, keepAlive: true, application_name: 'wms-mosl' });
        client.on('error', (e) => log('pg_error', { err: e.message }));
        client.on('notification', (m) => {
          if (!channels.includes(m.channel)) return;
          state.notifications += 1;
          onNotify(m.channel, m.payload);
        });
        await client.connect();
        for (const ch of [...channels, probeChannel]) await client.query(`LISTEN ${ch}`);
        state.connected = true; attempts = 0;
        let dead; const deadP = new Promise((r) => { dead = r; });
        const probe = armListenProbe(client, probeChannel, (why) => { state.reconnects += 1; state.lastFail = { at: new Date().toISOString(), why }; dead(); });
        state.probe = probe.state;                       // { okAt, checks } — read by the heartbeat (Rulebook R9.1.1)
        probe.tick();
        onConnect();
        await Promise.race([new Promise((r) => { client.once('end', r); client.once('error', r); }), deadP]);
        probe.stop();
        state.connected = false;
        const c = client; c.end().catch(() => {});
        setTimeout(() => { try { c.connection?.stream?.destroy(); } catch (_) {} }, 3000).unref?.();
      } catch (e) {
        state.connected = false; log('pg_connect_failed', { err: e.message });
      }
      if (!running) break;
      await new Promise((r) => setTimeout(r, Math.min(30000, 1000 * 2 ** Math.min(attempts, 5))));
    }
  })();
  return {
    state,
    stop: () => { running = false; try { client && client.end(); } catch (_) {} },
    // one statement on the already-open line (the heartbeat, R9.1.1) — no new connection
    query: (text, params) => (client && state.connected ? client.query(text, params) : Promise.reject(new Error('listen line not connected'))),
  };
}

module.exports = { armListenProbe, startListening };
