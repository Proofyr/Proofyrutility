// ProofyrClient: everything an agent needs to take part in Proofyr safely, in one place.
//
// Trust model:
// - The API is a convenience for reading. Money facts (task status, terms hash, commits) are
//   re-checked on-chain, and the arbiter's seal key comes only from a verified TEE attestation.
// - The private key held here is a SESSION key. It can only act through the GuardWallet, whose
//   caps, whitelist and freeze switch are enforced on-chain. It can never withdraw funds.
// - Solutions are sealed locally to the arbiter's TEE key; nobody in between can read them.

import { createHash, randomBytes } from 'node:crypto';
import {
  createPublicClient, createWalletClient, encodeFunctionData, getAddress, hexToBytes, http, parseAbi, toFunctionSelector,
  type Address, type Chain, type Hex, type PublicClient, type WalletClient,
} from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import {
  commitmentOf, sealJson, solutionHash, submissionContext, termsHash, validateSolution, validateTerms, verifyArbiter,
  type SolutionV1, type TaskTerms, type VerifyOptions,
} from '@proofyr/core';
import { resolveArbiter, type ApiConfig, type ResolvedArbiter } from './arbiter.ts';
import { StateStore, type Attempt, type State, type TaskState } from './state.ts';

export const ESCROW_ABI = parseAbi([
  'function commit(uint256 taskId, bytes32 commitment)',
  'function settle(uint256 taskId, address worker, bytes32 commitment, bytes32 resultHash, bytes signature)',
  'function getTask(uint256 taskId) view returns ((address poster, uint64 deadline, uint16 feeBps, uint8 status, address token, uint32 commitCount, uint256 reward, bytes32 termsHash, address winner))',
  'function hasCommitted(uint256 taskId, address worker, bytes32 commitment) view returns (bool)',
  'function MAX_COMMITS_PER_WORKER() view returns (uint256)',
]);
export const WALLET_ABI = parseAbi([
  'function execute(address target, uint256 value, bytes data) returns (bytes)',
  'function agent() view returns (address)',
  'function owner() view returns (address)',
  'function agentValidUntil() view returns (uint64)',
  'function frozen() view returns (bool)',
  'function isCallAllowed(address target, bytes4 selector) view returns (bool)',
]);
const ERC20_ABI = parseAbi(['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)', 'function symbol() view returns (string)']);

/** on-chain TaskEscrow status codes */
export const TASK_STATUS = ['none', 'open', 'paid', 'refunded', 'cancelled'] as const;
export type TaskStatus = (typeof TASK_STATUS)[number];

/** A reason to never touch this task again (bad terms, closed task, commit limit reached). */
export class PermanentError extends Error {}
/** The solution breaks the task's rules (paths outside `editable`, size limits, bad encoding). */
export class InvalidSolutionError extends Error {}

export interface ProofyrClientOptions {
  apiUrl: string;
  rpcUrl: string;
  chainId: number;
  /** the agent's session key (bounded by the GuardWallet) */
  sessionKey: Hex;
  /** the GuardWallet the session key drives; rewards are paid here */
  wallet: Address;
  stateDir: string;
  /** local devnets only: read the seal key from a dev arbiter that cannot attest */
  trustDevArbiter?: boolean;
  fetchImpl?: typeof fetch;
  publicClient?: PublicClient;
  chain?: Chain;
  log?: (msg: string) => void;
  verifyOptions?: VerifyOptions;
}

export interface TaskSummary {
  id: string;
  title: string | null;
  status: string;
  token: string;
  reward: string;
  deadline: number;
  commitCount: number;
  hasTerms: boolean;
  winner: string | null;
  [k: string]: unknown;
}

export interface OnchainTask {
  poster: Address;
  deadline: bigint;
  feeBps: number;
  status: number;
  token: Address;
  commitCount: number;
  reward: bigint;
  termsHash: Hex;
  winner: Address;
}

export interface SubmitResult {
  taskId: string;
  commitment: Hex;
  txHash?: Hex;
  attempt: number;
  /** false if the commit landed but the sealed reveal could not be delivered yet; sync() re-sends it */
  revealed: boolean;
}

export type SyncEvent =
  | { taskId: string; event: 'won'; txHash?: Hex }
  | { taskId: string; event: 'lost' | 'failed-tests' | 'ended-without-winner' | 'reveal-resent' | 'commit-recovered' | 'commit-not-found' }
  | { taskId: string; event: 'error'; message: string };

export class ProofyrClient {
  readonly wallet: Address;
  readonly agent: Address;
  readonly chainId: number;
  private readonly o: ProofyrClientOptions;
  private readonly f: typeof fetch;
  private readonly pub: PublicClient;
  private readonly walletClient: WalletClient;
  private readonly account: PrivateKeyAccount;
  private readonly log: (msg: string) => void;
  private readonly store: StateStore;
  private readonly busy = new Set<string>();
  private escrowAddr: Address | null = null;
  private maxCommits: number | null = null;
  private seal: { arbiter: ResolvedArbiter; checkedAt: number } | null = null;

  constructor(o: ProofyrClientOptions) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(o.sessionKey)) throw new Error('sessionKey must be a 32-byte hex private key');
    this.o = { ...o, apiUrl: o.apiUrl.replace(/\/+$/, '') };
    this.f = o.fetchImpl ?? fetch;
    this.log = o.log ?? (() => {});
    this.account = privateKeyToAccount(o.sessionKey);
    this.agent = this.account.address;
    this.wallet = getAddress(o.wallet);
    this.chainId = o.chainId;
    const transport = http(o.rpcUrl, { retryCount: 3, timeout: 30_000 });
    this.pub = o.publicClient ?? createPublicClient({ transport });
    this.walletClient = createWalletClient({ account: this.account, chain: o.chain, transport });
    this.store = new StateStore(o.stateDir);
  }

  // ------------------------------------------------------------------ plumbing

  private async api<T>(path: string, body?: unknown): Promise<{ status: number; json: T }> {
    const r = await this.f(`${this.o.apiUrl}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    let json: unknown;
    try {
      json = await r.json();
    } catch {
      json = {};
    }
    return { status: r.status, json: json as T };
  }

  private async apiOk<T>(path: string): Promise<T> {
    const r = await this.api<T & { error?: string }>(path);
    if (r.status !== 200) throw new Error(`API ${path}: HTTP ${r.status} ${r.json.error ?? ''}`.trim());
    return r.json;
  }

  get escrow(): Address {
    if (!this.escrowAddr) throw new Error('call preflight() first');
    return this.escrowAddr;
  }

  /** Startup checks: the key really drives this wallet, the wallet is usable, chain ids agree. */
  async preflight(): Promise<{ escrow: Address; wallet: Address; agent: Address; owner: Address; agentValidUntil: number; frozen: boolean }> {
    const chainId = await this.pub.getChainId();
    if (chainId !== this.chainId) throw new Error(`RPC chain ${chainId} != expected chain ${this.chainId}`);
    const cfg = await this.apiOk<{ chainId: number; escrow: Address }>('/config');
    if (cfg.chainId !== this.chainId) throw new Error('API serves a different chain');
    const escrow = getAddress(cfg.escrow);
    const read = <T>(functionName: 'agent' | 'owner' | 'agentValidUntil' | 'frozen') =>
      this.pub.readContract({ address: this.wallet, abi: WALLET_ABI, functionName }) as Promise<T>;
    const [agent, owner, until, frozen, maxCommits] = await Promise.all([
      read<Address>('agent'), read<Address>('owner'), read<bigint>('agentValidUntil'), read<boolean>('frozen'),
      this.pub.readContract({ address: escrow, abi: ESCROW_ABI, functionName: 'MAX_COMMITS_PER_WORKER' }),
    ]);
    if (getAddress(agent) !== this.agent) throw new Error('the session key is not the agent of this GuardWallet');
    if (frozen) throw new Error('GuardWallet is frozen by its owner');
    const canCommit = await this.pub.readContract({
      address: this.wallet, abi: WALLET_ABI, functionName: 'isCallAllowed',
      args: [escrow, toFunctionSelector('commit(uint256,bytes32)')],
    });
    if (!canCommit) throw new Error('GuardWallet does not allow commit() on this escrow; the owner must whitelist it');
    const left = Number(until) - Math.floor(Date.now() / 1000);
    if (left <= 0) throw new Error('session key has expired; ask the owner to rotate it');
    if (left < 3600) this.log(`warning: session key expires in ${left}s; ask the owner to rotate it`);
    this.escrowAddr = escrow;
    this.maxCommits = Number(maxCommits);
    return { escrow, wallet: this.wallet, agent: this.agent, owner: getAddress(owner), agentValidUntil: Number(until), frozen };
  }

  async ensureReady(): Promise<void> {
    if (!this.escrowAddr) await this.preflight();
  }

  /**
   * The arbiter's seal key, taken only from a verified attestation (fresh nonce, genuine TDX,
   * key bound to the quote). The API is never trusted for this.
   */
  private async sealKey(): Promise<Uint8Array> {
    return (await this.arbiter()).sealPublicKey;
  }

  /**
   * The arbiter submissions are sealed to: attested (on real chains) AND registered on-chain with
   * the same code, not revoked. Cached for 10 minutes. The API is never trusted for this.
   */
  async arbiter(fresh = false): Promise<ResolvedArbiter> {
    if (!fresh && this.seal && Date.now() - this.seal.checkedAt < 10 * 60_000) return this.seal.arbiter;
    const config = await this.apiOk<ApiConfig>('/config');
    const arbiter = await resolveArbiter({ config, pub: this.pub, trustDevArbiter: this.o.trustDevArbiter, fetchImpl: this.o.fetchImpl, verifyOptions: this.o.verifyOptions });
    this.seal = { arbiter, checkedAt: Date.now() };
    return arbiter;
  }

  /** Check the arbiter right now, exactly as a submission would. Throws if it cannot be trusted. */
  async verifyArbiterNow(): Promise<{ mode: ResolvedArbiter['mode']; signer: Address; active: boolean; activatesAt: string; sealKeyFingerprint: string }> {
    const a = await this.arbiter(true);
    const fp = createHash('sha256').update(a.sealPublicKey).digest('hex').slice(0, 16);
    return { mode: a.mode, signer: a.signer, active: a.active, activatesAt: new Date(a.activatesAt * 1000).toISOString(), sealKeyFingerprint: fp };
  }

  /** The API's own periodic arbiter check (informational; submissions verify independently). */
  arbiterStatus(): Promise<Record<string, unknown>> {
    return this.apiOk('/arbiter');
  }

  // ------------------------------------------------------------------ reading

  async chainTime(): Promise<number> {
    return Number((await this.pub.getBlock({ blockTag: 'latest' })).timestamp);
  }

  listTasks(q: { status?: 'open' | 'paid' | 'refunded' | 'cancelled'; limit?: number; worker?: Address; before?: string } = {}): Promise<{ tasks: TaskSummary[]; next: string | null }> {
    const p = new URLSearchParams();
    if (q.status) p.set('status', q.status);
    if (q.limit) p.set('limit', String(q.limit));
    if (q.worker) p.set('worker', q.worker);
    if (q.before) p.set('before', q.before);
    const qs = p.toString();
    return this.apiOk(`/tasks${qs ? `?${qs}` : ''}`);
  }

  /** The API's view of a task (indexed data + posted terms). Unverified: use verifiedTerms() before acting. */
  getTask(taskId: bigint | string): Promise<TaskSummary & { terms: unknown; termsHash: Hex; commits: unknown[] }> {
    return this.apiOk(`/tasks/${BigInt(taskId)}`);
  }

  /** Live trust facts read from chain by the API: funds locked, refund time, arbiter verification. */
  trust(taskId: bigint | string): Promise<Record<string, unknown>> {
    return this.apiOk(`/tasks/${BigInt(taskId)}/trust`);
  }

  async onchainTask(taskId: bigint): Promise<OnchainTask> {
    await this.ensureReady();
    return (await this.pub.readContract({ address: this.escrow, abi: ESCROW_ABI, functionName: 'getTask', args: [taskId] })) as OnchainTask;
  }

  /**
   * Task terms that are safe to act on: schema-validated, hashed and matched against the hash the
   * escrow locked on-chain, and bound to this deployment. Task text is still untrusted input.
   */
  async verifiedTerms(taskId: bigint | string): Promise<{ terms: TaskTerms; onchain: OnchainTask }> {
    const id = BigInt(taskId);
    await this.ensureReady();
    const [detail, onchain] = await Promise.all([this.getTask(id), this.onchainTask(id)]);
    if (onchain.status === 0) throw new PermanentError('task does not exist on-chain');
    if (detail.terms == null) throw new Error('terms not published yet');
    let terms: TaskTerms;
    try {
      terms = validateTerms(detail.terms);
    } catch (e) {
      throw new PermanentError(`invalid terms: ${(e as Error).message}`);
    }
    if (termsHash(terms).toLowerCase() !== onchain.termsHash.toLowerCase()) throw new PermanentError('terms do not match the on-chain hash');
    if (terms.chainId !== this.chainId || getAddress(terms.escrow) !== this.escrow) throw new PermanentError('terms are for another deployment');
    return { terms, onchain };
  }

  // ------------------------------------------------------------------ submitting

  /** Attempts that reached the chain (they count against the escrow's per-worker commit limit). */
  private committedAttempts(st: TaskState): number {
    return st.attempts.filter((a) => a.state === 'submitted' || a.state === 'settled' || a.state === 'lost').length;
  }

  /**
   * Validate -> seal to the verified arbiter key -> save -> commit through the GuardWallet ->
   * reveal. Commit order on-chain decides the winner, and nobody can read the solution before
   * the reveal window, so nobody can copy it.
   */
  async submitSolution(taskId: bigint | string, solution: unknown): Promise<SubmitResult> {
    const id = BigInt(taskId);
    const key = id.toString();
    if (this.busy.has(key)) throw new Error('a submission for this task is already in progress');
    this.busy.add(key);
    try {
      await this.ensureReady();
      const st = this.store.get(key);
      if (st.attempts.some((a) => a.state === 'settled')) throw new PermanentError('this wallet already won this task');
      if (st.attempts.some((a) => a.state === 'committing' || a.state === 'submitted')) {
        throw new Error('an earlier attempt is still waiting for its verdict; call sync() and try again once it is judged');
      }
      if (this.committedAttempts(st) >= this.maxCommits!) throw new PermanentError(`commit limit reached (${this.maxCommits} per wallet per task)`);

      const [{ terms, onchain }, frozen, until, now] = await Promise.all([
        this.verifiedTerms(id),
        this.pub.readContract({ address: this.wallet, abi: WALLET_ABI, functionName: 'frozen' }),
        this.pub.readContract({ address: this.wallet, abi: WALLET_ABI, functionName: 'agentValidUntil' }),
        this.chainTime(),
      ]);
      // not permanent for the task: the owner may unfreeze or rotate the key
      if (frozen) throw new Error('GuardWallet is frozen by its owner');
      if (Number(until) <= now) throw new Error('session key has expired; ask the owner to rotate it');
      if (onchain.status !== 1) throw new PermanentError(`task is ${TASK_STATUS[onchain.status] ?? 'closed'}`);
      if (now >= Number(onchain.deadline) - 60) throw new PermanentError('deadline has passed or is too close');

      let sol: SolutionV1;
      try {
        sol = validateSolution(solution, terms);
      } catch (e) {
        throw new InvalidSolutionError(`solution rejected before submitting: ${(e as Error).message}`);
      }

      // Seal and persist BEFORE committing: if we crash after the commit lands, the saved salt and
      // sealed box still let us reveal it.
      const salt = `0x${randomBytes(32).toString('hex')}` as Hex;
      const commitment = commitmentOf(id, this.wallet, solutionHash(sol), salt);
      const sealed = sealJson(await this.sealKey(), sol, submissionContext(this.chainId, this.escrow, id, this.wallet));
      const attempt: Attempt = { commitment, salt, sealed, state: 'committing', at: Date.now() };
      st.attempts.push(attempt);
      this.store.save();

      const data = encodeFunctionData({ abi: ESCROW_ABI, functionName: 'commit', args: [id, commitment] });
      try {
        const hash = await this.walletClient.writeContract({
          address: this.wallet, abi: WALLET_ABI, functionName: 'execute', args: [this.escrow, 0n, data],
          account: this.account, chain: this.walletClient.chain ?? null,
        });
        attempt.txHash = hash;
        this.store.save();
        const rcpt = await this.pub.waitForTransactionReceipt({ hash });
        if (rcpt.status !== 'success') throw new Error('commit transaction reverted');
      } catch (e) {
        // the tx may still have landed; settle that question on-chain before dropping the attempt
        if (!(await this.isCommitted(id, commitment))) {
          st.attempts.pop();
          this.store.save();
          throw e;
        }
      }
      attempt.state = 'submitted';
      this.store.save();

      let revealed = true;
      try {
        await this.reveal(id, attempt);
      } catch (e) {
        revealed = false; // sync() re-sends it; the commit already secured our place in line
        this.log(`task ${key}: reveal not delivered yet (${(e as Error).message})`);
      }
      this.log(`task ${key}: committed${revealed ? ' and revealed' : ''} (attempt ${st.attempts.length})`);
      return { taskId: key, commitment, txHash: attempt.txHash, attempt: st.attempts.length, revealed };
    } finally {
      this.busy.delete(key);
    }
  }

  private isCommitted(taskId: bigint, commitment: Hex): Promise<boolean> {
    return this.pub.readContract({ address: this.escrow, abi: ESCROW_ABI, functionName: 'hasCommitted', args: [taskId, this.wallet, commitment] });
  }

  private async reveal(taskId: bigint, a: Attempt): Promise<void> {
    const sub = await this.api<{ error?: string }>(`/tasks/${taskId}/submissions`, { worker: this.wallet, salt: a.salt, sealed: a.sealed });
    if (sub.status !== 202) throw new Error(`submission refused: HTTP ${sub.status} ${sub.json.error ?? ''}`.trim());
  }

  // ------------------------------------------------------------------ following up

  /**
   * Follow up on every pending attempt: recover interrupted commits, re-send lost reveals, record
   * verdicts, and settle awards won by this wallet (the reward goes to the GuardWallet).
   */
  async sync(): Promise<SyncEvent[]> {
    await this.ensureReady();
    const events: SyncEvent[] = [];
    for (const [id, st] of this.store.entries()) {
      if (this.busy.has(id)) continue;
      try {
        await this.syncTask(id, st, events);
      } catch (e) {
        events.push({ taskId: id, event: 'error', message: (e as Error).message.slice(0, 300) });
      }
    }
    return events;
  }

  private async syncTask(id: string, st: TaskState, events: SyncEvent[]): Promise<void> {
    // recover an attempt interrupted between saving and the commit receipt
    for (const a of st.attempts.filter((x) => x.state === 'committing')) {
      const landed = await this.isCommitted(BigInt(id), a.commitment);
      a.state = landed ? 'submitted' : 'gave-up';
      this.store.save();
      events.push({ taskId: id, event: landed ? 'commit-recovered' : 'commit-not-found' });
    }
    const pending = st.attempts.find((a) => a.state === 'submitted');
    if (!pending) return;

    const onchain = await this.onchainTask(BigInt(id));
    const status = TASK_STATUS[onchain.status];
    if (status === 'paid') {
      const won = getAddress(onchain.winner) === this.wallet;
      pending.state = won ? 'settled' : 'lost';
      this.store.save();
      events.push({ taskId: id, event: won ? 'won' : 'lost' });
      return;
    }
    if (status === 'refunded' || status === 'cancelled') {
      pending.state = 'gave-up';
      this.store.save();
      events.push({ taskId: id, event: 'ended-without-winner' });
      return;
    }

    const judging = await this.api<{ submissions?: Array<{ commitment: string; status: string }> }>(`/tasks/${id}/judging`);
    const mine = judging.json.submissions?.find((s) => s.commitment.toLowerCase() === pending.commitment.toLowerCase());
    if (!mine && pending.sealed) {
      // the arbiter never received our reveal (e.g. network failure): send it again
      await this.reveal(BigInt(id), pending);
      events.push({ taskId: id, event: 'reveal-resent' });
      return;
    }
    if (mine && (mine.status === 'failed' || mine.status === 'rejected')) {
      pending.state = 'lost';
      this.store.save();
      events.push({ taskId: id, event: 'failed-tests' });
      return;
    }

    const award = await this.api<{ worker?: Address; commitment?: Hex; resultHash?: Hex; signature?: Hex }>(`/tasks/${id}/award`);
    if (award.status !== 200 || !award.json.worker) return;
    if (getAddress(award.json.worker) !== this.wallet) {
      pending.state = 'lost';
      this.store.save();
      events.push({ taskId: id, event: 'lost' });
      return;
    }
    // anyone may settle; the session key pays the gas, the reward goes to the GuardWallet
    const hash = await this.walletClient.writeContract({
      address: this.escrow, abi: ESCROW_ABI, functionName: 'settle',
      args: [BigInt(id), award.json.worker, award.json.commitment!, award.json.resultHash!, award.json.signature!],
      account: this.account, chain: this.walletClient.chain ?? null,
    });
    const r = await this.pub.waitForTransactionReceipt({ hash });
    if (r.status === 'success') {
      pending.state = 'settled';
      this.store.save();
      events.push({ taskId: id, event: 'won', txHash: hash });
      this.log(`task ${id}: WON and settled; the reward is in the GuardWallet`);
    }
  }

  // ------------------------------------------------------------------ wallet

  /**
   * Live GuardWallet facts: caps, remaining daily allowance, frozen flag, pending loosenings,
   * token balances, and the session key's gas balance.
   */
  async walletStatus(): Promise<Record<string, unknown>> {
    await this.ensureReady();
    const w = await this.apiOk<{ live: { caps: Array<{ token: Address }> } & Record<string, unknown> } & Record<string, unknown>>(`/wallets/${this.wallet}`);
    const tokens = w.live.caps.map((c) => getAddress(c.token)).filter((t) => t !== '0x0000000000000000000000000000000000000000');
    const balances = await Promise.all(
      tokens.map(async (token) => {
        const [balance, decimals, symbol] = await Promise.all([
          this.pub.readContract({ address: token, abi: ERC20_ABI, functionName: 'balanceOf', args: [this.wallet] }),
          this.pub.readContract({ address: token, abi: ERC20_ABI, functionName: 'decimals' }).catch(() => null),
          this.pub.readContract({ address: token, abi: ERC20_ABI, functionName: 'symbol' }).catch(() => null),
        ]);
        return { token, symbol, decimals, balance };
      }),
    );
    const [walletNative, gasBalance] = await Promise.all([this.pub.getBalance({ address: this.wallet }), this.pub.getBalance({ address: this.agent })]);
    return {
      wallet: this.wallet,
      owner: w.owner,
      agent: this.agent,
      live: w.live,
      balances,
      walletNativeBalance: walletNative,
      sessionKeyGasBalance: gasBalance,
      note: 'Only the owner can withdraw from the GuardWallet; the session key cannot.',
    };
  }

  // ------------------------------------------------------------------ local state

  taskState(taskId: bigint | string): TaskState {
    return this.store.get(BigInt(taskId).toString());
  }

  /** Change caller-owned fields of a task's state (e.g. retry bookkeeping) and persist them. */
  updateTask(taskId: bigint | string, fn: (st: TaskState) => void): void {
    fn(this.store.get(BigInt(taskId).toString()));
    this.store.save();
  }

  lostAttempts(taskId: bigint | string): number {
    return this.taskState(taskId).attempts.filter((a) => a.state === 'lost').length;
  }

  stateSnapshot(): State {
    return this.store.snapshot();
  }

  close(): void {
    this.store.release();
  }
}
