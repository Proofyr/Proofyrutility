import { test } from 'node:test';
import assert from 'node:assert/strict';
import { privateKeyToAccount } from 'viem/accounts';
import { recoverTypedDataAddress, type Hex } from 'viem';
import {
  canonicalJson, CanonicalJsonError,
  validateTerms, validateSolution, termsHash, assertSafePath, TermsError, HIDDEN_DIR,
  sealKeyPairFromSeed, seal, open, sealJson, openJson, submissionContext, SealError,
  commitmentOf, solutionHash, awardTypedData, hashAward,
  arbiterReportData,
  type TaskTerms,
} from '../src/index.ts';

const b64 = (s: string) => Buffer.from(s).toString('base64');
const IMAGE = `node@sha256:${'a'.repeat(64)}`;

export function sampleTerms(over: Partial<TaskTerms> = {}): TaskTerms {
  return {
    v: 1,
    kind: 'tests-pass',
    title: 'Fix add()',
    description: 'make tests pass',
    chainId: 31337,
    escrow: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
    image: IMAGE,
    workspace: { 'src/add.js': b64('module.exports=(a,b)=>a-b'), 'test.js': b64('require("./src/add.js")') },
    editable: ['src/'],
    test: { command: ['node', 'test.js'], timeoutSec: 30, memoryMb: 256, cpus: 1, runs: 2 },
    nonce: `0x${'11'.repeat(32)}`,
    ...over,
  };
}

// ------------------------------------------------------------- canonical

test('canonical json sorts keys and is stable', () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null, 'x'], c: { z: 1, y: 2 } }), '{"a":[true,null,"x"],"b":1,"c":{"y":2,"z":1}}');
  assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
});

test('canonical json rejects ambiguous values', () => {
  assert.throws(() => canonicalJson({ a: 1.5 }), CanonicalJsonError);
  assert.throws(() => canonicalJson({ a: undefined }), CanonicalJsonError);
  assert.throws(() => canonicalJson({ a: new Date() }), CanonicalJsonError);
  assert.throws(() => canonicalJson(Number.NaN), CanonicalJsonError);
});

// ----------------------------------------------------------------- terms

test('valid terms pass and hash deterministically', () => {
  const t = validateTerms(sampleTerms());
  assert.equal(termsHash(t), termsHash(JSON.parse(JSON.stringify(t))));
  assert.notEqual(termsHash(t), termsHash(sampleTerms({ nonce: `0x${'22'.repeat(32)}` })));
});

test('terms reject unpinned image, unknown fields, bad limits', () => {
  assert.throws(() => validateTerms(sampleTerms({ image: 'node:22' })), TermsError);
  assert.throws(() => validateTerms({ ...sampleTerms(), extra: 1 }), TermsError);
  assert.throws(() => validateTerms(sampleTerms({ test: { command: ['node'], timeoutSec: 100000, memoryMb: 256, cpus: 1, runs: 2 } })), TermsError);
  assert.throws(() => validateTerms(sampleTerms({ test: { command: [], timeoutSec: 10, memoryMb: 256, cpus: 1, runs: 2 } })), TermsError);
  assert.throws(() => validateTerms(sampleTerms({ editable: [HIDDEN_DIR] })), TermsError);
});

test('path traversal and absolute paths are rejected everywhere', () => {
  for (const p of ['../etc/passwd', '/etc/passwd', 'a/../../b', 'a\\b', 'C:/x', 'a//b', './a', 'a/./b', '']) {
    assert.throws(() => assertSafePath(p), TermsError, p);
  }
  assert.throws(() => validateTerms(sampleTerms({ workspace: { '../x': b64('1') } })), TermsError);
  assertSafePath('src/lib/add.js');
});

test('solution may only write editable paths and never hidden tests', () => {
  const t = validateTerms(sampleTerms());
  validateSolution({ v: 1, files: { 'src/add.js': b64('x') } }, t);
  assert.throws(() => validateSolution({ v: 1, files: { 'test.js': b64('x') } }, t), TermsError);
  assert.throws(() => validateSolution({ v: 1, files: { 'srcx/a.js': b64('x') } }, t), TermsError);
  assert.throws(() => validateSolution({ v: 1, files: { [`${HIDDEN_DIR}t.js`]: b64('x') } }, t), TermsError);
  assert.throws(() => validateSolution({ v: 1, files: { 'src/../test.js': b64('x') } }, t), TermsError);
  assert.throws(() => validateSolution({ v: 1, files: {}, extra: 1 }, t), TermsError);
});

// ------------------------------------------------------------------ seal

test('seal/open roundtrip with deterministic keys', () => {
  const kp = sealKeyPairFromSeed(new Uint8Array(32).fill(9));
  assert.deepEqual(kp.publicKey, sealKeyPairFromSeed(new Uint8Array(32).fill(9)).publicKey);
  const ctx = submissionContext(1, '0xabc', 5n, '0xdef');
  const box = sealJson(kp.publicKey, { hello: 'world' }, ctx);
  assert.deepEqual(openJson(kp.secretKey, box, ctx), { hello: 'world' });
});

test('sealed box cannot be replayed into another context, key, or tampered', () => {
  const kp = sealKeyPairFromSeed(new Uint8Array(32).fill(1));
  const other = sealKeyPairFromSeed(new Uint8Array(32).fill(2));
  const ctx = submissionContext(1, '0xabc', 5n, '0xdef');
  const box = seal(kp.publicKey, new TextEncoder().encode('secret'), ctx);

  assert.throws(() => open(kp.secretKey, box, submissionContext(1, '0xabc', 6n, '0xdef')), SealError);
  assert.throws(() => open(kp.secretKey, box, submissionContext(1, '0xabc', 5n, '0x999')), SealError);
  assert.throws(() => open(other.secretKey, box, ctx), SealError);
  const data = Buffer.from(box.data, 'base64');
  data[0] = (data[0] ?? 0) ^ 1;
  assert.throws(() => open(kp.secretKey, { ...box, data: data.toString('base64') }, ctx), SealError);
});

// ----------------------------------------------------------------- award

test('award signature recovers to the signer', async () => {
  const acct = privateKeyToAccount(`0x${'42'.repeat(32)}`);
  const escrow = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
  const sol = { v: 1 as const, files: { 'src/add.js': b64('x') } };
  const commitment = commitmentOf(7n, acct.address, solutionHash(sol), `0x${'33'.repeat(32)}`);
  const award = { taskId: 7n, termsHash: `0x${'44'.repeat(32)}` as Hex, worker: acct.address, commitment, resultHash: `0x${'55'.repeat(32)}` as Hex };
  const td = awardTypedData(31337, escrow, award);
  const sig = await acct.signTypedData(td);
  assert.equal(await recoverTypedDataAddress({ ...td, signature: sig }), acct.address);
  assert.notEqual(hashAward(31337, escrow, award), hashAward(1, escrow, award)); // chain-bound
});

test('report data binds signer, seal key and nonce', () => {
  const pk = new Uint8Array(1216).fill(3);
  const n1 = new Uint8Array(32).fill(1);
  const a = arbiterReportData('0x0000000000000000000000000000000000000001', pk, n1);
  assert.equal(a.length, 32);
  assert.notDeepEqual(a, arbiterReportData('0x0000000000000000000000000000000000000002', pk, n1));
  assert.notDeepEqual(a, arbiterReportData('0x0000000000000000000000000000000000000001', pk, new Uint8Array(32).fill(2)));
});
