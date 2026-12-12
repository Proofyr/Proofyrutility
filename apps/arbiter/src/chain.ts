// Read-only view of TaskEscrow. The arbiter never sends transactions and holds no funds.

import { createPublicClient, http, parseAbi, parseAbiItem, type Address, type Hex, type PublicClient } from 'viem';

export const ESCROW_ABI = parseAbi([
  'function getTask(uint256 taskId) view returns ((address poster, uint64 deadline, uint16 feeBps, uint8 status, address token, uint32 commitCount, uint256 reward, bytes32 termsHash, address winner))',
  'function hasCommitted(uint256 taskId, address worker, bytes32 commitment) view returns (bool)',
  'function SETTLE_GRACE() view returns (uint64)',
]);
export const COMMITTED_EVENT = parseAbiItem('event Committed(uint256 indexed taskId, address indexed worker, bytes32 indexed commitment)');

export const TaskStatus = { None: 0, Open: 1, Paid: 2, Refunded: 3, Cancelled: 4 } as const;

export interface OnchainTask {
  poster: Address;
  deadline: bigint;
  status: number;
  token: Address;
  reward: bigint;
  termsHash: Hex;
  winner: Address;
}

export interface CommitRef {
  worker: Address;
  commitment: Hex;
  blockNumber: bigint;
  logIndex: number;
}

export interface EscrowView {
  getTask(taskId: bigint): Promise<OnchainTask>;
  hasCommitted(taskId: bigint, worker: Address, commitment: Hex): Promise<boolean>;
  /** commits for a task in on-chain order (block, then log index) */
  commitsInOrder(taskId: bigint): Promise<CommitRef[]>;
  /** latest block timestamp, the same clock the contract uses */
  now(): Promise<bigint>;
}

export class ViemEscrowView implements EscrowView {
  readonly client: PublicClient;
  readonly escrow: Address;
  readonly fromBlock: bigint;

  constructor(rpcUrl: string, escrow: Address, fromBlock: bigint) {
    this.client = createPublicClient({ transport: http(rpcUrl, { retryCount: 3, timeout: 15_000 }) });
    this.escrow = escrow;
    this.fromBlock = fromBlock;
  }

  async getTask(taskId: bigint): Promise<OnchainTask> {
    const t = await this.client.readContract({ address: this.escrow, abi: ESCROW_ABI, functionName: 'getTask', args: [taskId] });
    return { poster: t.poster, deadline: t.deadline, status: t.status, token: t.token, reward: t.reward, termsHash: t.termsHash, winner: t.winner };
  }

  hasCommitted(taskId: bigint, worker: Address, commitment: Hex): Promise<boolean> {
    return this.client.readContract({ address: this.escrow, abi: ESCROW_ABI, functionName: 'hasCommitted', args: [taskId, worker, commitment] });
  }

  async commitsInOrder(taskId: bigint): Promise<CommitRef[]> {
    const logs = await this.client.getLogs({
      address: this.escrow,
      event: COMMITTED_EVENT,
      args: { taskId },
      fromBlock: this.fromBlock,
      toBlock: 'latest',
    });
    return logs
      .map((l) => ({ worker: l.args.worker!, commitment: l.args.commitment!, blockNumber: l.blockNumber, logIndex: l.logIndex }))
      .sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
  }

  async now(): Promise<bigint> {
    return (await this.client.getBlock({ blockTag: 'latest' })).timestamp;
  }
}
