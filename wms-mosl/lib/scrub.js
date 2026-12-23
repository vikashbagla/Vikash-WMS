// wms-mosl/lib/scrub.js — copy of wms-fyers/lib/scrub.js (10-Dec-2026).
// wms-fyers/lib/scrub.js — removes sessions, keys and tokens from anything reported or logged (R11.2, C85).
'use strict';

const KEY = /token|secret|authorization|password|pin|api[_-]?key|app[_-]?secret|hmac|cookie/i;
// Public contract codes that only look like secrets by name — kept (23-Dec-2026: MOSL's trade book `symboltoken` was
// blanked, so the trade import could not match the contract).
const PUBLIC = /^symboltoken$/i;
const JWT = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*\.?[A-Za-z0-9_-]*/g;
const APPID_TOKEN = /\b[A-Z0-9]{6,}-\d{3}:[A-Za-z0-9._-]{10,}/g;

function scrub(v, depth = 0) {
  if (depth > 8) return '[deep]';
  if (typeof v === 'string') return v.replace(JWT, '[redacted]').replace(APPID_TOKEN, '[redacted]');
  if (Array.isArray(v)) return v.map((x) => scrub(x, depth + 1));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = KEY.test(k) && !PUBLIC.test(k) ? '[redacted]' : scrub(x, depth + 1);
    return out;
  }
  return v;
}

module.exports = { scrub };
