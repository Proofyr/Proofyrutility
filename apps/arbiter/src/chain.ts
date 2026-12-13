// Read-only view of TaskEscrow. The arbiter never sends transactions and holds no funds.
//
// Every decision reads the chain at ONE block (a snapshot): the task, the clock and the commit
// logs all come from the same block, so they can never disagree. Commit logs are scanned once,
// incrementally and in pages, for all tasks together, and a task's logs must add up to the
// commitCount the contract reports, so a truncated RPC answer can never hide an earlier commit.

import { createPublicClient, http, parseAbi, parseAbiItem, type Address, type Hex, type PublicClient } from 'viem';

export const ESCROW_ABI = parseAbi([
  'function getTask(uint256 taskId) view returns ((address poster, uint64 deadline, uint16 feeBps, uint8 status, address token, uint32 commitCount, uint256 reward, bytes32 termsHash, address winner))',
  'function hasCommitted(uint256 taskId, address worker, bytes32 commitment) view returns (bool)',
  'function SETTLE_GRACE() view returns (uint64)',
  'function commitsBy(uint256 taskId, address worker) view returns (uint8)',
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
  commitCount: number;
}

export interface CommitRef {
  worker: Address;
  commitment: Hex;
  blockNumber: bigint;
  logIndex: number;
}

/** One block: all reads of a decision are made at it. */
export interface ChainSnapshot {
  block: bigint;
  /** that block's timestamp, the same clock the contract uses */
  time: bigint;
}

export interface EscrowView {
  snapshot(): Promise<ChainSnapshot>;
  getTask(taskId: bigint, at?: ChainSnapshot): Promise<OnchainTask>;
  hasCommitted(taskId: bigint, worker: Address, commitment: Hex): Promise<boolean>;
  /** how many commits `worker` made on the task (cheap check before any decryption) */
  commitsBy(taskId: bigint, worker: Address): Promise<number>;
  /** commits for a task in on-chain order (block, then log index), complete up to `at` */
  commitsInOrder(taskId: bigint, at: ChainSnapshot, expectedCount: number): Promise<CommitRef[]>;
  /** escrow's settle grace in seconds */
  settleGrace(): Promise<bigint>;
}

export class IncompleteLogsError extends Error {}

const MAX_RANGE = 50_000n;
const MIN_RANGE = 500n;

export class ViemEscrowView implements EscrowView {
  readonly client: PublicClient;
  readonly escrow: Address;
  readonly fromBlock: bigint;
  private scannedTo: bigint;
  private commits = new Map<string, CommitRef[]>();
  private scanning: Promise<void> | null = null;
  private grace: bigint | null = null;

  constructor(rpcUrl: string, escrow: Address, fromBlock: bigint) {
    this.client = createPublicClient({ transport: http(rpcUrl, { retryCount: 3, timeout: 15_000 }) });
    this.escrow = escrow;
    this.fromBlock = fromBlock;
    this.scannedTo = fromBlock - 1n;
  }

  async snapshot(): Promise<ChainSnapshot> {
    const b = await this.client.getBlock({ blockTag: 'latest' });
    return { block: b.number!, time: b.timestamp };
  }

  async getTask(taskId: bigint, at?: ChainSnapshot): Promise<OnchainTask> {
    const t = await this.client.readContract({
      address: this.escrow, abi: ESCROW_ABI, functionName: 'getTask', args: [taskId], ...(at ? { blockNumber: at.block } : {}),
    });
    return {
      poster: t.poster, deadline: t.deadline, status: t.status, token: t.token, reward: t.reward,
      termsHash: t.termsHash, winner: t.winner, commitCount: Number(t.commitCount),
    };
  }

  hasCommitted(taskId: bigint, worker: Address, commitment: Hex): Promise<boolean> {
    return this.client.readContract({ address: this.escrow, abi: ESCROW_ABI, functionName: 'hasCommitted', args: [taskId, worker, commitment] });
  }

  async commitsBy(taskId: bigint, worker: Address): Promise<number> {
    return Number(await this.client.readContract({ address: this.escrow, abi: ESCROW_ABI, functionName: 'commitsBy', args: [taskId, worker] }));
  }

  async settleGrace(): Promise<bigint> {
    this.grace ??= await this.client.readContract({ address: this.escrow, abi: ESCROW_ABI, functionName: 'SETTLE_GRACE' });
    return this.grace;
  }

  /** Scan Committed logs of every task up to `to`, in pages that shrink when the RPC refuses a range. */
  private async scanTo(to: bigint): Promise<void> {
    while (this.scanning) await this.scanning;
    if (this.scannedTo >= to) return;
    this.scanning = (async () => {
      let from = this.scannedTo + 1n;
      let range = MAX_RANGE;
      while (from <= to) {
        const end = from + range - 1n < to ? from + range - 1n : to;
        let logs;
        try {
          logs = await this.client.getLogs({ address: this.escrow, event: COMMITTED_EVENT, fromBlock: from, toBlock: end });
        } catch (e) {
          if (range > MIN_RANGE) {
            range /= 2n;
            continue;
          }
          throw e;
        }
        for (const l of logs) {
          const id = l.args.taskId!.toString();
          const list = this.commits.get(id) ?? [];
          list.push({ worker: l.args.worker!, commitment: l.args.commitment!, blockNumber: l.blockNumber, logIndex: l.logIndex });
          this.commits.set(id, list);
        }
        this.scannedTo = end;
        from = end + 1n;
      }
    })();
    try {
      await this.scanning;
    } finally {
      this.scanning = null;
    }
  }

  /** Fetch one task's Committed logs again, by its indexed taskId topic, in shrinking pages. */
  private async scanTask(taskId: bigint, to: bigint): Promise<CommitRef[]> {
    const out: CommitRef[] = [];
    let from = this.fromBlock;
    let range = MAX_RANGE;
    while (from <= to) {
      const end = from + range - 1n < to ? from + range - 1n : to;
      let logs;
      try {
        logs = await this.client.getLogs({ address: this.escrow, event: COMMITTED_EVENT, args: { taskId }, fromBlock: from, toBlock: end });
      } catch (e) {
        if (range > MIN_RANGE) {
          range /= 2n;
          continue;
        }
        throw e;
      }
      for (const l of logs) out.push({ worker: l.args.worker!, commitment: l.args.commitment!, blockNumber: l.blockNumber, logIndex: l.logIndex });
      from = end + 1n;
    }
    return out;
  }

  /** logs up to block `at`, in on-chain order, each log once */
  private static ordered(list: CommitRef[], at: bigint): CommitRef[] {
    const sorted = list
      .filter((c) => c.blockNumber <= at)
      .sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
    // dedupe (a page retried after a partial failure must not count a log twice)
    const seen = new Set<string>();
    return sorted.filter((c) => {
      const k = `${c.blockNumber}:${c.logIndex}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  async commitsInOrder(taskId: bigint, at: ChainSnapshot, expectedCount: number): Promise<CommitRef[]> {
    await this.scanTo(at.block);
    const id = taskId.toString();
    let out = ViemEscrowView.ordered(this.commits.get(id) ?? [], at.block);
    if (out.length !== expectedCount) {
      // The shared scan missed logs of this task (a lagging or truncating RPC): fetch this
      // task's logs again on their own and keep them, rather than decide on a partial list.
      const cached = this.commits.get(id) ?? [];
      out = ViemEscrowView.ordered([...cached, ...(await this.scanTask(taskId, at.block))], at.block);
      this.commits.set(id, [...out, ...cached.filter((c) => c.blockNumber > at.block)]);
      if (out.length !== expectedCount) throw new IncompleteLogsError(`task ${taskId}: ${out.length} commit logs, but the contract counts ${expectedCount}`);
    }
    return out;
  }
}
