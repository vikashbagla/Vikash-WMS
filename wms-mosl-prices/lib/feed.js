// lib/feed.js — MOSL live-price broadcast feed: packet building and parsing. No network here.
//
// Protocol copied from MOSL's own Python SDK (github.com/motradingapi/PythonSDK, MOFSLOPENAPI.py,
// checked byte-for-byte against Python struct.pack on 16-Dec-2026):
//   feed URL  wss://ws1feed.motilaloswal.com/jwebsocket/jwebsocket   (binary, little-endian)
//   login     'Q' packet: pack("=cHB15sB30sBBBB10sBBBBB45s") — client code twice + "VER 2.0"
//   register  'D' packet: pack("=cHcciB") — exchange letter, 'C'ash / 'D'erivatives, scrip code, 1=add 0=remove
//   heartbeat when a '1' packet arrives, answer pack("=cH", '1', 0)
//   replies   a run of 30-byte packets: exch(1) scrip(int32) time(int32 secs since 01-Jan-1980 IST) type(1) body(20)
//             A=LTP  B..F=depth 1-5  G=day OHLC + prev close  W=circuit limits  m=open interest  H=index  1=heartbeat

export const FEED_URL = 'wss://ws1feed.motilaloswal.com/jwebsocket/jwebsocket';
export const FEED_VERSION = 'VER 2.0';
export const PACKET = 30;
const EXCH_LETTER = { NSECD: 'C', NCDEX: 'D', BSEFO: 'G' };          // others: first letter (NSE/NSEFO→N, BSE→B, MCX→M)
const EXCH_NAME = { N: 'NSE', B: 'BSE', M: 'MCX', D: 'NCDEX', C: 'NSECD', G: 'BSEFO' };
const PKT_TYPE = { A: 'LTP', B: 'depth1', C: 'depth2', D: 'depth3', E: 'depth4', F: 'depth5', G: 'OHLC', W: 'DPR', m: 'OI', H: 'Index', 1: 'Heartbeat' };
const EPOCH_MS = Date.UTC(1980, 0, 1) - 330 * 60_000;              // 01-Jan-1980 00:00 IST

export const exchLetter = (exchange) => { const ex = String(exchange).toUpperCase(); return EXCH_LETTER[ex] ?? ex[0]; };
/** The key one feed packet maps back to: feed letter + scrip code (NSE cash and NSE F&O share 'N'). */
export const feedKey = (exchange, scripcode) => `${exchLetter(exchange)}:${Number(scripcode)}`;

export function loginPacket(clientCode, msgType = 'Q') {
  const b = Buffer.alloc(114, 0x20);
  let o = 0;
  b.write(msgType, o, 'latin1'); o += 1;
  b.writeUInt16LE(111, o); o += 2;
  b.writeUInt8(clientCode.length, o); o += 1; b.write(clientCode.slice(0, 15), o, 'latin1'); o += 15;
  b.writeUInt8(clientCode.length, o); o += 1; b.write(clientCode.slice(0, 30), o, 'latin1'); o += 30;
  for (const v of [1, 1, 1, FEED_VERSION.length]) b.writeUInt8(v, o++);
  b.write(FEED_VERSION, o, 'latin1'); o += 10;
  for (const v of [0, 0, 0, 0, 1]) b.writeUInt8(v, o++);
  return b;                                                          // last 45 bytes stay spaces
}

export function registerPacket(exchange, exchType, scripcode, add = true) {
  const b = Buffer.alloc(10);
  b.write('D', 0, 'latin1'); b.writeUInt16LE(7, 1);
  b.write(exchLetter(exchange), 3, 'latin1');
  b.write(String(exchType).toUpperCase()[0], 4, 'latin1');
  b.writeInt32LE(Number(scripcode), 5); b.writeUInt8(add ? 1 : 0, 9);
  return b;
}

export function heartbeatReply() {
  const b = Buffer.alloc(3); b.write('1', 0, 'latin1'); b.writeUInt16LE(0, 1); return b;
}

/**
 * Splits a feed message into packets. MOSL can split a run of packets across messages, so the caller
 * keeps `rest` (the leftover bytes) and passes it back in. Returns { packets, rest }.
 */
export function parse(buf, rest = Buffer.alloc(0)) {
  const all = rest.length ? Buffer.concat([rest, buf]) : buf;
  const whole = all.length - (all.length % PACKET);
  const packets = [];
  for (let i = 0; i < whole; i += PACKET) packets.push(parseOne(all.subarray(i, i + PACKET)));
  return { packets, rest: Buffer.from(all.subarray(whole)) };
}

export function parseOne(p) {
  const L = String.fromCharCode(p[0]);
  const scrip = p.readInt32LE(1); const secs = p.readInt32LE(5);
  const t = String.fromCharCode(p[9]); const body = p.subarray(10, 30);
  const f = (k) => Math.round(body.readFloatLE(k) * 100) / 100;
  const n = (k) => body.readInt32LE(k);
  const pk = { L, ex: EXCH_NAME[L] ?? L, scrip, key: `${L}:${scrip}`, type: PKT_TYPE[t] ?? `?${t}`, at: secs > 0 ? EPOCH_MS + secs * 1000 : null };
  if (t === 'A') Object.assign(pk, { ltp: f(0), qty: n(4), vol: n(8), atp: f(12), oi: n(16) });
  else if (t === 'B') Object.assign(pk, { bid: f(0), bidQty: n(4), ask: f(10), askQty: n(14) });
  else if (t === 'G') Object.assign(pk, { open: f(0), high: f(4), low: f(8), prevClose: f(12) });
  else if (t === 'W') Object.assign(pk, { upper: f(0), lower: f(4) });
  else if (t === 'm') Object.assign(pk, { oi: n(0) });
  else if (t === 'H') Object.assign(pk, { value: f(0) });
  return pk;
}
