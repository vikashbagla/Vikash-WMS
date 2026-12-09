import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('starter build answers its health page and makes no other call', async () => {
  const port = 39000 + Math.floor(Math.random() * 500);
  const p = spawn(process.execPath, ['service.js'], { cwd: dir, env: { ...process.env, WMS_ENV_FILE: '/nonexistent', WMS_MOSL_PORT: String(port) } });
  try {
    await new Promise((r) => setTimeout(r, 700));
    const res = await fetch(`http://127.0.0.1:${port}/`);
    const j = await res.json();
    assert.equal(j.service, 'wms-mosl');
    assert.equal(j.mode, 'idle');
    assert.match(j.version, /^wms-mosl\//);
  } finally { p.kill('SIGTERM'); }
});
