// Deploy the Proofyr protocol to Elysium (or a local fork of it for a rehearsal).
//
//   node packages/devnet/src/deploy-elysium.ts            -> prints the plan only
//   CONFIRM=deploy node packages/devnet/src/deploy-elysium.ts  -> deploys
//
// Env: DEPLOYER_PRIVATE_KEY (required), RPC_URL (default: Elysium public RPC), EXPECT_CHAIN_ID
// (default 99901), OWNER / GUARDIAN / FEE_RECIPIENT (default: the deployer; move ownership to a
// Safe afterwards with Ownable2Step), FEE_BPS (default 500), MAX_REWARD_USDC (default 50),
// OUT (default deployments/elysium-<chainId>.json), FORCE=1 to overwrite an existing OUT file.
//
// Safety: refuses a chain id mismatch, verifies the canonical USDC on-chain before using it,
// refuses to overwrite a previous deployment record, and reads every setting back afterwards.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { formatEther, formatUnits, getAddress, isAddress, parseAbi, parseUnits, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Chainer, artifact, deployProtocol } from './deploy.ts';

/** Canonical USDC on Elysium mainnet (Kinetiq docs, "contract addresses"); look-alikes exist. */
const CANONICAL_USDC: Record<number, Address> = { 99901: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65' };
const ERC20 = parseAbi(['function symbol() view returns (string)', 'function decimals() view returns (uint8)', 'function totalSupply() view returns (uint256)']);

function addr(name: string, fallback: Address): Address {
  const v = process.env[name];
  if (!v) return fallback;
  if (!isAddress(v)) throw new Error(`${name} is not an address`);
  return getAddress(v);
}

const key = process.env.DEPLOYER_PRIVATE_KEY as Hex | undefined;
if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('DEPLOYER_PRIVATE_KEY missing or malformed');
const deployer = privateKeyToAccount(key).address;
const rpc = process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz';
const expectChainId = Number(process.env.EXPECT_CHAIN_ID ?? 99901);
const c = new Chainer(rpc);

const chainId = await c.pub.getChainId();
if (chainId !== expectChainId) throw new Error(`RPC is chain ${chainId}, expected ${expectChainId}`);
const usdc = CANONICAL_USDC[chainId];
if (!usdc) throw new Error(`no canonical USDC known for chain ${chainId}`);

const owner = addr('OWNER', deployer);
const guardian = addr('GUARDIAN', deployer);
const feeRecipient = addr('FEE_RECIPIENT', owner);
const feeBps = Number(process.env.FEE_BPS ?? 500);
if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 1000) throw new Error('FEE_BPS must be 0..1000');
const maxRewardUsdc = process.env.MAX_REWARD_USDC ?? '50';
const out = resolve(process.env.OUT || `deployments/elysium-${chainId}.json`);
if (existsSync(out) && process.env.FORCE !== '1') throw new Error(`${out} exists: this chain already has a deployment record (FORCE=1 to override)`);
// token caps are set by the deployer during deployment, so it must be the owner for now
if (owner !== deployer) throw new Error('OWNER must be the deployer during deployment; transfer ownership to the Safe afterwards');

// the canonical USDC must look like USDC on-chain
const [sym, dec, supply] = await Promise.all(
  (['symbol', 'decimals', 'totalSupply'] as const).map((f) => c.pub.readContract({ address: usdc, abi: ERC20, functionName: f })),
) as [string, number, bigint];
if (sym !== 'USDC' || dec !== 6 || supply === 0n) throw new Error(`token at ${usdc} does not look like USDC (${sym}, ${dec})`);
const maxReward = parseUnits(maxRewardUsdc, 6);

const [balance, gasPrice] = await Promise.all([c.pub.getBalance({ address: deployer }), c.pub.getGasPrice()]);
const need = 6_500_000n * gasPrice; // ~5.7M gas measured on Elysium + margin
const plan = {
  chainId, rpc, deployer, owner, guardian, feeRecipient, feeBps, usdc, maxRewardPerTask: `${maxRewardUsdc} USDC`,
  deployerBalance: `${formatEther(balance)} HYPE`, estimatedCost: `${formatEther(need)} HYPE`, out,
};
console.log('[deploy] plan', plan);
if (balance < need) throw new Error(`deployer needs at least ${formatEther(need)} HYPE for gas`);
if (process.env.CONFIRM !== 'deploy') {
  console.log('[deploy] dry run only. Re-run with CONFIRM=deploy to deploy.');
  process.exit(0);
}

const addrs = await deployProtocol(c, { deployerKey: key, owner, guardian, feeRecipient, feeBps, tokens: [{ address: usdc, maxReward }] });
console.log('[deploy] deployed', addrs);

// read every setting back from chain
const read = (address: Address, name: 'TaskEscrow' | 'ArbiterRegistry', functionName: string, args: unknown[] = []) =>
  c.pub.readContract({ address, abi: artifact(name).abi, functionName, args } as never) as Promise<unknown>;
const checks: Array<[string, unknown, unknown]> = [
  ['escrow.owner', await read(addrs.escrow, 'TaskEscrow', 'owner'), owner],
  ['escrow.guardian', await read(addrs.escrow, 'TaskEscrow', 'guardian'), guardian],
  ['escrow.registry', await read(addrs.escrow, 'TaskEscrow', 'registry'), addrs.registry],
  ['escrow.feeRecipient', await read(addrs.escrow, 'TaskEscrow', 'feeRecipient'), feeRecipient],
  ['escrow.feeBps', Number(await read(addrs.escrow, 'TaskEscrow', 'feeBps')), feeBps],
  ['escrow.maxReward(USDC)', await read(addrs.escrow, 'TaskEscrow', 'maxReward', [usdc]), maxReward],
  ['escrow.paused', await read(addrs.escrow, 'TaskEscrow', 'paused'), false],
  ['registry.owner', await read(addrs.registry, 'ArbiterRegistry', 'owner'), owner],
  ['registry.guardian', await read(addrs.registry, 'ArbiterRegistry', 'guardian'), guardian],
];
let bad = 0;
for (const [what, got, want] of checks) {
  const okay = typeof want === 'string' ? getAddress(got as string) === getAddress(want) : got === want;
  if (!okay) bad++;
  console.log(`[verify] ${okay ? 'ok  ' : 'FAIL'} ${what} = ${String(got)}`);
}
if (bad) throw new Error(`${bad} post-deploy check(s) failed`);

const record = {
  network: 'elysium', chainId, deployedAt: new Date().toISOString(), deployer,
  contracts: { ArbiterRegistry: addrs.registry, TaskEscrow: addrs.escrow, GuardWalletFactory: addrs.factory },
  deployBlock: addrs.deployBlock.toString(),
  settings: { owner, guardian, feeRecipient, feeBps, tokens: [{ symbol: 'USDC', address: usdc, maxRewardPerTask: formatUnits(maxReward, 6) }] },
};
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`);
console.log(`[deploy] record written to ${out}`);
