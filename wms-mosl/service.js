// wms-mosl — the MOSL order service (Order Service Rulebook v4; MOSL Order Build Plan v3).
//
// STARTER BUILD (0.1.0, 09-Dec-2026): installed early so later code reaches the Droplet by itself
// (the auto-deploy pulls `dev`; this service restarts on its own code change, as wms-fyers does).
// This version is IDLE: no MOSL calls, no orders, no database writes. It only answers its health page.
// The MOSL connection piece and test mode come next (MOSL Plan tracker 2.1.1).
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
const MODE = (process.env.WMS_MOSL_MODE || 'idle').toLowerCase();
const PORT = Number(process.env.WMS_MOSL_PORT) || 3011;
const STARTED = Date.now();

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
