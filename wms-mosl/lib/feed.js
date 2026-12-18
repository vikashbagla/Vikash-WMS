// lib/feed.js — MOSL market-data ("broadcast") feed client (M15; MOSL Plan T1–T3).
// MOSL documents this feed only through its SDK calls (Mofsl.connect / Register). The wire format below
// (host ws1feed…/jwebsocket, binary 'Q' login with the client code, 'D' register packet, 30-byte data
// frames: exchange char, scrip int32 LE, time int32 LE, type char, 20-byte body) is taken from MOSL's
// SDK as reproduced by the open-source OpenAlgo project — UNPROVEN for WMS until test T1 records it.
// Read-only: it can only receive prices.
'use strict';
const WebSocket = require('ws');

const URL_PROD = 'wss://ws1feed.motilaloswal.com/jwebsocket/jwebsocket';
const EXCH_CHAR = { NSE: 'N', NSEFO: 'N', BSE: 'B', MCX: 'M', NSECD: 'C', NCDEX: 'D', BSEFO: 'G' };

function loginPacket(clientCode, version = '1.0.0') {
  const b = Buffer.alloc(114, 0x20);           // "=cHB15sB30sBBBB10sBBBBB45s", spaces as padding
  let o = 0;
  b.write('Q', o, 'ascii'); o += 1;
  b.writeUInt16LE(111, o); o += 2;
  b.writeUInt8(clientCode.length, o); o += 1;
  b.write(clientCode.padEnd(15, ' '), o, 15, 'ascii'); o += 15;
  b.writeUInt8(clientCode.length, o); o += 1;
  b.write(clientCode.padEnd(30, ' '), o, 30, 'ascii'); o += 30;
  for (const v of [1, 1, 1]) { b.writeUInt8(v, o); o += 1; }
  b.writeUInt8(version.length, o); o += 1;
  b.write(version.padEnd(10, ' '), o, 10, 'ascii'); o += 10;
  for (const v of [0, 0, 0, 0, 1]) { b.writeUInt8(v, o); o += 1; }
  return b;                                    // last 45 bytes stay spaces
}

function registerPacket(exchange, type, scripCode, add = true) {
  const b = Buffer.alloc(10);                  // "=cHcciB"
  b.write('D', 0, 'ascii'); b.writeUInt16LE(7, 1);
  b.write(EXCH_CHAR[exchange.toUpperCase()] || exchange[0], 3, 'ascii');
  b.write(type.toUpperCase()[0], 4, 'ascii');  // C = CASH, D = DERIVATIVES
  b.writeInt32LE(Number(scripCode), 5); b.writeUInt8(add ? 1 : 0, 9);
  return b;
}

/** Decode one message into 30-byte frames. */
function decode(buf) {
  const out = [];
  for (let i = 0; i + 30 <= buf.length; i += 30) {
    const f = buf.subarray(i, i + 30);
    const ex = String.fromCharCode(f[0]); const scrip = f.readInt32LE(1); const time = f.readInt32LE(5);
    const type = String.fromCharCode(f[9]); const body = f.subarray(10, 30);
    const fr = { ex, scrip, time, type };
    if (type === 'A') Object.assign(fr, { ltp: body.readFloatLE(0), ltq: body.readInt32LE(4), vol: body.readInt32LE(8), atp: body.readFloatLE(12), oi: body.readInt32LE(16) });
    else if ('BCDEF'.includes(type)) Object.assign(fr, { level: type.charCodeAt(0) - 65, bid: body.readFloatLE(0), bidQty: body.readInt32LE(4), ask: body.readFloatLE(10), askQty: body.readInt32LE(14) });
    else if (type === 'W') Object.assign(fr, { upper: body.readFloatLE(0), lower: body.readFloatLE(4) });
    else if (type === 'G') Object.assign(fr, { open: body.readFloatLE(0), high: body.readFloatLE(4), low: body.readFloatLE(8), close: body.readFloatLE(12) });
    else fr.hex = body.toString('hex');
    out.push(fr);
  }
  return { frames: out, rest: buf.length % 30 };
}

/** Open the feed. Returns a handle that emits events to `on(evt)`; TLS is verified (never switched off). */
function open({ clientCode, url = URL_PROD, on = () => {} }) {
  const t0 = Date.now();
  const ws = new WebSocket(url, { family: 4, handshakeTimeout: 15000 });
  const h = { ws, t0, closed: null, opened: false };
  ws.on('open', () => { h.opened = true; on({ e: 'open', ms: Date.now() - t0 }); ws.send(loginPacket(clientCode)); });
  ws.on('message', (data, isBinary) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (!isBinary) return on({ e: 'text', text: buf.toString('utf8').slice(0, 300) });
    const d = decode(buf);
    on({ e: 'frames', frames: d.frames, rest: d.rest, bytes: buf.length });
  });
  ws.on('unexpected-response', (_q, res) => on({ e: 'refused', http: res.statusCode }));
  ws.on('error', (err) => on({ e: 'error', error: String(err && err.message || err).slice(0, 200), code: err && err.code }));
  ws.on('close', (code, reason) => { h.closed = { code, reason: String(reason).slice(0, 120), at_ms: Date.now() - t0 }; on({ e: 'close', ...h.closed }); });
  h.register = (exchange, type, scrip, add = true) => ws.readyState === 1 && ws.send(registerPacket(exchange, type, scrip, add));
  h.close = () => { try { ws.close(); } catch (_) {} };
  return h;
}

module.exports = { open, decode, loginPacket, registerPacket, URL_PROD };
