// wms-fyers/lib/counts.js — today's calls and failures to Fyers, for each heartbeat (Pings and Checks Review v4: DP9, C27).
// Same idea as wms-mosl/lib/counts.js: a loop shows the same day, by number. In memory only; starts again at midnight IST.
'use strict';

const istDay = (ms = Date.now()) => new Date(ms + 5.5 * 3600e3).toISOString().slice(0, 10);
const KEYS = ['rest_calls', 'rest_fails', 'gtt_reads', 'order_feed_opens', 'order_feed_fails', 'price_feed_opens', 'price_feed_closes', 'session_reads'];
let day = istDay(); let c = Object.fromEntries(KEYS.map((k) => [k, 0]));

function roll() { const d = istDay(); if (d !== day) { day = d; c = Object.fromEntries(KEYS.map((k) => [k, 0])); } }
function add(key, n = 1) { roll(); c[key] = (c[key] || 0) + n; }
function snapshot() { roll(); return { day, ...c }; }
function reset() { day = istDay(); c = Object.fromEntries(KEYS.map((k) => [k, 0])); }

module.exports = { add, snapshot, reset, KEYS };
