// scrub (R11.2): secrets blanked; MOSL's public contract code `symboltoken` kept (23-Dec-2026, trade import).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { scrub } = createRequire(import.meta.url)('../lib/scrub.js');

test('symboltoken kept; real secrets still blanked', () => {
  const out = scrub({ trades: [{ symboltoken: 578631, tradeqty: 1 }], authtoken: 'abc', apikey: 'k', session: { token: 'x' } });
  assert.equal(out.trades[0].symboltoken, 578631);
  assert.equal(out.authtoken, '[redacted]');
  assert.equal(out.apikey, '[redacted]');
  assert.equal(out.session.token, '[redacted]');
});

test('a MOSL positions row passes the scrubber with its contract code (0.8.2, Rollover)', () => {
  const out = scrub({ positions: [{ exchange: 'MCX', symbol: 'GOLDPETAL 31-Dec-2026', code: '578631', net_qty: 1 }] });
  assert.equal(out.positions[0].code, '578631');
});
