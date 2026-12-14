// PosterClient against a full local stack: arbiter (dev mode), API, escrow on anvil.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWalletClient, http, parseAbi, type Address, type Hex } from 'viem';
import { foundry } from 'viem/chains';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { randomBytes } from 'node:crypto';
import { openJson, sealJson, sealKeyPairFromSeed, hiddenTestsContext, type FileMap } from '@proofyr/core';
import { startDevnet, createAgentWallet, DEV_KEYS, devAddr, ERC20_ABI, type Devnet } from '@proofyr/devnet';
import { PosterClient, PostRefusedError, ProofyrClient, type TaskDraft } from '../src/index.ts';
import { browserFetch } from './browser-fetch.ts';

const IMAGE = `node@sha256:${'0'.repeat(64)}`;
const ALLOWANCE_ABI = parseAbi(['function allowance(address,address) view returns (uint256)']);

let d: Devnet;
let stateDir: string;

function poster(key: Hex, extra: Partial<ConstructorParameters<typeof PosterClient>[0]> = {}): PosterClient {
  const walletClient = createWalletClient({ account: privateKeyToAccount(key), chain: foundry, transport: http(d.rpc) });
  return new PosterClient({ apiUrl: d.apiUrl, chainId: foundry.id, walletClient, publicClient: d.c.pub as never, trustDevArbiter: true, fetchImpl: browserFetch, ...extra });
}

function draft(over: Partial<TaskDraft> = {}): TaskDraft {
  return {
    title: 'Fix add()',
    description: 'add(a, b) must return a + b.',
    image: IMAGE,
    workspace: {
      'src/add.js': 'module.exports=(a,b)=>a-b;\n',
      'test.js': "const add=require('./src/add.js');require('assert').strictEqual(add(2,3),5);",
      'run-tests.js': "require('./test.js');require('./.proofyr-hidden/hidden.test.js');",
    },
    hiddenTests: { 'hidden.test.js': "const add=require('../src/add.js');require('assert').strictEqual(add(-4,10),6);" },
    editable: ['src/'],
    test: { command: ['node', 'run-tests.js'], timeoutSec: 30, memoryMb: 256, runs: 1 },
    ...over,
  };
}

const balanceOf = (a: Address) => d.c.pub.readContract({ address: d.usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [a] });

before(async () => {
  d = await startDevnet();
  stateDir = mkdtempSync(join(tmpdir(), 'proofyr-poster-'));
});

after(() => {
  d?.stop();
  rmSync(stateDir, { recursive: true, force: true });
});

test('hidden tests are sealed to the arbiter key only', async () => {
  const p = poster(DEV_KEYS.poster);
  const { terms } = await p.buildTerms(draft());
  assert.ok(terms.hidden);
  const files = openJson(d.keys.seal.secretKey, terms.hidden.sealed, hiddenTestsContext(terms.nonce)) as FileMap;
  assert.ok(files['hidden.test.js']);
  // a different key cannot open them
  const other = sealKeyPairFromSeed(randomBytes(32)).secretKey;
  assert.throws(() => openJson(other, terms.hidden!.sealed, hiddenTestsContext(terms.nonce)));
  // nothing secret leaks into the public workspace
  assert.equal(Object.keys(terms.workspace).some((k) => k.includes('hidden')), false);
});

test('post -> a worker wins through the SDK -> funds land in its GuardWallet', async () => {
  const p = poster(DEV_KEYS.poster);
  const { terms, termsHash } = await p.buildTerms(draft());
  assert.equal(await p.checkTerms(terms), termsHash);
  let persisted: Hex | undefined;
  const r = await p.postTask(terms, { reward: 10_000_000n, durationSec: 86_400, token: d.usdc, onBeforeCreate: (_t, h) => { persisted = h; } });
  assert.equal(persisted, termsHash, 'terms are persisted before funds move');
  assert.equal(r.published, true);
  assert.equal(r.approveTx, undefined, 'devnet poster already approved');
  await d.indexer.sync();

  const wallet = await createAgentWallet(d.c, d.addrs.factory, {
    ownerKey: DEV_KEYS.agentOwner, agent: devAddr('agentKey'), validForSec: 7 * 86_400, guardian: devAddr('agentOwner'),
    escrow: d.addrs.escrow, token: d.usdc, perTx: 1_000_000n, daily: 5_000_000n,
  });
  const worker = new ProofyrClient({ apiUrl: d.apiUrl, rpcUrl: d.rpc, chainId: foundry.id, chain: foundry, sessionKey: DEV_KEYS.agentKey, wallet, stateDir, trustDevArbiter: true, fetchImpl: browserFetch });
  const sub = await worker.submitSolution(r.taskId, { v: 1, files: { 'src/add.js': Buffer.from('module.exports=(a,b)=>a+b;\n').toString('base64') } });
  assert.equal(sub.revealed, true);
  await d.engine.processQueue();
  const before = await balanceOf(wallet);
  const ev = await worker.sync();
  assert.ok(ev.some((e) => e.taskId === r.taskId && e.event === 'won'), JSON.stringify(ev));
  assert.equal((await balanceOf(wallet)) - before, 9_500_000n);
  worker.close();
});

test('refusals happen before any transaction', async () => {
  const fresh = generatePrivateKey();
  const addr = privateKeyToAccount(fresh).address;
  const p = poster(fresh);
  const { terms } = await p.buildTerms(draft());
  const nonceBefore = await d.c.pub.getTransactionCount({ address: addr });

  await assert.rejects(p.plan(terms, { reward: 1_000_000n, durationSec: 86_400, token: d.usdc }), /insufficient balance/);
  await assert.rejects(p.plan(terms, { reward: 60_000_000n, durationSec: 86_400, token: d.usdc }), /pilot cap/);
  await assert.rejects(poster(DEV_KEYS.poster).plan(terms, { reward: 1_000_000n, durationSec: 60, token: d.usdc }), /deadline must be/);
  await assert.rejects(p.postTask(terms, { reward: 1_000_000n, durationSec: 86_400, token: d.usdc }), PostRefusedError);
  assert.equal(await d.c.pub.getTransactionCount({ address: addr }), nonceBefore, 'no transaction sent');

  // the arbiter refuses terms whose hidden tests are sealed to another key
  const wrongKey = sealKeyPairFromSeed(randomBytes(32)).publicKey;
  const bad = { ...terms, hidden: { ...terms.hidden!, sealed: sealJson(wrongKey, { 'hidden.test.js': '' }, hiddenTestsContext(terms.nonce)) } };
  await assert.rejects(p.checkTerms(bad), /refuses/);
  // invalid drafts never reach the chain
  await assert.rejects(p.buildTerms(draft({ editable: [] })), /invalid task/);
  await assert.rejects(p.buildTerms(draft({ image: undefined })), /no sandbox image/);
});

test('an allowlist pinned in the attested compose is enforced', async () => {
  const p = poster(DEV_KEYS.poster);
  const ctx = await p.context();
  ctx.arbiter.settings = { allowedImages: [IMAGE], maxSandboxMemoryMb: 512, maxSandboxCpus: 1 };
  await assert.rejects(p.buildTerms(draft({ image: `python@sha256:${'1'.repeat(64)}` })), /does not run image/);
  await assert.rejects(p.buildTerms(draft({ test: { command: ['node', 'run-tests.js'], memoryMb: 4096 } })), /exceeds/);
  const { terms } = await p.buildTerms(draft({ image: undefined }));
  assert.equal(terms.image, IMAGE, 'defaults to the first allowed image');
});

test('approval is for the exact reward, and cancel returns the funds', async () => {
  const fresh = generatePrivateKey();
  const addr = privateKeyToAccount(fresh).address;
  await d.c.write(DEV_KEYS.owner, d.usdc, ERC20_ABI, 'mint', [addr, 5_000_000n]);
  await d.c.pub.request({ method: 'anvil_setBalance' as never, params: [addr, '0xDE0B6B3A7640000'] as never });
  const p = poster(fresh);
  const { terms } = await p.buildTerms(draft());
  const r = await p.postTask(terms, { reward: 3_000_000n, durationSec: 86_400, token: d.usdc });
  assert.ok(r.approveTx);
  assert.equal(await d.c.pub.readContract({ address: d.usdc, abi: ALLOWANCE_ABI, functionName: 'allowance', args: [addr, d.addrs.escrow] }), 0n, 'no leftover allowance');
  assert.equal(await balanceOf(addr), 2_000_000n);

  await assert.rejects(poster(DEV_KEYS.rival).cancel(r.taskId), /only the poster/);
  await p.cancel(r.taskId);
  assert.equal(await balanceOf(addr), 5_000_000n, 'reward back');
  await assert.rejects(p.cancel(r.taskId), /not open/);
});

test('refund only after the payout window, then funds return', async () => {
  const p = poster(DEV_KEYS.poster);
  const { terms } = await p.buildTerms(draft());
  const r = await p.postTask(terms, { reward: 1_000_000n, durationSec: 7_200, token: d.usdc });
  await assert.rejects(p.refund(r.taskId), /refund opens at/);
  const before = await balanceOf(devAddr('poster'));
  await d.warp(7_200 + 25 * 3600);
  await poster(DEV_KEYS.rival).refund(r.taskId); // anyone may trigger it
  assert.equal((await balanceOf(devAddr('poster'))) - before, 1_000_000n);
});
