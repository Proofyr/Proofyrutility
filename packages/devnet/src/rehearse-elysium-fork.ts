// Full rehearsal of the Elysium mainnet deployment on a local fork of mainnet: real chain state,
// real canonical USDC, no real funds. Runs the deploy script exactly as it will run for real, then
// drives a bounty end to end: arbiter registration (48h delay), task funded with real USDC, commit
// through a GuardWallet, award signed by the arbiter key, settlement, and a permissionless refund.
//
//   DEPLOYER_PRIVATE_KEY=0x... node packages/devnet/src/rehearse-elysium-fork.ts

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { encodeFunctionData, keccak256, parseAbi, toBytes, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { awardTypedData, commitmentOf } from '@proofyr/core';
import { Chainer, artifact, createAgentWallet } from './deploy.ts';

const MAINNET_RPC = process.env.FORK_URL || 'https://rpc.elysium.kinetiq.xyz';
const USDC: Address = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65';
const ERC20_GATEWAY: Address = '0x5DC84e4Cb0F9082246E92a5585C5395592B1aF1f'; // mints bridged tokens on Elysium
const ERC20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function bridgeMint(address account, uint256 amount)',
]);

const deployerKey = process.env.DEPLOYER_PRIVATE_KEY as Hex;
if (!deployerKey) throw new Error('DEPLOYER_PRIVATE_KEY missing');
const deployer = privateKeyToAccount(deployerKey).address;

const port = 30000 + Math.floor(Math.random() * 10000);
const rpc = `http://127.0.0.1:${port}`;
const anvil = spawn('anvil', ['--fork-url', MAINNET_RPC, '--port', String(port), '--silent'], { stdio: 'ignore' });
const work = mkdtempSync(join(tmpdir(), 'proofyr-rehearsal-'));
const cleanup = () => {
  anvil.kill();
  rmSync(work, { recursive: true, force: true });
};

let failures = 0;
const check = (what: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  console.log(`[rehearsal] ${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` (${detail})` : ''}`);
};

try {
  const c = new Chainer(rpc);
  for (let i = 0; ; i++) {
    try { await c.pub.getBlockNumber(); break; } catch { if (i > 150) throw new Error('anvil fork did not start'); await new Promise((r) => setTimeout(r, 200)); }
  }
  const rpcCall = (method: string, params: unknown[]) => c.pub.request({ method: method as never, params: params as never });
  const warp = async (s: number) => { await rpcCall('evm_increaseTime', [s]); await rpcCall('evm_mine', []); };
  const fund = (a: Address) => rpcCall('anvil_setBalance', [a, '0xDE0B6B3A7640000']); // 1 HYPE

  const forkBlock = await c.pub.getBlockNumber();
  console.log(`[rehearsal] forked Elysium mainnet at block ${forkBlock} (chain ${await c.pub.getChainId()})`);
  await fund(deployer);

  // 1. the real deploy script, unchanged
  const out = join(work, 'deployment.json');
  const r = spawnSync(process.execPath, [resolve(import.meta.dirname, 'deploy-elysium.ts')], {
    env: { ...process.env, RPC_URL: rpc, CONFIRM: 'deploy', OUT: out }, encoding: 'utf8',
  });
  process.stdout.write(r.stdout.split('\n').filter((l) => l.startsWith('[verify]') || l.includes('record written')).map((l) => `  ${l}\n`).join(''));
  if (r.status !== 0) throw new Error(`deploy script failed:\n${r.stderr}`);
  const dep = JSON.parse(readFileSync(out, 'utf8')) as { contracts: { ArbiterRegistry: Address; TaskEscrow: Address; GuardWalletFactory: Address } };
  const { ArbiterRegistry: registry, TaskEscrow: escrow, GuardWalletFactory: factory } = dep.contracts;
  check('deploy script deployed and self-verified', true, `escrow ${escrow}`);

  // 2. arbiter registration is delayed 48h
  const arbiterKey = generatePrivateKey();
  const arbiter = privateKeyToAccount(arbiterKey);
  await c.write(deployerKey, registry, 'ArbiterRegistry', 'proposeArbiter', [arbiter.address, keccak256(toBytes('rehearsal compose')), 'rehearsal']);
  const regAbi = artifact('ArbiterRegistry').abi;
  const isActive = () => c.pub.readContract({ address: registry, abi: regAbi, functionName: 'isActive', args: [arbiter.address] }) as Promise<boolean>;
  check('new arbiter is NOT active before 48h', !(await isActive()));
  await warp(48 * 3600 + 1);
  check('arbiter active after 48h', await isActive());

  // 3. a poster funds a bounty with the real canonical USDC (minted via the bridge gateway on the fork)
  const posterKey = generatePrivateKey();
  const poster = privateKeyToAccount(posterKey).address;
  await fund(poster);
  await fund(ERC20_GATEWAY);
  await rpcCall('anvil_impersonateAccount', [ERC20_GATEWAY]);
  await c.pub.request({
    method: 'eth_sendTransaction' as never,
    params: [{ from: ERC20_GATEWAY, to: USDC, data: encodeFunctionData({ abi: ERC20, functionName: 'bridgeMint', args: [poster, 200_000_000n] }) }] as never,
  });
  await rpcCall('anvil_stopImpersonatingAccount', [ERC20_GATEWAY]);
  await rpcCall('evm_mine', []);
  const bal = (a: Address) => c.pub.readContract({ address: USDC, abi: ERC20, functionName: 'balanceOf', args: [a] });
  check('poster holds real USDC on the fork', (await bal(poster)) === 200_000_000n);

  await c.write(posterKey, USDC, ERC20, 'approve', [escrow, 2n ** 256n - 1n]);
  const escAbi = artifact('TaskEscrow').abi;
  const now = () => c.pub.getBlock({ blockTag: 'latest' }).then((b) => b.timestamp);
  const termsHash = keccak256(toBytes('rehearsal terms'));

  // pilot cap: more than 50 USDC is refused
  let capped = false;
  try {
    await c.write(posterKey, escrow, 'TaskEscrow', 'createTask', [USDC, 51_000_000n, (await now()) + 86_400n, termsHash]);
  } catch {
    capped = true;
  }
  check('pilot cap refuses a 51 USDC bounty', capped);

  const createTask = async (reward: bigint) => {
    const rc = await c.write(posterKey, escrow, 'TaskEscrow', 'createTask', [USDC, reward, (await now()) + 86_400n, termsHash]);
    return BigInt(rc.logs.find((l) => l.address.toLowerCase() === escrow.toLowerCase())!.topics[1]!);
  };
  const taskId = await createTask(50_000_000n);
  check('50 USDC bounty locked in escrow', (await bal(escrow)) === 50_000_000n);

  // 4. an agent commits through its GuardWallet
  const ownerKey = generatePrivateKey();
  const sessionKey = generatePrivateKey();
  await fund(privateKeyToAccount(ownerKey).address);
  await fund(privateKeyToAccount(sessionKey).address);
  const wallet = await createAgentWallet(c, factory, {
    ownerKey, agent: privateKeyToAccount(sessionKey).address, validForSec: 7 * 86_400, guardian: privateKeyToAccount(ownerKey).address,
    escrow, token: USDC, perTx: 1_000_000n, daily: 5_000_000n,
  });
  const salt = `0x${randomBytes(32).toString('hex')}` as Hex;
  const commitment = commitmentOf(taskId, wallet, keccak256(toBytes('solution')), salt);
  const commitData = encodeFunctionData({ abi: escAbi, functionName: 'commit', args: [taskId, commitment] });
  await c.write(sessionKey, wallet, 'GuardWallet', 'execute', [escrow, 0n, commitData]);
  check('commit through the GuardWallet', true);

  // the session key cannot call anything else, e.g. move USDC out
  let blocked = false;
  try {
    await c.write(sessionKey, wallet, 'GuardWallet', 'execute', [USDC, 0n, encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [privateKeyToAccount(sessionKey).address, 1n] })]);
  } catch {
    blocked = true;
  }
  check('session key cannot call USDC through the wallet', blocked);

  // 5. the arbiter signs the award; anyone settles; the reward lands in the GuardWallet
  const resultHash = keccak256(toBytes('result'));
  const signature = await arbiter.signTypedData(awardTypedData(99901, escrow, { taskId, termsHash, worker: wallet, commitment, resultHash }));
  const feeRecipientBefore = await bal(deployer);
  await c.write(posterKey, escrow, 'TaskEscrow', 'settle', [taskId, wallet, commitment, resultHash, signature]);
  check('winner GuardWallet received 47.5 USDC', (await bal(wallet)) === 47_500_000n, `${await bal(wallet)}`);
  check('fee recipient received 2.5 USDC', (await bal(deployer)) - feeRecipientBefore === 2_500_000n);

  // a forged award (not from a registered arbiter) is refused
  const task2 = await createTask(10_000_000n);
  const commitment2 = commitmentOf(task2, wallet, keccak256(toBytes('s2')), salt);
  await c.write(sessionKey, wallet, 'GuardWallet', 'execute', [escrow, 0n, encodeFunctionData({ abi: escAbi, functionName: 'commit', args: [task2, commitment2] })]);
  const forged = await privateKeyToAccount(generatePrivateKey()).signTypedData(awardTypedData(99901, escrow, { taskId: task2, termsHash, worker: wallet, commitment: commitment2, resultHash }));
  let refused = false;
  try {
    await c.write(posterKey, escrow, 'TaskEscrow', 'settle', [task2, wallet, commitment2, resultHash, forged]);
  } catch {
    refused = true;
  }
  check('forged award is refused', refused);

  // 6. no winner: after deadline + grace, a stranger triggers the refund to the poster
  await warp(86_400 + 24 * 3600 + 1);
  const posterBefore = await bal(poster);
  const strangerKey = generatePrivateKey();
  await fund(privateKeyToAccount(strangerKey).address);
  await c.write(strangerKey, escrow, 'TaskEscrow', 'refund', [task2]);
  check('permissionless refund returns 10 USDC to the poster', (await bal(poster)) - posterBefore === 10_000_000n);

  console.log(`[rehearsal] ${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
} finally {
  cleanup();
}
process.exit(failures === 0 ? 0 : 1);
