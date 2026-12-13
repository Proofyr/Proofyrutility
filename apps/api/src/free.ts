// Free bounties: review requests between $PROOF holders and the FreeTaskPool's curator.
//
// GET  /free/curator-key             the current curator's review key (public half) and its signed claim
// POST /free/curator-key             {publicKey, signature}: publish it (signed by FreeTaskPool.curator())
// POST /free/requests                {holder, reward, durationSec, terms, review, signature}: send a draft for review
// GET  /free/requests?holder=&status=&limit=   summaries, newest first
// GET  /free/requests/:id            one request in full (id = termsHash)
// POST /free/requests/:id/decision   {approve: {deadline, expiry, signature}} or {reject: {reason, signature}}
//
// This server stores and relays; it never holds a key. The hidden tests in a request are sealed to the
// curator's review key and to the arbiter, so they cannot be read here. Every write is checked against
// the chain: only a holder with enough $PROOF locked can ask, and only the wallet the pool names as
// curator can publish a key or decide. The approval itself is checked again by the contract.

import type { IncomingMessage } from 'node:http';
import { getAddress, isAddress, parseAbi, recoverMessageAddress, recoverTypedDataAddress, type Address, type Hex, type PublicClient } from 'viem';
import {
  FREE_APPROVAL_TTL_SEC, FREE_MAX_DURATION_SEC, FREE_MIN_DURATION_SEC, FREE_REASON_MAX, assertSealedBox, curatorKeyClaim, freeBountyTypedData,
  freeRejectMessage, freeRequestMessage, fromBase64, jsonDigest, termsHash, validateTerms, type TaskTerms,
} from '@proofyr/core';
import type { ApiConfig } from './config.ts';
import type { Db } from './db.ts';
import { HttpError, readJson } from './errors.ts';

export const POOL_READ = parseAbi([
  'function curator() view returns (address)',
  'function locked(address holder) view returns (uint256)',
  'function params() view returns ((uint256 minLock, uint64 lockPeriod, uint256 maxReward, uint64 cooldown, uint256 epochBudget))',
  'function escrow() view returns (address)',
]);

/** X-Wing-768 public key: 1216 bytes, 1624 base64 characters. */
const REVIEW_KEY_BYTES = 1216;
/** the curator's copy of the hidden tests; the arbiter's copy inside the terms has its own limit */
const MAX_REVIEW_CHARS = 3 * 1024 * 1024;
const MAX_PENDING_PER_HOLDER = 3;
const MAX_PENDING_TOTAL = 500;
/** a pending request stops counting against its holder after this long without a decision */
const PENDING_COUNTS_FOR_SEC = 14 * 86_400;
const STATUSES = ['pending', 'approved', 'rejected'] as const;

const nowSec = () => Math.floor(Date.now() / 1000);
const isSig = (s: unknown): s is Hex => typeof s === 'string' && /^0x[0-9a-fA-F]{2,20000}$/.test(s);
const isEcdsaSig = (s: unknown): s is Hex => typeof s === 'string' && /^0x[0-9a-fA-F]{130}$/.test(s);
const toJson = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

export interface FreeRoutesDeps {
  cfg: ApiConfig;
  db: Db;
  client: PublicClient;
  /** how long the curator and the pool parameters read from the chain are reused (ms) */
  cacheMs: number;
}

export interface FreeRoute {
  req: IncomingMessage;
  method: string;
  /** path segments after "free" */
  segs: string[];
  url: URL;
}

type Answer = { status: number; body: unknown };

interface RequestRow {
  id: string;
  holder: string;
  title: string;
  reward: string;
  duration_sec: number;
  request_json: string;
  status: (typeof STATUSES)[number];
  created: number;
  decision_json: string | null;
  decided: number | null;
}

export function createFreeRoutes(d: FreeRoutesDeps) {
  const { cfg, db, client } = d;
  const pool = cfg.freeTaskPool;
  let cache: { at: number; curator: Address; params: { minLock: bigint; maxReward: bigint } } | null = null;

  /** The pool's curator and limits, straight from the chain (reused for a few seconds). */
  async function poolState() {
    if (!pool) throw new HttpError(404, 'free bounties are not set up on this deployment');
    if (cache && Date.now() - cache.at < d.cacheMs) return cache;
    const [curator, params] = await Promise.all([
      client.readContract({ address: pool, abi: POOL_READ, functionName: 'curator' }),
      client.readContract({ address: pool, abi: POOL_READ, functionName: 'params' }),
    ]);
    cache = { at: Date.now(), curator: getAddress(curator), params: { minLock: params.minLock, maxReward: params.maxReward } };
    return cache;
  }

  let clock: { at: number; now: number } | null = null;
  /** Chain time (the latest block), which approvals and the contract are measured against. */
  async function chainNow(): Promise<number> {
    if (clock && Date.now() - clock.at < d.cacheMs) return clock.now;
    const b = await client.getBlock({ blockTag: 'latest' });
    clock = { at: Date.now(), now: Number(b.timestamp) };
    return clock.now;
  }

  /** The curator's signer, which must be the wallet the pool names right now. */
  async function requireCurator(signer: Address): Promise<Address> {
    const { curator } = await poolState();
    if (curator === '0x0000000000000000000000000000000000000000') throw new HttpError(409, 'the pool has no curator yet');
    if (getAddress(signer) !== curator) throw new HttpError(403, 'only the pool\'s curator can do this');
    return curator;
  }

  /** The id of the bounty the pool posted with these terms, if it is indexed. */
  const postedTask = (id: string): string | null =>
    ((db.prepare('SELECT id FROM tasks WHERE terms_hash = ? AND poster = ? ORDER BY id_num LIMIT 1').get(id, pool!.toLowerCase()) as { id: string } | undefined)?.id ?? null);

  function summary(r: RequestRow, now: number) {
    const decision = r.decision_json ? (JSON.parse(r.decision_json) as Record<string, unknown>) : null;
    const approval = r.status === 'approved' && decision ? { deadline: decision.deadline as number, expiry: decision.expiry as number, signature: decision.signature as Hex, curator: decision.curator as Address } : null;
    return {
      id: r.id, holder: getAddress(r.holder), title: r.title, reward: r.reward, durationSec: r.duration_sec, status: r.status, created: r.created,
      decided: r.decided, reason: r.status === 'rejected' && decision ? (decision.reason as string) : null,
      approval, approvalExpired: approval ? approval.expiry < now : false, taskId: postedTask(r.id),
    };
  }

  const getRow = (id: string): RequestRow => {
    if (!/^0x[0-9a-f]{64}$/.test(id)) throw new HttpError(400, 'request id must be a 32-byte termsHash');
    const r = db.prepare('SELECT * FROM free_requests WHERE id = ?').get(id) as RequestRow | undefined;
    if (!r) throw new HttpError(404, 'no such request');
    return r;
  };

  async function handle({ req, method, segs, url }: FreeRoute): Promise<Answer | null> {
    const is = (m: string, ...s: string[]) => method === m && segs.length === s.length && s.every((x, i) => x === '*' || x === segs[i]);

    if (is('GET', 'curator-key')) {
      const { curator } = await poolState();
      const k = db.prepare('SELECT * FROM curator_keys WHERE curator = ?').get(curator.toLowerCase()) as { public_key: string; signature: string; created: number } | undefined;
      if (!k) return { status: 404, body: { error: 'the curator has not published a review key yet', pool, curator } };
      return { status: 200, body: { pool, curator, publicKey: k.public_key, signature: k.signature, created: k.created } };
    }

    if (is('POST', 'curator-key')) {
      if (!pool) throw new HttpError(404, 'free bounties are not set up on this deployment');
      const b = (await readJson(req, 16 * 1024)) as { publicKey?: unknown; signature?: unknown };
      if (typeof b.publicKey !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(b.publicKey)) throw new HttpError(400, 'publicKey must be base64');
      let pk: Uint8Array;
      try {
        pk = fromBase64(b.publicKey);
      } catch {
        throw new HttpError(400, 'publicKey must be base64');
      }
      if (pk.length !== REVIEW_KEY_BYTES) throw new HttpError(400, `publicKey must be ${REVIEW_KEY_BYTES} bytes`);
      if (!isEcdsaSig(b.signature)) throw new HttpError(400, 'signature must be a 65-byte signature');
      const signer = await recoverMessageAddress({ message: curatorKeyClaim(cfg.chainId, pool!, b.publicKey), signature: b.signature }).catch(() => {
        throw new HttpError(400, 'bad signature');
      });
      const curator = await requireCurator(signer);
      db.prepare(
        'INSERT INTO curator_keys(curator, public_key, signature, created) VALUES (?, ?, ?, ?) ON CONFLICT(curator) DO UPDATE SET public_key = excluded.public_key, signature = excluded.signature, created = excluded.created',
      ).run(curator.toLowerCase(), b.publicKey, b.signature, nowSec());
      return { status: 200, body: { ok: true, curator } };
    }

    if (is('POST', 'requests')) {
      const b = (await readJson(req, cfg.maxBodyBytes + MAX_REVIEW_CHARS + 64 * 1024)) as Record<string, unknown>;
      const { params } = await poolState();
      if (typeof b.holder !== 'string' || !isAddress(b.holder)) throw new HttpError(400, 'holder must be an address');
      const holder = getAddress(b.holder);
      if (typeof b.reward !== 'string' || !/^\d{1,30}$/.test(b.reward)) throw new HttpError(400, 'reward must be a whole number of base units, as a string');
      const reward = BigInt(b.reward);
      if (reward === 0n || reward > params.maxReward) throw new HttpError(422, `reward must be between 1 and ${params.maxReward} base units`);
      const durationSec = b.durationSec;
      if (typeof durationSec !== 'number' || !Number.isSafeInteger(durationSec) || durationSec < FREE_MIN_DURATION_SEC || durationSec > FREE_MAX_DURATION_SEC) {
        throw new HttpError(422, `durationSec must be between ${FREE_MIN_DURATION_SEC} and ${FREE_MAX_DURATION_SEC}`);
      }
      let terms: TaskTerms;
      try {
        terms = validateTerms(b.terms);
      } catch (e) {
        throw new HttpError(422, `invalid terms: ${(e as Error).message}`);
      }
      if (terms.chainId !== cfg.chainId || getAddress(terms.escrow) !== getAddress(cfg.escrow)) throw new HttpError(422, 'terms are for another deployment');
      if (!terms.hidden) throw new HttpError(422, 'a free bounty needs hidden tests');
      try {
        assertSealedBox(b.review, MAX_REVIEW_CHARS);
      } catch (e) {
        throw new HttpError(400, `review: ${(e as Error).message}`);
      }
      if (!isSig(b.signature)) throw new HttpError(400, 'signature missing');
      const id = termsHash(terms).toLowerCase() as Hex;
      const message = freeRequestMessage({ chainId: cfg.chainId, pool: pool!, holder, termsHash: id, reward, durationSec, reviewDigest: jsonDigest(b.review) });
      // smart-account holders work too (ERC-1271 / ERC-6492), like sign-in
      const valid = await client.verifyMessage({ address: holder, message, signature: b.signature }).catch(() => false);
      if (!valid) throw new HttpError(401, 'the signature does not match the holder');

      const existing = db.prepare('SELECT holder, status FROM free_requests WHERE id = ?').get(id) as { holder: string; status: string } | undefined;
      if (existing) {
        if (existing.holder === holder.toLowerCase() && existing.status === 'pending') return { status: 200, body: { ok: true, id, status: 'pending' } };
        throw new HttpError(409, 'a request with these exact terms already exists');
      }
      const locked = await client.readContract({ address: pool!, abi: POOL_READ, functionName: 'locked', args: [holder] });
      if (locked < params.minLock) throw new HttpError(403, `lock at least ${params.minLock} base units of $PROOF in the pool first`);
      const since = nowSec() - PENDING_COUNTS_FOR_SEC;
      const mine = (db.prepare("SELECT COUNT(*) AS n FROM free_requests WHERE holder = ? AND status = 'pending' AND created > ?").get(holder.toLowerCase(), since) as { n: number }).n;
      if (mine >= MAX_PENDING_PER_HOLDER) throw new HttpError(429, `you already have ${mine} requests waiting for review`);
      const all = (db.prepare("SELECT COUNT(*) AS n FROM free_requests WHERE status = 'pending' AND created > ?").get(since) as { n: number }).n;
      if (all >= MAX_PENDING_TOTAL) throw new HttpError(503, 'the review queue is full; try again later');

      db.prepare('INSERT INTO free_requests(id, holder, title, reward, duration_sec, request_json, status, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        id, holder.toLowerCase(), terms.title.slice(0, 200), reward.toString(), durationSec, toJson({ terms, review: b.review, signature: b.signature }), 'pending', nowSec(),
      );
      return { status: 200, body: { ok: true, id, status: 'pending' } };
    }

    if (is('GET', 'requests')) {
      if (!pool) throw new HttpError(404, 'free bounties are not set up on this deployment');
      const limit = Number(url.searchParams.get('limit') ?? 50);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new HttpError(400, 'limit must be 1..200');
      const where: string[] = [];
      const args: (string | number)[] = [];
      const h = url.searchParams.get('holder');
      if (h !== null) {
        if (!isAddress(h)) throw new HttpError(400, 'holder must be an address');
        where.push('holder = ?');
        args.push(h.toLowerCase());
      }
      const st = url.searchParams.get('status');
      if (st !== null) {
        if (!(STATUSES as readonly string[]).includes(st)) throw new HttpError(400, `status must be one of ${STATUSES.join(', ')}`);
        where.push('status = ?');
        args.push(st);
      }
      const rows = db
        .prepare(`SELECT * FROM free_requests ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created DESC LIMIT ?`)
        .all(...args, limit) as unknown as RequestRow[];
      const now = await chainNow();
      return { status: 200, body: { pool, requests: rows.map((r) => summary(r, now)) } };
    }

    if (is('GET', 'requests', '*')) {
      if (!pool) throw new HttpError(404, 'free bounties are not set up on this deployment');
      const r = getRow(segs[1]!);
      const full = JSON.parse(r.request_json) as { terms: TaskTerms; review: unknown; signature: Hex };
      return { status: 200, body: { ...summary(r, await chainNow()), terms: full.terms, review: full.review, signature: full.signature } };
    }

    if (is('POST', 'requests', '*', 'decision')) {
      if (!pool) throw new HttpError(404, 'free bounties are not set up on this deployment');
      const r = getRow(segs[1]!);
      const b = (await readJson(req, 16 * 1024)) as { approve?: Record<string, unknown>; reject?: Record<string, unknown> };
      if (!!b.approve === !!b.reject) throw new HttpError(400, 'send exactly one of approve or reject');
      const t = await chainNow();
      // an approval that ran out unused can be given again; a rejection is final
      const approvalOpen = r.status === 'approved' && r.decision_json !== null && (JSON.parse(r.decision_json) as { expiry: number }).expiry < t && !postedTask(r.id);
      if (r.status !== 'pending' && !approvalOpen) throw new HttpError(409, `the request is already ${r.status}`);

      if (b.reject) {
        const reason = b.reject.reason;
        if (typeof reason !== 'string' || !reason.trim() || reason.length > FREE_REASON_MAX || /[\u0000-\u001f\u007f]/.test(reason)) {
          throw new HttpError(400, `reason must be one line of 1 to ${FREE_REASON_MAX} characters`);
        }
        if (!isEcdsaSig(b.reject.signature)) throw new HttpError(400, 'signature must be a 65-byte signature');
        const signer = await recoverMessageAddress({ message: freeRejectMessage(cfg.chainId, pool!, r.id as Hex, reason), signature: b.reject.signature }).catch(() => {
          throw new HttpError(400, 'bad signature');
        });
        const curator = await requireCurator(signer);
        db.prepare("UPDATE free_requests SET status = 'rejected', decision_json = ?, decided = ? WHERE id = ?").run(toJson({ reason, signature: b.reject.signature, curator }), nowSec(), r.id);
        return { status: 200, body: summary(getRow(r.id), t) };
      }

      const a = b.approve!;
      const deadline = a.deadline;
      const expiry = a.expiry;
      if (typeof deadline !== 'number' || !Number.isSafeInteger(deadline) || typeof expiry !== 'number' || !Number.isSafeInteger(expiry)) {
        throw new HttpError(400, 'deadline and expiry must be unix seconds');
      }
      // ten minutes of slack for blocks mined between the curator's read and this one
      if (expiry <= t || expiry > t + FREE_APPROVAL_TTL_SEC + 600) throw new HttpError(422, `expiry must be within ${FREE_APPROVAL_TTL_SEC / 3600} hours from now`);
      // posted at the last moment, the bounty must still meet the escrow's one-hour minimum
      if (deadline < expiry + 2 * 3600 || deadline > t + 30 * 86_400 - 3600) throw new HttpError(422, 'deadline must be at least two hours after expiry and inside the escrow\'s 30 days');
      if (!isEcdsaSig(a.signature)) throw new HttpError(400, 'signature must be a 65-byte signature');
      const typed = freeBountyTypedData(cfg.chainId, pool!, { holder: getAddress(r.holder), reward: BigInt(r.reward), deadline, termsHash: r.id as Hex, expiry });
      const signer = await recoverTypedDataAddress({ ...typed, signature: a.signature }).catch(() => {
        throw new HttpError(400, 'bad signature');
      });
      const curator = await requireCurator(signer);
      db.prepare("UPDATE free_requests SET status = 'approved', decision_json = ?, decided = ? WHERE id = ?").run(toJson({ deadline, expiry, signature: a.signature, curator }), nowSec(), r.id);
      return { status: 200, body: summary(getRow(r.id), t) };
    }

    return null;
  }

  return { handle };
}
