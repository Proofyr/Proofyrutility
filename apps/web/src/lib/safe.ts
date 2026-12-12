// Pure helpers for driving a Safe 1.4.1 with on-chain approvals (approveHash), no off-chain signing.
import { concat, encodeFunctionData, encodePacked, pad, parseAbi, size, type Address, type Hex } from 'viem';

/** Safe 1.4.1 MultiSendCallOnly: batches plain calls, cannot delegatecall anything else */
export const MULTISEND_CALL_ONLY: Address = '0x9641d764fc13c8B624c04430C7356C1C7C8102e2';

export const SAFE_ABI = parseAbi([
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function nonce() view returns (uint256)',
  'function approvedHashes(address owner, bytes32 hash) view returns (uint256)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 nonce) view returns (bytes32)',
  'function approveHash(bytes32 hashToApprove)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
]);
const MULTISEND_ABI = parseAbi(['function multiSend(bytes transactions) payable']);

export interface SafeCall {
  to: Address;
  data: Hex;
}

/** One Safe transaction for the calls: a direct call, or a MultiSendCallOnly batch (delegatecall). */
export function safeTx(calls: SafeCall[]): { to: Address; data: Hex; operation: 0 | 1 } {
  const [only] = calls;
  if (calls.length === 1 && only) return { to: only.to, data: only.data, operation: 0 };
  const packed = concat(calls.map((c) => encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [0, c.to, 0n, BigInt(size(c.data)), c.data])));
  return { to: MULTISEND_CALL_ONLY, data: encodeFunctionData({ abi: MULTISEND_ABI, functionName: 'multiSend', args: [packed] }), operation: 1 };
}

/**
 * Signatures for execTransaction from owners that approved on-chain or are the sender (v = 1).
 * The Safe wants them sorted by owner address, ascending, and exactly `threshold` of them is enough.
 */
export function approvedSignatures(owners: Address[], threshold: number): Hex {
  const sorted = [...new Set(owners.map((o) => o.toLowerCase() as Address))].sort((x, y) => (BigInt(x) < BigInt(y) ? -1 : 1)).slice(0, threshold);
  if (sorted.length < threshold) throw new Error(`Need ${threshold} approvals, have ${sorted.length}.`);
  return concat(sorted.map((o) => concat([pad(o, { size: 32 }), pad('0x00', { size: 32 }), '0x01'])));
}
