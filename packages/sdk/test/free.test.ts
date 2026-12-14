// Free bounties against a full local stack: FreeTaskPool + escrow on anvil, the real API and the
// arbiter in dev mode. Holder and curator use only the SDK, as the site and CLI do.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createWalletClient, hashTypedData, http, parseAbi, type Hex } from 'viem';
import { foundry } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import {
  curatorKeyClaim, freeBountyTypedData, freeRequestMessage, hiddenTestsDigest, jsonDigest, openJson, reviewContext, sealJson, sealKeyPairFromSeed, toBase64, utf8,
} from '@proofyr/core';
import { startDevnet, DEV_KEYS, devAddr, ERC20_ABI, type Devnet } from '@proofyr/devnet';
import { CuratorClient, FreeBountyClient, PostRefusedError, type TaskDraft } from '../src/index.ts';
import { browserFetch } from './browser-fetch.ts';

const IMAGE = `node@sha256:${'0'.repeat(64)}`;
const LOCK = 50_000n * 10n ** 18n;
const POOL_READ = parseAbi(['function approvalDigest(address,uint256,uint64,bytes32,uint64) view returns (bytes32)', 'function postedBy(uint256) view returns (address)']);
const ESCROW_READ = parseAbi(['function getTask(uint256) view returns ((address poster, uint64 deadline, uint16 feeBps, uint8 status, address token, uint32 commitCount, uint256 reward, bytes32 termsHash, address winner))']);

let d: Devnet;

const wallet = (key: Hex) => createWalletClient({ account: privateKeyToAccount(key), chain: foundry, transport: http(d.rpc) });
const opts = (key: Hex) => ({ apiUrl: d.apiUrl, chainId: foundry.id, walletClient: wallet(key), publicClient: d.c.pub as never, trustDevArbiter: true, fetchImpl: browserFetch });
const holder = () => new FreeBountyClient(opts(DEV_KEYS.poster));
const curator = () => new CuratorClient(opts(DEV_KEYS.curator));

function draft(n: number, hidden = `require('assert').strictEqual(require('../src/add.js')(-4,10),6); // ${n}`): TaskDraft {
  return {
    title: `Fix add() #${n}`,
    description: 'add(a, b) must return a + b.',
    image: IMAGE,
    workspace: {
      'src/add.js': 'module.exports=(a,b)=>a-b;\n',
      'test.js': "require('assert').strictEqual(require('./src/add.js')(2,3),5);",
      'run-tests.js': "require('./test.js');require('./.proofyr-hidden/hidden.test.js');",
    },
    hiddenTests: { 'hidden.test.js': hidden },
    editable: ['src/'],
    test: { command: ['node', 'run-tests.js'], timeoutSec: 30, memoryMb: 256, runs: 1 },
  };
}

async function api(path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const r = await fetch(`${d.apiUrl}${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
}

const refused = (re: RegExp) => (e: unknown) => e instanceof PostRefusedError && re.test(e.message);

before(async () => {
  d = await startDevnet({ freePool: true });
});

after(() => d?.stop());

test('the API names the pool, and the SDK checks it pays into the escrow', async () => {
  assert.equal((await api('/config')).json.freeTaskPool, d.free!.pool);
  assert.equal(await holder().pool(), d.free!.pool);
  assert.equal(await holder().curator(), devAddr('curator'));
});

test('the review key: only the curator can unlock and publish it; holders refuse an unsigned one', async () => {
  await assert.rejects(holder().reviewKey(), refused(/review key is not available/));
  // another wallet cannot act as curator, through the SDK or straight at the API
  await assert.rejects(new CuratorClient(opts(DEV_KEYS.rival)).unlock(), refused(/not the curator/));
  const fake = sealKeyPairFromSeed(new Uint8Array(32).fill(7));
  const fakeB64 = toBase64(fake.publicKey);
  const sig = await wallet(DEV_KEYS.rival).signMessage({ message: curatorKeyClaim(foundry.id, d.free!.pool, fakeB64) });
  assert.equal((await api('/free/curator-key', { publicKey: fakeB64, signature: sig })).status, 403);

  const c = curator();
  assert.equal(await c.keyPublished(), false);
  await c.publishKey();
  assert.equal(await c.keyPublished(), true);
  // the same wallet derives the same key in a new session
  assert.equal(await curator().keyPublished(), true);
  const k = await holder().reviewKey();
  assert.equal(k.curator, devAddr('curator'));
});

let first: Hex;

test('a holder must lock $PROOF before asking; then the request reaches the curator sealed', async () => {
  const h = holder();
  await assert.rejects(h.requestChecks({ reward: 5_000_000n, durationSec: 3 * 86_400 }), refused(/lock at least/));
  const prepared = await h.prepare(draft(1));
  // straight at the API, without a lock: refused on-chain grounds
  await assert.rejects(h.requestReview(prepared, { reward: 5_000_000n, durationSec: 3 * 86_400 }), refused(/lock at least/));

  const steps: string[] = [];
  const r = await h.lock(LOCK, (s) => steps.push(s));
  assert.ok(r.approveTx, 'approves exactly the amount first');
  assert.deepEqual(steps, ['approve', 'lock']);
  const s = await h.status();
  assert.equal(s.you.locked, LOCK);
  assert.ok(s.you.eligibleAt > s.now, 'the lock period runs');

  await assert.rejects(h.requestChecks({ reward: 10_000_001n, durationSec: 3 * 86_400 }), refused(/pays between/));
  await assert.rejects(h.requestChecks({ reward: 5_000_000n, durationSec: 3600 }), refused(/between 1 and 14 days/));

  const { id } = await h.requestReview(prepared, { reward: 5_000_000n, durationSec: 3 * 86_400 });
  first = id;
  assert.equal(id, prepared.termsHash.toLowerCase());
  // sending it again is harmless
  assert.deepEqual(await h.requestReview(prepared, { reward: 5_000_000n, durationSec: 3 * 86_400 }), { id });
  const mine = await h.requests();
  assert.equal(mine.length, 1);
  assert.equal(mine[0]!.status, 'pending');

  // the API holds the curator's copy sealed: the arbiter's key cannot open it, the curator's can
  const full = await h.request(id);
  assert.throws(() => openJson(d.keys.seal.secretKey, full.review, reviewContext(foundry.id, d.free!.pool, id)));
  const rv = await curator().open(id);
  assert.deepEqual(rv.checks, { termsMatch: true, holderSigned: true, opened: true, sameAsArbiter: true, arbiterRefuses: null });
  assert.equal(Buffer.from(rv.hiddenFiles!['hidden.test.js']!, 'base64').toString(), draft(1).hiddenTests!['hidden.test.js']);
});

test('the API refuses forged requests and decisions', async () => {
  const h = holder();
  const prepared = await h.prepare(draft(2));
  const key = await h.reviewKey();
  const id = prepared.termsHash.toLowerCase() as Hex;
  const review = sealJson(key.publicKey, prepared.hiddenFiles, reviewContext(foundry.id, d.free!.pool, id));
  const body = { holder: devAddr('poster'), reward: '5000000', durationSec: 86_400, terms: prepared.terms, review };
  // signed by someone else
  const msg = freeRequestMessage({ chainId: foundry.id, pool: d.free!.pool, holder: devAddr('poster'), termsHash: id, reward: 5_000_000n, durationSec: 86_400, reviewDigest: jsonDigest(review) });
  assert.equal((await api('/free/requests', { ...body, signature: await wallet(DEV_KEYS.rival).signMessage({ message: msg }) })).status, 401);
  // signed for another reward
  assert.equal((await api('/free/requests', { ...body, reward: '6000000', signature: await wallet(DEV_KEYS.poster).signMessage({ message: msg }) })).status, 401);
  // a non-curator approval of the first request
  const t = Number((await d.c.pub.getBlock()).timestamp);
  const forged = await wallet(DEV_KEYS.rival).signTypedData(
    freeBountyTypedData(foundry.id, d.free!.pool, { holder: devAddr('poster'), reward: 5_000_000n, deadline: t + 3 * 86_400, termsHash: first, expiry: t + 3600 }),
  );
  assert.equal((await api(`/free/requests/${first}/decision`, { approve: { deadline: t + 3 * 86_400, expiry: t + 3600, signature: forged } })).status, 403);
});

test('hidden tests shown to the curator must be the ones sealed to the arbiter', async () => {
  const h = holder();
  const prepared = await h.prepare(draft(3));
  const key = await h.reviewKey();
  const id = prepared.termsHash.toLowerCase() as Hex;
  // a holder showing the curator gentler tests than the ones the arbiter will run
  const decoy = { 'hidden.test.js': toBase64(utf8('// nothing to see')) };
  assert.notEqual(hiddenTestsDigest(decoy), prepared.terms.hidden!.sha256);
  const review = sealJson(key.publicKey, decoy, reviewContext(foundry.id, d.free!.pool, id));
  const message = freeRequestMessage({ chainId: foundry.id, pool: d.free!.pool, holder: devAddr('poster'), termsHash: id, reward: 5_000_000n, durationSec: 86_400, reviewDigest: jsonDigest(review) });
  const signature = await wallet(DEV_KEYS.poster).signMessage({ message });
  assert.equal((await api('/free/requests', { holder: devAddr('poster'), reward: '5000000', durationSec: 86_400, terms: prepared.terms, review, signature })).status, 200);
  // the SDK itself refuses to send such a request
  await assert.rejects(h.requestReview({ terms: prepared.terms, hiddenFiles: decoy }, { reward: 5_000_000n, durationSec: 86_400 }), refused(/do not match/));

  const c = curator();
  const rv = await c.open(id);
  assert.equal(rv.checks.opened, true);
  assert.equal(rv.checks.sameAsArbiter, false);
  await assert.rejects(c.approve(id), refused(/differ from the ones sealed to the arbiter/));
  const rejected = await c.reject(id, 'The hidden tests you sent for review are not the ones in the terms.');
  assert.equal(rejected.status, 'rejected');
  const mine = (await h.requests()).find((r) => r.id === id)!;
  assert.equal(mine.reason, 'The hidden tests you sent for review are not the ones in the terms.');
  // a rejection is final
  await assert.rejects(c.reject(id, 'again'), refused(/already rejected/));
  await assert.rejects(c.approve(id), refused(/cannot approve/));
});

test('approve -> post from the pool after the lock period -> cancel returns the reward to the pool', async () => {
  const h = holder();
  const c = curator();
  const approved = await c.approve(first);
  assert.equal(approved.status, 'approved');
  assert.ok(approved.approval!.expiry <= approved.approval!.deadline - 3 * 3600);
  // the contract computes the same digest the curator signed
  const a = approved.approval!;
  const onchain = await d.c.pub.readContract({ address: d.free!.pool, abi: POOL_READ, functionName: 'approvalDigest', args: [devAddr('poster'), 5_000_000n, BigInt(a.deadline), first, BigInt(a.expiry)] });
  assert.equal(onchain, hashTypedData(freeBountyTypedData(foundry.id, d.free!.pool, { holder: devAddr('poster'), reward: 5_000_000n, deadline: a.deadline, termsHash: first, expiry: a.expiry })));

  // still inside the 7-day lock period
  await assert.rejects(h.post(first), refused(/you can post from/));
  await d.warp(7 * 86_400 + 60);
  // the approval (48 hours at most) ran out meanwhile; the curator can give it again
  await assert.rejects(h.post(first), refused(/approval expired/));
  const again = await c.approve(first);
  assert.equal(again.approvalExpired, false);

  const poolBefore = await d.c.pub.readContract({ address: d.usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [d.free!.pool] });
  let sent: Hex | undefined;
  const r = await h.post(first, { onSent: (tx) => { sent = tx; } });
  assert.equal(sent, r.postTx);
  assert.equal(r.published, true);
  const task = await d.c.pub.readContract({ address: d.addrs.escrow, abi: ESCROW_READ, functionName: 'getTask', args: [BigInt(r.taskId)] });
  assert.equal(task.poster, d.free!.pool, 'the pool is the poster');
  assert.equal(task.termsHash, first);
  assert.equal(await d.c.pub.readContract({ address: d.free!.pool, abi: POOL_READ, functionName: 'postedBy', args: [BigInt(r.taskId)] }), devAddr('poster'));
  await d.indexer.sync();
  assert.equal((await api(`/tasks/${r.taskId}`)).json.title, 'Fix add() #1');
  assert.equal((await h.requests()).find((x) => x.id === first)!.taskId, r.taskId);
  // posted once: neither the holder nor the curator can reuse it
  await assert.rejects(h.post(first), refused(/already posted/));
  await assert.rejects(c.approve(first), refused(/already approved/));

  // one open free bounty per holder, and the lock stays while it can be won
  await assert.rejects(h.unlock(1n), refused(/can still be won/));
  await assert.rejects(new FreeBountyClient(opts(DEV_KEYS.rival)).cancel(r.taskId), refused(/only the holder/));
  await h.cancel(r.taskId);
  const poolAfter = await d.c.pub.readContract({ address: d.usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [d.free!.pool] });
  assert.equal(poolAfter, poolBefore, 'the reward went back to the pool, not to the holder');
  await h.unlock(LOCK);
  assert.equal((await h.status()).you.locked, 0n);
});

test('a holder can have at most three requests waiting', async () => {
  const h = holder();
  await h.lock(LOCK);
  const pending = (await h.requests()).filter((r) => r.status === 'pending').length;
  for (let n = 10; n < 10 + 3 - pending; n++) await h.requestReview(await h.prepare(draft(n)), { reward: 1_000_000n, durationSec: 86_400 });
  await assert.rejects(h.requestReview(await h.prepare(draft(20)), { reward: 1_000_000n, durationSec: 86_400 }), refused(/requests waiting/));
});

test('free routes answer 404 when the deployment has no pool', async () => {
  const plain = await startDevnet();
  try {
    const r = await fetch(`${plain.apiUrl}/free/requests`);
    assert.equal(r.status, 404);
    const k = await fetch(`${plain.apiUrl}/free/curator-key`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(k.status, 404);
  } finally {
    plain.stop();
  }
});

