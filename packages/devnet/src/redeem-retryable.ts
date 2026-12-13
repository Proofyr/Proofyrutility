// Execute a bridge deposit ticket on Elysium that did not run by itself (for example because the
// gas price bid was below Elysium's base fee). Anyone may redeem a ticket; it pays out to the
// recipient named in the deposit, never to the caller.
//
//   TICKET=0x... node packages/devnet/src/redeem-retryable.ts                 -> checks the ticket
//   TICKET=0x... CONFIRM=redeem node packages/devnet/src/redeem-retryable.ts  -> redeems it
//
// Env: DEPLOYER_PRIVATE_KEY (pays the Elysium gas), TICKET.

import { createPublicClient, createWalletClient, formatUnits, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const ARB_RETRYABLE_TX: Address = '0x000000000000000000000000000000000000006E';
const USDC_ELYSIUM: Address = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65';
const RETRYABLE = parseAbi([
  'function getTimeout(bytes32 ticketId) view returns (uint256)',
  'function getBeneficiary(bytes32 ticketId) view returns (address)',
  'function redeem(bytes32 ticketId) returns (bytes32)',
]);
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);

const key = process.env.DEPLOYER_PRIVATE_KEY as Hex | undefined;
if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('DEPLOYER_PRIVATE_KEY missing or malformed');
const ticket = process.env.TICKET as Hex | undefined;
if (!ticket || !/^0x[0-9a-fA-F]{64}$/.test(ticket)) throw new Error('TICKET must be a 32-byte hex id');
const account = privateKeyToAccount(key);
const pub = createPublicClient({ transport: http('https://rpc.elysium.kinetiq.xyz', { retryCount: 8, retryDelay: 3000 }) });
if ((await pub.getChainId()) !== 99901) throw new Error('RPC is not Elysium');

const timeout = await pub.readContract({ address: ARB_RETRYABLE_TX, abi: RETRYABLE, functionName: 'getTimeout', args: [ticket] });
const beneficiary = await pub.readContract({ address: ARB_RETRYABLE_TX, abi: RETRYABLE, functionName: 'getBeneficiary', args: [ticket] });
const before = await pub.readContract({ address: USDC_ELYSIUM, abi: ERC20, functionName: 'balanceOf', args: [account.address] });
console.log('[redeem] ticket', ticket, 'expires', new Date(Number(timeout) * 1000).toISOString(), 'beneficiary', beneficiary, 'USDC before', formatUnits(before, 6));
if (process.env.CONFIRM !== 'redeem') {
  console.log('[redeem] check only. Re-run with CONFIRM=redeem to redeem.');
  process.exit(0);
}
const wallet = createWalletClient({ account, transport: http('https://rpc.elysium.kinetiq.xyz', { retryCount: 8, retryDelay: 3000 }) });
const hash = await wallet.writeContract({ address: ARB_RETRYABLE_TX, abi: RETRYABLE, functionName: 'redeem', args: [ticket], chain: null, gas: 1_500_000n });
const r = await pub.waitForTransactionReceipt({ hash });
console.log('[redeem] tx', hash, r.status);
const after = await pub.readContract({ address: USDC_ELYSIUM, abi: ERC20, functionName: 'balanceOf', args: [account.address] });
console.log('[redeem] USDC after', formatUnits(after, 6));
if (r.status !== 'success' || after <= before) process.exit(1);
