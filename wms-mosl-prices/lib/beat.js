// lib/beat.js — heartbeat row 5 written straight to the database (20-Dec-2026, owner: log ingest over budget).
// Before: every 60 s the beat went through this service's Edge Function, which then wrote the row over the REST API —
// a function call + a REST call (~8 log lines) every minute, day and night (~1,440 a day). Now one database connection
// is kept open for it (the same listen-only login, PG_* in the .env) and the beat is one statement on it
// (public.wms_prices_beat, migration 226) — no log line. If the database can't be reached the caller falls back to the
// Edge Function, so the heartbeat never stops.

let pgMod = null;
async function loadPg() { if (!pgMod) pgMod = (await import('pg')).default; return pgMod; }

/** Tokens never reach the row (the Edge Function's scrub did this before, R11.2): JWTs and long secrets → [redacted]. */
export const redact = (t) => String(t).replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]').replace(/[A-Za-z0-9_-]{40,}/g, '[redacted]');

/** makeBeatWriter(cfg) → { write(state) → true | false, stop() }. One connection, reopened after an error. */
export function makeBeatWriter(cfg, { Client: InjectedClient = null } = {}) {
  let client = null; let opening = null;
  async function open() {
    const Client = InjectedClient || (await loadPg()).Client;
    const c = new Client({ ...cfg, ssl: { rejectUnauthorized: false }, keepAlive: true, application_name: 'wms-mosl-prices-beat' });
    c.on('error', () => { if (client === c) client = null; });
    c.on('end', () => { if (client === c) client = null; });
    await c.connect();
    client = c;
    return c;
  }
  return {
    async write(state) {
      if (!cfg || !cfg.host || !cfg.user) return false;
      try {
        const c = client || (opening ||= open().finally(() => { opening = null; }));
        await (await c).query('select public.wms_prices_beat($1::jsonb)', [redact(JSON.stringify(state))]);
        return true;
      } catch {
        try { if (client) await client.end(); } catch { /* already closed */ }
        client = null;
        return false;
      }
    },
    async stop() { try { if (client) await client.end(); } catch { /* closed */ } client = null; },
  };
}
