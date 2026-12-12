import { parseAbi } from 'viem';

export const ESCROW_ABI = parseAbi([
  'function settle(uint256 taskId, address worker, bytes32 commitment, bytes32 resultHash, bytes signature)',
  'function refund(uint256 taskId)',
  'function cancel(uint256 taskId)',
  'function SETTLE_GRACE() view returns (uint64)',
  'function getTask(uint256 taskId) view returns ((address poster, uint64 deadline, uint16 feeBps, uint8 status, address token, uint32 commitCount, uint256 reward, bytes32 termsHash, address winner))',
]);

export const ERC20_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

export const WALLET_ABI = parseAbi([
  'function owner() view returns (address)',
  'function agent() view returns (address)',
  'function agentValidUntil() view returns (uint64)',
  'function guardian() view returns (address)',
  'function frozen() view returns (bool)',
  'function LOOSEN_DELAY() view returns (uint64)',
  'function withdraw(address token, uint256 amount)',
  'function setAgent(address agent, uint64 validUntil)',
  'function setGuardian(address guardian)',
  'function freeze()',
  'function unfreeze()',
  'function setCaps(address token, uint128 perTx, uint128 daily)',
  'function setRecipient(address recipient, bool allowed)',
  'function setCall(address target, bytes4 selector, bool allowed)',
  'function queue(bytes32 op)',
  'function cancel(bytes32 op)',
  'function opCaps(address token, uint128 perTx, uint128 daily) pure returns (bytes32)',
  'function opRecipient(address recipient) pure returns (bytes32)',
  'function opCall(address target, bytes4 selector) pure returns (bytes32)',
  'function opUnfreeze() view returns (bytes32)',
  'function queued(bytes32 op) view returns (uint64)',
  'function caps(address token) view returns (uint128 perTx, uint128 daily)',
  'function remainingToday(address token) view returns (uint256)',
  'function isRecipient(address) view returns (bool)',
  'function MAX_SESSION() view returns (uint64)',
]);

export const FACTORY_ABI = parseAbi([
  'struct Caps { uint128 perTx; uint128 daily; }',
  'struct CallPermission { address target; bytes4 selector; }',
  'struct InitialPolicy { address[] tokens; Caps[] caps; address[] recipients; CallPermission[] calls; }',
  'function create(address agent, uint64 agentValidUntil, address guardian, InitialPolicy policy, bytes32 salt) returns (address)',
  'event WalletCreated(address indexed wallet, address indexed owner, address indexed agent)',
]);
