// lib/queue-check.js — the once-a-minute queue check, without a function call (20-Dec-2026, owner: log ingest).
// Before: every minute the service asked the gate (a function call — ~7 log lines, a pooled database connection) whether
// an order was waiting; almost always none. Now it asks the database on its own listen line (one open connection, no log
// line) and calls the gate only when a row is waiting. If the line is down it falls back to the gate, as before — a missed
// notice still waits at most 60 s (Rulebook R2.3). Migration 226: public.wms_service_queue(broker).
'use strict';

/** One check. q = { listener, broker, drain(why), log }. Returns 'claimed' | 'none' | 'fallback'. */
async function minuteCheck(q) {
  let s;
  try {
    const { rows } = await q.listener.query('select public.wms_service_queue($1) as q', [q.broker]);
    s = rows && rows[0] && rows[0].q;
  } catch (e) {
    q.drain('safety-poll-fallback');
    return 'fallback';
  }
  if (s && s.waiting) { q.drain('safety-poll'); return 'claimed'; }
  return 'none';
}

/** Working orders in the queue for this broker, read on the listen line (self-heal, R9.3). null → could not read. */
async function workingCount(listener, broker, withSession) {
  try {
    const { rows } = await listener.query('select public.wms_service_queue($1) as q', [broker]);
    const s = rows && rows[0] && rows[0].q;
    return s ? Number(withSession ? s.working_with_session : s.working) : null;
  } catch (_) { return null; }
}

module.exports = { minuteCheck, workingCount };
