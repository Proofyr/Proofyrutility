// Staging: post a real bounty (with sealed hidden tests) so the whole pipeline runs on the server:
// escrow lock -> house agent (TEE LLM) -> commit via GuardWallet -> sealed relay -> arbiter runs the
// tests in the Docker sandbox -> award -> settle.
//
// env: RPC_URL, API_URL, ARBITER_URL, ESCROW_ADDRESS, USDC_ADDRESS, SANDBOX_IMAGE (digest-pinned)

import { createHash, randomBytes } from 'node:crypto';
import { hexToBytes, type Address, type Hex } from 'viem';
import { foundry } from 'viem/chains';
import { canonicalJson, termsHash, sealJson, hiddenTestsContext, validateTerms, type FileMap, type TaskTerms } from '@proofyr/core';
import { Chainer } from './deploy.ts';
import { DEV_KEYS } from './keys.ts';

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};
const b64 = (s: string) => Buffer.from(s).toString('base64');
const c = new Chainer(need('RPC_URL'), foundry, process.env.ARTIFACTS_DIR);
const escrow = need('ESCROW_ADDRESS') as Address;

const info = (await (await fetch(`${need('ARBITER_URL')}/info`)).json()) as { sealPublicKey: Hex };
const publicTest = `const parse=require('./src/duration.js');const a=require('assert');a.strictEqual(parse('1h30m'),5400);a.strictEqual(parse('45s'),45);console.log('public ok');`;
const hiddenTest = `const parse=require('../src/duration.js');const a=require('assert');a.strictEqual(parse('2h'),7200);a.strictEqual(parse('1h1m1s'),3661);a.strictEqual(parse('90m'),5400);a.throws(()=>parse('abc'));a.throws(()=>parse(''));console.log('hidden ok');`;
const hidden: FileMap = { 'hidden.test.js': b64(hiddenTest) };
const nonce = `0x${randomBytes(32).toString('hex')}` as Hex;

const terms: TaskTerms = validateTerms({
  v: 1, kind: 'tests-pass', title: 'Implement parseDuration',
  description: 'Implement src/duration.js exporting parse(str) that converts strings like "1h30m", "45s", "2h", "1h1m1s" into total seconds (number). Units h, m, s in that order, each optional but at least one. Throw an Error on invalid or empty input.',
  chainId: foundry.id, escrow, image: need('SANDBOX_IMAGE'),
  workspace: {
    'src/duration.js': b64('module.exports = function parse(str) {\n  // TODO\n};\n'),
    'test.js': b64(publicTest),
    'run-tests.js': b64(`require('./test.js');require('./.proofyr-hidden/hidden.test.js');`),
  },
  editable: ['src/'],
  test: { command: ['node', 'run-tests.js'], timeoutSec: 60, memoryMb: 256, cpus: 1, runs: 2 },
  hidden: {
    sealed: sealJson(hexToBytes(info.sealPublicKey), hidden, hiddenTestsContext(nonce)),
    sha256: `0x${createHash('sha256').update(canonicalJson(hidden)).digest('hex')}`,
  },
  nonce,
});

const deadline = (await c.pub.getBlock()).timestamp + 6n * 3600n;
const r = await c.write(DEV_KEYS.poster, escrow, 'TaskEscrow', 'createTask', [need('USDC_ADDRESS'), 10_000_000n, deadline, termsHash(terms)]);
const id = BigInt(r.logs.find((l) => l.address.toLowerCase() === escrow.toLowerCase())!.topics[1]!);
const res = await fetch(`${need('API_URL')}/tasks/${id}/terms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(terms) });
console.log(`[post-task] task ${id} created (10 USDC), terms upload: HTTP ${res.status} ${await res.text()}`);
