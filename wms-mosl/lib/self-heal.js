// wms-mosl/lib/self-heal.js — health check and self-heal (Rulebook R9.3, case C105). Moved out of service.js
// (18-Dec, 0.5.1) so it can be tested; behaviour unchanged. Every 5 minutes: if the queue has working orders and this
// process follows none, raise one ORDERS_NOT_FOLLOWED alert and stop cleanly so systemd restarts it — the start rebuilds
// them. Never mid-chase; not in the first 4 minutes after a start (recovery may still be running); never in idle mode.
'use strict';

/** deps: { mode, startedAt, now(), followed(), readWorking(), chasing(), alert(event), stop(why), log(ev, data) }.
 *  Returns what it did: 'off' | 'starting' | 'following' | 'check_failed' | 'nothing_working' | 'waiting' | 'restarted'. */
async function checkFollowed(d) {
  if (d.mode === 'idle') return 'off';
  if (d.now() - d.startedAt < 4 * 60000) return 'starting';
  if (d.followed() > 0) return 'following';
  let w;
  try { w = await d.readWorking(); } catch (e) { d.log('health_check_failed', { err: e.message }); return 'check_failed'; }
  const n = typeof w === 'number' ? w : (Array.isArray(w) ? w : ((w && w.rows) || [])).length;   // a count (listen line) or rows (gate)
  if (!n) return 'nothing_working';
  if (d.chasing()) { d.log('health_waiting', {}); return 'waiting'; }
  d.log('health_orders_not_followed', { working_in_queue: n, followed: 0 });
  try { await d.alert({ code: 'ORDERS_NOT_FOLLOWED', text: `wms-mosl was following 0 of ${n} working orders — restarting itself to rebuild them (R9.3)` }); } catch (_) {}
  d.stop('health-orders-not-followed');
  return 'restarted';
}

module.exports = { checkFollowed };
