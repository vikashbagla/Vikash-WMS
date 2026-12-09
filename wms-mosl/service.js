// wms-mosl — the MOSL order service (Order Service Rulebook v4; MOSL Order Build Plan v3).
//
// 0.2.0 (09-Dec-2026): still no orders. Runs the NO-ORDER tests of test campaign 2 listed in run.json
// (MOSL Plan 2.2–2.6, owner's OK 09-Dec): login, contract lists, market-data feed, connections, session
// life — findings recorded in the test area (osr_test.gate_events, code mosl_…). No order path exists in
// this version (lib/mosl.js allows only login / report / book calls). Installed 0.1.0 09-Dec; later code
// arrives by the auto-deploy and the service restarts itself on its own code change.
//
// Packages: the same exact versions as wms-fyers (dotenv, pg, ws, fyers-api-v3 — the last for the
// Fyers price-feed fallback, MOSL Plan D1). They are installed once by deploy/install.sh; new code must
// not add packages without a terminal step (npm ci on the Droplet).
//
// Secrets: read from wms-live's existing .env (WMS_ENV_FILE) — nothing new to set up; never logged.

'use strict';

const path = require('node:path');
require('dotenv').config({ path: process.env.WMS_ENV_FILE || path.join(__dirname, '..', 'wms-live', '.env') });

const http = require('node:http');
const fs = require('node:fs');
const crypto = require('node:crypto');

const VERSION = 'wms-mosl/' + require('./package.json').version;
const MODE = (process.env.WMS_MOSL_MODE || 'idle').toLowerCase();   // idle = no orders
const PORT = Number(process.env.WMS_MOSL_PORT) || 3011;
const STARTED = Date.now();
const LOG_DIR = process.env.WMS_MOSL_LOG_DIR || path.join(__dirname, 'logs');
const CFG = { supabaseUrl: process.env.SUPABASE_URL, anonKey: process.env.SUPABASE_ANON_KEY, hmacSecret: process.env.WMS_LIVE_HMAC_SECRET };

function log(event, data) { console.log(JSON.stringify({ at: new Date().toISOString(), service: 'wms-mosl', event, ...(data || {}) })); }

// health page (R9.2): no secrets
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ service: 'wms-mosl', version: VERSION, mode: MODE, uptime_s: Math.round((Date.now() - STARTED) / 1000), code: BOOT_PRINT && BOOT_PRINT.slice(0, 12) }));
});

// Deploys (R9.5): every minute fingerprint the service's own code; on a change, stop cleanly and
// systemd (Restart=always) starts the new code. (Later versions also wait for a running chase.)
function codePrint() {
  const h = crypto.createHash('sha256');
  const walk = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (['node_modules', 'logs', 'tests', 'deploy', '.git'].includes(f.name)) continue;
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p); else if (/\.(js|json)$/.test(f.name)) h.update(f.name).update(fs.readFileSync(p));
    }
  };
  try { walk(__dirname); } catch (_) { return null; }
  return h.digest('hex');
}
const BOOT_PRINT = codePrint();

function stop(reason) { log('stopping', { reason }); server.close(); process.exit(0); }
setInterval(() => {
  const now = codePrint();
  if (now && now !== BOOT_PRINT) stop('code-changed');
}, 60000);
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));

server.listen(PORT, '127.0.0.1', () => log('started', { version: VERSION, mode: MODE, port: PORT }));

// no-order tests (run.json); skipped without settings (e.g. the unit test) or when the plan has expired
let plan = null; try { plan = JSON.parse(fs.readFileSync(path.join(__dirname, 'run.json'), 'utf8')); } catch (_) {}
if (plan && CFG.supabaseUrl && CFG.hmacSecret) {
  setTimeout(() => require('./probes/run').runAll({ cfg: CFG, logDir: LOG_DIR, plan, log }).catch((e) => log('probes_failed', { error: String(e.message).slice(0, 200) })), 20000);
}
