// Bridge USDC from HyperEVM (chain 999) to Elysium (chain 99901) through Elysium's canonical
// token bridge, to the same address. See https://elysium.kinetiq.xyz/docs/bridging-hyperevm-tokens-to-elysium
//
//   AMOUNT=21 node packages/devnet/src/bridge-usdc.ts                  -> prints the plan only
//   AMOUNT=21 CONFIRM=bridge node packages/devnet/src/bridge-usdc.ts   -> bridges
//
// Env: DEPLOYER_PRIVATE_KEY (the wallet holding the USDC on HyperEVM), AMOUNT (USDC, required).

import { createPublicClient, createWalletClient, encodeAbiParameters, formatEther, formatGwei, formatUnits, http, parseAbi, parseUnits, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const ROUTER_HYPER: Address = '0x5D24f760DD7664b4214bDD4B04a3f62B9edd68c0';
const USDC_HYPER: Address = '0xb88339CB7199b77E23DB6E890353E22632Ba630f';
const USDC_ELYSIUM: Address = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65';
const MAX_GAS = 300_000n;
const MAX_SUBMISSION_COST = 400_000_000_000_000n; // 4e14 wei, the docs' value; unused HYPE is refunded on Elysium

const key = process.env.DEPLOYER_PRIVATE_KEY as Hex | undefined;
if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('DEPLOYER_PRIVATE_KEY missing or malformed');
const account = privateKeyToAccount(key);
const amount = parseUnits(process.env.AMOUNT ?? '', 6);
if (amount <= 0n) throw new Error('AMOUNT must be a positive USDC amount');

const hyper = createPublicClient({ transport: http('https://rpc.hyperliquid.xyz/evm') });
const ely = createPublicClient({ transport: http('https://rpc.elysium.kinetiq.xyz', { retryCount: 8, retryDelay: 3000 }) });
const wallet = createWalletClient({ account, transport: http('https://rpc.hyperliquid.xyz/evm') });
if ((await hyper.getChainId()) !== 999) throw new Error('HyperEVM RPC is not chain 999');
if ((await ely.getChainId()) !== 99901) throw new Error('Elysium RPC is not chain 99901');

const ROUTER = parseAbi([
  'function getGateway(address token) view returns (address)',
  'function calculateL2TokenAddress(address token) view returns (address)',
  'function outboundTransfer(address token, address to, uint256 amount, uint256 maxGas, uint256 gasPriceBid, bytes data) payable returns (bytes)',
]);
const ERC20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address, address) view returns (uint256)',
  'function approve(address, uint256) returns (bool)',
]);

const gateway = await hyper.readContract({ address: ROUTER_HYPER, abi: ROUTER, functionName: 'getGateway', args: [USDC_HYPER] });
const l2 = await hyper.readContract({ address: ROUTER_HYPER, abi: ROUTER, functionName: 'calculateL2TokenAddress', args: [USDC_HYPER] });
if (l2.toLowerCase() !== USDC_ELYSIUM.toLowerCase()) throw new Error(`router maps USDC to ${l2}, expected ${USDC_ELYSIUM}`);
const [usdc, hype, elyBefore] = await Promise.all([
  hyper.readContract({ address: USDC_HYPER, abi: ERC20, functionName: 'balanceOf', args: [account.address] }),
  hyper.getBalance({ address: account.address }),
  ely.readContract({ address: USDC_ELYSIUM, abi: ERC20, functionName: 'balanceOf', args: [account.address] }),
]);
// The bid must be at least Elysium's base fee or the deposit is not executed by itself (it then
// waits as a ticket until someone redeems it, see redeem-retryable.ts). Bid twice the current price;
// whatever is not used is refunded on Elysium.
const GAS_PRICE_BID = (await ely.getGasPrice()) * 2n;
const value = MAX_SUBMISSION_COST + MAX_GAS * GAS_PRICE_BID;
console.log('[bridge] plan', {
  from: account.address, to: account.address, amount: `${formatUnits(amount, 6)} USDC`, gateway,
  usdcOnHyperEVM: formatUnits(usdc, 6), hypeOnHyperEVM: formatEther(hype), gasPriceBid: `${formatGwei(GAS_PRICE_BID)} gwei`, bridgeFee: `${formatEther(value)} HYPE (unused part refunded on Elysium)`,
  usdcOnElysiumBefore: formatUnits(elyBefore, 6),
});
if (usdc < amount) throw new Error('not enough USDC on HyperEVM');
if (hype < value + parseUnits('0.002', 18)) throw new Error('not enough HYPE on HyperEVM for the bridge fee and gas');
if (process.env.CONFIRM !== 'bridge') {
  console.log('[bridge] dry run only. Re-run with CONFIRM=bridge to bridge.');
  process.exit(0);
}

// approve exactly the amount to the gateway (not the router)
const allowance = await hyper.readContract({ address: USDC_HYPER, abi: ERC20, functionName: 'allowance', args: [account.address, gateway] });
if (allowance < amount) {
  const a = await wallet.writeContract({ address: USDC_HYPER, abi: ERC20, functionName: 'approve', args: [gateway, amount], chain: null });
  const r = await hyper.waitForTransactionReceipt({ hash: a });
  if (r.status !== 'success') throw new Error(`approve failed (${a})`);
  console.log('[bridge] approved', a);
}

const data = encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes' }], [MAX_SUBMISSION_COST, '0x']);
const tx = await wallet.writeContract({
  address: ROUTER_HYPER, abi: ROUTER, functionName: 'outboundTransfer',
  args: [USDC_HYPER, account.address, amount, MAX_GAS, GAS_PRICE_BID, data], value, chain: null,
});
const r = await hyper.waitForTransactionReceipt({ hash: tx });
if (r.status !== 'success') throw new Error(`outboundTransfer failed (${tx})`);
console.log('[bridge] deposit sent', tx);

// wait for the mint on Elysium
for (let i = 0; i < 60; i++) {
  await new Promise((res) => setTimeout(res, 10_000));
  const now = await ely.readContract({ address: USDC_ELYSIUM, abi: ERC20, functionName: 'balanceOf', args: [account.address] });
  if (now >= elyBefore + amount) {
    console.log(`[bridge] arrived on Elysium: ${formatUnits(now, 6)} USDC`);
    process.exit(0);
  }
}
console.log('[bridge] not on Elysium after 10 minutes; the deposit stays claimable, check the bridge page');
process.exit(3);
