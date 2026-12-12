import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, ConfigError } from '../src/config.ts';
import { loadKeys } from '../src/keys.ts';
import { materialize } from '../src/workspace.ts';
import { ProcessRunner } from '../src/runner.ts';
import { HIDDEN_DIR, type TaskTerms } from '@proofyr/core';

const base = { CHAIN_ID: '99901', RPC_URL: 'http://localhost:1', ESCROW_ADDRESS: '0x0000000000000000000000000000000000000001' };
const b64 = (s: string) => Buffer.from(s).toString('base64');

test('tee mode refuses every dev shortcut', () => {
  assert.throws(() => loadConfig({ ...base, PROOFYR_MODE: 'tee', RUNNER: 'process-unsafe' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, PROOFYR_MODE: 'tee', DEV_SEED: `0x${'11'.repeat(32)}` }), ConfigError);
  assert.equal(loadConfig({ ...base, PROOFYR_MODE: 'tee' }).runner, 'docker');
  assert.equal(loadConfig({ ...base }).mode, 'tee', 'default mode is tee');
});

test('dev mode needs an explicit seed; reveal window must fit inside the settle grace', () => {
  assert.throws(() => loadConfig({ ...base, PROOFYR_MODE: 'dev' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, PROOFYR_MODE: 'dev', DEV_SEED: `0x${'11'.repeat(32)}`, REVEAL_WINDOW_SEC: String(24 * 3600) }), ConfigError);
  assert.throws(() => loadConfig({ ...base, ESCROW_ADDRESS: '0x123' }), ConfigError);
});

test('dev keys are deterministic and differ per seed', async () => {
  const k1 = await loadKeys(loadConfig({ ...base, PROOFYR_MODE: 'dev', DEV_SEED: `0x${'11'.repeat(32)}` }));
  const k2 = await loadKeys(loadConfig({ ...base, PROOFYR_MODE: 'dev', DEV_SEED: `0x${'11'.repeat(32)}` }));
  const k3 = await loadKeys(loadConfig({ ...base, PROOFYR_MODE: 'dev', DEV_SEED: `0x${'22'.repeat(32)}` }));
  assert.equal(k1.signer.address, k2.signer.address);
  assert.equal(k1.sealPublicKeyHex, k2.sealPublicKeyHex);
  assert.notEqual(k1.signer.address, k3.signer.address);
});

test('workspace: hidden tests are written last and cannot be pre-empted; traversal is blocked', async () => {
  const root = mkdtempSync(join(tmpdir(), 'proofyr-ws-'));
  try {
    const terms = {
      workspace: { 'src/a.js': b64('base'), [`${HIDDEN_DIR}h.js`]: b64('poster-shadow') },
    } as unknown as TaskTerms;
    const ws = await materialize(root, terms, { v: 1, files: { 'src/a.js': b64('solution') } }, { 'h.js': b64('real-hidden') });
    assert.equal(readFileSync(join(ws.dir, 'src', 'a.js'), 'utf8'), 'solution');
    assert.equal(readFileSync(join(ws.dir, HIDDEN_DIR, 'h.js'), 'utf8'), 'real-hidden');
    await ws.dispose();
    assert.equal(existsSync(ws.dir), false, 'workspace is removed after the run');

    await assert.rejects(materialize(root, { workspace: { '../escape.js': b64('x') } } as unknown as TaskTerms, { v: 1, files: {} }, null));
    assert.equal(existsSync(join(root, '..', 'escape.js')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('process runner enforces the timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'proofyr-run-'));
  try {
    const r = await new ProcessRunner().run({ image: 'x', workdir: dir, command: ['node', '-e', 'setInterval(()=>{},1000)'], timeoutSec: 1, memoryMb: 64, cpus: 1 });
    assert.equal(r.timedOut, true);
    assert.notEqual(r.exitCode, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
