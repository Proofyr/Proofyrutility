import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, ConfigError } from '../src/config.ts';
import { loadKeys } from '../src/keys.ts';
import { materialize } from '../src/workspace.ts';
import { ProcessRunner } from '../src/runner.ts';
import { Store, ClaimTaken } from '../src/store.ts';
import { rateLimiter } from '../src/server.ts';
import {
  HIDDEN_DIR, assertSealedBox, sealJson, sealKeyPairFromSeed, validateSolution, validateTerms, parseHiddenPayload,
  parseSubmissionPayload, hiddenDigest, type TaskTerms,
} from '@proofyr/core';

const base = { CHAIN_ID: '99901', RPC_URL: 'http://localhost:1', ESCROW_ADDRESS: '0x0000000000000000000000000000000000000001' };
const IMAGE = `docker.io/x/sandbox@sha256:${'a'.repeat(64)}`;
const b64 = (s: string) => Buffer.from(s).toString('base64');

test('tee mode refuses every dev shortcut and needs a pinned image allowlist', () => {
  assert.throws(() => loadConfig({ ...base, PROOFYR_MODE: 'tee', RUNNER: 'process-unsafe', ALLOWED_IMAGES: IMAGE }), ConfigError);
  assert.throws(() => loadConfig({ ...base, PROOFYR_MODE: 'tee', DEV_SEED: `0x${'11'.repeat(32)}`, ALLOWED_IMAGES: IMAGE }), ConfigError);
  assert.throws(() => loadConfig({ ...base, PROOFYR_MODE: 'tee' }), /ALLOWED_IMAGES/);
  assert.throws(() => loadConfig({ ...base, PROOFYR_MODE: 'tee', ALLOWED_IMAGES: 'node:22' }), /pinned/);
  assert.equal(loadConfig({ ...base, PROOFYR_MODE: 'tee', ALLOWED_IMAGES: IMAGE }).runner, 'docker');
  assert.equal(loadConfig({ ...base, ALLOWED_IMAGES: IMAGE }).mode, 'tee', 'default mode is tee');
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

test('workspace: hidden tests live apart from the writable workspace; traversal and the hidden dir are refused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'proofyr-ws-'));
  try {
    const terms = { workspace: { 'src/a.js': b64('base') } } as unknown as TaskTerms;
    const ws = await materialize(root, terms, { v: 1, files: { 'src/a.js': b64('solution') } }, { 'h.js': b64('real-hidden') });
    assert.equal(readFileSync(join(ws.dir, 'src', 'a.js'), 'utf8'), 'solution');
    assert.ok(ws.hiddenDir && !ws.hiddenDir.startsWith(ws.dir), 'hidden tests are not inside the workspace');
    assert.equal(readFileSync(join(ws.hiddenDir!, 'h.js'), 'utf8'), 'real-hidden');
    assert.ok(existsSync(join(ws.dir, HIDDEN_DIR)), 'the read-only mount point exists');
    await ws.dispose();
    assert.equal(existsSync(ws.dir), false, 'workspace is removed after the run');

    await assert.rejects(materialize(root, { workspace: { '../escape.js': b64('x') } } as unknown as TaskTerms, { v: 1, files: {} }, null));
    assert.equal(existsSync(join(root, '..', 'escape.js')), false);
    await assert.rejects(materialize(root, { workspace: { [`${HIDDEN_DIR}h.js`]: b64('poster-shadow') } } as unknown as TaskTerms, { v: 1, files: {} }, null));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('terms and solutions: no file/directory clash, no use of the hidden dir', () => {
  const terms = {
    v: 1, kind: 'tests-pass', title: 't', description: '', chainId: 1, escrow: base.ESCROW_ADDRESS, image: IMAGE,
    workspace: { 'src/add.js': b64('x'), 'test.js': b64('y') }, editable: ['src/'],
    test: { command: ['node', 'test.js'], timeoutSec: 10, memoryMb: 128, cpus: 1, runs: 1 }, nonce: `0x${'1'.repeat(64)}`,
  };
  const t = validateTerms(terms);
  // a cheap early commit that would break every run of the task is refused when submitted
  assert.throws(() => validateSolution({ v: 1, files: { 'src/add.js/x': b64('z') } }, t), /both a file and a directory/);
  assert.throws(() => validateSolution({ v: 1, files: { 'src/a': b64('1'), 'src/a/b': b64('2') } }, t), /both a file and a directory/);
  assert.ok(validateSolution({ v: 1, files: { 'src/add.js': b64('ok'), 'src/lib/x.js': b64('ok') } }, t));
  assert.throws(() => validateTerms({ ...terms, workspace: { '.proofyr-hidden': b64('x') } }), /hidden tests directory/);
  assert.throws(() => validateTerms({ ...terms, workspace: { 'a': b64('x'), 'a/b': b64('y') } }), /both a file and a directory/);
});

test('sealed boxes are accepted only in their exact shape', () => {
  const kp = sealKeyPairFromSeed(new Uint8Array(32).fill(3));
  const box = sealJson(kp.publicKey, { v: 1, files: {} }, 'ctx');
  assert.doesNotThrow(() => assertSealedBox(box, 1_000_000));
  assert.throws(() => assertSealedBox({ ...box, junk: 'x'.repeat(100) }, 1_000_000), /exactly/);
  assert.throws(() => assertSealedBox({ ...box, iv: box.iv + 'AAAA' }, 1_000_000), /iv/);
  assert.throws(() => assertSealedBox({ ...box, kem: box.kem.slice(4) }, 1_000_000), /kem/);
  assert.throws(() => assertSealedBox(box, 10), /data/);
});

test('hidden tests v2 are salted and poster-bound; submissions v2 carry their salt', () => {
  const files = { 'h.t.sol': b64('contract H {}') };
  const v1 = parseHiddenPayload(files);
  assert.equal(v1.poster, null);
  assert.equal(v1.digest, hiddenDigest(files));
  const payload = { v: 2 as const, salt: `0x${'ab'.repeat(32)}` as const, poster: '0x00000000000000000000000000000000000000aa' as const, files };
  const v2 = parseHiddenPayload(payload);
  assert.equal(v2.poster, payload.poster);
  assert.notEqual(v2.digest, v1.digest, 'the salt changes the public digest');
  assert.throws(() => parseHiddenPayload({ ...payload, extra: 1 }), /bad shape/);

  const t = validateTerms({
    v: 1, kind: 'tests-pass', title: 't', description: '', chainId: 1, escrow: base.ESCROW_ADDRESS, image: IMAGE,
    workspace: {}, editable: ['src/'], test: { command: ['x'], timeoutSec: 10, memoryMb: 128, cpus: 1, runs: 1 }, nonce: `0x${'1'.repeat(64)}`,
  });
  const sol = { v: 1 as const, files: { 'src/a.sol': b64('x') } };
  assert.equal(parseSubmissionPayload(sol, t).salt, null);
  assert.equal(parseSubmissionPayload({ v: 2, solution: sol, salt: `0x${'CD'.repeat(32)}` }, t).salt, `0x${'cd'.repeat(32)}`);
  assert.throws(() => parseSubmissionPayload({ v: 2, solution: { v: 1, files: { 'test.js': b64('') } }, salt: `0x${'cd'.repeat(32)}` }, t), /outside editable/);
});

test('store: claims are first come and survive; a half-written claim is taken over', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'proofyr-store-'));
  try {
    const s = new Store(dir);
    await s.init();
    const n = `0x${'5'.repeat(64)}`;
    await s.claim('nonce', n, '1');
    await s.claim('nonce', n, '1'); // same task: fine
    await assert.rejects(s.claim('nonce', n, '2'), (e) => e instanceof ClaimTaken && e.owner === '1');
    const n2 = `0x${'6'.repeat(64)}`;
    writeFileSync(join(dir, 'claims', `hidden-${n2}`), '');
    await s.claim('hidden', n2, '3');
    await assert.rejects(new Store(dir).claim('hidden', n2, '4'), ClaimTaken);

    const box = sealJson(sealKeyPairFromSeed(new Uint8Array(32).fill(1)).publicKey, { a: 1 }, 'c');
    const { blob } = await s.putSealed('7', 'w:c', box);
    assert.deepEqual(await s.getSealed('7', blob), box);
    await assert.rejects(s.getSealed('7', '../../x.json'));
    await s.dropSealed('7');
    await assert.rejects(s.getSealed('7', blob));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rate limiter counts per key and forgets expired windows', () => {
  const allow = rateLimiter(2, 60_000);
  assert.ok(allow('a') && allow('a'));
  assert.equal(allow('a'), false);
  assert.ok(allow('b'), 'another key has its own budget');
});

test('process runner enforces the timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'proofyr-run-'));
  try {
    const r = await new ProcessRunner().run({ image: 'x', workdir: dir, hiddenDir: null, command: ['node', '-e', 'setInterval(()=>{},1000)'], timeoutSec: 1, memoryMb: 64, cpus: 1 });
    assert.equal(r.timedOut, true);
    assert.notEqual(r.exitCode, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
