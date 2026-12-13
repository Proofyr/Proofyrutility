// End-to-end: real contracts on a local anvil chain + the real arbiter over HTTP.
// Poster locks USDC with sealed hidden tests -> workers commit on-chain -> submit sealed
// solutions -> arbiter runs tests -> signs Award -> anyone settles -> winner is paid.
//
// Uses the dev process runner (no Docker on this machine). The Docker sandbox is exercised
// separately inside the Phala CVM.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import {
  createPublicClient, createWalletClient, http, parseAbi, type Address, type Hex, type Abi,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import {
  canonicalJson, termsHash, sealJson, sealKeyPairFromSeed, submissionContext, hiddenTestsContext, solutionHash, commitmentOf, hiddenDigest,
  type TaskTerms, type SolutionV1, type FileMap, type HiddenPayloadV2,
} from '@proofyr/core';
import { loadConfig } from '../src/config.ts';
import { loadKeys, type ArbiterKeys } from '../src/keys.ts';
import { ViemEscrowView } from '../src/chain.ts';
import { ProcessRunner } from '../src/runner.ts';
import { Store } from '../src/store.ts';
import { Engine, FEEDBACK_BUDGET } from '../src/engine.ts';
import { createArbiterServer } from '../src/server.ts';

const ROOT = resolve(import.meta.dirname, '../../..');
const CONTRACTS = join(ROOT, 'contracts');
const PK = {
  owner: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  poster: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  alice: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  bob: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  carol: '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
} as const;
const acct = Object.fromEntries(Object.entries(PK).map(([k, v]) => [k, privateKeyToAccount(v)])) as Record<keyof typeof PK, ReturnType<typeof privateKeyToAccount>>;
const b64 = (s: string) => Buffer.from(s).toString('base64');
const REWARD = 20_000_000n; // 20 USDC
const REVEAL_WINDOW = 3600;

let anvil: ChildProcess;
let rpc: string;
let pub: ReturnType<typeof createPublicClient>;
let usdc: Address, registry: Address, escrow: Address;
let engine: Engine;
let keys: ArbiterKeys;
let api: string;
let server: ReturnType<typeof createArbiterServer>;
let tmp: string;

function artifact(file: string, name: string): { abi: Abi; bytecode: Hex } {
  const j = JSON.parse(readFileSync(join(CONTRACTS, 'out', file, `${name}.json`), 'utf8'));
  return { abi: j.abi, bytecode: j.bytecode.object };
}
const wallet = (k: keyof typeof PK) => createWalletClient({ account: acct[k], chain: foundry, transport: http(rpc) });

async function deploy(k: keyof typeof PK, file: string, name: string, args: unknown[] = []): Promise<Address> {
  const { abi, bytecode } = artifact(file, name);
  const hash = await wallet(k).deployContract({ abi, bytecode, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  return r.contractAddress!;
}
async function write(k: keyof typeof PK, address: Address, abi: Abi, functionName: string, args: unknown[]) {
  const hash = await wallet(k).writeContract({ address, abi, functionName, args } as never);
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, 'success', `${functionName} reverted`);
  return r;
}
async function warp(seconds: number) {
  await pub.request({ method: 'evm_increaseTime' as never, params: [seconds] as never });
  await pub.request({ method: 'evm_mine' as never, params: [] as never });
}
async function call(path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const r = await fetch(`${api}${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
}

const ESCROW_ABI = () => artifact('TaskEscrow.sol', 'TaskEscrow').abi;
const ERC20 = parseAbi(['function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)', 'function mint(address,uint256)']);

before(async () => {
  if (!existsSync(join(CONTRACTS, 'out', 'TaskEscrow.sol', 'TaskEscrow.json'))) {
    const b = spawnSync('forge', ['build'], { cwd: CONTRACTS, stdio: 'inherit' });
    assert.equal(b.status, 0, 'forge build failed');
  }
  const port = 20000 + Math.floor(Math.random() * 20000);
  rpc = `http://127.0.0.1:${port}`;
  anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore' });
  pub = createPublicClient({ chain: foundry, transport: http(rpc) });
  for (let i = 0; ; i++) {
    try { await pub.getBlockNumber(); break; } catch { if (i > 100) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 100)); }
  }

  tmp = mkdtempSync(join(tmpdir(), 'proofyr-e2e-'));
  const env = {
    PROOFYR_MODE: 'dev', DEV_SEED: `0x${'ab'.repeat(32)}`, RUNNER: 'process-unsafe',
    CHAIN_ID: String(foundry.id), RPC_URL: rpc, ESCROW_ADDRESS: '0x0000000000000000000000000000000000000001',
    DATA_DIR: join(tmp, 'data'), WORK_ROOT: join(tmp, 'work'), REVEAL_WINDOW_SEC: String(REVEAL_WINDOW),
  };
  keys = await loadKeys(loadConfig(env));

  usdc = await deploy('owner', 'MockTokens.sol', 'MockUSDC');
  registry = await deploy('owner', 'ArbiterRegistry.sol', 'ArbiterRegistry', [acct.owner.address, acct.owner.address]);
  escrow = await deploy('owner', 'TaskEscrow.sol', 'TaskEscrow', [acct.owner.address, acct.owner.address, registry, acct.owner.address, 500]);
  await write('owner', escrow, ESCROW_ABI(), 'setTokenCap', [usdc, 50_000_000n]);
  await write('owner', registry, artifact('ArbiterRegistry.sol', 'ArbiterRegistry').abi, 'proposeArbiter', [keys.signer.address, `0x${'cc'.repeat(32)}`, 'dev']);
  await warp(48 * 3600);
  await write('owner', usdc, ERC20, 'mint', [acct.poster.address, 1_000_000_000n]);
  await write('poster', usdc, ERC20, 'approve', [escrow, 2n ** 255n]);

  const cfg = loadConfig({ ...env, ESCROW_ADDRESS: escrow });
  const store = new Store(cfg.dataDir);
  await store.init();
  engine = new Engine({ cfg, keys, chain: new ViemEscrowView(rpc, escrow, 0n), runner: new ProcessRunner(), store, composeHash: null });
  engine.decideCacheMs = 0; // these tests move chain time between calls
  server = createArbiterServer(engine, null);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server?.close();
  anvil?.kill();
  if (process.platform === 'win32' && anvil?.pid) spawnSync('taskkill', ['/pid', String(anvil.pid), '/T', '/F'], { stdio: 'ignore' });
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

// ------------------------------------------------------------------ fixtures

const PUBLIC_TEST = `const add=require('./src/add.js');const assert=require('assert');assert.strictEqual(add(2,3),5);`;
const HIDDEN_TEST = `const add=require('../src/add.js');const assert=require('assert');assert.strictEqual(add(-4,10),6);assert.strictEqual(add(1000,1),1001);`;
const RUNNER = `require('./test.js');const fs=require('fs');if(fs.existsSync('.proofyr-hidden/hidden.test.js'))require('./.proofyr-hidden/hidden.test.js');`;

function makeTerms(sealPk: Uint8Array, over: Partial<TaskTerms> = {}, boundTo?: Address): TaskTerms {
  const nonce = `0x${randomBytes(32).toString('hex')}` as Hex;
  const files: FileMap = { 'hidden.test.js': b64(HIDDEN_TEST) };
  // v2 hidden tests: salted and bound to the poster
  const hidden: FileMap | HiddenPayloadV2 = boundTo
    ? { v: 2, salt: `0x${randomBytes(32).toString('hex')}` as Hex, poster: boundTo, files }
    : files;
  return {
    v: 1, kind: 'tests-pass', title: 'Fix add()', description: 'add(a,b) must return a+b',
    chainId: foundry.id, escrow,
    image: `node@sha256:${'0'.repeat(64)}`,
    workspace: { 'src/add.js': b64('module.exports=(a,b)=>a-b;'), 'test.js': b64(PUBLIC_TEST), 'run-tests.js': b64(RUNNER) },
    editable: ['src/'],
    test: { command: ['node', 'run-tests.js'], timeoutSec: 30, memoryMb: 256, cpus: 1, runs: 2 },
    hidden: {
      sealed: sealJson(sealPk, hidden, hiddenTestsContext(nonce)),
      sha256: boundTo ? hiddenDigest(hidden) : `0x${createHash('sha256').update(canonicalJson(hidden)).digest('hex')}`,
    },
    nonce,
    ...over,
  };
}

async function createTask(terms: TaskTerms): Promise<bigint> {
  const deadline = (await pub.getBlock()).timestamp + 86_400n;
  const r = await write('poster', escrow, ESCROW_ABI(), 'createTask', [usdc, REWARD, deadline, termsHash(terms)]);
  const id = BigInt(r.logs.find((l) => l.address.toLowerCase() === escrow.toLowerCase())!.topics[1]!);
  const reg = await call(`/tasks/${id}/terms`, terms);
  assert.equal(reg.status, 200, JSON.stringify(reg.json));
  return id;
}

async function commitAndSubmit(who: 'alice' | 'bob' | 'carol', taskId: bigint, code: string, opts: { submit?: boolean; saltInside?: boolean; files?: FileMap } = {}) {
  const solution: SolutionV1 = { v: 1, files: opts.files ?? { 'src/add.js': b64(code) } };
  const salt = `0x${randomBytes(32).toString('hex')}` as Hex;
  const commitment = commitmentOf(taskId, acct[who].address, solutionHash(solution), salt);
  await write(who, escrow, ESCROW_ABI(), 'commit', [taskId, commitment]);
  const ctx = submissionContext(foundry.id, escrow, taskId, acct[who].address);
  // v2: the salt travels inside the sealed box and not next to it
  const sealed = opts.saltInside ? sealJson(keys.seal.publicKey, { v: 2, solution, salt }, ctx) : sealJson(keys.seal.publicKey, solution, ctx);
  const body = opts.saltInside ? { worker: acct[who].address, sealed } : { worker: acct[who].address, salt, sealed };
  const res = opts.submit === false ? null : await call(`/tasks/${taskId}/submissions`, body);
  return { commitment, body, res };
}

// --------------------------------------------------------------------- tests

test('full flow: earliest passing commit wins, overfit solution caught by hidden tests, award settles on-chain', async () => {
  const id = await createTask(makeTerms(keys.seal.publicKey));

  // alice commits first with a solution that passes the PUBLIC test only (overfit)
  const a = await commitAndSubmit('alice', id, 'module.exports=(a,b)=>(a===2&&b===3)?5:0;');
  assert.equal(a.res!.status, 202);
  // bob commits second with the correct solution
  const b = await commitAndSubmit('bob', id, 'module.exports=(a,b)=>a+b;');
  assert.equal(b.res!.status, 202);

  await engine.processQueue();
  const status = await call(`/tasks/${id}`);
  const byWorker = Object.fromEntries(status.json.submissions.map((s: any) => [s.worker, s]));
  assert.equal(byWorker[acct.alice.address].status, 'failed', 'hidden tests must catch the overfit solution');
  assert.equal(byWorker[acct.bob.address].status, 'passed');
  assert.equal(JSON.stringify(status.json).includes('outputTail'), false, 'test output must never be exposed');

  const award = await call(`/tasks/${id}/award`);
  assert.equal(award.status, 200, JSON.stringify(award.json));
  assert.equal(award.json.worker, acct.bob.address);

  // anyone (here alice!) can relay the signed award; only bob gets paid
  const before = await pub.readContract({ address: usdc, abi: ERC20, functionName: 'balanceOf', args: [acct.bob.address] });
  await write('alice', escrow, ESCROW_ABI(), 'settle', [id, award.json.worker, award.json.commitment, award.json.resultHash, award.json.signature]);
  const afterBal = await pub.readContract({ address: usdc, abi: ERC20, functionName: 'balanceOf', args: [acct.bob.address] });
  assert.equal(afterBal - before, REWARD - (REWARD * 500n) / 10_000n);

  // the award is signed once and stays the same
  assert.equal((await call(`/tasks/${id}/award`)).json.signature, award.json.signature);
});

test('a later passing solution waits for an earlier unrevealed commit, then wins after the reveal window', async () => {
  const id = await createTask(makeTerms(keys.seal.publicKey));
  await commitAndSubmit('alice', id, 'module.exports=(a,b)=>a+b;', { submit: false }); // commits, never reveals
  await commitAndSubmit('bob', id, 'module.exports=(a,b)=>b+a;');
  await engine.processQueue();

  const pending = await call(`/tasks/${id}/decide`, {});
  assert.equal(pending.json.state, 'pending');

  await warp(86_400 + REVEAL_WINDOW + 1); // past deadline + reveal window
  const decided = await call(`/tasks/${id}/decide`, {});
  assert.equal(decided.json.state, 'awarded');
  assert.equal(decided.json.award.worker, acct.bob.address);
  // still inside the 24h settle grace -> settles
  await write('bob', escrow, ESCROW_ABI(), 'settle', [id, decided.json.award.worker, decided.json.award.commitment, decided.json.award.resultHash, decided.json.award.signature]);
});

test('rejects: uncommitted solution, wrong worker context, writes outside editable, terms mismatch, foreign hidden tests', async () => {
  const terms = makeTerms(keys.seal.publicKey);
  const id = await createTask(terms);

  // solution never committed on-chain
  const sol: SolutionV1 = { v: 1, files: { 'src/add.js': b64('module.exports=(a,b)=>a+b;') } };
  const uncommitted = await call(`/tasks/${id}/submissions`, {
    worker: acct.alice.address, salt: `0x${'01'.repeat(32)}`,
    sealed: sealJson(keys.seal.publicKey, sol, submissionContext(foundry.id, escrow, id, acct.alice.address)),
  });
  assert.equal(uncommitted.status, 422);

  // bob replays alice's sealed box under his own address -> cannot be opened
  const a = await commitAndSubmit('alice', id, 'module.exports=(a,b)=>a+b;', { submit: false });
  const stolen = await call(`/tasks/${id}/submissions`, { ...a.body, worker: acct.bob.address });
  assert.equal(stolen.status, 422);

  // solution touching a non-editable file
  const evil: SolutionV1 = { v: 1, files: { 'test.js': b64('') } };
  const evilRes = await call(`/tasks/${id}/submissions`, {
    worker: acct.alice.address, salt: `0x${'02'.repeat(32)}`,
    sealed: sealJson(keys.seal.publicKey, evil, submissionContext(foundry.id, escrow, id, acct.alice.address)),
  });
  assert.equal(evilRes.status, 422);

  // terms whose hash is not the on-chain one
  const other = await call(`/tasks/${id}/terms`, { ...terms, title: 'changed after funding' });
  assert.equal(other.status, 422);
  const fresh = await createTaskRaw(terms);
  const mismatch = await call(`/tasks/${fresh}/terms`, { ...terms, title: 'changed after funding' });
  assert.equal(mismatch.status, 422);

  // hidden tests sealed to a different key are refused before any funds are at risk
  const foreign = makeTerms(sealKeyPairFromSeed(new Uint8Array(32).fill(5)).publicKey);
  const check = await call('/terms/check', foreign);
  assert.equal(check.status, 422);
});

async function createTaskRaw(terms: TaskTerms): Promise<bigint> {
  const deadline = (await pub.getBlock()).timestamp + 86_400n;
  const r = await write('poster', escrow, ESCROW_ABI(), 'createTask', [usdc, REWARD, deadline, termsHash(terms)]);
  return BigInt(r.logs.find((l) => l.address.toLowerCase() === escrow.toLowerCase())!.topics[1]!);
}

test('anti-probing: after the feedback budget, verdicts stay sealed and no award is signed before the deadline', async () => {
  assert.equal(FEEDBACK_BUDGET, 10, 'the test below spends exactly 10 failures across two wallets');
  const id = await createTask(makeTerms(keys.seal.publicKey));
  // two wallets probe with 5 failing variants each: every one of these verdicts is revealed
  for (const who of ['alice', 'bob'] as const) {
    for (let i = 0; i < 5; i++) await commitAndSubmit(who, id, `module.exports=(a,b)=>a+b+${i + 1};`);
  }
  await engine.processQueue();
  let view = await call(`/tasks/${id}`);
  assert.equal(view.json.submissions.filter((s: any) => s.status === 'failed').length, 10);
  assert.deepEqual(view.json.feedback, { budget: 10, used: 10, sealed: true });

  // a third wallet now learns nothing: not its queue progress, not its verdict, not a pass via an award
  const bad = await commitAndSubmit('carol', id, 'module.exports=(a,b)=>a*b;');
  assert.equal(bad.res!.json.status, 'sealed');
  const good = await commitAndSubmit('carol', id, 'module.exports=(a,b)=>a+b;');
  assert.equal(good.res!.json.status, 'sealed');
  await engine.processQueue();
  view = await call(`/tasks/${id}`);
  const carol = view.json.submissions.filter((s: any) => s.worker === acct.carol.address);
  assert.deepEqual(carol.map((s: any) => s.status), ['sealed', 'sealed']);
  assert.ok(carol.every((s: any) => s.report === null && s.resultHash === null));
  const early = await call(`/tasks/${id}/award`);
  assert.equal(early.status, 404);
  assert.equal(early.json.reason, 'verdicts are sealed until the deadline');

  // once commits are closed the sealed submissions are judged (not before: no timing to observe),
  // the earliest passing commit is awarded and verdicts open
  await warp(86_400 + 1);
  await engine.processQueue();
  const decided = await call(`/tasks/${id}/decide`, {});
  assert.equal(decided.json.state, 'awarded');
  assert.equal(decided.json.award.worker, acct.carol.address);
  view = await call(`/tasks/${id}`);
  const opened = view.json.submissions.filter((s: any) => s.worker === acct.carol.address).map((s: any) => s.status);
  assert.deepEqual(opened, ['failed', 'passed']);
  await write('carol', escrow, ESCROW_ABI(), 'settle', [id, decided.json.award.worker, decided.json.award.commitment, decided.json.award.resultHash, decided.json.award.signature]);
});

test('a copy of the terms on another task is refused, so the feedback budget cannot be multiplied', async () => {
  const terms = makeTerms(keys.seal.publicKey);
  await createTask(terms);
  const clone = await createTaskRaw(terms); // same termsHash: the escrow allows it
  const reg = await call(`/tasks/${clone}/terms`, terms);
  assert.equal(reg.status, 409, JSON.stringify(reg.json));
  assert.match(reg.json.error, /already registered/);
});

test('v2 hidden tests open only for the poster they are bound to; a v2 submission carries its salt sealed', async () => {
  const foreign = makeTerms(keys.seal.publicKey, {}, acct.alice.address);
  const fid = await createTaskRaw(foreign);
  const refused = await call(`/tasks/${fid}/terms`, foreign);
  assert.equal(refused.status, 422);
  assert.match(refused.json.error, /different poster/);

  const id = await createTask(makeTerms(keys.seal.publicKey, {}, acct.poster.address));
  const s = await commitAndSubmit('bob', id, 'module.exports=(a,b)=>a+b;', { saltInside: true });
  assert.equal(s.res!.status, 202, JSON.stringify(s.res!.json));
  await engine.processQueue();
  const award = await call(`/tasks/${id}/award`);
  assert.equal(award.status, 200, JSON.stringify(award.json));
  assert.equal(award.json.worker, acct.bob.address);
});

test('a solution whose paths clash with the workspace is refused up front and cannot block the task', async () => {
  const id = await createTask(makeTerms(keys.seal.publicKey));
  const clash = await commitAndSubmit('alice', id, '', { files: { 'src/add.js/x': b64('boom') } });
  assert.equal(clash.res!.status, 422);
  assert.match(clash.res!.json.error, /both a file and a directory/);
  // the clashing commit never revealed; the honest one after it wins once the reveal window ends
  await commitAndSubmit('bob', id, 'module.exports=(a,b)=>a+b;');
  await engine.processQueue();
  assert.equal((await call(`/tasks/${id}/decide`, {})).json.state, 'pending');
  await warp(86_400 + REVEAL_WINDOW + 1);
  const decided = await call(`/tasks/${id}/decide`, {});
  assert.equal(decided.json.state, 'awarded');
  assert.equal(decided.json.award.worker, acct.bob.address);
});

test('after the deadline every submission is screened first: slow junk committed early cannot hide a later pass', async () => {
  engine.screenTimeoutSec = 1;
  try {
    const terms = makeTerms(keys.seal.publicKey);
    const id = await createTask({ ...terms, test: { ...terms.test, timeoutSec: 4, runs: 1 } });
    // alice commits first with code that never finishes; bob commits the honest fix after her
    await commitAndSubmit('alice', id, 'module.exports=()=>{for(;;){}};', { submit: true });
    await commitAndSubmit('bob', id, 'module.exports=(a,b)=>a+b;');
    await warp(86_400 + 1); // past the deadline: screening starts
    await engine.processQueue();
    const status = await call(`/tasks/${id}`);
    const byWorker = Object.fromEntries(status.json.submissions.map((s: any) => [s.worker, s]));
    assert.equal(byWorker[acct.bob.address].status, 'passed');
    assert.equal(byWorker[acct.alice.address].status, 'failed', 'the slow one gets its full run after the screen');
    const decided = await call(`/tasks/${id}/decide`, {});
    assert.equal(decided.json.state, 'awarded');
    assert.equal(decided.json.award.worker, acct.bob.address);
    // every judged sealed box is gone
    const dir = join((engine.store as unknown as { root: string }).root, 'subs', id.toString());
    const left = existsSync(dir) ? readdirSync(dir) : [];
    assert.deepEqual(left, []);
  } finally {
    engine.screenTimeoutSec = 60;
  }
});

test('garbage sent in a worker\'s name never spends that worker\'s submission budget', async () => {
  const id = await createTask(makeTerms(keys.seal.publicKey));
  const real = await commitAndSubmit('bob', id, 'module.exports=(a,b)=>a+b;', { submit: false });
  // sealed for another worker: opens for nobody but alice, so every one of these is refused
  const forged = sealJson(keys.seal.publicKey, { v: 1, files: { 'src/add.js': b64('x') } }, submissionContext(foundry.id, escrow, id, acct.alice.address));
  for (let i = 0; i < 25; i++) {
    const r = await call(`/tasks/${id}/submissions`, { worker: acct.bob.address, salt: real.body.salt, sealed: forged });
    assert.equal(r.status, 422, JSON.stringify(r.json));
  }
  const ok = await call(`/tasks/${id}/submissions`, real.body);
  assert.equal(ok.status, 202, JSON.stringify(ok.json));
});
