// Staging bootstrap (runs once as a one-shot container): deploys the protocol on the staging
// chain, registers the dev arbiter, creates the house agent's GuardWallet, funds the poster, and
// writes the addresses to an env file the other services source.
//
// env: RPC_URL, DEV_SEED (same as the arbiter), OUT_FILE (default /shared/staging.env)
// Staging only: uses anvil's public dev keys on a private chain.

import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { keccak256, toBytes } from 'viem';
import { foundry } from 'viem/chains';
import { loadConfig as loadArbiterConfig } from '../../../apps/arbiter/src/config.ts';
import { loadKeys } from '../../../apps/arbiter/src/keys.ts';
import { Chainer, deployProtocol, createAgentWallet } from './deploy.ts';
import { DEV_KEYS, devAddr, ERC20_ABI } from './keys.ts';

const rpc = process.env.RPC_URL ?? 'http://chain:8545';
const out = process.env.OUT_FILE ?? '/shared/staging.env';
const c = new Chainer(rpc, foundry, process.env.ARTIFACTS_DIR);

for (let i = 0; ; i++) {
  try { await c.pub.getBlockNumber(); break; } catch { if (i > 120) throw new Error('chain not reachable'); await new Promise((r) => setTimeout(r, 1000)); }
}

if (existsSync(out)) {
  const escrow = /ESCROW_ADDRESS=(0x[0-9a-fA-F]{40})/.exec(readFileSync(out, 'utf8'))?.[1];
  if (escrow && (await c.pub.getCode({ address: escrow as `0x${string}` }))) {
    console.log(`[setup] already deployed (escrow ${escrow}), nothing to do`);
    process.exit(0);
  }
}

const keys = await loadKeys(loadArbiterConfig({
  PROOFYR_MODE: 'dev', DEV_SEED: process.env.DEV_SEED, RUNNER: 'docker', CHAIN_ID: String(foundry.id), RPC_URL: rpc,
  ESCROW_ADDRESS: '0x0000000000000000000000000000000000000001', DATA_DIR: '/tmp/x', WORK_ROOT: '/tmp/x',
}));

const usdc = (await c.deploy(DEV_KEYS.owner, 'MockUSDC')).address;
const owner = devAddr('owner');
const a = await deployProtocol(c, { deployerKey: DEV_KEYS.owner, owner, guardian: owner, feeRecipient: owner, feeBps: 500, tokens: [{ address: usdc, maxReward: 50_000_000n }] });
await c.write(DEV_KEYS.owner, a.registry, 'ArbiterRegistry', 'proposeArbiter', [keys.signer.address, keccak256(toBytes('Proofyr staging dev arbiter (no TEE)')), 'staging (dev arbiter, no TEE)']);
// staging only: skip the 48h activation delay
await c.pub.request({ method: 'evm_increaseTime' as never, params: [48 * 3600 + 1] as never });
await c.pub.request({ method: 'evm_mine' as never, params: [] as never });
await c.write(DEV_KEYS.owner, usdc, ERC20_ABI, 'mint', [devAddr('poster'), 1_000_000_000_000n]);
await c.write(DEV_KEYS.poster, usdc, ERC20_ABI, 'approve', [a.escrow, 2n ** 255n]);
const wallet = await createAgentWallet(c, a.factory, {
  ownerKey: DEV_KEYS.agentOwner, agent: devAddr('agentKey'), validForSec: 30 * 86_400, guardian: devAddr('agentOwner'),
  escrow: a.escrow, token: usdc, perTx: 1_000_000n, daily: 5_000_000n,
});

const env = [
  `CHAIN_ID=${foundry.id}`,
  `ESCROW_ADDRESS=${a.escrow}`,
  `REGISTRY_ADDRESS=${a.registry}`,
  `FACTORY_ADDRESS=${a.factory}`,
  `DEPLOY_BLOCK=${a.deployBlock}`,
  `ESCROW_DEPLOY_BLOCK=${a.deployBlock}`,
  `USDC_ADDRESS=${usdc}`,
  `AGENT_WALLET=${wallet}`,
  `ARBITER_SIGNER=${keys.signer.address}`,
  '',
].join('\n');
writeFileSync(`${out}.tmp`, env);
renameSync(`${out}.tmp`, out);
console.log(`[setup] deployed:\n${env}`);
