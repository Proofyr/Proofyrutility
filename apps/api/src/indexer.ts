// Chain indexer. Reads TaskEscrow, ArbiterRegistry, GuardWalletFactory and every GuardWallet the
// factory created, and folds their events into SQLite.
//
// Reorg safety: only blocks at least `confirmations` behind head are indexed, and each chunk is
// applied in one DB transaction together with the cursor, so a crash never half-applies a range.
// The chain stays the source of truth: anything that moves money is re-read on-chain by the
// contracts themselves, never trusted from this database.

import { createPublicClient, http, parseAbi, parseEventLogs, getAddress, type Address, type Log, type PublicClient } from 'viem';
import { type Db, getMeta, setMeta, tx } from './db.ts';

export const ESCROW_EVENTS = parseAbi([
  'event TaskCreated(uint256 indexed taskId, address indexed poster, address indexed token, uint256 reward, uint64 deadline, bytes32 termsHash, uint16 feeBps)',
  'event Committed(uint256 indexed taskId, address indexed worker, bytes32 indexed commitment)',
  'event Awarded(uint256 indexed taskId, address indexed worker, address indexed arbiter, bytes32 commitment, bytes32 resultHash, uint256 payout, uint256 fee)',
  'event Refunded(uint256 indexed taskId, address indexed poster, uint256 amount, address triggeredBy)',
  'event Cancelled(uint256 indexed taskId, address indexed poster, uint256 amount)',
  'event TokenCapSet(address indexed token, uint256 cap)',
  'event FeeSet(uint16 feeBps)',
  'event FeeRecipientSet(address indexed recipient)',
  'event GuardianSet(address indexed guardian)',
  'event Paused(address indexed by)',
  'event Unpaused(address indexed by)',
  'event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner)',
  'event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)',
]);

export const REGISTRY_EVENTS = parseAbi([
  'event ArbiterProposed(address indexed signer, bytes32 indexed composeHash, uint64 activatesAt, string attestationURI)',
  'event ArbiterRevoked(address indexed signer, address indexed by)',
  'event GuardianSet(address indexed guardian)',
  'event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner)',
  'event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)',
]);

export const FACTORY_EVENTS = parseAbi(['event WalletCreated(address indexed wallet, address indexed owner, address indexed agent)']);

export const WALLET_EVENTS = parseAbi([
  'event AgentSet(address indexed agent, uint64 validUntil)',
  'event GuardianSet(address indexed guardian)',
  'event Frozen(address indexed by, uint64 freezeNonce)',
  'event Unfrozen(uint64 freezeNonce)',
  'event CapsSet(address indexed token, uint128 perTx, uint128 daily)',
  'event RecipientSet(address indexed recipient, bool allowed)',
  'event CallSet(address indexed target, bytes4 indexed selector, bool allowed)',
  'event Queued(bytes32 indexed op, uint64 readyAt)',
  'event QueueCancelled(bytes32 indexed op)',
  'event Paid(address indexed token, address indexed to, uint256 amount)',
  'event Executed(address indexed target, bytes4 indexed selector, uint256 value)',
  'event Withdrawn(address indexed token, uint256 amount)',
]);

/** Protocol-level changes shown in the public "what changed" feed. */
const ADMIN_EVENTS = new Set([
  'TokenCapSet', 'FeeSet', 'FeeRecipientSet', 'GuardianSet', 'Paused', 'Unpaused',
  'OwnershipTransferStarted', 'OwnershipTransferred', 'ArbiterProposed', 'ArbiterRevoked',
]);

type Kind = 'escrow' | 'registry' | 'factory' | 'wallet';
interface Decoded {
  kind: Kind;
  contract: Address;
  name: string;
  args: Record<string, unknown>;
  block: bigint;
  logIndex: number;
  tx: `0x${string}`;
}

export interface IndexerOptions {
  rpcUrl: string;
  escrow: Address;
  registry: Address;
  factory: Address;
  deployBlock: bigint;
  confirmations: bigint;
  logChunk: bigint;
}

/** RPC answers that mean "ask for fewer blocks" (wording differs per node) */
const TOO_BIG = /range|limit|too many|too large|exceed|more than|response size|timeout|timed out/i;
const errorText = (e: unknown): string => {
  const x = e as { shortMessage?: string; details?: string; message?: string };
  return [x?.shortMessage, x?.details, x?.message].filter(Boolean).join(' ');
};

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
const lc = (a: string) => a.toLowerCase();

export class Indexer {
  readonly client: PublicClient;
  private readonly o: IndexerOptions;
  private readonly db: Db;
  /** blocks per getLogs; halved when the RPC refuses a range, grown back after successes */
  private chunk: bigint;
  private head: bigint | null = null;
  private error: string | null = null;
  /** every GuardWallet the factory created, lower-case; loaded once, extended as WalletCreated is indexed */
  private wallets: Set<string> | null = null;

  constructor(db: Db, o: IndexerOptions, client?: PublicClient) {
    this.db = db;
    this.o = o;
    this.chunk = o.logChunk;
    this.client = client ?? createPublicClient({ transport: http(o.rpcUrl, { retryCount: 3, timeout: 20_000 }) });
  }

  /** Chain head seen by the last sync, or null before the first one. */
  lastHead(): bigint | null {
    return this.head;
  }

  /** Why the last sync stopped early (a short, fixed-form message), or null if it completed. */
  lastError(): string | null {
    return this.error;
  }

  /** Last fully indexed block. */
  cursor(): bigint {
    const v = getMeta(this.db, 'indexed_to');
    return v === null ? this.o.deployBlock - 1n : BigInt(v);
  }

  /** Index as far as the confirmed head allows. Returns the new cursor. */
  async sync(): Promise<bigint> {
    let head: bigint;
    try {
      head = await this.client.getBlockNumber({ cacheTime: 0 });
    } catch (e) {
      this.error = 'the RPC did not return the chain head';
      throw e;
    }
    this.head = head;
    const safe = head - this.o.confirmations;
    let from = this.cursor() + 1n;
    while (from <= safe) {
      const to = from + this.chunk - 1n < safe ? from + this.chunk - 1n : safe;
      try {
        await this.indexRange(from, to);
      } catch (e) {
        // a range the RPC will not serve (too many logs, too wide) is retried in halves
        if (this.chunk > 1n && TOO_BIG.test(errorText(e))) {
          this.chunk /= 2n;
          continue;
        }
        this.error = `indexing stopped at block ${from}`;
        throw e;
      }
      from = to + 1n;
      if (this.chunk < this.o.logChunk) this.chunk = this.chunk * 2n > this.o.logChunk ? this.o.logChunk : this.chunk * 2n;
    }
    this.error = null;
    return this.cursor();
  }

  private decode(kind: Kind, abi: readonly unknown[], logs: Log[]): Decoded[] {
    const parsed = parseEventLogs({ abi: abi as never, logs, strict: true }) as unknown as Array<Log & { eventName: string; args: Record<string, unknown> }>;
    return parsed.map((l) => ({
      kind,
      contract: getAddress(l.address),
      name: l.eventName,
      args: l.args,
      block: l.blockNumber!,
      logIndex: l.logIndex!,
      tx: l.transactionHash!,
    }));
  }

  private async indexRange(from: bigint, to: bigint): Promise<void> {
    const core = await this.client.getLogs({ address: [this.o.escrow, this.o.registry, this.o.factory], fromBlock: from, toBlock: to });
    const byAddr = (a: Address) => core.filter((l) => lc(l.address) === lc(a));
    const decoded: Decoded[] = [
      ...this.decode('escrow', ESCROW_EVENTS, byAddr(this.o.escrow)),
      ...this.decode('registry', REGISTRY_EVENTS, byAddr(this.o.registry)),
      ...this.decode('factory', FACTORY_EVENTS, byAddr(this.o.factory)),
    ];

    // wallets known so far plus wallets created in this range (their constructor events are in range too)
    this.wallets ??= new Set((this.db.prepare('SELECT address FROM wallets').all() as Array<{ address: string }>).map((r) => r.address));
    const created = decoded.filter((d) => d.name === 'WalletCreated').map((d) => lc(d.args.wallet as string));
    const walletAddrs = [...new Set([...this.wallets, ...created])].map((a) => getAddress(a));
    for (let i = 0; i < walletAddrs.length; i += 200) {
      const logs = await this.client.getLogs({ address: walletAddrs.slice(i, i + 200), fromBlock: from, toBlock: to });
      decoded.push(...this.decode('wallet', WALLET_EVENTS, logs));
    }

    decoded.sort((a, b) => (a.block === b.block ? a.logIndex - b.logIndex : a.block < b.block ? -1 : 1));

    const ts = new Map<bigint, number>();
    for (const b of new Set(decoded.map((d) => d.block))) {
      ts.set(b, Number((await this.client.getBlock({ blockNumber: b })).timestamp));
    }

    tx(this.db, () => {
      // pass 1: wallets must exist before their constructor events (emitted before WalletCreated) apply
      for (const d of decoded) if (d.name === 'WalletCreated') this.insertWallet(d);
      for (const d of decoded) this.apply(d, ts.get(d.block)!);
      setMeta(this.db, 'indexed_to', to.toString());
    });
    for (const a of created) this.wallets.add(a); // only once the range is committed
  }

  private insertWallet(d: Decoded): void {
    this.db
      .prepare('INSERT OR IGNORE INTO wallets(address, owner, agent, created_block) VALUES (?, ?, ?, ?)')
      .run(lc(d.args.wallet as string), lc(d.args.owner as string), lc(d.args.agent as string), Number(d.block));
  }

  private apply(d: Decoded, ts: number): void {
    const db = this.db;
    const admin = d.kind !== 'wallet' && ADMIN_EVENTS.has(d.name) ? 1 : 0;
    db.prepare('INSERT OR IGNORE INTO events(block, log_index, tx, contract, kind, name, args, ts, admin) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(Number(d.block), d.logIndex, d.tx, lc(d.contract), d.kind, d.name, json(d.args), ts, admin);

    const a = d.args;
    if (d.kind === 'escrow') {
      const id = (a.taskId as bigint | undefined)?.toString();
      switch (d.name) {
        case 'TaskCreated':
          db.prepare(`INSERT OR IGNORE INTO tasks(id, id_num, poster, token, reward, deadline, terms_hash, fee_bps, status, created_block, created_tx)
                      VALUES (?,?,?,?,?,?,?,?, 'open', ?, ?)`)
            .run(id!, Number(a.taskId), lc(a.poster as string), lc(a.token as string), (a.reward as bigint).toString(),
              Number(a.deadline), lc(a.termsHash as string), Number(a.feeBps), Number(d.block), d.tx);
          break;
        case 'Committed': {
          const r = db.prepare('INSERT OR IGNORE INTO commits(task_id, worker, commitment, block, log_index, tx) VALUES (?,?,?,?,?,?)')
            .run(id!, lc(a.worker as string), lc(a.commitment as string), Number(d.block), d.logIndex, d.tx);
          if (r.changes > 0) db.prepare('UPDATE tasks SET commit_count = commit_count + 1 WHERE id = ?').run(id!);
          break;
        }
        case 'Awarded':
          db.prepare("UPDATE tasks SET status = 'paid', winner = ?, payout = ?, fee = ?, closed_tx = ? WHERE id = ?")
            .run(lc(a.worker as string), (a.payout as bigint).toString(), (a.fee as bigint).toString(), d.tx, id!);
          break;
        case 'Refunded':
          db.prepare("UPDATE tasks SET status = 'refunded', closed_tx = ? WHERE id = ?").run(d.tx, id!);
          break;
        case 'Cancelled':
          db.prepare("UPDATE tasks SET status = 'cancelled', closed_tx = ? WHERE id = ?").run(d.tx, id!);
          break;
      }
    } else if (d.kind === 'wallet') {
      const w = lc(d.contract);
      switch (d.name) {
        case 'AgentSet':
          db.prepare('UPDATE wallets SET agent = ?, agent_valid_until = ? WHERE address = ?')
            .run(lc(a.agent as string), Number(a.validUntil), w);
          break;
        case 'GuardianSet':
          db.prepare('UPDATE wallets SET guardian = ? WHERE address = ?').run(lc(a.guardian as string), w);
          break;
        case 'Frozen':
          db.prepare('UPDATE wallets SET frozen = 1 WHERE address = ?').run(w);
          break;
        case 'Unfrozen':
          db.prepare('UPDATE wallets SET frozen = 0 WHERE address = ?').run(w);
          break;
      }
    }
  }
}
