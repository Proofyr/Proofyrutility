// Deploy the $PROOF economy contracts to Elysium: BuybackBurner, FreeTaskPool and FeeRouter.
//
//   node packages/devnet/src/deploy-economy.ts                  -> prints the plan only
//   CONFIRM=deploy node packages/devnet/src/deploy-economy.ts   -> deploys
//
// Every contract is owned by the admin Safe from its constructor: the deployer key keeps no role.
// The escrow keeps paying fees to its current recipient until the Safe calls
// TaskEscrow.setFeeRecipient(router); that step is on /admin.
//
// Env: DEPLOYER_PRIVATE_KEY (required), RPC_URL (default: Elysium public RPC),
// OUT (default deployments/elysium-99901-economy.json), FORCE=1 to overwrite OUT.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { formatEther, getAddress, parseAbi, parseUnits, zeroAddress, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Chainer, DEFAULT_ARTIFACTS } from './deploy.ts';

const CHAIN_ID = 99901;
const SAFE: Address = '0xe9fD5d6a6FA3f0e963c125819eD9188cb9423f3A';
const GUARDIAN: Address = '0x2Bef6318621849C328EbfE40A2f5dd4CCB6A8573';
const USDC: Address = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65';
const PROOF: Address = '0x483ABb9cf2aD4fE4FF166cB682F7AD3Fe537F654';
const ESCROW: Address = '0x397347Be169CC719C86F52398573DFfbD5bA7914';

const SPLIT_BPS = { treasury: 4_000, pool: 3_500, buyback: 2_500 };
const BUYBACK = { maxPerBuyback: parseUnits('100', 6), minInterval: 24n * 3600n };
const POOL_PARAMS = {
  minLock: parseUnits('50000', 18),
  lockPeriod: 7n * 86400n,
  maxReward: parseUnits('10', 6),
  cooldown: 7n * 86400n,
  epochBudget: parseUnits('20', 6),
};

const ERC20 = parseAbi([
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
]);

function art(file: string, name: string): { abi: Abi; bytecode: Hex } {
  const j = JSON.parse(readFileSync(join(DEFAULT_ARTIFACTS, file, `${name}.json`), 'utf8'));
  return { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex };
}

const key = process.env.DEPLOYER_PRIVATE_KEY as Hex | undefined;
if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('DEPLOYER_PRIVATE_KEY missing or malformed');
const account = privateKeyToAccount(key);
const c = new Chainer(process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz');
const out = resolve(process.env.OUT || `deployments/elysium-${CHAIN_ID}-economy.json`);
if (existsSync(out) && process.env.FORCE !== '1') throw new Error(`${out} exists (FORCE=1 to override)`);

const chainId = await c.pub.getChainId();
if (chainId !== CHAIN_ID) throw new Error(`RPC is chain ${chainId}, expected ${CHAIN_ID}`);

// the tokens and the escrow must be what we think they are
const read = <T>(address: Address, abi: Abi, functionName: string, args: unknown[] = []) =>
  c.pub.readContract({ address, abi, functionName, args } as never) as Promise<T>;
const [usdcSym, usdcDec, proofSym, proofDec, proofSupply] = await Promise.all([
  read<string>(USDC, ERC20, 'symbol'), read<number>(USDC, ERC20, 'decimals'),
  read<string>(PROOF, ERC20, 'symbol'), read<number>(PROOF, ERC20, 'decimals'), read<bigint>(PROOF, ERC20, 'totalSupply'),
]);
if (usdcSym !== 'USDC' || usdcDec !== 6) throw new Error(`USDC check failed (${usdcSym}, ${usdcDec})`);
if (proofSym !== 'PROOF' || proofDec !== 18 || proofSupply === 0n) throw new Error(`PROOF check failed (${proofSym}, ${proofDec})`);
const escrowArt = art('TaskEscrow.sol', 'TaskEscrow');
const escrowOwner = getAddress(await read<Address>(ESCROW, escrowArt.abi, 'owner'));
if (escrowOwner !== SAFE) throw new Error(`escrow owner is ${escrowOwner}, expected the Safe`);

const [balance, gasPrice] = await Promise.all([c.pub.getBalance({ address: account.address }), c.pub.getGasPrice()]);
const need = 9_000_000n * gasPrice;
const plan = {
  chainId, deployer: account.address, owner: SAFE, guardian: GUARDIAN, usdc: USDC, proof: PROOF, escrow: ESCROW,
  split: SPLIT_BPS, treasury: SAFE, buyback: { maxPerBuyback: '100 USDC', minInterval: '24h', executor: 'none (Safe only)' },
  pool: { minLock: '50,000 PROOF', lockPeriod: '7d', maxReward: '10 USDC', cooldown: '7d', epochBudget: '20 USDC/week', curator: 'none yet' },
  deployerBalance: `${formatEther(balance)} HYPE`, estimatedCost: `${formatEther(need)} HYPE`, out,
};
console.log('[economy] plan', JSON.stringify(plan, null, 2));
if (balance < need) throw new Error(`deployer needs at least ${formatEther(need)} HYPE`);
if (process.env.CONFIRM !== 'deploy') {
  console.log('[economy] dry run only. Re-run with CONFIRM=deploy to deploy.');
  process.exit(0);
}

async function deploy(file: string, name: string, args: unknown[]) {
  const { abi, bytecode } = art(file, name);
  const hash = await c.wallet(key!).deployContract({ abi, bytecode, args, account, chain: null } as never);
  const r = await c.pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success' || !r.contractAddress) throw new Error(`deploy ${name} failed (${hash})`);
  console.log(`[economy] ${name} ${r.contractAddress} (tx ${hash})`);
  return { address: getAddress(r.contractAddress), tx: hash, block: r.blockNumber, abi };
}

const burner = await deploy('BuybackBurner.sol', 'BuybackBurner', [SAFE, GUARDIAN, zeroAddress, PROOF, BUYBACK.maxPerBuyback, BUYBACK.minInterval]);
const pool = await deploy('FreeTaskPool.sol', 'FreeTaskPool', [SAFE, GUARDIAN, zeroAddress, ESCROW, USDC, PROOF, POOL_PARAMS]);
const split = {
  treasury: SAFE, pool: pool.address, buyback: burner.address,
  treasuryBps: SPLIT_BPS.treasury, poolBps: SPLIT_BPS.pool, buybackBps: SPLIT_BPS.buyback,
};
const router = await deploy('FeeRouter.sol', 'FeeRouter', [SAFE, GUARDIAN, USDC, split]);

// read every setting back
const eq = (a: unknown, b: unknown) => JSON.stringify(a, (_, v) => (typeof v === 'bigint' ? v.toString() : typeof v === 'string' && v.startsWith('0x') && v.length === 42 ? v.toLowerCase() : v)) ===
  JSON.stringify(b, (_, v) => (typeof v === 'bigint' ? v.toString() : typeof v === 'string' && v.startsWith('0x') && v.length === 42 ? v.toLowerCase() : v));
const checks: Array<[string, unknown, unknown]> = [];
for (const x of [burner, pool, router]) {
  checks.push([`${x.address} owner`, await read(x.address, x.abi, 'owner'), SAFE]);
  checks.push([`${x.address} pendingOwner`, await read(x.address, x.abi, 'pendingOwner'), zeroAddress]);
  checks.push([`${x.address} guardian`, await read(x.address, x.abi, 'guardian'), GUARDIAN]);
}
checks.push(['burner proof', await read(burner.address, burner.abi, 'proof'), PROOF]);
checks.push(['burner executor', await read(burner.address, burner.abi, 'executor'), zeroAddress]);
checks.push(['burner adapter', await read(burner.address, burner.abi, 'adapter'), zeroAddress]);
checks.push(['burner maxPerBuyback', await read(burner.address, burner.abi, 'maxPerBuyback'), BUYBACK.maxPerBuyback]);
checks.push(['burner minInterval', await read(burner.address, burner.abi, 'minInterval'), BUYBACK.minInterval]);
checks.push(['pool escrow', await read(pool.address, pool.abi, 'escrow'), ESCROW]);
checks.push(['pool asset', await read(pool.address, pool.abi, 'asset'), USDC]);
checks.push(['pool proof', await read(pool.address, pool.abi, 'proof'), PROOF]);
checks.push(['pool curator', await read(pool.address, pool.abi, 'curator'), zeroAddress]);
checks.push(['pool params', await read(pool.address, pool.abi, 'params'), POOL_PARAMS]);
checks.push(['router asset', await read(router.address, router.abi, 'asset'), USDC]);
checks.push(['router split', await read(router.address, router.abi, 'split'), split]);
let bad = 0;
for (const [name, got, want] of checks) {
  const ok = eq(got, want);
  if (!ok) bad++;
  console.log(`[economy] ${ok ? 'ok ' : 'BAD'} ${name}`);
}

writeFileSync(out, `${JSON.stringify({
  network: 'elysium', chainId, deployedAt: new Date().toISOString(), deployer: account.address,
  contracts: { FeeRouter: router.address, BuybackBurner: burner.address, FreeTaskPool: pool.address },
  txs: { FeeRouter: router.tx, BuybackBurner: burner.tx, FreeTaskPool: pool.tx },
  deployBlock: burner.block.toString(),
  settings: {
    owner: SAFE, guardian: GUARDIAN, usdc: USDC, proof: PROOF, escrow: ESCROW,
    split: { treasuryAddress: SAFE, treasuryBps: SPLIT_BPS.treasury, poolBps: SPLIT_BPS.pool, buybackBps: SPLIT_BPS.buyback },
    buyback: { maxPerBuyback: '100 USDC', minInterval: '24h', executor: null, adapter: null },
    pool: { minLock: '50000 PROOF', lockPeriod: '7d', maxReward: '10 USDC', cooldown: '7d', epochBudget: '20 USDC', curator: null },
  },
  pending: ['Safe: TaskEscrow.setFeeRecipient(FeeRouter)', 'Safe: FreeTaskPool.setCurator', 'Safe: BuybackBurner.proposeAdapter (Uniswap v4)'],
}, null, 2)}\n`);
console.log(`[economy] record written to ${out}`);
if (bad) throw new Error(`${bad} read-back check(s) failed`);
