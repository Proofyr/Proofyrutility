// Free bounties: a $PROOF holder locks tokens in the FreeTaskPool, drafts a bounty, has the curator
// review it, and posts it with the pool's USDC. See packages/core/src/free.ts for the protocol.
//
// FreeBountyClient   the holder: lock, unlock, send a draft for review, post it once approved, cancel
// CuratorClient      the curator: unlock the review key, read a request's hidden tests, approve, reject
//
// Neither trusts the API: the pool address is pinned on official chains and checked against the
// escrow on-chain, the curator's review key must be signed by the wallet the pool names as curator,
// and every approval is checked against that same wallet before anything is sent.

import {
  getAddress, parseAbi, recoverMessageAddress, recoverTypedDataAddress, type Address, type Hex, type PublicClient, type WalletClient,
} from 'viem';
import {
  FREE_APPROVAL_TTL_SEC, FREE_MAX_DURATION_SEC, FREE_MIN_DURATION_SEC, FREE_REASON_MAX, assertSealedBox, curatorKeyClaim, curatorKeyMessage,
  freeBountyTypedData, freeRejectMessage, freeRequestMessage, fromBase64, hiddenTestsDigest, jsonDigest, openJson, reviewContext,
  reviewKeyFromSignature, sealJson, termsHash, toBase64, validateTerms, type FileMap, type SealKeyPair, type SealedBox, type TaskTerms,
} from '@proofyr/core';
import { CANONICAL_DEPLOYMENTS } from './deployments.ts';
import { PostRefusedError, PosterClient, createdTaskId, type PosterOptions, type TaskDraft } from './poster.ts';

export const POOL_ABI = parseAbi([
  'function escrow() view returns (address)',
  'function asset() view returns (address)',
  'function proof() view returns (address)',
  'function curator() view returns (address)',
  'function paused() view returns (bool)',
  'function params() view returns ((uint256 minLock, uint64 lockPeriod, uint256 maxReward, uint64 cooldown, uint256 epochBudget))',
  'function locked(address) view returns (uint256)',
  'function lockedAt(address) view returns (uint64)',
  'function lastPost(address) view returns (uint64)',
  'function openBounty(address) view returns (uint256)',
  'function postedBy(uint256) view returns (address)',
  'function eligibleAt(address) view returns (uint64)',
  'function hasOpenBounty(address) view returns (bool)',
  'function currentEpoch() view returns (uint256)',
  'function spentInEpoch(uint256) view returns (uint256)',
  'function approvalUsed(bytes32) view returns (bool)',
  'function approvalDigest(address holder, uint256 reward, uint64 deadline, bytes32 termsHash, uint64 expiry) view returns (bytes32)',
  'function EPOCH() view returns (uint64)',
  'function lock(uint256 amount)',
  'function unlock(uint256 amount)',
  'function post(uint256 reward, uint64 deadline, bytes32 termsHash, uint64 expiry, bytes approval) returns (uint256)',
  'function cancel(uint256 taskId)',
]);
const ERC20_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);
const ESCROW_ABI = parseAbi([
  'function SETTLE_GRACE() view returns (uint64)',
  'function MIN_DURATION() view returns (uint64)',
  'function getTask(uint256 taskId) view returns ((address poster, uint64 deadline, uint16 feeBps, uint8 status, address token, uint32 commitCount, uint256 reward, bytes32 termsHash, address winner))',
]);
const ZERO = '0x0000000000000000000000000000000000000000';

export interface FreeRequestSummary {
  id: Hex;
  holder: Address;
  title: string;
  reward: string;
  durationSec: number;
  status: 'pending' | 'approved' | 'rejected';
  created: number;
  decided: number | null;
  reason: string | null;
  approval: { deadline: number; expiry: number; signature: Hex; curator: Address } | null;
  approvalExpired: boolean;
  /** the bounty the pool posted with these terms, once indexed */
  taskId: string | null;
}

export interface FreeRequest extends FreeRequestSummary {
  terms: TaskTerms;
  review: SealedBox;
  signature: Hex;
}

export interface FreePoolStatus {
  pool: Address;
  asset: Address;
  proof: Address;
  /** null while the pool has no curator: nothing can be approved */
  curator: Address | null;
  paused: boolean;
  params: { minLock: bigint; lockPeriod: number; maxReward: bigint; cooldown: number; epochBudget: bigint };
  /** USDC the pool holds for free bounties */
  poolBalance: bigint;
  epochSpent: bigint;
  epochLeft: bigint;
  epochEndsAt: number;
  /** chain time */
  now: number;
  you: {
    address: Address;
    proofBalance: bigint;
    proofAllowance: bigint;
    locked: bigint;
    lockedAt: number;
    lastPost: number;
    /** 0: not enough locked; otherwise when the lock period and cooldown both allow a post */
    eligibleAt: number;
    openBounty: string | null;
    /** a bounty of yours can still be won, so you cannot unlock or post another */
    hasOpenBounty: boolean;
  };
}

/** The pool to use. Pinned on official chains; elsewhere the API's (or the option's) is used. */
function checkedPool(chainId: number, fromApi: string | null | undefined, override?: Address): Address {
  const pinned = CANONICAL_DEPLOYMENTS[chainId]?.freeTaskPool;
  if (pinned) {
    if (override && getAddress(override) !== pinned) throw new Error(`chain ${chainId} has an official FreeTaskPool (${pinned}); another one cannot be configured`);
    if (fromApi && getAddress(fromApi) !== pinned) throw new Error(`the API names FreeTaskPool ${fromApi}, but the official one on chain ${chainId} is ${pinned}; refusing to continue`);
    return pinned;
  }
  const a = override ?? fromApi;
  if (!a) throw new Error('this deployment has no FreeTaskPool');
  return getAddress(a);
}

export interface FreeOptions extends PosterOptions {
  /** local devnets only: the pool to use instead of the API's */
  pool?: Address;
}

/** What both sides share: the API, the chain, the pool. */
abstract class FreeBase {
  readonly address: Address;
  readonly chainId: number;
  protected readonly poster: PosterClient;
  protected readonly w: WalletClient;
  protected readonly o: FreeOptions;
  protected readonly f: typeof fetch;
  private poolAt: Address | null = null;

  constructor(o: FreeOptions) {
    this.o = { ...o, apiUrl: o.apiUrl.replace(/\/+$/, '') };
    this.poster = new PosterClient(o);
    this.w = o.walletClient;
    this.address = this.poster.address;
    this.chainId = o.chainId;
    const f = o.fetchImpl ?? fetch;
    // Called as a plain function: a browser rejects fetch invoked as a method of another object.
    this.f = (input, init) => f(input, init);
  }

  get pub(): PublicClient {
    return this.poster.publicClient;
  }

  protected async api<T>(path: string, body?: unknown): Promise<T> {
    const r = await this.f(`${this.o.apiUrl}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
      signal: AbortSignal.timeout(60_000),
    });
    let json: unknown = {};
    try {
      json = await r.json();
    } catch {
      /* empty */
    }
    if (!r.ok) throw new PostRefusedError((json as { error?: string }).error ?? `HTTP ${r.status}`);
    return json as T;
  }

  /** The pool, checked: it must pay into the escrow this deployment uses. */
  async pool(): Promise<Address> {
    if (this.poolAt) return this.poolAt;
    const { config } = await this.poster.context();
    const pool = checkedPool(this.chainId, config.freeTaskPool, this.o.pool);
    const escrow = await this.pub.readContract({ address: pool, abi: POOL_ABI, functionName: 'escrow' });
    if (getAddress(escrow) !== getAddress(config.escrow)) throw new Error(`FreeTaskPool ${pool} pays into ${escrow}, not into the escrow ${config.escrow}`);
    this.poolAt = pool;
    return pool;
  }

  protected async read<T>(functionName: string, args: unknown[] = []): Promise<T> {
    return this.pub.readContract({ address: await this.pool(), abi: POOL_ABI, functionName, args } as never) as Promise<T>;
  }

  /** The wallet the pool names as curator, or null. */
  async curator(): Promise<Address | null> {
    const c = getAddress(await this.read<Address>('curator'));
    return c === ZERO ? null : c;
  }

  protected async chainNow(): Promise<number> {
    return Number((await this.pub.getBlock({ blockTag: 'latest' })).timestamp);
  }

  protected async send(address: Address, abi: typeof POOL_ABI | typeof ERC20_ABI, functionName: string, args: unknown[], onSent?: (h: Hex) => void | Promise<void>) {
    const hash = await this.w.writeContract({ address, abi, functionName, args, account: this.w.account!, chain: this.w.chain ?? null } as never);
    await onSent?.(hash);
    const rcpt = await this.pub.waitForTransactionReceipt({ hash });
    if (rcpt.status !== 'success') throw new Error(`${functionName} reverted (${hash})`);
    return rcpt;
  }

  async request(id: Hex): Promise<FreeRequest> {
    return this.api<FreeRequest>(`/free/requests/${id.toLowerCase()}`);
  }
}

export class FreeBountyClient extends FreeBase {
  /** Everything the pool, the chain and this wallet say about posting a free bounty right now. */
  async status(): Promise<FreePoolStatus> {
    const pool = await this.pool();
    const [asset, proof, curator, paused, p, epoch, epochLen, now] = await Promise.all([
      this.read<Address>('asset'), this.read<Address>('proof'), this.curator(), this.read<boolean>('paused'),
      this.read<{ minLock: bigint; lockPeriod: bigint; maxReward: bigint; cooldown: bigint; epochBudget: bigint }>('params'),
      this.read<bigint>('currentEpoch'), this.read<bigint>('EPOCH'), this.chainNow(),
    ]);
    const me = this.address;
    const [poolBalance, spent, proofBalance, proofAllowance, locked, lockedAt, lastPost, eligibleAt, openBounty, hasOpen] = await Promise.all([
      this.pub.readContract({ address: asset, abi: ERC20_ABI, functionName: 'balanceOf', args: [pool] }),
      this.read<bigint>('spentInEpoch', [epoch]),
      this.pub.readContract({ address: proof, abi: ERC20_ABI, functionName: 'balanceOf', args: [me] }),
      this.pub.readContract({ address: proof, abi: ERC20_ABI, functionName: 'allowance', args: [me, pool] }),
      this.read<bigint>('locked', [me]), this.read<bigint>('lockedAt', [me]), this.read<bigint>('lastPost', [me]),
      this.read<bigint>('eligibleAt', [me]), this.read<bigint>('openBounty', [me]), this.read<boolean>('hasOpenBounty', [me]),
    ]);
    return {
      pool, asset: getAddress(asset), proof: getAddress(proof), curator, paused,
      params: { minLock: p.minLock, lockPeriod: Number(p.lockPeriod), maxReward: p.maxReward, cooldown: Number(p.cooldown), epochBudget: p.epochBudget },
      poolBalance, epochSpent: spent, epochLeft: p.epochBudget > spent ? p.epochBudget - spent : 0n, epochEndsAt: Number((epoch + 1n) * epochLen), now,
      you: {
        address: me, proofBalance, proofAllowance, locked, lockedAt: Number(lockedAt), lastPost: Number(lastPost), eligibleAt: Number(eligibleAt),
        openBounty: openBounty === 0n ? null : openBounty.toString(), hasOpenBounty: hasOpen,
      },
    };
  }

  /**
   * Lock $PROOF in the pool (approving exactly `amount` first when needed). Locking more restarts the
   * lock period. `onStep` hears 'approve' and 'lock' as each transaction is sent.
   */
  async lock(amount: bigint, onStep?: (step: 'approve' | 'lock', tx: Hex) => void): Promise<{ approveTx?: Hex; lockTx: Hex }> {
    if (amount <= 0n) throw new PostRefusedError('lock a positive amount');
    const s = await this.status();
    if (s.you.proofBalance < amount) throw new PostRefusedError(`not enough $PROOF: have ${s.you.proofBalance}, need ${amount}`);
    let approveTx: Hex | undefined;
    if (s.you.proofAllowance < amount) {
      approveTx = (await this.send(s.proof, ERC20_ABI, 'approve', [s.pool, amount], (h) => onStep?.('approve', h))).transactionHash;
    }
    const lockTx = (await this.send(s.pool, POOL_ABI, 'lock', [amount], (h) => onStep?.('lock', h))).transactionHash;
    return { approveTx, lockTx };
  }

  /** Take locked $PROOF back. Refused while a free bounty of yours can still be won. */
  async unlock(amount: bigint): Promise<Hex> {
    const s = await this.status();
    if (amount <= 0n || amount > s.you.locked) throw new PostRefusedError(`you can unlock between 1 and ${s.you.locked}`);
    if (s.you.hasOpenBounty) throw new PostRefusedError(`bounty #${s.you.openBounty} can still be won; unlock after its payout window closes`);
    return (await this.send(s.pool, POOL_ABI, 'unlock', [amount])).transactionHash;
  }

  /** The curator's review key, checked: its claim must be signed by the wallet the pool names. */
  async reviewKey(): Promise<{ curator: Address; publicKey: Uint8Array; publicKeyB64: string }> {
    const pool = await this.pool();
    const curator = await this.curator();
    if (!curator) throw new PostRefusedError('the pool has no curator yet, so free bounties cannot be reviewed');
    let k: { publicKey: string; signature: Hex };
    try {
      k = await this.api<{ publicKey: string; signature: Hex }>('/free/curator-key');
    } catch (e) {
      throw new PostRefusedError(`the curator's review key is not available: ${(e as Error).message}`);
    }
    const signer = await recoverMessageAddress({ message: curatorKeyClaim(this.chainId, pool, k.publicKey), signature: k.signature });
    if (getAddress(signer) !== curator) throw new PostRefusedError('the review key the API serves is not signed by the pool\'s curator; refusing to send hidden tests to it');
    return { curator, publicKey: fromBase64(k.publicKey), publicKeyB64: k.publicKey };
  }

  /**
   * Build the terms (hidden tests sealed to the verified arbiter) and have the arbiter accept them.
   * A free bounty must have hidden tests.
   */
  async prepare(draft: TaskDraft): Promise<{ terms: TaskTerms; termsHash: Hex; hiddenFiles: FileMap }> {
    const built = await this.poster.buildTerms(draft);
    if (!built.terms.hidden || !built.hiddenFiles) throw new PostRefusedError('a free bounty needs hidden tests');
    await this.poster.checkTerms(built.terms);
    return { terms: built.terms, termsHash: built.termsHash, hiddenFiles: built.hiddenFiles };
  }

  /** The checks a review request must pass on-chain before it is signed. Throws with the reason. */
  async requestChecks(o: { reward: bigint; durationSec: number }): Promise<FreePoolStatus> {
    const s = await this.status();
    if (!s.curator) throw new PostRefusedError('the pool has no curator yet, so free bounties cannot be reviewed');
    if (s.paused) throw new PostRefusedError('free bounties are paused');
    if (s.you.locked < s.params.minLock) throw new PostRefusedError(`lock at least ${s.params.minLock} base units of $PROOF first (you have ${s.you.locked} locked)`);
    if (o.reward <= 0n || o.reward > s.params.maxReward) throw new PostRefusedError(`a free bounty pays between 1 and ${s.params.maxReward} base units`);
    if (!Number.isSafeInteger(o.durationSec) || o.durationSec < FREE_MIN_DURATION_SEC || o.durationSec > FREE_MAX_DURATION_SEC) {
      throw new PostRefusedError(`the bounty must run between ${FREE_MIN_DURATION_SEC / 86_400} and ${FREE_MAX_DURATION_SEC / 86_400} days`);
    }
    return s;
  }

  /** Seal the hidden tests to the curator, sign the request, and send it for review. Nothing moves on-chain. */
  async requestReview(prepared: { terms: TaskTerms; hiddenFiles: FileMap }, o: { reward: bigint; durationSec: number }): Promise<{ id: Hex }> {
    const terms = validateTerms(prepared.terms);
    const id = termsHash(terms).toLowerCase() as Hex;
    if (!terms.hidden || hiddenTestsDigest(prepared.hiddenFiles) !== terms.hidden.sha256.toLowerCase()) {
      throw new PostRefusedError('the hidden tests do not match the ones sealed to the arbiter');
    }
    await this.requestChecks(o);
    const pool = await this.pool();
    const key = await this.reviewKey();
    const review = sealJson(key.publicKey, prepared.hiddenFiles, reviewContext(this.chainId, pool, id));
    const message = freeRequestMessage({ chainId: this.chainId, pool, holder: this.address, termsHash: id, reward: o.reward, durationSec: o.durationSec, reviewDigest: jsonDigest(review) });
    const signature = await this.w.signMessage({ account: this.w.account!, message });
    await this.api('/free/requests', { holder: this.address, reward: o.reward.toString(), durationSec: o.durationSec, terms, review, signature });
    return { id };
  }

  /** This wallet's requests, newest first. */
  async requests(): Promise<FreeRequestSummary[]> {
    return (await this.api<{ requests: FreeRequestSummary[] }>(`/free/requests?holder=${this.address}&limit=50`)).requests;
  }

  /**
   * Post an approved request: the pool locks its own USDC in the escrow, then the terms are published.
   * `onSent` gets the post transaction hash the moment it is sent: keep it, so a lost receipt can be
   * looked up instead of posting again.
   */
  async post(id: Hex, o: { onSent?: (tx: Hex) => void | Promise<void> } = {}): Promise<{ taskId: string; postTx: Hex; published: boolean; publishError?: string }> {
    const r = await this.request(id);
    const pool = await this.pool();
    const terms = validateTerms(r.terms);
    if (termsHash(terms).toLowerCase() !== id.toLowerCase()) throw new PostRefusedError('the API served terms that do not match this request');
    if (getAddress(r.holder) !== this.address) throw new PostRefusedError('this request belongs to another wallet');
    if (r.taskId) throw new PostRefusedError(`already posted as bounty #${r.taskId}`);
    if (r.status !== 'approved' || !r.approval) throw new PostRefusedError(r.status === 'rejected' ? `the curator turned it down: ${r.reason}` : 'not approved yet');
    const a = r.approval;
    const reward = BigInt(r.reward);
    const curator = await this.curator();
    const signer = await recoverTypedDataAddress({
      ...freeBountyTypedData(this.chainId, pool, { holder: this.address, reward, deadline: a.deadline, termsHash: id, expiry: a.expiry }),
      signature: a.signature,
    });
    if (!curator || getAddress(signer) !== curator) throw new PostRefusedError('the approval is not signed by the pool\'s current curator');

    const s = await this.status();
    const { config, arbiter } = await this.poster.context();
    const [minDur, grace] = await Promise.all([
      this.pub.readContract({ address: config.escrow, abi: ESCROW_ABI, functionName: 'MIN_DURATION' }),
      this.pub.readContract({ address: config.escrow, abi: ESCROW_ABI, functionName: 'SETTLE_GRACE' }),
    ]);
    if (s.paused) throw new PostRefusedError('free bounties are paused');
    if (s.now > a.expiry) throw new PostRefusedError(`the approval expired at ${new Date(a.expiry * 1000).toISOString()}; ask the curator to approve it again`);
    if (a.deadline < s.now + Number(minDur) + 300) throw new PostRefusedError('the approved deadline is too close now; ask the curator to approve it again');
    if (s.you.eligibleAt === 0) throw new PostRefusedError(`lock at least ${s.params.minLock} base units of $PROOF first`);
    if (s.you.eligibleAt > s.now) throw new PostRefusedError(`you can post from ${new Date(s.you.eligibleAt * 1000).toISOString()} (lock period or cooldown)`);
    if (s.you.hasOpenBounty) throw new PostRefusedError(`bounty #${s.you.openBounty} can still be won; one open free bounty per holder`);
    if (s.poolBalance < reward) throw new PostRefusedError('the pool does not hold enough USDC for this bounty yet');
    if (s.epochLeft < reward) throw new PostRefusedError(`this week's free-bounty budget is used up; it resets at ${new Date(s.epochEndsAt * 1000).toISOString()}`);
    if (arbiter.activatesAt > a.deadline + Number(grace) - 3600) throw new PostRefusedError('the arbiter becomes active too late for this deadline');

    const rcpt = await this.send(pool, POOL_ABI, 'post', [reward, BigInt(a.deadline), id, BigInt(a.expiry), a.signature], o.onSent);
    const taskId = createdTaskId(rcpt.logs, config.escrow);
    if (taskId === undefined) throw new Error(`TaskCreated not found in ${rcpt.transactionHash}`);
    let published = false;
    let publishError: string | undefined;
    for (let i = 0; i < 4 && !published; i++) {
      try {
        await this.poster.publishTerms(taskId, terms);
        published = true;
      } catch (e) {
        publishError = (e as Error).message;
        if (i < 3) await new Promise((res) => setTimeout(res, 2000 * 2 ** i));
      }
    }
    return { taskId: taskId.toString(), postTx: rcpt.transactionHash, published, ...(published ? {} : { publishError }) };
  }

  /** Publish (again) the terms of a posted free bounty. */
  async publishTerms(taskId: string, id: Hex): Promise<void> {
    const r = await this.request(id);
    await this.poster.publishTerms(taskId, validateTerms(r.terms));
  }

  /** Cancel a free bounty of yours while nobody has committed; the reward goes back to the pool. */
  async cancel(taskId: string): Promise<Hex> {
    const pool = await this.pool();
    const by = getAddress(await this.read<Address>('postedBy', [BigInt(taskId)]));
    if (by !== this.address) throw new PostRefusedError('only the holder who posted this free bounty can cancel it');
    const { config } = await this.poster.context();
    const t = await this.pub.readContract({ address: config.escrow, abi: ESCROW_ABI, functionName: 'getTask', args: [BigInt(taskId)] });
    if (t.status !== 1) throw new PostRefusedError('the bounty is not open');
    if (t.commitCount !== 0) throw new PostRefusedError('an agent already committed, so it can no longer be cancelled');
    return (await this.send(pool, POOL_ABI, 'cancel', [BigInt(taskId)])).transactionHash;
  }
}

export interface ReviewedRequest {
  request: FreeRequest;
  /** the hidden tests, opened with the review key (null when they could not be opened) */
  hiddenFiles: FileMap | null;
  checks: {
    /** the terms hash to the request id */
    termsMatch: boolean;
    /** the holder signed this exact request */
    holderSigned: boolean;
    /** the hidden tests opened with this curator's key */
    opened: boolean;
    /** the opened tests are exactly the ones sealed to the arbiter (same sha256) */
    sameAsArbiter: boolean;
    /** null when it accepts; otherwise its reason */
    arbiterRefuses: string | null;
  };
}

export class CuratorClient extends FreeBase {
  private key: SealKeyPair | null = null;

  /** Derive the review key from a signature of this wallet. Must be the pool's curator. */
  async unlock(): Promise<SealKeyPair> {
    if (this.key) return this.key;
    const pool = await this.pool();
    const curator = await this.curator();
    if (curator !== this.address) throw new PostRefusedError(curator ? `this wallet is not the curator (${curator} is)` : 'the pool has no curator yet');
    const signature = await this.w.signMessage({ account: this.w.account!, message: curatorKeyMessage(this.chainId, pool) });
    // ECDSA wallets sign deterministically (RFC 6979), so the same wallet gets the same key every time;
    // keyPublished() tells when it does not match the published one
    this.key = reviewKeyFromSignature(signature);
    return this.key;
  }

  /** Whether the key the API serves is this curator's current one. */
  async keyPublished(): Promise<boolean> {
    const k = await this.unlock();
    try {
      const pub = await this.api<{ publicKey: string; curator: Address }>('/free/curator-key');
      return getAddress(pub.curator) === this.address && pub.publicKey === toBase64(k.publicKey);
    } catch {
      return false;
    }
  }

  /** Publish the review key's public half, signed by this wallet. */
  async publishKey(): Promise<void> {
    const k = await this.unlock();
    const pool = await this.pool();
    const publicKey = toBase64(k.publicKey);
    const signature = await this.w.signMessage({ account: this.w.account!, message: curatorKeyClaim(this.chainId, pool, publicKey) });
    await this.api('/free/curator-key', { publicKey, signature });
  }

  /** Requests waiting for a decision (or any status), newest first. */
  async queue(status: FreeRequestSummary['status'] = 'pending'): Promise<FreeRequestSummary[]> {
    return (await this.api<{ requests: FreeRequestSummary[] }>(`/free/requests?status=${status}&limit=200`)).requests;
  }

  /** Open a request: its hidden tests, and every check a decision depends on. */
  async open(id: Hex): Promise<ReviewedRequest> {
    const k = await this.unlock();
    const pool = await this.pool();
    const request = await this.request(id);
    let terms: TaskTerms | null = null;
    try {
      terms = validateTerms(request.terms);
    } catch {
      /* reported below */
    }
    const termsMatch = !!terms && termsHash(terms).toLowerCase() === id.toLowerCase();
    let holderSigned = false;
    try {
      assertSealedBox(request.review, 4 * 1024 * 1024);
      const message = freeRequestMessage({
        chainId: this.chainId, pool, holder: getAddress(request.holder), termsHash: id.toLowerCase() as Hex, reward: BigInt(request.reward),
        durationSec: request.durationSec, reviewDigest: jsonDigest(request.review),
      });
      holderSigned = await this.pub.verifyMessage({ address: getAddress(request.holder), message, signature: request.signature });
    } catch {
      holderSigned = false;
    }
    let hiddenFiles: FileMap | null = null;
    try {
      const v = openJson(k.secretKey, request.review, reviewContext(this.chainId, pool, id.toLowerCase() as Hex));
      if (typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'string')) hiddenFiles = v as FileMap;
    } catch {
      hiddenFiles = null;
    }
    const sameAsArbiter = !!hiddenFiles && !!terms?.hidden && hiddenTestsDigest(hiddenFiles) === terms.hidden.sha256.toLowerCase();
    let arbiterRefuses: string | null = 'the terms are invalid';
    if (terms) {
      try {
        await this.poster.checkTerms(terms);
        arbiterRefuses = null;
      } catch (e) {
        arbiterRefuses = (e as Error).message;
      }
    }
    return { request, hiddenFiles, checks: { termsMatch, holderSigned, opened: !!hiddenFiles, sameAsArbiter, arbiterRefuses } };
  }

  /**
   * Approve: every check must pass. The deadline is fixed now (chain time + the requested duration),
   * and the holder has until `expiry` (at most 48 hours, and three hours before the deadline) to post.
   */
  async approve(id: Hex): Promise<FreeRequestSummary> {
    const rv = await this.open(id);
    const c = rv.checks;
    if (!c.termsMatch || !c.holderSigned || !c.opened || !c.sameAsArbiter || c.arbiterRefuses) {
      throw new PostRefusedError(`cannot approve: ${failedCheck(rv)}`);
    }
    const pool = await this.pool();
    const now = await this.chainNow();
    const deadline = now + rv.request.durationSec;
    const expiry = Math.min(now + FREE_APPROVAL_TTL_SEC, deadline - 3 * 3600);
    const signature = await this.w.signTypedData({
      account: this.w.account!,
      ...freeBountyTypedData(this.chainId, pool, { holder: getAddress(rv.request.holder), reward: BigInt(rv.request.reward), deadline, termsHash: id.toLowerCase() as Hex, expiry }),
    });
    return this.api<FreeRequestSummary>(`/free/requests/${id.toLowerCase()}/decision`, { approve: { deadline, expiry, signature } });
  }

  /** Turn a request down with a one-line reason the holder will read. */
  async reject(id: Hex, reason: string): Promise<FreeRequestSummary> {
    const r = reason.trim().replace(/\s+/g, ' ');
    if (!r || r.length > FREE_REASON_MAX) throw new PostRefusedError(`give a reason of 1 to ${FREE_REASON_MAX} characters`);
    const pool = await this.pool();
    const signature = await this.w.signMessage({ account: this.w.account!, message: freeRejectMessage(this.chainId, pool, id.toLowerCase() as Hex, r) });
    return this.api<FreeRequestSummary>(`/free/requests/${id.toLowerCase()}/decision`, { reject: { reason: r, signature } });
  }
}

/** The first failed check, in words. */
export function failedCheck(rv: ReviewedRequest): string {
  const c = rv.checks;
  if (!c.termsMatch) return 'the terms do not hash to the request id';
  if (!c.holderSigned) return 'the holder\'s signature does not match the request';
  if (!c.opened) return 'the hidden tests do not open with your review key (sealed to an older key?)';
  if (!c.sameAsArbiter) return 'the hidden tests you can read differ from the ones sealed to the arbiter';
  if (c.arbiterRefuses) return `the arbiter refuses the terms: ${c.arbiterRefuses}`;
  return 'none';
}
