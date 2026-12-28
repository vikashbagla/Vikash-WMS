// wms-fyers/lib/deploy.js — deploys on request (Pings and Checks Review v4, C26 / C14; migration 239; owner's go 27-Dec-2026).
//
// Replaces the Droplet's 60-s GitHub check. A deploy request (a row in wms_deploy_requests) sends a database notice; this
// service hears it on the line it already keeps open, takes the request once (wms_deploy_pick) and drops a request file in
// the deploy folder. A systemd path unit on the Droplet starts the one-off deploy job when a file appears; the job writes
// a result file next to it, which this service reports back (wms_deploy_done) — one database write per deploy.
// Works only once the Droplet part is installed (the folder exists and this service may write to it); until then a
// request stays pending and the old 60-s timer deploys as before. Every step is an event: no clock.

'use strict';

const fs = require('node:fs');
const path = require('node:path');

class DeployRequests {
  /** deps: { query(sql, params) → { rows }, dir, log, fsImpl } */
  constructor({ query, dir = process.env.WMS_DEPLOY_DIR || '/run/wms-deploy', log = () => {}, fsImpl = fs }) {
    Object.assign(this, { query, dir, log, fs: fsImpl });
    this.watcher = null; this.reporting = new Set();
  }

  /** The Droplet part is installed and this service may write the request files. */
  active() {
    try { this.fs.accessSync(this.dir, this.fs.constants.W_OK); return true; } catch (_) { return false; }
  }

  /** At the start: requests made while the service was down, and results the job left while it was down. */
  async start() {
    if (!this.active()) { this.log('deploy_on_request_not_installed', { dir: this.dir }); return false; }
    this.watch();
    for (const f of this._list('result-')) await this._report(f);
    let ids = [];
    try { ids = (await this.query('select public.wms_deploy_pending() as p')).rows[0].p || []; }
    catch (e) { this.log('deploy_pending_failed', { err: e.message }); }
    for (const id of ids) await this.onRequest(String(id));
    return true;
  }

  /** A notice: take the request and hand it to the deploy job. */
  async onRequest(id) {
    if (!/^\d+$/.test(String(id))) return null;
    if (!this.active()) { this.log('deploy_request_waits', { id, why: 'Droplet part not installed — the 60-s timer still deploys' }); return null; }
    let req = null;
    try { req = (await this.query('select public.wms_deploy_pick($1::bigint) as r', [id])).rows[0].r; }
    catch (e) { this.log('deploy_pick_failed', { id, err: e.message }); return null; }
    if (!req) return null;                                 // already taken
    const file = path.join(this.dir, `request-${id}.json`);
    try {
      this.fs.writeFileSync(`${file}.tmp`, JSON.stringify({ id: Number(id), services: req.services || [], now: !!req.now, at: new Date().toISOString() }));
      this.fs.renameSync(`${file}.tmp`, file);               // the path unit sees a whole file only
      this.log('deploy_requested', { id, services: req.services, now: !!req.now });
    } catch (e) {
      this.log('deploy_request_write_failed', { id, err: e.message });
      await this._done(id, false, { error: `request file not written: ${e.message}` });
    }
    return req;
  }

  /** The job's result files appear in the folder — an event (fs.watch), not a clock. */
  watch() {
    if (this.watcher) return;
    try {
      this.watcher = this.fs.watch(this.dir, (ev, name) => {
        if (name && /^result-\d+\.json$/.test(String(name))) this._report(String(name)).catch(() => {});
      });
    } catch (e) { this.log('deploy_watch_failed', { err: e.message }); }
  }

  _list(prefix) {
    try { return this.fs.readdirSync(this.dir).filter((n) => n.startsWith(prefix) && n.endsWith('.json')).sort(); } catch (_) { return []; }
  }

  async _report(name) {
    if (this.reporting.has(name)) return;
    const file = path.join(this.dir, name);
    let res;
    try { res = JSON.parse(this.fs.readFileSync(file, 'utf8')); } catch (_) { return; }   // not complete yet / already reported
    const id = String(res.id || name.replace(/\D/g, ''));
    this.reporting.add(name);
    try {
      await this._done(id, res.ok === true, res);
      try { this.fs.unlinkSync(file); } catch (_) {}
    } finally { this.reporting.delete(name); }
  }

  async _done(id, ok, result) {
    try {
      await this.query('select public.wms_deploy_done($1::bigint, $2, $3::jsonb)', [id, ok, JSON.stringify(result || {})]);
      this.log('deploy_done', { id, ok, head: result && result.head, restarted: result && result.restarted, err: result && result.error });
    } catch (e) { this.log('deploy_done_failed', { id, err: e.message }); }
  }

  stop() { try { this.watcher && this.watcher.close(); } catch (_) {} }
}

/**
 * C14: an order service picks up new code only when a deploy says so (notice wms_deploy_done), never on a clock — and
 * only when no order is being chased, and outside market hours unless the request said now. Until the Droplet part is
 * installed the service keeps its old once-a-minute look at its own files (local only).
 *   deps: { onDemand(), codeChanged(), chasing(), inWindow(), stop(why), log }
 */
class CodeRestart {
  constructor(deps) { Object.assign(this, deps); this.pending = null; }

  /** The deploy finished. */
  onDeployDone(payload) {
    let p = {}; try { p = JSON.parse(payload || '{}'); } catch (_) {}
    if (p.ok === false) return 'failed';
    if (!this.codeChanged()) { this.log('deploy_no_change_here', { id: p.id }); return 'unchanged'; }
    this.pending = { id: p.id, now: !!p.now };
    return this.check();
  }

  /** Called on the deploy notice and by the service's 20-s local clock while a restart waits. */
  check() {
    if (!this.pending) return 'none';
    if (this.chasing()) { this.log('code_changed_waiting', { why: 'chase' }); return 'waiting'; }
    if (!this.pending.now && this.inWindow()) return 'waiting';           // market hours: after the close, unless "now"
    const id = this.pending.id; this.pending = null;
    this.log('code_changed_restarting', { deploy: id });
    this.stop('code-changed');
    return 'restarted';
  }
}

module.exports = { DeployRequests, CodeRestart };
