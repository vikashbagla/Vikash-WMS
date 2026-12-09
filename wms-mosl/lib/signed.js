// lib/signed.js — signed (HMAC) calls to our own Edge Functions (R11.1). Same wire format as wms-live /
// wms-fyers: METHOD \n TIMESTAMP \n NONCE \n sha256(body). Nothing token-like is ever logged (R11.2).
'use strict';
const crypto = require('node:crypto');

function sign(body, secret) {
  const ts = new Date().toISOString();
  const nonce = crypto.randomBytes(16).toString('hex');
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  const sig = crypto.createHmac('sha256', secret).update(['POST', ts, nonce, hash].join('\n')).digest('hex');
  return { 'X-WMS-Timestamp': ts, 'X-WMS-Nonce': nonce, 'X-WMS-Signature': sig };
}

/** POST a signed JSON body to an Edge Function. Returns { status, json, ms }. */
async function callFn(cfg, fn, payload, timeoutMs = 20000) {
  const body = JSON.stringify(payload);
  const t0 = Date.now();
  const res = await fetch(`${cfg.supabaseUrl}/functions/v1/${fn}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: cfg.anonKey, Authorization: `Bearer ${cfg.anonKey}`, ...sign(body, cfg.hmacSecret) },
    body, signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, json, ms: Date.now() - t0 };
}

/** Strip anything token-like before it leaves this process (R11.2). */
function scrub(o) {
  if (o === null || typeof o !== 'object') return o;
  if (Array.isArray(o)) return o.map(scrub);
  const out = {};
  for (const [k, v] of Object.entries(o)) out[k] = /token|secret|password|totp|2fa|apikey|authorization/i.test(k) ? '[hidden]' : scrub(v);
  return out;
}

/** Record one finding in the test area (osr_test.gate_events, kind 'alert', code mosl_…) — record only:
 *  no push, no order (the test gate's `alert` op). */
async function record(cfg, code, body) {
  const r = await callFn(cfg, 'osr-test-gate', { op: 'alert', event: scrub({ kind: 'alert', code, ...body }) });
  if (r.status !== 200) throw new Error(`record ${code}: http ${r.status}`);
  return r.json;
}

module.exports = { sign, callFn, scrub, record };
