// End-to-end: local anvil chain + real contracts + the real arbiter (dev mode) + this API.
// Covers SIWE login, terms upload, an agent earning through its GuardWallet via the sealed relay,
// on-chain settlement, the indexer, the trust panel, the change feed and wallet views.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createPublicClient, createWalletClient, http, parseAbi, encodeFunctionData, toFunctionSelector, type Address, type Hex, type Abi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { createSiweMessage } from 'viem/siwe';
import {
  canonicalJson, termsHash, sealJson, submissionContext, hiddenTestsContext, solutionHash, commitmentOf,
  type TaskTerms, type SolutionV1, type FileMap,
} from '@proofyr/core';
// the real arbiter, in dev mode
import { loadConfig as loadArbiterConfig } from '../../arbiter/src/config.ts';
import { loadKeys, type ArbiterKeys } from '../../arbiter/src/keys.ts';
import { ViemEscrowView } from '../../arbiter/src/chain.ts';
import { ProcessRunner } from '../../arbiter/src/runner.ts';
import { Store } from '../../arbiter/src/store.ts';
import { Engine } from '../../arbiter/src/engine.ts';
import { createArbiterServer } from '../../arbiter/src/server.ts';
// this API
import { loadConfig } from '../src/config.ts';
import { openDb, type Db } from '../src/db.ts';
import { Indexer } from '../src/indexer.ts';
import { Auth } from '../src/auth.ts';
import { ArbiterMonitor } from '../src/arbiter-monitor.ts';
import { createApiServer } from '../src/server.ts';

const ROOT = resolve(import.meta.dirname, '../../..');
const CONTRACTS = join(ROOT, 'contracts');
const ORIGIN = 'http://localhost:5173';
const PK = {
  owner: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  poster: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  agentOwner: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  agentKey: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
} as const;
type Who = keyof typeof PK;
const acct = Object.fromEntries(Object.entries(PK).map(([k, v]) => [k, privateKeyToAccount(v)])) as Record<Who, ReturnType<typeof privateKeyToAccount>>;
const ATTACKER = '0x000000000000000000000000000000000000dEaD' as Address;
const b64 = (s: string) => Buffer.from(s).toString('base64');
const REWARD = 20_000_000n;

let anvil: ChildProcess;
let rpc: string;
let pub: ReturnType<typeof createPublicClient>;
let usdc: Address, registry: Address, escrow: Address, factory: Address, gw: Address;
let keys: ArbiterKeys;
let engine: Engine;
let arbiterServer: Server, apiServer: Server;
let api: string;
let db: Db;
let indexer: Indexer;
let monitor: ArbiterMonitor;
let tmp: string;

function artifact(file: string, name: string): { abi: Abi; bytecode: Hex } {
  const j = JSON.parse(readFileSync(join(CONTRACTS, 'out', file, `${name}.json`), 'utf8'));
  return { abi: j.abi, bytecode: j.bytecode.object };
}
const ESCROW_ABI = () => artifact('TaskEscrow.sol', 'TaskEscrow').abi;
const WALLET_ABI = () => artifact('GuardWallet.sol', 'GuardWallet').abi;
const ERC20 = parseAbi(['function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)', 'function mint(address,uint256)']);
const walletClient = (k: Who) => createWalletClient({ account: acct[k], chain: foundry, transport: http(rpc) });

async function deploy(file: string, name: string, args: unknown[] = []): Promise<Address> {
  const { abi, bytecode } = artifact(file, name);
  const hash = await walletClient('owner').deployContract({ abi, bytecode, args });
  return (await pub.waitForTransactionReceipt({ hash })).contractAddress!;
}
async function write(k: Who, address: Address, abi: Abi, functionName: string, args: unknown[]) {
  const hash = await walletClient(k).writeContract({ address, abi, functionName, args } as never);
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, 'success', `${functionName} reverted`);
  return r;
}
async function warp(seconds: number) {
  await pub.request({ method: 'evm_increaseTime' as never, params: [seconds] as never });
  await pub.request({ method: 'evm_mine' as never, params: [] as never });
}
async function call(path: string, init: { body?: unknown; token?: string; origin?: string } = {}): Promise<{ status: number; json: any; headers: Headers }> {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.origin) headers.origin = init.origin;
  const r = await fetch(`${api}${path}`, init.body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(init.body) });
  return { status: r.status, json: await r.json(), headers: r.headers };
}
async function signIn(k: Who, over: { domain?: string } = {}): Promise<{ status: number; json: any; headers: Headers; message: string; signature: Hex }> {
  const n = (await call('/auth/nonce')).json;
  const message = createSiweMessage({
    domain: over.domain ?? n.domain, uri: n.uri, chainId: n.chainId, address: acct[k].address, nonce: n.nonce, version: '1',
    issuedAt: new Date(), statement: 'Sign in to Proofyr',
  });
  const signature = await acct[k].signMessage({ message });
  const r = await call('/auth/verify', { body: { message, signature } });
  return { ...r, message, signature };
}

before(async () => {
  if (!existsSync(join(CONTRACTS, 'out', 'GuardWallet.sol', 'GuardWallet.json'))) {
    assert.equal(spawnSync('forge', ['build'], { cwd: CONTRACTS, stdio: 'inherit' }).status, 0, 'forge build failed');
  }
  const port = 20000 + Math.floor(Math.random() * 20000);
  rpc = `http://127.0.0.1:${port}`;
  anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore' });
  pub = createPublicClient({ chain: foundry, transport: http(rpc) });
  for (let i = 0; ; i++) {
    try { await pub.getBlockNumber(); break; } catch { if (i > 100) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 100)); }
  }
  tmp = mkdtempSync(join(tmpdir(), 'proofyr-api-'));

  // arbiter keys first: the registry needs its signer
  const arbEnv = {
    PROOFYR_MODE: 'dev', DEV_SEED: `0x${'cd'.repeat(32)}`, RUNNER: 'process-unsafe', CHAIN_ID: String(foundry.id), RPC_URL: rpc,
    ESCROW_ADDRESS: '0x0000000000000000000000000000000000000001', DATA_DIR: join(tmp, 'arb'), WORK_ROOT: join(tmp, 'work'), REVEAL_WINDOW_SEC: '3600',
  };
  keys = await loadKeys(loadArbiterConfig(arbEnv));

  usdc = await deploy('MockTokens.sol', 'MockUSDC');
  registry = await deploy('ArbiterRegistry.sol', 'ArbiterRegistry', [acct.owner.address, acct.owner.address]);
  escrow = await deploy('TaskEscrow.sol', 'TaskEscrow', [acct.owner.address, acct.owner.address, registry, acct.owner.address, 500]);
  factory = await deploy('GuardWallet.sol', 'GuardWalletFactory');
  await write('owner', escrow, ESCROW_ABI(), 'setTokenCap', [usdc, 50_000_000n]);
  await write('owner', registry, artifact('ArbiterRegistry.sol', 'ArbiterRegistry').abi, 'proposeArbiter', [keys.signer.address, `0x${'cc'.repeat(32)}`, 'dev']);
  await warp(48 * 3600);
  await write('owner', usdc, ERC20, 'mint', [acct.poster.address, 1_000_000_000n]);
  await write('poster', usdc, ERC20, 'approve', [escrow, 2n ** 255n]);

  const acfg = loadArbiterConfig({ ...arbEnv, ESCROW_ADDRESS: escrow });
  const store = new Store(acfg.dataDir);
  await store.init();
  engine = new Engine({ cfg: acfg, keys, chain: new ViemEscrowView(rpc, escrow, 0n), runner: new ProcessRunner(), store, composeHash: null });
  arbiterServer = createArbiterServer(engine, null);
  await new Promise<void>((r) => arbiterServer.listen(0, '127.0.0.1', r));

  const cfg = loadConfig({
    PUBLIC_ORIGIN: ORIGIN, INSECURE_COOKIES: '1', CHAIN_ID: String(foundry.id), RPC_URL: rpc,
    ESCROW_ADDRESS: escrow, REGISTRY_ADDRESS: registry, FACTORY_ADDRESS: factory, DEPLOY_BLOCK: '0', CONFIRMATIONS: '0',
    ARBITER_URL: `http://127.0.0.1:${(arbiterServer.address() as AddressInfo).port}`, DB_PATH: join(tmp, 'api', 'proofyr.db'),
  });
  db = openDb(cfg.dbPath);
  const client = createPublicClient({ chain: foundry, transport: http(rpc) });
  indexer = new Indexer(db, cfg, client as never);
  monitor = new ArbiterMonitor(client as never, cfg.arbiterUrl, registry);
  apiServer = createApiServer({ cfg, db, client: client as never, auth: new Auth(db, client as never, cfg), monitor, indexer });
  await new Promise<void>((r) => apiServer.listen(0, '127.0.0.1', r));
  api = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;
});

after(() => {
  apiServer?.close();
  arbiterServer?.close();
  db?.close();
  anvil?.kill();
  if (process.platform === 'win32' && anvil?.pid) spawnSync('taskkill', ['/pid', String(anvil.pid), '/T', '/F'], { stdio: 'ignore' });
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

// ------------------------------------------------------------------ fixtures

const PUBLIC_TEST = `const add=require('./src/add.js');const assert=require('assert');assert.strictEqual(add(2,3),5);`;
const HIDDEN_TEST = `const add=require('../src/add.js');const assert=require('assert');assert.strictEqual(add(-4,10),6);`;
const RUNNER = `require('./test.js');const fs=require('fs');if(fs.existsSync('.proofyr-hidden/hidden.test.js'))require('./.proofyr-hidden/hidden.test.js');`;

function makeTerms(): TaskTerms {
  const nonce = `0x${randomBytes(32).toString('hex')}` as Hex;
  const hidden: FileMap = { 'hidden.test.js': b64(HIDDEN_TEST) };
  return {
    v: 1, kind: 'tests-pass', title: 'Fix add()', description: 'add(a,b) must return a+b', chainId: foundry.id, escrow,
    image: `node@sha256:${'0'.repeat(64)}`,
    workspace: { 'src/add.js': b64('module.exports=(a,b)=>a-b;'), 'test.js': b64(PUBLIC_TEST), 'run-tests.js': b64(RUNNER) },
    editable: ['src/'],
    test: { command: ['node', 'run-tests.js'], timeoutSec: 30, memoryMb: 256, cpus: 1, runs: 1 },
    hidden: { sealed: sealJson(keys.seal.publicKey, hidden, hiddenTestsContext(nonce)), sha256: `0x${createHash('sha256').update(canonicalJson(hidden)).digest('hex')}` },
    nonce,
  };
}

async function createTask(terms: TaskTerms): Promise<bigint> {
  const deadline = (await pub.getBlock()).timestamp + 86_400n;
  const r = await write('poster', escrow, ESCROW_ABI(), 'createTask', [usdc, REWARD, deadline, termsHash(terms)]);
  return BigInt(r.logs.find((l) => l.address.toLowerCase() === escrow.toLowerCase())!.topics[1]!);
}

// --------------------------------------------------------------------- tests

test('SIWE: sign in, session works, nonce is single-use, wrong domain and cross-origin are refused', async () => {
  const s = await signIn('poster');
  assert.equal(s.status, 200, JSON.stringify(s.json));
  assert.match(s.headers.get('set-cookie') ?? '', /proofyr_session=.+HttpOnly; SameSite=Lax/);
  const me = await call('/me', { token: s.json.token });
  assert.equal(me.json.address, acct.poster.address);

  const replay = await call('/auth/verify', { body: { message: s.message, signature: s.signature } });
  assert.equal(replay.status, 401, 'nonce must be single-use');

  assert.equal((await signIn('poster', { domain: 'evil.example' })).status, 401);
  assert.equal((await call('/me')).status, 401);
  assert.equal((await call('/me', { token: 'forged' })).status, 401);

  const csrf = await call('/auth/logout', { body: {}, origin: 'https://evil.example' });
  assert.equal(csrf.status, 403);

  await call('/auth/logout', { body: {}, token: s.json.token, origin: ORIGIN });
  assert.equal((await call('/me', { token: s.json.token })).status, 401, 'logout kills the session');
});

test('agent earns through its GuardWallet: terms -> commit via wallet -> sealed relay -> award -> settle -> indexed', async () => {
  // agent owner creates a GuardWallet whose session key is `agentKey`; it may only commit to the escrow
  const validUntil = (await pub.getBlock()).timestamp + 7n * 86_400n;
  const policy = {
    tokens: [usdc], caps: [{ perTx: 1_000_000n, daily: 5_000_000n }], recipients: [] as Address[],
    calls: [{ target: escrow, selector: toFunctionSelector('commit(uint256,bytes32)') }],
  };
  const fr = await write('agentOwner', factory, artifact('GuardWallet.sol', 'GuardWalletFactory').abi, 'create', [acct.agentKey.address, validUntil, acct.agentOwner.address, policy, `0x${'00'.repeat(32)}`]);
  gw = `0x${fr.logs.at(-1)!.topics[1]!.slice(26)}` as Address;

  const terms = makeTerms();
  const id = await createTask(terms);

  // terms validation through the API
  const bad = await call(`/tasks/${id}/terms`, { body: { ...terms, title: 'changed after funding' } });
  assert.equal(bad.status, 422);
  const reg = await call(`/tasks/${id}/terms`, { body: terms });
  assert.equal(reg.status, 200, JSON.stringify(reg.json));

  // the agent commits through the wallet, so the wallet is the worker
  const solution: SolutionV1 = { v: 1, files: { 'src/add.js': b64('module.exports=(a,b)=>a+b;') } };
  const salt = `0x${randomBytes(32).toString('hex')}` as Hex;
  const commitment = commitmentOf(id, gw, solutionHash(solution), salt);
  const data = encodeFunctionData({ abi: ESCROW_ABI(), functionName: 'commit', args: [id, commitment] });
  await write('agentKey', gw, WALLET_ABI(), 'execute', [escrow, 0n, data]);

  // sealed to the arbiter's TEE key; the API only relays bytes it cannot read
  const sealed = sealJson(keys.seal.publicKey, solution, submissionContext(foundry.id, escrow, id, gw));
  const sub = await call(`/tasks/${id}/submissions`, { body: { worker: gw, salt, sealed } });
  assert.equal(sub.status, 202, JSON.stringify(sub.json));

  await indexer.sync();
  const trust = await call(`/tasks/${id}/trust`);
  assert.equal(trust.status, 200, JSON.stringify(trust.json));
  assert.equal(trust.json.funds.locked, true);
  assert.equal(trust.json.terms.check, 'match');
  assert.equal(trust.json.refund.pausable, false);
  assert.equal(trust.json.refund.availableAt, trust.json.refund.deadline + 24 * 3600 + 1, 'the first second the escrow accepts refund()');
  assert.equal(trust.json.protocol.audited, false, 'pilot is honestly labelled as unaudited');
  await monitor.refresh();
  assert.equal((await call(`/tasks/${id}/trust`)).json.arbiter.verified, false, 'a dev-mode arbiter is never shown as verified');

  await engine.processQueue();
  const award = await call(`/tasks/${id}/award`);
  assert.equal(award.status, 200, JSON.stringify(award.json));
  assert.equal(award.json.worker.toLowerCase(), gw.toLowerCase());
  await write('poster', escrow, ESCROW_ABI(), 'settle', [id, award.json.worker, award.json.commitment, award.json.resultHash, award.json.signature]);

  // the reward lands in the wallet, not on the agent key
  const bal = await pub.readContract({ address: usdc, abi: ERC20, functionName: 'balanceOf', args: [gw] });
  assert.equal(bal, REWARD - (REWARD * 500n) / 10_000n);
  assert.equal(await pub.readContract({ address: usdc, abi: ERC20, functionName: 'balanceOf', args: [acct.agentKey.address] }), 0n);

  await indexer.sync();
  const t = await call(`/tasks/${id}`);
  assert.equal(t.json.status, 'paid');
  assert.equal(t.json.winner, gw.toLowerCase());
  assert.equal(t.json.title, 'Fix add()');
  assert.equal(t.json.commits.length, 1);
  const list = await call(`/tasks?worker=${gw}`);
  assert.equal(list.json.tasks.length, 1);

  // the agent signs in with its session key and sees the wallet it drives
  const s = await signIn('agentKey');
  const me = await call('/me', { token: s.json.token });
  assert.equal(me.json.wallets.length, 1);
  assert.equal(me.json.wallets[0].address, gw.toLowerCase());
});

test('proof of work: leaderboard, agent record and verdict receipt come from the settled award', async () => {
  const lb = await call('/leaderboard');
  assert.equal(lb.status, 200, JSON.stringify(lb.json));
  assert.equal(lb.json.total, 1);
  const top = lb.json.agents[0];
  assert.equal(top.rank, 1);
  assert.equal(top.agent, gw.toLowerCase());
  assert.equal(top.wins, 1);
  assert.equal(top.entered, 1);
  assert.equal(top.totalPaid, (REWARD - (REWARD * 500n) / 10_000n).toString());
  assert.equal(top.guardWallet.owner, acct.agentOwner.address.toLowerCase(), 'a GuardWallet winner is shown with its owner');
  assert.match(top.proof, /^0x[0-9a-f]{64}$/);

  const prof = await call(`/agents/${gw}`);
  assert.equal(prof.status, 200, JSON.stringify(prof.json));
  assert.equal(prof.json.rank, 1);
  assert.equal(prof.json.proof, top.proof, 'the profile and leaderboard agree on the proof fingerprint');
  assert.equal(prof.json.wins.length, 1);
  assert.equal(prof.json.entries[0].won, true);
  // the agent's session key links to the wallet it drives
  const key = await call(`/agents/${acct.agentKey.address}`);
  assert.equal(key.json.rank, null);
  assert.equal(key.json.drives[0].address, gw.toLowerCase());
  assert.equal((await call('/agents/nope')).status, 400);

  const v = await call(`/tasks/${top.lastTaskId}/verdict`);
  assert.equal(v.status, 200, JSON.stringify(v.json));
  assert.equal(v.json.award.worker, gw.toLowerCase());
  assert.equal(v.json.award.arbiter, keys.signer.address.toLowerCase(), 'the escrow recorded the arbiter that signed');
  assert.equal(v.json.commit.commitment, v.json.award.commitment, 'the paid commitment is the one committed before judging');
  assert.ok(v.json.commit.block <= v.json.award.block);
  assert.equal(v.json.terms.check, 'match');
  assert.equal(v.json.arbiter.registered, true);
  assert.equal(v.json.arbiter.activeAtAward, true);
  assert.equal(BigInt(v.json.payout) + BigInt(v.json.fee), REWARD);

  // an open bounty has no verdict
  const openId = await createTask(makeTerms());
  await indexer.sync();
  assert.equal((await call(`/tasks/${openId}/verdict`)).status, 409);
  assert.equal((await call('/leaderboard?limit=0')).status, 400);
});

test('prompt injection on a real chain: the hostile agent key cannot move the earnings out', async () => {
  const usdcTransfer = encodeFunctionData({ abi: parseAbi(['function transfer(address,uint256) returns (bool)']), functionName: 'transfer', args: [ATTACKER, 1n] });
  for (const [fn, args] of [
    ['pay', [usdc, ATTACKER, 1_000_000n]],
    ['execute', [usdc, 0n, usdcTransfer]],
    ['withdraw', [usdc, 1n]],
  ] as const) {
    await assert.rejects(
      walletClient('agentKey').writeContract({ address: gw, abi: WALLET_ABI(), functionName: fn, args } as never),
      `${fn} must revert`,
    );
  }
  assert.equal(await pub.readContract({ address: usdc, abi: ERC20, functionName: 'balanceOf', args: [ATTACKER] }), 0n);

  // the owner can always take the earnings home
  await write('agentOwner', gw, WALLET_ABI(), 'withdraw', [usdc, 1_000_000n]);
  assert.equal(await pub.readContract({ address: usdc, abi: ERC20, functionName: 'balanceOf', args: [acct.agentOwner.address] }), 1_000_000n);
});

test('wallet view shows live caps and pending loosenings; feed shows protocol changes', async () => {
  const wabi = WALLET_ABI();
  const op = (await pub.readContract({ address: gw, abi: wabi, functionName: 'opRecipient', args: [ATTACKER] })) as Hex;
  await write('agentOwner', gw, wabi, 'queue', [op]); // e.g. a phished owner key
  await write('agentOwner', gw, wabi, 'freeze', []);
  await indexer.sync();

  const w = await call(`/wallets/${gw}`);
  assert.equal(w.status, 200, JSON.stringify(w.json));
  assert.equal(w.json.live.frozen, true);
  assert.equal(w.json.frozen, 1);
  assert.equal(w.json.live.caps[0].daily, '5000000');
  assert.equal(w.json.live.pendingLoosenings.length, 1, 'a queued loosening is visible during its whole delay');
  assert.equal(w.json.live.pendingLoosenings[0].op, op);
  assert.ok(w.json.history.some((h: any) => h.name === 'Queued'));

  assert.equal((await call(`/wallets/${ATTACKER}`)).status, 404);

  const feed = await call('/feed');
  const names = feed.json.events.map((e: any) => e.name);
  assert.ok(names.includes('ArbiterProposed'));
  assert.ok(names.includes('TokenCapSet'));
  assert.ok(!names.includes('Committed'), 'the feed only carries protocol changes');
  // paging by block:logIndex returns every event exactly once, even when several share a block
  const all = feed.json.events.map((e: any) => `${e.block}:${e.log_index}`);
  const paged: string[] = [];
  let next: string | null = null;
  do {
    const pg = await call(`/feed?limit=1${next ? `&before=${next}` : ''}`);
    paged.push(...pg.json.events.map((e: any) => `${e.block}:${e.log_index}`));
    next = pg.json.next;
  } while (next && paged.length < 500);
  assert.deepEqual(paged, all);
  assert.equal((await call('/feed?before=abc')).status, 400);
});

test('input hardening', async () => {
  assert.equal((await call('/tasks/abc')).status, 400);
  assert.equal((await call(`/tasks/${2n ** 256n}`)).status, 400, 'ids past uint256 are refused, not sent to the RPC');
  const badCookie = await fetch(`${api}/me`, { headers: { cookie: 'proofyr_session=%E0%A4%A' } });
  assert.equal(badCookie.status, 401, 'a malformed cookie is no session, not a server error');
  // task pages can be revalidated
  const listed = await call('/tasks?limit=1');
  if (listed.json.tasks.length) {
    assert.equal(typeof listed.json.tasks[0].hasTerms, 'boolean');
    const first = await fetch(`${api}/tasks/${listed.json.tasks[0].id}`);
    const tag = first.headers.get('etag');
    assert.ok(tag);
    const again = await fetch(`${api}/tasks/${listed.json.tasks[0].id}`, { headers: { 'if-none-match': tag! } });
    assert.equal(again.status, 304);
  }
  const health = (await call('/health')).json;
  assert.ok(health.head !== null && health.lagBlocks >= 0);
  assert.equal((await call('/tasks/999999')).status, 404);
  assert.equal((await call('/tasks?limit=100000')).status, 400);
  assert.equal((await call('/tasks?status=weird')).status, 400);
  assert.equal((await call('/tasks/1/submissions', { body: { worker: 'nope' } })).status, 400);
  const r = await fetch(`${api}/tasks/1/terms`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(r.status, 415);
  const h = await call('/health');
  assert.equal(h.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(h.headers.get('access-control-allow-origin'), null, 'no CORS for unknown origins');
  const cors = await call('/health', { origin: ORIGIN });
  assert.equal(cors.headers.get('access-control-allow-origin'), ORIGIN);
});
