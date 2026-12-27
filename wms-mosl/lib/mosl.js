// lib/mosl.js — MOSL REST caller for wms-mosl (M1: Droplet IPv4, exact User-Agent).
// Read-only by default: only /rest/login/, /rest/report/ and /rest/book/ are allowed. Order calls (/rest/trans/)
// are allowed only after allowOrders(mode) is called with mode 'live' — the service does that only in live mode, and
// only the order adapter (broker/mosl.js) sends them.
'use strict';
const https = require('node:https');
const { callFn } = require('./signed');
const counts = require('./counts');          // C27: today's calls and failures, in each heartbeat

const USER_AGENT = 'MOSL/V.1.1.0';
const ALLOWED = ['/rest/login/', '/rest/report/', '/rest/book/'];
const ORDER_PATHS = ['/rest/trans/v2/placeorder', '/rest/trans/v5/modifyorder', '/rest/trans/v2/cancelorder'];
let ordersAllowed = false;
/** Switch the order path on — live mode only (0.6.0: test mode removed). */
function allowOrders(mode) { ordersAllowed = mode === 'live'; return ordersAllowed; }
const BASE = 'https://openapi.motilaloswal.com';

function headers(ctx) {
  const h = {
    'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': USER_AGENT,
    ApiKey: ctx.apiKey, apisecretkey: ctx.apiSecret, ClientLocalIp: '127.0.0.1', ClientPublicIp: ctx.publicIp,
    MacAddress: '00:00:00:00:00:00', SourceId: 'WEB', vendorinfo: ctx.clientId, osname: 'Windows 10', osversion: '10.0.19041',
    devicemodel: 'AHV', manufacturer: 'DELL', productname: 'WMS', productversion: '1.0.0', browsername: 'Chrome', browserversion: '120.0',
  };
  if (ctx.authToken) h.Authorization = ctx.authToken;
  if (ctx.accessToken) h.accesstoken = ctx.accessToken;
  return h;
}

function post(ctx, path, body, timeoutMs = 30000) {
  const ok = ALLOWED.some((p) => path.startsWith(p)) || (ordersAllowed && ORDER_PATHS.includes(path));
  if (!ok) return Promise.reject(new Error(`wms-mosl refuses ${path} — ${ordersAllowed ? 'not an order call' : 'order calls are off (not in live mode)'}`));
  const payload = JSON.stringify(body);
  const t0 = Date.now();
  counts.add('rest_calls');
  return new Promise((resolve, reject) => {
    const req = https.request({ method: 'POST', hostname: new URL(BASE).hostname, path, family: 4, agent: ctx.agent, timeout: timeoutMs,
      headers: { ...headers(ctx), 'Content-Length': String(Buffer.byteLength(payload)) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch (_) {}
        if (!json || (res.statusCode || 0) >= 400) counts.add('rest_fails');
        resolve({ http: res.statusCode || 0, ms: Date.now() - t0, json, bytes: text.length, raw: json ? undefined : text.slice(0, 300) });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => { counts.add('rest_fails'); reject(e); });
    req.write(payload); req.end();
  });
}

function publicIp() {
  return new Promise((resolve) => {
    const req = https.get({ hostname: 'api4.ipify.org', path: '/', family: 4, timeout: 5000 }, (res) => {
      let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve(s.trim() || '0.0.0.0'));
    });
    req.on('timeout', () => req.destroy()); req.on('error', () => resolve('0.0.0.0'));
  });
}

/** Log in to MOSL for one account (login key, e.g. VEINS): a prepared login from our own `mosl-probe`
 *  (hashed password, fresh TOTP — same as the relay), then MOSL login + access token. Never logged. */
async function login(cfg, loginKey) {
  counts.add('logins');
  try { return await loginOnce(cfg, loginKey); } catch (e) { counts.add('login_fails'); throw e; }
}
async function loginOnce(cfg, loginKey) {
  const ctx = { agent: new https.Agent({ keepAlive: true, family: 4, maxSockets: 4 }), apiKey: '', apiSecret: '', clientId: '', publicIp: await publicIp(), authToken: '', accessToken: '' };
  const prep = await callFn(cfg, 'mosl-probe', { mode: 'relay_prepare', login_key: loginKey });
  if (prep.status !== 200 || !prep.json || !prep.json.ok) throw new Error(`prepare failed (http ${prep.status}) ${String((prep.json && prep.json.error) || '').slice(0, 120)}`);
  const p = prep.json;
  Object.assign(ctx, { apiKey: p.apiKey, apiSecret: p.apiSecret, clientId: p.clientId });
  const r = await post(ctx, '/rest/login/v7/authdirectapi', { userid: p.clientId, password: p.pwHash, '2FA': p.twoFA, totp: p.totp });
  if (!r.json || r.json.status !== 'SUCCESS' || !r.json.AuthToken) throw new Error(`login failed: ${String((r.json && r.json.message) || r.raw || '').slice(0, 120)}`);
  ctx.authToken = r.json.AuthToken;
  const at = await post(ctx, '/rest/login/v1/getaccesstoken', { clientcode: '' });
  if (at.json && at.json.accesstoken) ctx.accessToken = at.json.accesstoken;
  ctx.loggedInAt = new Date().toISOString();
  return ctx;
}

function forget(ctx) { if (!ctx) return; try { ctx.agent.destroy(); } catch (_) {} ctx.authToken = ctx.accessToken = ctx.apiKey = ctx.apiSecret = ''; }

module.exports = { post, login, forget, allowOrders, BASE, USER_AGENT };
