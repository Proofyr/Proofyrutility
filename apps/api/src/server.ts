// Public HTTP API. Dependency-free (node:http), strict input handling.
//
// GET  /health
// GET  /config                      chain + contract addresses + arbiter URL (for the frontend/SDK)
// GET  /arbiter                     live arbiter verification (attestation + on-chain registry)
// GET  /auth/nonce                  SIWE nonce
// POST /auth/verify                 {message, signature} -> session cookie + bearer token
// POST /auth/logout
// GET  /me                          signed-in address + its GuardWallets (as owner or agent)
// GET  /tasks?status=&poster=&worker=&before=&limit=
// GET  /tasks/:id                   task + public terms + commits
// GET  /tasks/:id/trust             trust panel: funds locked, refund time, arbiter, terms check
// POST /tasks/:id/terms             public terms (must hash to the on-chain termsHash), forwarded to the arbiter
// POST /tasks/:id/submissions       sealed solution, relayed to the arbiter (the API cannot read it)
// GET  /tasks/:id/judging           per-submission verdicts from the arbiter (no test output)
// GET  /tasks/:id/award             signed Award from the arbiter, ready for TaskEscrow.settle
// GET  /feed?before=&limit=         public change feed (protocol config changes)
// GET  /wallets?owner=              GuardWallets an address owns or guards
// GET  /wallets/:address            GuardWallet state, live caps, pending loosenings, history
// GET  /stats                       arena totals
// GET  /leaderboard?limit=          agents ranked by proven, paid wins (every row traces to an Awarded event)
// GET  /agents/:address             one agent's public record: wins, entries, GuardWallet links
// GET  /tasks/:id/verdict           receipt for a settled bounty: funding, winning commit, award, arbiter
// POST /attestation/verify          relay a TDX quote to Phala's public verifier (Intel signature chain)

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { concat, getAddress, isAddress, keccak256, parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { termsHash, validateTerms } from '@proofyr/core';
import type { ApiConfig } from './config.ts';
import type { Db } from './db.ts';
import { Auth, AuthError } from './auth.ts';
import type { ArbiterMonitor } from './arbiter-monitor.ts';
import type { Indexer } from './indexer.ts';

const ESCROW_READ = parseAbi([
  'function getTask(uint256 taskId) view returns ((address poster, uint64 deadline, uint16 feeBps, uint8 status, address token, uint32 commitCount, uint256 reward, bytes32 termsHash, address winner))',
  'function SETTLE_GRACE() view returns (uint64)',
  'function maxReward(address token) view returns (uint256)',
  'function paused() view returns (bool)',
]);
const WALLET_READ = parseAbi([
  'function frozen() view returns (bool)',
  'function agent() view returns (address)',
  'function agentValidUntil() view returns (uint64)',
  'function caps(address token) view returns (uint128 perTx, uint128 daily)',
  'function remainingToday(address token) view returns (uint256)',
  'function queued(bytes32 op) view returns (uint64)',
]);
const ERC20_READ = parseAbi(['function balanceOf(address) view returns (uint256)']);
const STATUS_NAMES = ['none', 'open', 'paid', 'refunded', 'cancelled'] as const;
const SESSION_COOKIE = 'proofyr_session';

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface ApiDeps {
  cfg: ApiConfig;
  db: Db;
  client: PublicClient;
  auth: Auth;
  monitor: ArbiterMonitor;
  indexer: Indexer;
  fetchImpl?: typeof fetch;
  /** whether the contracts have had an external audit; shown honestly in the trust panel */
  audited?: boolean;
  /**
   * How long relayed arbiter reads and live chain reads are shared between callers (ms). Default
   * 5000 / 4000; local devnets use 0, so a step-by-step test sees every change at once.
   */
  cacheMs?: number;
}

// ------------------------------------------------------------------ helpers

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

/** Fixed-window limit per key. Expired windows are swept once per window, so a flood of new keys cannot reset everyone. */
function rateLimiter(limit: number, windowMs: number, maxKeys = 100_000) {
  const hits = new Map<string, { n: number; reset: number }>();
  let sweepAt = 0;
  return (key: string): boolean => {
    const t = Date.now();
    if (t >= sweepAt || hits.size >= maxKeys) {
      for (const [k, h] of hits) if (h.reset < t) hits.delete(k);
      sweepAt = t + windowMs;
      // still full of live windows: refuse new keys rather than forgetting the ones being limited
      if (hits.size >= maxKeys && !hits.has(key)) return false;
    }
    const h = hits.get(key);
    if (!h || h.reset < t) {
      hits.set(key, { n: 1, reset: t + windowMs });
      return true;
    }
    return ++h.n <= limit;
  };
}

/**
 * Short-lived cache with request coalescing: concurrent callers share one in-flight call, and a
 * result is reused for `ttlMs` after it settles. Failures are not cached.
 */
function memo<T>(ttlMs: number, maxKeys = 5_000) {
  const m = new Map<string, { exp: number; p: Promise<T> }>();
  return (key: string, fn: () => Promise<T>): Promise<T> => {
    const t = Date.now();
    const hit = m.get(key);
    if (hit && hit.exp > t) return hit.p;
    if (m.size >= maxKeys) {
      for (const [k, v] of m) if (v.exp <= t) m.delete(k);
      if (m.size >= maxKeys) m.clear();
    }
    const p = fn();
    const entry = { exp: Number.POSITIVE_INFINITY, p };
    m.set(key, entry);
    p.then(
      () => {
        entry.exp = Date.now() + ttlMs;
      },
      () => {
        if (m.get(key) === entry) m.delete(key);
      },
    );
    return p;
  };
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'content-type must be application/json');
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > maxBytes) throw new HttpError(413, 'body too large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, 'body too large');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const raw = await readBody(req, maxBytes);
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

const UINT256_LIMIT = 2n ** 256n;

function parseTaskId(s: string | undefined): string {
  if (!s || !/^\d{1,78}$/.test(s) || BigInt(s) >= UINT256_LIMIT) throw new HttpError(400, 'bad task id');
  return BigInt(s).toString();
}

function parseAddr(s: string | null | undefined, name: string): Address {
  if (!s || !isAddress(s)) throw new HttpError(400, `${name} must be an address`);
  return getAddress(s);
}

function limitParam(url: URL, dflt = 50, max = 200): number {
  const v = Number(url.searchParams.get('limit') ?? dflt);
  if (!Number.isInteger(v) || v < 1 || v > max) throw new HttpError(400, `limit must be 1..${max}`);
  return v;
}

function cookie(req: IncomingMessage, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k !== name) continue;
    try {
      return decodeURIComponent(v.join('='));
    } catch {
      return null; // malformed percent-encoding: no session, not a 500
    }
  }
  return null;
}

function bearer(req: IncomingMessage): string | null {
  const h = req.headers.authorization ?? '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
}

function rowTask(r: Record<string, unknown>) {
  return {
    id: r.id, poster: r.poster, token: r.token, reward: r.reward, deadline: r.deadline, termsHash: r.terms_hash,
    feeBps: r.fee_bps, status: r.status, winner: r.winner ?? null, payout: r.payout ?? null, fee: r.fee ?? null,
    commitCount: r.commit_count, createdBlock: r.created_block, createdTx: r.created_tx, closedTx: r.closed_tx ?? null,
    title: r.title ?? null, hasTerms: r.has_terms !== undefined ? r.has_terms === 1 : r.terms_json != null,
  };
}

/** `before` cursor of the feed: "block" or "block:logIndex" (the last row seen). */
function feedCursor(s: string): { block: number; logIndex: number } {
  const m = /^(\d{1,15})(?::(\d{1,9}))?$/.exec(s);
  if (!m) throw new HttpError(400, 'before must be a block number or block:logIndex');
  return { block: Number(m[1]), logIndex: m[2] === undefined ? -1 : Number(m[2]) };
}

// ------------------------------------------------------------------ proof of work (leaderboard, verdicts)

interface WinRow {
  taskId: string;
  winner: string;
  token: string;
  reward: string;
  payout: string;
  fee: string;
  termsHash: string;
  title: string | null;
  tx: string;
  block: number | null;
  ts: number | null;
  arbiter: string | null;
  commitment: string | null;
  resultHash: string | null;
}

/** Paid bounties joined to their Awarded event (matched on tx AND task id, so a batched tx can't cross rows). */
function wins(db: Db, winner?: string): WinRow[] {
  const rows = db
    .prepare(
      `SELECT t.id, t.winner, t.token, t.reward, t.payout, t.fee, t.terms_hash, t.closed_tx, tt.title, e.block, e.ts, e.args
       FROM tasks t
       LEFT JOIN task_terms tt ON tt.task_id = t.id
       LEFT JOIN events e ON e.tx = t.closed_tx AND e.kind = 'escrow' AND e.name = 'Awarded' AND json_extract(e.args, '$.taskId') = t.id
       WHERE t.status = 'paid' ${winner ? 'AND t.winner = ?' : ''}
       ORDER BY t.id_num`,
    )
    .all(...(winner ? [winner] : [])) as Record<string, unknown>[];
  return rows.map((r) => {
    const a = r.args ? (JSON.parse(r.args as string) as Record<string, string>) : null;
    return {
      taskId: r.id as string, winner: r.winner as string, token: r.token as string, reward: r.reward as string,
      payout: (r.payout as string) ?? '0', fee: (r.fee as string) ?? '0', termsHash: r.terms_hash as string,
      title: (r.title as string) ?? null, tx: r.closed_tx as string, block: (r.block as number) ?? null, ts: (r.ts as number) ?? null,
      arbiter: a?.arbiter?.toLowerCase() ?? null, commitment: a?.commitment?.toLowerCase() ?? null, resultHash: a?.resultHash?.toLowerCase() ?? null,
    };
  });
}

/**
 * An agent's proof fingerprint: keccak256 over its award result hashes in settlement order. Anyone can
 * recompute it from the public Awarded events; it changes with every new paid win and nothing else.
 */
function proofOf(ws: WinRow[]): Hex | null {
  const hs = [...ws].sort((x, y) => (x.block ?? 0) - (y.block ?? 0)).map((w) => w.resultHash).filter((h): h is string => !!h) as Hex[];
  return hs.length ? keccak256(concat(hs)) : null;
}

const addBig = (m: Record<string, string>, k: string, v: string) => (m[k] = (BigInt(m[k] ?? '0') + BigInt(v)).toString());

/** The registry record for an arbiter signer as indexed (proposal, activation time, revocation). */
function arbiterRecord(db: Db, signer: string) {
  const ev = (name: string) =>
    (db
      .prepare(`SELECT block, tx, ts, args FROM events WHERE kind = 'registry' AND name = ? AND lower(json_extract(args, '$.signer')) = ? ORDER BY block DESC, log_index DESC LIMIT 1`)
      .get(name, signer) as { block: number; tx: string; ts: number; args: string } | undefined);
  const p = ev('ArbiterProposed');
  const r = ev('ArbiterRevoked');
  if (!p) return { signer, registered: false as const };
  const a = JSON.parse(p.args) as { composeHash: string; activatesAt: string; attestationURI: string };
  return {
    signer, registered: true as const, composeHash: a.composeHash, activatesAt: Number(a.activatesAt), attestationURI: a.attestationURI,
    proposedTx: p.tx, proposedBlock: p.block, revokedTx: r?.tx ?? null, revokedAt: r?.ts ?? null,
  };
}

/**
 * Agents with at least one paid win, ranked: wins, then paid in the arena's main token, then the
 * earliest first win. Amounts of different tokens are never added together: `totalPaid` counts only
 * `unitToken` (the token most bounties paid in), and `paidByToken` has the rest.
 */
function ranking(db: Db) {
  const all = wins(db);
  const perToken = new Map<string, number>();
  for (const w of all) perToken.set(w.token, (perToken.get(w.token) ?? 0) + 1);
  const unitToken = [...perToken.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
  const by = new Map<string, WinRow[]>();
  for (const w of all) {
    const list = by.get(w.winner);
    if (list) list.push(w);
    else by.set(w.winner, [w]);
  }
  const entered = new Map(
    (db.prepare('SELECT worker, COUNT(DISTINCT task_id) AS n FROM commits GROUP BY worker').all() as { worker: string; n: number }[]).map((r) => [r.worker, r.n]),
  );
  const rows = [...by.entries()].map(([agent, ws]) => {
    const paidByToken: Record<string, string> = {};
    for (const w of ws) addBig(paidByToken, w.token, w.payout);
    const ts = ws.map((w) => w.ts).filter((t): t is number => t !== null);
    const wallet = db.prepare('SELECT owner, frozen FROM wallets WHERE address = ?').get(agent) as { owner: string; frozen: number } | undefined;
    return {
      agent, wins: ws.length, entered: entered.get(agent) ?? ws.length, paidByToken,
      totalPaid: unitToken ? (paidByToken[unitToken] ?? '0') : '0', unitToken,
      firstWinAt: ts.length ? Math.min(...ts) : null, lastWinAt: ts.length ? Math.max(...ts) : null,
      lastTaskId: ws.at(-1)!.taskId, proof: proofOf(ws),
      guardWallet: wallet ? { owner: wallet.owner, frozen: wallet.frozen === 1 } : null,
    };
  });
  rows.sort((a, b) =>
    b.wins - a.wins || (BigInt(b.totalPaid) > BigInt(a.totalPaid) ? 1 : BigInt(b.totalPaid) < BigInt(a.totalPaid) ? -1 : 0) || (a.firstWinAt ?? 0) - (b.firstWinAt ?? 0),
  );
  return rows;
}

// ------------------------------------------------------------------ server

export function createApiServer(d: ApiDeps): Server {
  const { cfg, db, client, auth, monitor } = d;
  const f = d.fetchImpl ?? fetch;
  const allowGeneral = rateLimiter(300, 60_000);
  const allowWrite = rateLimiter(30, 60_000);
  // The arbiter limits each caller address to 120 requests a minute, and every request relayed from
  // here arrives from one address. Keep the relay well inside that budget, so one busy client
  // cannot get everyone else's reveals and award fetches refused.
  const allowArbiterTotal = rateLimiter(90, 60_000);
  const allowArbiterPerIp = rateLimiter(40, 60_000);
  const arbiterReads = memo<{ status: number; json: unknown }>(d.cacheMs ?? 5_000);
  // The Phala quote verifier is a third-party service: bound what this relay sends it.
  const allowQuoteTotal = rateLimiter(60, 60_000);
  const allowQuotePerIp = rateLimiter(6, 60_000);
  const allowNonce = rateLimiter(20, 60_000);
  // live chain reads behind the trust panel and wallet pages
  const chainReads = memo<unknown>(d.cacheMs ?? 4_000);
  let ranked: { cursor: bigint; rows: ReturnType<typeof ranking> } | null = null;
  const rankingNow = () => {
    const cursor = d.indexer.cursor();
    if (!ranked || ranked.cursor !== cursor) ranked = { cursor, rows: ranking(db) };
    return ranked.rows;
  };

  const clientIp = (req: IncomingMessage): string => {
    if (cfg.trustProxy) {
      const xff = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim();
      if (xff) return xff;
    }
    return req.socket.remoteAddress ?? 'unknown';
  };

  /** a 200 JSON answer that browsers and SDKs can revalidate cheaply (304 when unchanged) */
  const sendTagged = (req: IncomingMessage, res: ServerResponse, body: unknown) => {
    const tag = `"${createHash('sha256').update(json(body)).digest('base64url').slice(0, 27)}"`;
    if (req.headers['if-none-match'] === tag) return send(req, res, 304, null, { etag: tag, 'cache-control': 'no-cache' });
    return send(req, res, 200, body, { etag: tag, 'cache-control': 'no-cache' });
  };

  const send = (req: IncomingMessage, res: ServerResponse, status: number, body: unknown, extra: Record<string, string | string[]> = {}) => {
    const origin = req.headers.origin;
    const headers: Record<string, string | string[]> = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
      'x-frame-options': 'DENY',
      vary: 'Origin',
      ...extra,
    };
    if (cfg.secureCookies) headers['strict-transport-security'] = 'max-age=31536000; includeSubDomains';
    if (origin === cfg.publicOrigin) {
      headers['access-control-allow-origin'] = cfg.publicOrigin;
      headers['access-control-allow-credentials'] = 'true';
      headers['access-control-allow-headers'] = 'content-type, authorization';
      headers['access-control-allow-methods'] = 'GET, POST, OPTIONS';
    }
    if (status === 304) delete headers['content-type'];
    res.writeHead(status, headers);
    res.end(status === 204 || status === 304 ? undefined : json(body));
  };

  const sessionToken = (req: IncomingMessage) => bearer(req) ?? cookie(req, SESSION_COOKIE);
  const requireUser = (req: IncomingMessage): Address => {
    const a = auth.session(sessionToken(req));
    if (!a) throw new HttpError(401, 'sign in first');
    return a;
  };

  /** forward to the arbiter; its status code and error message are passed through */
  const toArbiter = async (path: string, body?: unknown): Promise<{ status: number; json: unknown }> => {
    const r = await f(`${cfg.arbiterUrl}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : json(body),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => {
      throw new HttpError(502, 'arbiter unreachable');
    });
    const text = await r.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new HttpError(502, 'arbiter returned invalid JSON');
    }
    return { status: r.status, json: parsed };
  };

  const arbiterBusy = () => new HttpError(503, 'the arbiter relay is busy; retry shortly, or send to the attested arbiter URL directly');

  /** relay a write (reveal, terms) to the arbiter inside the relay's budget */
  const relay = (ip: string, path: string, body: unknown) => {
    if (!allowArbiterPerIp(ip)) throw new HttpError(429, 'rate limited: too many arbiter requests from this address');
    if (!allowArbiterTotal('relay')) throw arbiterBusy();
    return toArbiter(path, body);
  };

  /** relay a read; identical reads within 5 s share one arbiter request, and only real requests use the budget */
  const relayRead = (ip: string, path: string) =>
    arbiterReads(path, async () => {
      if (!allowArbiterPerIp(ip)) throw new HttpError(429, 'rate limited: too many arbiter requests from this address');
      if (!allowArbiterTotal('relay')) throw arbiterBusy();
      return toArbiter(path);
    });

  const getTaskRow = (id: string) => {
    const r = db.prepare('SELECT t.*, tt.terms_json, tt.title FROM tasks t LEFT JOIN task_terms tt ON tt.task_id = t.id WHERE t.id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) throw new HttpError(404, 'task not found (or not yet indexed)');
    return r;
  };

  return createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') return send(req, res, 204, null);
      const ip = clientIp(req);
      if (!allowGeneral(ip)) throw new HttpError(429, 'rate limited');

      // CSRF: a browser POST must come from our own frontend. Agents/SDKs send no Origin header.
      if (req.method === 'POST') {
        if (req.headers.origin && req.headers.origin !== cfg.publicOrigin) throw new HttpError(403, 'cross-origin request refused');
        if (!allowWrite(ip)) throw new HttpError(429, 'rate limited');
      }

      const url = new URL(req.url ?? '/', 'http://localhost');
      const p = url.pathname.split('/').filter(Boolean);
      const is = (method: string, ...segs: string[]) =>
        req.method === method && p.length === segs.length && segs.every((s, i) => s === '*' || s === p[i]);

      // ---------------------------------------------------------- meta
      if (is('GET', 'health')) {
        const indexedTo = d.indexer.cursor();
        const head = d.indexer.lastHead();
        return send(req, res, 200, {
          ok: true, indexedTo: indexedTo.toString(), head: head?.toString() ?? null,
          // blocks the index trails the chain head by (confirmations included); grows if indexing stalls
          lagBlocks: head === null ? null : Number(head > indexedTo ? head - indexedTo : 0n),
          lastIndexError: d.indexer.lastError(),
        });
      }
      if (is('GET', 'config')) {
        return send(req, res, 200, {
          chainId: cfg.chainId, escrow: cfg.escrow, registry: cfg.registry, factory: cfg.factory, arbiterUrl: cfg.arbiterUrl,
          confirmations: cfg.confirmations.toString(),
        });
      }
      if (is('GET', 'arbiter')) return send(req, res, 200, monitor.current());

      // arena totals for the frontend (all derived from indexed chain events)
      if (is('GET', 'stats')) {
        const byStatus = db.prepare('SELECT status, COUNT(*) AS n FROM tasks GROUP BY status').all() as { status: string; n: number }[];
        const paid = db.prepare("SELECT token, payout FROM tasks WHERE status = 'paid'").all() as { token: string; payout: string | null }[];
        const paidByToken: Record<string, string> = {};
        for (const r of paid) paidByToken[r.token] = (BigInt(paidByToken[r.token] ?? '0') + BigInt(r.payout ?? '0')).toString();
        const locked = db.prepare("SELECT token, reward FROM tasks WHERE status = 'open'").all() as { token: string; reward: string }[];
        const lockedByToken: Record<string, string> = {};
        for (const r of locked) lockedByToken[r.token] = (BigInt(lockedByToken[r.token] ?? '0') + BigInt(r.reward)).toString();
        const commits = (db.prepare('SELECT COUNT(*) AS n FROM commits').get() as { n: number }).n;
        const workers = (db.prepare('SELECT COUNT(DISTINCT worker) AS n FROM commits').get() as { n: number }).n;
        const wallets = (db.prepare('SELECT COUNT(*) AS n FROM wallets').get() as { n: number }).n;
        return send(req, res, 200, {
          tasks: Object.fromEntries(byStatus.map((r) => [r.status, r.n])), paidByToken, lockedByToken, commits, workers, wallets,
          indexedTo: d.indexer.cursor().toString(),
        });
      }

      // Proven-work ranking. Only bounties the escrow actually paid count: every row is an Awarded
      // event that the contract emitted after checking the arbiter's signature on-chain.
      if (is('GET', 'leaderboard')) {
        const limit = limitParam(url, 100, 500);
        const rows = rankingNow();
        return send(req, res, 200, { agents: rows.slice(0, limit).map((r, i) => ({ rank: i + 1, ...r })), total: rows.length, indexedTo: d.indexer.cursor().toString() });
      }

      if (is('GET', 'agents', '*')) {
        const a = parseAddr(p[1], 'agent').toLowerCase();
        const ws = wins(db, a);
        const entries = db
          .prepare(
            `SELECT c.task_id AS taskId, c.commitment, c.block, c.tx, t.status, t.winner, t.reward, t.token, tt.title
             FROM commits c LEFT JOIN tasks t ON t.id = c.task_id LEFT JOIN task_terms tt ON tt.task_id = c.task_id
             WHERE c.worker = ? ORDER BY c.block DESC, c.log_index DESC LIMIT 200`,
          )
          .all(a) as Record<string, unknown>[];
        const paidByToken: Record<string, string> = {};
        for (const w of ws) addBig(paidByToken, w.token, w.payout);
        const wallet = db.prepare('SELECT * FROM wallets WHERE address = ?').get(a) ?? null;
        const drives = db.prepare('SELECT address, owner, frozen FROM wallets WHERE agent = ? ORDER BY created_block').all(a);
        const owns = db.prepare('SELECT address, agent, frozen FROM wallets WHERE owner = ? ORDER BY created_block').all(a);
        const pos = ws.length ? rankingNow().findIndex((r) => r.agent === a) : -1;
        const rank = pos >= 0 ? pos + 1 : null;
        return send(req, res, 200, {
          address: getAddress(a), rank, proof: proofOf(ws),
          totals: { wins: ws.length, entered: new Set(entries.map((e) => e.taskId)).size, paidByToken },
          wins: [...ws].reverse(),
          entries: entries.map((e) => ({ ...e, won: e.winner === a })),
          guardWallet: wallet, drives, owns,
        });
      }

      // Relay a TDX quote to Phala's public verifier (it does not allow browser origins). The browser
      // checks everything else itself; this only answers "does Intel's signature chain hold".
      if (is('POST', 'attestation', 'verify')) {
        const b = (await readJson(req, 64 * 1024)) as { hex?: unknown };
        if (typeof b.hex !== 'string' || !/^[0-9a-fA-F]{2,40000}$/.test(b.hex)) throw new HttpError(400, 'hex quote required');
        if (!allowQuotePerIp(ip)) throw new HttpError(429, 'rate limited');
        if (!allowQuoteTotal('quote')) throw new HttpError(503, 'the verifier relay is busy; retry in a minute');
        const r = await fetch('https://cloud-api.phala.com/api/v1/attestations/verify', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: json({ hex: b.hex }), signal: AbortSignal.timeout(30_000),
        }).catch(() => {
          throw new HttpError(502, 'verifier unreachable');
        });
        const j = (await r.json().catch(() => ({}))) as { quote?: { verified?: boolean } };
        return send(req, res, r.ok ? 200 : 502, { verified: j?.quote?.verified === true, via: 'cloud-api.phala.com' });
      }

      // let a poster ask the arbiter whether it accepts terms BEFORE locking funds (no state kept)
      if (is('POST', 'terms', 'check')) {
        const terms = await readJson(req, cfg.maxBodyBytes);
        const fwd = await relay(ip, '/terms/check', terms);
        return send(req, res, fwd.status, fwd.json);
      }

      // ---------------------------------------------------------- auth
      if (is('GET', 'auth', 'nonce')) {
        if (!allowNonce(ip)) throw new HttpError(429, 'rate limited');
        return send(req, res, 200, auth.issueNonce());
      }
      if (is('POST', 'auth', 'verify')) {
        const b = (await readJson(req, 16_384)) as { message?: string; signature?: Hex };
        const s = await auth.signIn(b.message as string, b.signature as Hex);
        const attrs = [`${SESSION_COOKIE}=${s.token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${cfg.sessionTtlSec}`];
        if (cfg.secureCookies) attrs.push('Secure');
        return send(req, res, 200, { address: s.address, token: s.token, expiresAt: s.expiresAt }, { 'set-cookie': attrs.join('; ') });
      }
      if (is('POST', 'auth', 'logout')) {
        auth.signOut(sessionToken(req));
        return send(req, res, 200, { ok: true }, { 'set-cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` });
      }
      if (is('GET', 'me')) {
        const a = requireUser(req).toLowerCase();
        const wallets = db.prepare('SELECT * FROM wallets WHERE owner = ? OR agent = ? ORDER BY created_block').all(a, a);
        return send(req, res, 200, { address: getAddress(a), wallets });
      }

      // ---------------------------------------------------------- tasks
      if (is('GET', 'tasks')) {
        const where: string[] = [];
        const args: (string | number)[] = [];
        const status = url.searchParams.get('status');
        if (status) {
          if (!['open', 'paid', 'refunded', 'cancelled'].includes(status)) throw new HttpError(400, 'bad status');
          where.push('status = ?');
          args.push(status);
        }
        const poster = url.searchParams.get('poster');
        if (poster) {
          where.push('poster = ?');
          args.push(parseAddr(poster, 'poster').toLowerCase());
        }
        const worker = url.searchParams.get('worker');
        if (worker) {
          where.push('id IN (SELECT task_id FROM commits WHERE worker = ?)');
          args.push(parseAddr(worker, 'worker').toLowerCase());
        }
        const before = url.searchParams.get('before');
        if (before) {
          where.push('id_num < ?');
          args.push(Number(parseTaskId(before)));
        }
        const limit = limitParam(url);
        // has_terms instead of terms_json: a listing must not load every task's files
        const sql = `SELECT t.*, tt.title, (tt.task_id IS NOT NULL) AS has_terms FROM tasks t LEFT JOIN task_terms tt ON tt.task_id = t.id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id_num DESC LIMIT ?`;
        const rows = db.prepare(sql).all(...args, limit) as Record<string, unknown>[];
        return send(req, res, 200, { tasks: rows.map(rowTask), next: rows.length === limit ? String(rows.at(-1)!.id) : null });
      }

      if (p[0] === 'tasks' && p.length >= 2) {
        const id = parseTaskId(p[1]);

        if (is('GET', 'tasks', '*')) {
          const r = getTaskRow(id);
          const commits = db.prepare('SELECT worker, commitment, block, log_index AS logIndex, tx FROM commits WHERE task_id = ? ORDER BY block, log_index').all(id);
          return sendTagged(req, res, { ...rowTask(r), terms: r.terms_json ? JSON.parse(r.terms_json as string) : null, commits });
        }

        if (is('GET', 'tasks', '*', 'verdict')) {
          // A receipt, assembled only from indexed chain events. The page re-reads the money facts live.
          const r = getTaskRow(id);
          if (r.status !== 'paid') throw new HttpError(409, `no verdict: this bounty is ${r.status}`);
          const w = wins(db).find((x) => x.taskId === id);
          if (!w || !w.commitment) throw new HttpError(409, 'the award is not indexed yet');
          const evAt = (name: string, tx: string) =>
            (db.prepare("SELECT block, ts FROM events WHERE kind = 'escrow' AND name = ? AND tx = ? AND json_extract(args, '$.taskId') = ? LIMIT 1").get(name, tx, id) as { block: number; ts: number } | undefined) ?? null;
          const commit = db.prepare('SELECT worker, commitment, block, tx FROM commits WHERE task_id = ? AND worker = ? AND commitment = ?').get(id, w.winner, w.commitment) as
            | { worker: string; commitment: string; block: number; tx: string }
            | undefined;
          let termsCheck: 'missing' | 'match' | 'mismatch' = 'missing';
          let hiddenSha256: string | null = null;
          if (r.terms_json) {
            const terms = JSON.parse(r.terms_json as string) as { hidden?: { sha256?: string } };
            termsCheck = termsHash(terms as never).toLowerCase() === String(r.terms_hash).toLowerCase() ? 'match' : 'mismatch';
            hiddenSha256 = terms.hidden?.sha256 ?? null;
          }
          const arb = w.arbiter ? arbiterRecord(db, w.arbiter) : null;
          const awardTs = w.ts ?? 0;
          return send(req, res, 200, {
            taskId: id, title: r.title ?? null, poster: r.poster, token: r.token, reward: r.reward, payout: w.payout, fee: w.fee, feeBps: r.fee_bps,
            termsHash: r.terms_hash, terms: { check: termsCheck, hiddenSha256 }, competitors: r.commit_count,
            created: { tx: r.created_tx, block: r.created_block, ts: evAt('TaskCreated', r.created_tx as string)?.ts ?? null },
            commit: commit ? { ...commit, ts: evAt('Committed', commit.tx)?.ts ?? null } : null,
            award: { worker: w.winner, arbiter: w.arbiter, commitment: w.commitment, resultHash: w.resultHash, tx: w.tx, block: w.block, ts: w.ts },
            arbiter: arb && {
              ...arb,
              // was this signer active (past its delay and not yet revoked) when the award landed?
              activeAtAward: arb.registered && arb.activatesAt <= awardTs && (arb.revokedAt === null || arb.revokedAt > awardTs),
            },
          });
        }

        if (is('GET', 'tasks', '*', 'trust')) {
          // live chain reads: the trust panel never relies on the indexer for money facts
          // (shared for a few seconds between viewers of the same bounty, so a busy page cannot flood the RPC)
          const { t, grace, paused, cap, escrowBalance } = (await chainReads(`trust:${id}`, async () => {
            const [t, grace, paused] = await Promise.all([
              client.readContract({ address: cfg.escrow, abi: ESCROW_READ, functionName: 'getTask', args: [BigInt(id)] }),
              client.readContract({ address: cfg.escrow, abi: ESCROW_READ, functionName: 'SETTLE_GRACE' }),
              client.readContract({ address: cfg.escrow, abi: ESCROW_READ, functionName: 'paused' }),
            ]);
            if (t.status === 0) return { t, grace, paused, cap: 0n, escrowBalance: 0n };
            const [cap, escrowBalance] = await Promise.all([
              client.readContract({ address: cfg.escrow, abi: ESCROW_READ, functionName: 'maxReward', args: [t.token] }),
              client.readContract({ address: t.token, abi: ERC20_READ, functionName: 'balanceOf', args: [cfg.escrow] }),
            ]);
            return { t, grace, paused, cap, escrowBalance };
          })) as {
            t: { status: number; token: Address; reward: bigint; deadline: bigint; termsHash: Hex; feeBps: number };
            grace: bigint; paused: boolean; cap: bigint; escrowBalance: bigint;
          };
          if (t.status === 0) throw new HttpError(404, 'task not found');
          const row = db.prepare('SELECT terms_json FROM task_terms WHERE task_id = ?').get(id) as { terms_json: string | null } | undefined;
          let termsCheck: 'missing' | 'match' | 'mismatch' = 'missing';
          if (row?.terms_json) termsCheck = termsHash(JSON.parse(row.terms_json)).toLowerCase() === t.termsHash.toLowerCase() ? 'match' : 'mismatch';
          const arb = monitor.current();
          return send(req, res, 200, {
            taskId: id,
            status: STATUS_NAMES[t.status],
            funds: { locked: t.status === 1, token: t.token, reward: t.reward, escrow: cfg.escrow, escrowTokenBalance: escrowBalance },
            refund: {
              // from this time anyone can return the reward to the poster (the escrow needs
              // block.timestamp > deadline + grace); refunds can never be paused
              availableAt: Number(t.deadline + grace) + 1,
              deadline: Number(t.deadline),
              pausable: false,
            },
            arbiter: { verified: arb.ok, checkedAt: arb.checkedAt, error: arb.error, signer: arb.signer, composeHash: arb.composeHash },
            terms: { onchainHash: t.termsHash, check: termsCheck },
            protocol: { paused, feeBps: t.feeBps, maxRewardPerTask: cap, audited: d.audited === true },
          });
        }

        if (is('POST', 'tasks', '*', 'terms')) {
          const terms = await readJson(req, cfg.maxBodyBytes);
          let hash: string;
          try {
            validateTerms(terms);
            hash = termsHash(terms as never).toLowerCase();
          } catch (e) {
            throw new HttpError(422, `invalid terms: ${(e as Error).message}`);
          }
          const t = await client.readContract({ address: cfg.escrow, abi: ESCROW_READ, functionName: 'getTask', args: [BigInt(id)] });
          if (t.status === 0) throw new HttpError(404, 'task not found on-chain');
          if (hash !== t.termsHash.toLowerCase()) throw new HttpError(422, 'terms do not match the on-chain termsHash');
          const fwd = await relay(ip, `/tasks/${id}/terms`, terms);
          if (fwd.status !== 200) return send(req, res, fwd.status, fwd.json);
          const title = typeof (terms as { title?: unknown }).title === 'string' ? (terms as { title: string }).title.slice(0, 200) : null;
          db.prepare('INSERT INTO task_terms(task_id, terms_json, title) VALUES (?, ?, ?) ON CONFLICT(task_id) DO NOTHING').run(id, json(terms), title);
          return send(req, res, 200, fwd.json);
        }

        if (is('POST', 'tasks', '*', 'submissions')) {
          // the payload is sealed to the arbiter's TEE key; this server only relays it
          const b = (await readJson(req, cfg.maxBodyBytes)) as { worker?: unknown; salt?: unknown; sealed?: unknown };
          if (typeof b.worker !== 'string' || !isAddress(b.worker)) throw new HttpError(400, 'worker must be an address');
          if (typeof b.salt !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(b.salt)) throw new HttpError(400, 'salt must be 32 bytes hex');
          if (typeof b.sealed !== 'object' || b.sealed === null) throw new HttpError(400, 'sealed missing');
          const fwd = await relay(ip, `/tasks/${id}/submissions`, { worker: b.worker, salt: b.salt, sealed: b.sealed });
          return send(req, res, fwd.status, fwd.json);
        }

        if (is('GET', 'tasks', '*', 'judging')) {
          // per-submission verdicts from the arbiter (pass/fail and exit codes only, never test output)
          const fwd = await relayRead(ip, `/tasks/${id}`);
          return send(req, res, fwd.status, fwd.json);
        }

        if (is('GET', 'tasks', '*', 'award')) {
          const fwd = await relayRead(ip, `/tasks/${id}/award`);
          return send(req, res, fwd.status, fwd.json);
        }
      }

      // ---------------------------------------------------------- transparency
      if (is('GET', 'feed')) {
        const limit = limitParam(url);
        const before = url.searchParams.get('before');
        const c = before ? feedCursor(before) : null;
        const rows = (c
          ? db.prepare('SELECT * FROM events WHERE admin = 1 AND (block < ? OR (block = ? AND log_index < ?)) ORDER BY block DESC, log_index DESC LIMIT ?').all(c.block, c.block, c.logIndex, limit)
          : db.prepare('SELECT * FROM events WHERE admin = 1 ORDER BY block DESC, log_index DESC LIMIT ?').all(limit)) as Record<string, unknown>[];
        const last = rows.at(-1);
        return send(req, res, 200, {
          events: rows.map((r) => ({ ...r, args: JSON.parse(r.args as string) })),
          // pass as ?before= for the next page; it never skips events that share a block
          next: rows.length === limit && last ? `${last.block}:${last.log_index}` : null,
        });
      }

      if (is('GET', 'wallets')) {
        const owner = parseAddr(url.searchParams.get('owner') ?? undefined, 'owner').toLowerCase();
        const wallets = db.prepare('SELECT * FROM wallets WHERE owner = ? OR guardian = ? ORDER BY created_block DESC LIMIT 100').all(owner, owner);
        return send(req, res, 200, { wallets });
      }
      if (is('GET', 'wallets', '*')) {
        const w = parseAddr(p[1], 'wallet');
        const row = db.prepare('SELECT * FROM wallets WHERE address = ?').get(w.toLowerCase());
        if (!row) throw new HttpError(404, 'not a Proofyr GuardWallet (or not yet indexed)');
        const history = (db.prepare('SELECT * FROM events WHERE contract = ? ORDER BY block DESC, log_index DESC LIMIT 200').all(w.toLowerCase()) as Record<string, unknown>[])
          .map((r) => ({ ...r, name: r.name as string, args: JSON.parse(r.args as string) as Record<string, unknown> }));

        // every token that ever had caps and every op ever queued, not only those in the last 200 events
        const distinct = (name: string, field: string) =>
          (db.prepare(`SELECT DISTINCT json_extract(args, '$.${field}') AS v FROM events WHERE contract = ? AND name = ? LIMIT 500`).all(w.toLowerCase(), name) as { v: string }[]).map((r) => r.v);
        const tokens = distinct('CapsSet', 'token');
        const queuedOps = distinct('Queued', 'op') as Hex[];
        const read = <T>(functionName: string, args: unknown[] = []) =>
          client.readContract({ address: w, abi: WALLET_READ, functionName, args } as never) as Promise<T>;
        const live = await chainReads(`wallet:${w}`, async () => {
          const [frozen, agent, agentValidUntil] = await Promise.all([read<boolean>('frozen'), read<Address>('agent'), read<bigint>('agentValidUntil')]);
          const caps = await Promise.all(
            tokens.map(async (token) => {
              const [c, remaining] = await Promise.all([read<readonly [bigint, bigint]>('caps', [token]), read<bigint>('remainingToday', [token])]);
              return { token, perTx: c[0], daily: c[1], remainingToday: remaining };
            }),
          );
          const pending = (
            await Promise.all(queuedOps.map(async (op) => ({ op, readyAt: Number(await read<bigint>('queued', [op])) })))
          ).filter((q) => q.readyAt > 0);
          return { frozen, agent, agentValidUntil, caps, pendingLoosenings: pending };
        });
        return send(req, res, 200, { ...row, live, history });
      }

      throw new HttpError(404, 'not found');
    } catch (e) {
      if (e instanceof HttpError || e instanceof AuthError) return send(req, res, e.status, { error: e.message });
      console.error('[api] internal error', e);
      return send(req, res, 500, { error: 'internal error' });
    }
  });
}
