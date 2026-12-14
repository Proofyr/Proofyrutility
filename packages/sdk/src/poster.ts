// PosterClient: post a bounty safely. Every check that can fail happens BEFORE funds are locked:
//
// 1. the arbiter is attested (TEE) and registered on-chain with the same code, not revoked, and
//    will be active before the payout window of this task closes;
// 2. the hidden tests are sealed to that arbiter's verified key (nobody else, Proofyr's servers
//    included, can read them);
// 3. the arbiter itself accepts the terms (/terms/check): image allowed, limits OK, hidden tests open;
// 4. reward within the pilot cap, deadline within the escrow's bounds, protocol not paused,
//    balance sufficient. The approval is for the exact reward, never unlimited.
//
// Only then: approve -> createTask -> publish terms. If publishing fails, the poster can retry,
// or cancel() (allowed while nobody has committed) to get the funds straight back.

import { sha256 } from '@noble/hashes/sha2.js';
import {
  createPublicClient, decodeEventLog, getAddress, http, parseAbi,
  type Address, type Hex, type PublicClient, type WalletClient,
} from 'viem';
import {
  canonicalJson, hiddenTestsContext, randomBytes, toBase64, toHex, utf8, sealJson, termsHash, validateTerms, type FileMap, type TaskTerms, type VerifyOptions,
} from '@proofyr/core';
import { resolveArbiter, type ApiConfig, type ResolvedArbiter } from './arbiter.ts';
import { CANONICAL_USDC, checkedEscrow, registryOf } from './deployments.ts';

export { CANONICAL_USDC };

const ESCROW_ABI = parseAbi([
  'function createTask(address token, uint256 reward, uint64 deadline, bytes32 termsHash) returns (uint256)',
  'function cancel(uint256 taskId)',
  'function refund(uint256 taskId)',
  'function maxReward(address token) view returns (uint256)',
  'function feeBps() view returns (uint16)',
  'function paused() view returns (bool)',
  'function SETTLE_GRACE() view returns (uint64)',
  'function MIN_DURATION() view returns (uint64)',
  'function MAX_DURATION() view returns (uint64)',
  'function getTask(uint256 taskId) view returns ((address poster, uint64 deadline, uint16 feeBps, uint8 status, address token, uint32 commitCount, uint256 reward, bytes32 termsHash, address winner))',
  'event TaskCreated(uint256 indexed taskId, address indexed poster, address indexed token, uint256 reward, uint64 deadline, bytes32 termsHash, uint16 feeBps)',
]);
const ERC20_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function decimals() view returns (uint8)',
]);

export class PostRefusedError extends Error {}

export interface TaskDraft {
  title: string;
  description: string;
  /** starting repository: path -> content */
  workspace: Record<string, string>;
  /** tests only the arbiter sees; they are placed under `.proofyr-hidden/` when tests run */
  hiddenTests?: Record<string, string>;
  /** how the file contents above are encoded (default utf8) */
  encoding?: 'utf8' | 'base64';
  /** path prefixes a solution may write, e.g. ["src/"] */
  editable: string[];
  test: { command: string[]; timeoutSec?: number; memoryMb?: number; cpus?: number; runs?: number };
  /** sandbox image; defaults to the first image the attested arbiter allows */
  image?: string;
}

export interface PosterOptions {
  apiUrl: string;
  chainId: number;
  /** signs the poster's transactions (account and chain set); a browser wallet works too */
  walletClient: WalletClient;
  publicClient?: PublicClient;
  rpcUrl?: string;
  /**
   * Local devnets only: the escrow to use instead of the API's. On chains with an official
   * deployment the official escrow is always used and anything else is refused.
   */
  escrow?: Address;
  /** local devnets only */
  trustDevArbiter?: boolean;
  fetchImpl?: typeof fetch;
  verifyOptions?: VerifyOptions;
  log?: (m: string) => void;
}

export interface PostPlan {
  token: Address;
  reward: bigint;
  fee: bigint;
  deadline: number;
  payoutWindowEnds: number;
  arbiter: { signer: Address; mode: ResolvedArbiter['mode']; active: boolean; activatesAt: number };
  needsApproval: boolean;
}

export interface PostResult {
  taskId: string;
  termsHash: Hex;
  createTx: Hex;
  approveTx?: Hex;
  published: boolean;
  publishError?: string;
}

export class PosterClient {
  readonly address: Address;
  readonly chainId: number;
  private readonly o: PosterOptions;
  private readonly f: typeof fetch;
  private readonly pub: PublicClient;
  private readonly w: WalletClient;
  private readonly log: (m: string) => void;
  private ctx: { config: ApiConfig; arbiter: ResolvedArbiter; at: number } | null = null;

  constructor(o: PosterOptions) {
    if (!o.walletClient.account) throw new Error('walletClient needs an account');
    if (o.trustDevArbiter && o.chainId !== 31337) throw new Error('trustDevArbiter is only allowed on a local devnet (chain 31337)');
    this.o = { ...o, apiUrl: o.apiUrl.replace(/\/+$/, '') };
    const f = o.fetchImpl ?? fetch;
    // Called as a plain function: a browser rejects fetch invoked as a method of another object.
    this.f = (input, init) => f(input, init);
    this.w = o.walletClient;
    this.address = getAddress(o.walletClient.account.address);
    this.chainId = o.chainId;
    this.log = o.log ?? (() => {});
    if (o.publicClient) this.pub = o.publicClient;
    else if (o.rpcUrl) this.pub = createPublicClient({ transport: http(o.rpcUrl, { retryCount: 3, timeout: 30_000 }) });
    else throw new Error('publicClient or rpcUrl required');
  }

  /** The client this poster reads the chain through. */
  get publicClient(): PublicClient {
    return this.pub;
  }

  private async api<T>(path: string, body?: unknown): Promise<{ status: number; json: T }> {
    const r = await this.f(`${this.o.apiUrl}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    let json: unknown = {};
    try {
      json = await r.json();
    } catch {
      /* empty */
    }
    return { status: r.status, json: json as T };
  }

  /** Deployment config + the verified, registered arbiter (cached 10 minutes). */
  async context(fresh = false): Promise<{ config: ApiConfig; arbiter: ResolvedArbiter }> {
    if (!fresh && this.ctx && Date.now() - this.ctx.at < 10 * 60_000) return this.ctx;
    const [chainId, cfg] = await Promise.all([this.pub.getChainId(), this.api<ApiConfig>('/config')]);
    if (chainId !== this.chainId) throw new Error(`RPC chain ${chainId} != expected ${this.chainId}`);
    if (cfg.status !== 200 || cfg.json.chainId !== this.chainId) throw new Error('API serves a different chain');
    // the official escrow on real chains, whatever the API says; the registry is the escrow's own.
    // Only the arbiter URL is taken from the API, and that arbiter must be in the on-chain registry.
    const escrow = checkedEscrow(this.chainId, cfg.json.escrow, this.o.escrow);
    const config: ApiConfig = { ...cfg.json, escrow, registry: await registryOf(this.pub, this.chainId, escrow) };
    const arbiter = await resolveArbiter({
      config, chainId: this.chainId, pub: this.pub, trustDevArbiter: this.o.trustDevArbiter, fetchImpl: this.o.fetchImpl, verifyOptions: this.o.verifyOptions,
    });
    this.ctx = { config, arbiter, at: Date.now() };
    return this.ctx;
  }

  /** Turn a draft into terms: hidden tests sealed to the verified arbiter, schema-validated. */
  async buildTerms(draft: TaskDraft): Promise<{ terms: TaskTerms; termsHash: Hex; hiddenFiles?: FileMap }> {
    const { config, arbiter } = await this.context();
    const enc = (files: Record<string, string>): FileMap =>
      Object.fromEntries(Object.entries(files).map(([p, c]) => [p, draft.encoding === 'base64' ? c : toBase64(utf8(c))]));

    const allowed = arbiter.settings.allowedImages;
    const usable = this.chainId === 31337 ? allowed : allowed.filter((i) => !judgedByExitCodeOnly(i));
    const image = draft.image ?? usable[0];
    if (!image) throw new PostRefusedError('no sandbox image given and the arbiter does not publish a usable allowlist');
    if (this.chainId !== 31337 && judgedByExitCodeOnly(image)) {
      throw new PostRefusedError(
        'plain node images are paused: the live arbiter judges them by exit code alone, which a solution can fake. ' +
          'Use the Foundry sandbox until the arbiter with a test harness is live.',
      );
    }
    if (allowed.length && !allowed.includes(image)) throw new PostRefusedError(`the arbiter does not run image ${image}; allowed: ${allowed.join(', ')}`);

    const test = {
      command: draft.test.command,
      timeoutSec: draft.test.timeoutSec ?? 120,
      memoryMb: draft.test.memoryMb ?? 512,
      cpus: draft.test.cpus ?? 1,
      runs: draft.test.runs ?? 2,
    };
    const { maxSandboxMemoryMb, maxSandboxCpus } = arbiter.settings;
    if (maxSandboxMemoryMb !== undefined && test.memoryMb > maxSandboxMemoryMb) throw new PostRefusedError(`memoryMb ${test.memoryMb} exceeds the arbiter's ${maxSandboxMemoryMb} MB`);
    if (maxSandboxCpus !== undefined && test.cpus > maxSandboxCpus) throw new PostRefusedError(`cpus ${test.cpus} exceeds the arbiter's ${maxSandboxCpus}`);

    const nonce = `0x${toHex(randomBytes(32))}` as Hex;
    let hidden: TaskTerms['hidden'];
    let hiddenFiles: FileMap | undefined;
    if (draft.hiddenTests && Object.keys(draft.hiddenTests).length) {
      const files = enc(draft.hiddenTests);
      hiddenFiles = files;
      hidden = {
        sealed: sealJson(arbiter.sealPublicKey, files, hiddenTestsContext(nonce)),
        sha256: `0x${toHex(sha256(utf8(canonicalJson(files))))}`,
      };
    }
    let terms: TaskTerms;
    try {
      terms = validateTerms({
        v: 1, kind: 'tests-pass', title: draft.title, description: draft.description,
        chainId: this.chainId, escrow: config.escrow, image,
        workspace: enc(draft.workspace), editable: draft.editable, test, ...(hidden ? { hidden } : {}), nonce,
      });
    } catch (e) {
      throw new PostRefusedError(`invalid task: ${(e as Error).message}`);
    }
    // hiddenFiles: the plain hidden tests as sealed above (a free bounty seals them a second time, to the curator)
    return { terms, termsHash: termsHash(terms), ...(hiddenFiles ? { hiddenFiles } : {}) };
  }

  /** Ask the arbiter whether it accepts these terms (no funds involved). Throws with its reason. */
  async checkTerms(terms: TaskTerms): Promise<Hex> {
    const r = await this.api<{ ok?: boolean; termsHash?: Hex; error?: string }>('/terms/check', terms);
    if (r.status !== 200 || !r.json.ok) throw new PostRefusedError(`the arbiter refuses these terms: ${r.json.error ?? `HTTP ${r.status}`}`);
    if (r.json.termsHash?.toLowerCase() !== termsHash(terms).toLowerCase()) throw new PostRefusedError('the arbiter hashed the terms differently');
    return r.json.termsHash;
  }

  /** Every pre-flight check, without sending anything. Throws PostRefusedError with the reason. */
  async plan(terms: TaskTerms, o: { reward: bigint; deadline?: number; durationSec?: number; token?: Address }): Promise<PostPlan> {
    const { config, arbiter } = await this.context();
    if (terms.chainId !== this.chainId || getAddress(terms.escrow) !== config.escrow) throw new PostRefusedError('terms are for another deployment');
    const token = getAddress(o.token ?? CANONICAL_USDC[this.chainId] ?? '0x0000000000000000000000000000000000000000');
    if (token === '0x0000000000000000000000000000000000000000') throw new PostRefusedError('no token given for this chain');

    const read = <T>(functionName: string, args: unknown[] = []) =>
      this.pub.readContract({ address: config.escrow, abi: ESCROW_ABI, functionName, args } as never) as Promise<T>;
    const [cap, feeBps, paused, grace, minDur, maxDur, block, balance, allowance] = await Promise.all([
      read<bigint>('maxReward', [token]), read<number>('feeBps'), read<boolean>('paused'), read<bigint>('SETTLE_GRACE'),
      read<bigint>('MIN_DURATION'), read<bigint>('MAX_DURATION'), this.pub.getBlock({ blockTag: 'latest' }),
      this.pub.readContract({ address: token, abi: ERC20_ABI, functionName: 'balanceOf', args: [this.address] }),
      this.pub.readContract({ address: token, abi: ERC20_ABI, functionName: 'allowance', args: [this.address, config.escrow] }),
    ]);
    const now = Number(block.timestamp);
    if (paused) throw new PostRefusedError('the protocol is paused for new tasks (refunds still work)');
    if (cap === 0n) throw new PostRefusedError('this token is not accepted for bounties');
    if (o.reward <= 0n || o.reward > cap) throw new PostRefusedError(`reward must be between 1 and ${cap} base units (pilot cap)`);
    if (balance < o.reward) throw new PostRefusedError(`insufficient balance: have ${balance}, need ${o.reward}`);

    const deadline = o.deadline ?? (o.durationSec !== undefined ? now + o.durationSec : undefined);
    if (deadline === undefined) throw new PostRefusedError('give a deadline or a duration');
    if (!Number.isSafeInteger(deadline)) throw new PostRefusedError('the deadline must be a whole number of seconds');
    // keep a 5-minute margin so the transaction still lands inside the escrow's bounds
    if (deadline < now + Number(minDur) + 300 || deadline > now + Number(maxDur) - 300) {
      throw new PostRefusedError(`deadline must be between ${Number(minDur) / 3600}h and ${Number(maxDur) / 86400}d from now`);
    }
    const payoutWindowEnds = deadline + Number(grace);
    // the winner can only be paid while the arbiter is active, before the payout window closes
    if (arbiter.activatesAt > payoutWindowEnds - 3600) {
      throw new PostRefusedError(
        `the arbiter only becomes active at ${new Date(arbiter.activatesAt * 1000).toISOString()}, too late for this deadline; choose a later deadline`,
      );
    }
    return {
      token, reward: o.reward, fee: (o.reward * BigInt(feeBps)) / 10_000n, deadline, payoutWindowEnds,
      arbiter: { signer: arbiter.signer, mode: arbiter.mode, active: arbiter.active, activatesAt: arbiter.activatesAt },
      needsApproval: allowance < o.reward,
    };
  }

  /**
   * Check everything, then approve (exact amount) -> createTask -> publish terms.
   * `onBeforeCreate` runs right before the funds move: persist the terms there, so they can be
   * re-published with publishTerms() if anything fails afterwards. `onCreateSent` gets the
   * createTask hash the moment it is sent: persist it too, so a lost receipt (timeout, crash) can be
   * looked up instead of posting, and locking, a second time.
   */
  async postTask(
    terms: TaskTerms,
    o: {
      reward: bigint; deadline?: number; durationSec?: number; token?: Address;
      onBeforeCreate?: (terms: TaskTerms, termsHash: Hex) => void | Promise<void>;
      onCreateSent?: (createTx: Hex) => void | Promise<void>;
    },
  ): Promise<PostResult> {
    await this.checkTerms(terms);
    const plan = await this.plan(terms, o);
    const { config } = await this.context();
    const h = termsHash(terms);
    const send = async (address: Address, abi: typeof ESCROW_ABI | typeof ERC20_ABI, functionName: string, args: unknown[]) => {
      const hash = await this.w.writeContract({ address, abi, functionName, args, account: this.w.account!, chain: this.w.chain ?? null } as never);
      if (functionName === 'createTask') await o.onCreateSent?.(hash);
      const rcpt = await this.pub.waitForTransactionReceipt({ hash });
      if (rcpt.status !== 'success') throw new Error(`${functionName} reverted (${hash})`);
      return rcpt;
    };

    let approveTx: Hex | undefined;
    if (plan.needsApproval) {
      approveTx = (await send(plan.token, ERC20_ABI, 'approve', [config.escrow, plan.reward])).transactionHash;
      this.log(`approved exactly ${plan.reward} for the escrow`);
    }
    await o.onBeforeCreate?.(terms, h);
    const rcpt = await send(config.escrow, ESCROW_ABI, 'createTask', [plan.token, plan.reward, BigInt(plan.deadline), h]);
    const taskId = createdTaskId(rcpt.logs, config.escrow);
    if (taskId === undefined) throw new Error(`TaskCreated not found in ${rcpt.transactionHash}`);
    this.log(`task ${taskId} created: ${plan.reward} locked until ${new Date(plan.deadline * 1000).toISOString()}`);

    let published = false;
    let publishError: string | undefined;
    for (let i = 0; i < 4 && !published; i++) {
      try {
        await this.publishTerms(taskId, terms);
        published = true;
      } catch (e) {
        publishError = (e as Error).message;
        if (i < 3) await new Promise((r) => setTimeout(r, 2000 * 2 ** i));
      }
    }
    return { taskId: taskId.toString(), termsHash: h, createTx: rcpt.transactionHash, approveTx, published, publishError: published ? undefined : publishError };
  }

  /**
   * The task a createTask transaction made, for when its receipt was lost (timeout, crash).
   * `pending`: not mined yet (or unknown to this node), so wait and look again, and do NOT post again.
   * `failed`: it reverted, so nothing was locked. The task must also carry `termsHash`, if given.
   */
  async findCreatedTask(createTx: Hex, expectTermsHash?: Hex): Promise<{ state: 'created'; taskId: string } | { state: 'pending' } | { state: 'failed'; reason: string }> {
    const { config } = await this.context();
    let rcpt;
    try {
      rcpt = await this.pub.getTransactionReceipt({ hash: createTx });
    } catch {
      return { state: 'pending' };
    }
    if (rcpt.status !== 'success') return { state: 'failed', reason: `createTask reverted (${createTx})` };
    const id = createdTaskId(rcpt.logs, config.escrow);
    if (id === undefined) return { state: 'failed', reason: `${createTx} did not create a task on the escrow` };
    if (expectTermsHash) {
      const t = await this.pub.readContract({ address: config.escrow, abi: ESCROW_ABI, functionName: 'getTask', args: [id] });
      if (t.termsHash.toLowerCase() !== expectTermsHash.toLowerCase()) return { state: 'failed', reason: `task ${id} carries other terms` };
    }
    return { state: 'created', taskId: id.toString() };
  }

  /** Publish (or re-publish) the terms of a task already created on-chain. Idempotent. */
  async publishTerms(taskId: bigint | string, terms: TaskTerms): Promise<void> {
    const r = await this.api<{ error?: string }>(`/tasks/${BigInt(taskId)}/terms`, terms);
    if (r.status !== 200) throw new Error(`publishing terms failed: HTTP ${r.status} ${r.json.error ?? ''}`.trim());
  }

  /** Get the reward back while nobody has committed yet. */
  async cancel(taskId: bigint | string): Promise<Hex> {
    const { config } = await this.context();
    const t = await this.pub.readContract({ address: config.escrow, abi: ESCROW_ABI, functionName: 'getTask', args: [BigInt(taskId)] });
    if (getAddress(t.poster) !== this.address) throw new PostRefusedError('only the poster can cancel');
    if (t.status !== 1) throw new PostRefusedError('task is not open');
    if (t.commitCount !== 0) throw new PostRefusedError('someone already committed; wait for the deadline (refund if nobody wins)');
    const hash = await this.w.writeContract({ address: config.escrow, abi: ESCROW_ABI, functionName: 'cancel', args: [BigInt(taskId)], account: this.w.account!, chain: this.w.chain ?? null });
    const rcpt = await this.pub.waitForTransactionReceipt({ hash });
    if (rcpt.status !== 'success') throw new Error(`transaction reverted (${hash})`);
    return hash;
  }

  /** Return the reward to the poster after the payout window closed without a winner (anyone may call). */
  async refund(taskId: bigint | string): Promise<Hex> {
    const { config } = await this.context();
    const [t, grace, block] = await Promise.all([
      this.pub.readContract({ address: config.escrow, abi: ESCROW_ABI, functionName: 'getTask', args: [BigInt(taskId)] }),
      this.pub.readContract({ address: config.escrow, abi: ESCROW_ABI, functionName: 'SETTLE_GRACE' }),
      this.pub.getBlock({ blockTag: 'latest' }),
    ]);
    if (t.status !== 1) throw new PostRefusedError('task is not open');
    const at = Number(t.deadline + grace);
    if (Number(block.timestamp) <= at) throw new PostRefusedError(`refund opens at ${new Date(at * 1000).toISOString()}`);
    const hash = await this.w.writeContract({ address: config.escrow, abi: ESCROW_ABI, functionName: 'refund', args: [BigInt(taskId)], account: this.w.account!, chain: this.w.chain ?? null });
    const rcpt = await this.pub.waitForTransactionReceipt({ hash });
    if (rcpt.status !== 'success') throw new Error(`transaction reverted (${hash})`);
    return hash;
  }

  /** Tasks posted by this address (API view). */
  async myTasks(limit = 50): Promise<unknown[]> {
    const r = await this.api<{ tasks: unknown[] }>(`/tasks?poster=${this.address}&limit=${limit}`);
    return r.json.tasks ?? [];
  }
}

/** The task id in a TaskCreated event of `escrow` among these logs. */
export function createdTaskId(logs: readonly { address: Address; data: Hex; topics: readonly Hex[] }[], escrow: Address): bigint | undefined {
  for (const log of logs) {
    if (getAddress(log.address) !== getAddress(escrow)) continue;
    try {
      const ev = decodeEventLog({ abi: ESCROW_ABI, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
      if (ev.eventName === 'TaskCreated') return ev.args.taskId;
    } catch {
      /* other event */
    }
  }
  return undefined;
}

/**
 * Images the live arbiter judges by the test command's exit code alone. Solution code runs in the
 * same process as the tests there, so a solution can exit 0 itself; posting on them is refused
 * until an arbiter with its own test harness is registered.
 */
export function judgedByExitCodeOnly(image: string): boolean {
  return /^(docker\.io\/)?(library\/)?node[@:]/.test(image);
}
