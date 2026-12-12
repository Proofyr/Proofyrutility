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
}

// ------------------------------------------------------------------ helpers

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

function rateLimiter(limit: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (key: string): boolean => {
    const t = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < t) {
      if (hits.size > 50_000) hits.clear();
      hits.set(key, { n: 1, reset: t + windowMs });
      return true;
    }
    return ++h.n <= limit;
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

function parseTaskId(s: string | undefined): string {
  if (!s || !/^\d{1,78}$/.test(s)) throw new HttpError(400, 'bad task id');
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
    if (k === name) return decodeURIComponent(v.join('='));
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
    title: r.title ?? null, hasTerms: r.terms_json != null,
  };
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

/** Agents with at least one paid win, ranked: wins, then total paid, then the earliest first win. */
function ranking(db: Db) {
  const by = new Map<string, WinRow[]>();
  for (const w of wins(db)) by.set(w.winner, [...(by.get(w.winner) ?? []), w]);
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
      totalPaid: Object.values(paidByToken).reduce((s, v) => s + BigInt(v), 0n).toString(),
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

  const clientIp = (req: IncomingMessage): string => {
    if (cfg.trustProxy) {
      const xff = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim();
      if (xff) return xff;
    }
    return req.socket.remoteAddress ?? 'unknown';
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
    res.writeHead(status, headers);
    res.end(status === 204 ? undefined : json(body));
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
        return send(req, res, 200, { ok: true, indexedTo: d.indexer.cursor().toString() });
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
        const rows = ranking(db);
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
        const pos = ws.length ? ranking(db).findIndex((r) => r.agent === a) : -1;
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
        const fwd = await toArbiter('/terms/check', terms);
        return send(req, res, fwd.status, fwd.json);
      }

      // ---------------------------------------------------------- auth
      if (is('GET', 'auth', 'nonce')) return send(req, res, 200, auth.issueNonce());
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
        const sql = `SELECT t.*, tt.terms_json, tt.title FROM tasks t LEFT JOIN task_terms tt ON tt.task_id = t.id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id_num DESC LIMIT ?`;
        const rows = db.prepare(sql).all(...args, limit) as Record<string, unknown>[];
        return send(req, res, 200, { tasks: rows.map(rowTask), next: rows.length === limit ? String(rows.at(-1)!.id) : null });
      }

      if (p[0] === 'tasks' && p.length >= 2) {
        const id = parseTaskId(p[1]);

        if (is('GET', 'tasks', '*')) {
          const r = getTaskRow(id);
          const commits = db.prepare('SELECT worker, commitment, block, log_index AS logIndex, tx FROM commits WHERE task_id = ? ORDER BY block, log_index').all(id);
          return send(req, res, 200, { ...rowTask(r), terms: r.terms_json ? JSON.parse(r.terms_json as string) : null, commits });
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
          const [t, grace, paused] = await Promise.all([
            client.readContract({ address: cfg.escrow, abi: ESCROW_READ, functionName: 'getTask', args: [BigInt(id)] }),
            client.readContract({ address: cfg.escrow, abi: ESCROW_READ, functionName: 'SETTLE_GRACE' }),
            client.readContract({ address: cfg.escrow, abi: ESCROW_READ, functionName: 'paused' }),
          ]);
          if (t.status === 0) throw new HttpError(404, 'task not found');
          const [cap, escrowBalance] = await Promise.all([
            client.readContract({ address: cfg.escrow, abi: ESCROW_READ, functionName: 'maxReward', args: [t.token] }),
            client.readContract({ address: t.token, abi: ERC20_READ, functionName: 'balanceOf', args: [cfg.escrow] }),
          ]);
          const row = db.prepare('SELECT terms_json FROM task_terms WHERE task_id = ?').get(id) as { terms_json: string | null } | undefined;
          let termsCheck: 'missing' | 'match' | 'mismatch' = 'missing';
          if (row?.terms_json) termsCheck = termsHash(JSON.parse(row.terms_json)).toLowerCase() === t.termsHash.toLowerCase() ? 'match' : 'mismatch';
          const arb = monitor.current();
          return send(req, res, 200, {
            taskId: id,
            status: STATUS_NAMES[t.status],
            funds: { locked: t.status === 1, token: t.token, reward: t.reward, escrow: cfg.escrow, escrowTokenBalance: escrowBalance },
            refund: {
              // after this time anyone can return the reward to the poster; refunds can never be paused
              availableAt: Number(t.deadline + grace),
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
          try {
            validateTerms(terms);
          } catch (e) {
            throw new HttpError(422, `invalid terms: ${(e as Error).message}`);
          }
          const t = await client.readContract({ address: cfg.escrow, abi: ESCROW_READ, functionName: 'getTask', args: [BigInt(id)] });
          if (t.status === 0) throw new HttpError(404, 'task not found on-chain');
          if (termsHash(terms as never).toLowerCase() !== t.termsHash.toLowerCase()) throw new HttpError(422, 'terms do not match the on-chain termsHash');
          const fwd = await toArbiter(`/tasks/${id}/terms`, terms);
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
          const fwd = await toArbiter(`/tasks/${id}/submissions`, { worker: b.worker, salt: b.salt, sealed: b.sealed });
          return send(req, res, fwd.status, fwd.json);
        }

        if (is('GET', 'tasks', '*', 'judging')) {
          // per-submission verdicts from the arbiter (pass/fail and exit codes only, never test output)
          const fwd = await toArbiter(`/tasks/${id}`);
          return send(req, res, fwd.status, fwd.json);
        }

        if (is('GET', 'tasks', '*', 'award')) {
          const fwd = await toArbiter(`/tasks/${id}/award`);
          return send(req, res, fwd.status, fwd.json);
        }
      }

      // ---------------------------------------------------------- transparency
      if (is('GET', 'feed')) {
        const limit = limitParam(url);
        const before = url.searchParams.get('before');
        const rows = before
          ? db.prepare('SELECT * FROM events WHERE admin = 1 AND block < ? ORDER BY block DESC, log_index DESC LIMIT ?').all(Number(before), limit)
          : db.prepare('SELECT * FROM events WHERE admin = 1 ORDER BY block DESC, log_index DESC LIMIT ?').all(limit);
        return send(req, res, 200, {
          events: (rows as Record<string, unknown>[]).map((r) => ({ ...r, args: JSON.parse(r.args as string) })),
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

        const tokens = [...new Set(history.filter((h) => h.name === 'CapsSet').map((h) => (h.args as { token: string }).token))];
        const read = <T>(functionName: string, args: unknown[] = []) =>
          client.readContract({ address: w, abi: WALLET_READ, functionName, args } as never) as Promise<T>;
        const [frozen, agent, agentValidUntil] = await Promise.all([read<boolean>('frozen'), read<Address>('agent'), read<bigint>('agentValidUntil')]);
        const caps = await Promise.all(
          tokens.map(async (token) => {
            const [c, remaining] = await Promise.all([read<readonly [bigint, bigint]>('caps', [token]), read<bigint>('remainingToday', [token])]);
            return { token, perTx: c[0], daily: c[1], remainingToday: remaining };
          }),
        );
        const queuedOps = [...new Set(history.filter((h) => h.name === 'Queued').map((h) => (h.args as { op: Hex }).op))];
        const pending = (
          await Promise.all(queuedOps.map(async (op) => ({ op, readyAt: Number(await read<bigint>('queued', [op])) })))
        ).filter((q) => q.readyAt > 0);
        return send(req, res, 200, { ...row, live: { frozen, agent, agentValidUntil, caps, pendingLoosenings: pending }, history });
      }

      throw new HttpError(404, 'not found');
    } catch (e) {
      if (e instanceof HttpError || e instanceof AuthError) return send(req, res, e.status, { error: e.message });
      console.error('[api] internal error', e);
      return send(req, res, 500, { error: 'internal error' });
    }
  });
}
