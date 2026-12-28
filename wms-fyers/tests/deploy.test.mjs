// C26 / C14 (Pings and Checks Review v4): deploys on request — lib/deploy.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { DeployRequests, CodeRestart } = require('../lib/deploy.js');

function db() {
  const rows = new Map(); const calls = [];
  return { rows, calls, query: async (sql, p = []) => {
    calls.push(sql.match(/wms_deploy_\w+/)[0]);
    if (/pending/.test(sql)) return { rows: [{ p: [...rows].filter(([, r]) => r.status === 'pending').map(([id]) => id) }] };
    if (/pick/.test(sql)) { const r = rows.get(String(p[0])); if (!r || r.status !== 'pending') return { rows: [{ r: null }] }; r.status = 'sent'; return { rows: [{ r: { id: Number(p[0]), services: r.services, now: r.now } }] }; }
    if (/done/.test(sql)) { const r = rows.get(String(p[0])); r.status = p[1] ? 'done' : 'failed'; r.result = JSON.parse(p[2]); return { rows: [{}] }; }
  } };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wmsdeploy-'));

test('C26.1 not installed (no folder): a request waits, nothing is taken', async () => {
  const d = db(); d.rows.set('1', { status: 'pending', services: [], now: false });
  const r = new DeployRequests({ query: d.query, dir: path.join(tmp(), 'missing') });
  assert.equal(await r.start(), false);
  assert.equal(await r.onRequest('1'), null);
  assert.equal(d.rows.get('1').status, 'pending');
});

test('C26.2 a request is taken once and written as a whole file; the job\'s result is reported and removed', async () => {
  const dir = tmp(); const d = db();
  d.rows.set('7', { status: 'pending', services: ['wms-fyers'], now: true });
  const r = new DeployRequests({ query: d.query, dir });
  await r.onRequest('7'); await r.onRequest('7');
  assert.equal(d.calls.filter((c) => c === 'wms_deploy_pick').length, 2);
  const req = JSON.parse(fs.readFileSync(path.join(dir, 'request-7.json'), 'utf8'));
  assert.deepEqual([req.id, req.services, req.now], [7, ['wms-fyers'], true]);
  assert.ok(!fs.existsSync(path.join(dir, 'request-7.json.tmp')));
  fs.writeFileSync(path.join(dir, 'result-7.json'), JSON.stringify({ id: 7, ok: true, head: 'abc' }));
  await r._report('result-7.json');
  assert.equal(d.rows.get('7').status, 'done'); assert.equal(d.rows.get('7').result.head, 'abc');
  assert.ok(!fs.existsSync(path.join(dir, 'result-7.json')));
  r.stop();
});

test('C26.3 at the start: results left while down are reported, pending requests are taken', async () => {
  const dir = tmp(); const d = db();
  d.rows.set('3', { status: 'sent' }); d.rows.set('4', { status: 'pending', services: [], now: false });
  fs.writeFileSync(path.join(dir, 'result-3.json'), JSON.stringify({ id: 3, ok: false, error: 'x' }));
  const r = new DeployRequests({ query: d.query, dir });
  assert.equal(await r.start(), true);
  assert.equal(d.rows.get('3').status, 'failed');
  assert.ok(fs.existsSync(path.join(dir, 'request-4.json')));
  r.stop();
});

test('C14.1 code restart: unchanged → nothing; changed → waits for the chase and the close unless "now"', () => {
  let changed = false, chasing = false, inWin = true; const stops = [];
  const c = new CodeRestart({ codeChanged: () => changed, chasing: () => chasing, inWindow: () => inWin, stop: (w) => stops.push(w), log() {} });
  assert.equal(c.onDeployDone('{"id":1,"ok":true}'), 'unchanged');
  changed = true;
  assert.equal(c.onDeployDone('{"id":2,"ok":true}'), 'waiting', 'market hours');
  inWin = false; chasing = true;
  assert.equal(c.check(), 'waiting', 'a chase is running');
  chasing = false;
  assert.equal(c.check(), 'restarted'); assert.deepEqual(stops, ['code-changed']);
  assert.equal(c.check(), 'none');
  inWin = true;
  assert.equal(c.onDeployDone('{"id":3,"ok":true,"now":true}'), 'restarted', '"now" restarts in market hours too');
  assert.equal(c.onDeployDone('{"id":4,"ok":false}'), 'failed');
});
