// HTTP API of the arbiter. Small, dependency-free, strict input handling.
//
// GET  /health                      liveness
// GET  /info                        signer, seal public key, chain, escrow, compose hash
// GET  /attestation?nonce=<32B hex> fresh TDX attestation binding signer + seal key + nonce
// POST /terms/check                 validate terms without storing (body: terms)
// POST /tasks/:id/terms             register terms for an on-chain task (body: terms)
// POST /tasks/:id/submissions       sealed solution (body: {worker, salt, sealed})
// GET  /tasks/:id                   public status (never test output)
// POST /tasks/:id/decide            run the winner decision now
// GET  /tasks/:id/award             the signed Award, ready for TaskEscrow.settle

import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { isAddress, isHex, type Address, type Hex } from 'viem';
import { arbiterReportData, type SealedBox } from '@proofyr/core';
import { ArbiterError, type Engine } from './engine.ts';

export interface AttestationSource {
  attest(reportData: Uint8Array): Promise<{ attestation: Hex; appCompose: string; composeHash: Hex }>;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  if (!(req.headers['content-type'] ?? '').includes('application/json')) throw new HttpError(415, 'content-type must be application/json');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, 'body too large');
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  });
  res.end(json);
}

/** Simple fixed-window rate limit per client IP. */
function rateLimiter(limit: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (ip: string): boolean => {
    const t = Date.now();
    const h = hits.get(ip);
    if (!h || h.reset < t) {
      hits.set(ip, { n: 1, reset: t + windowMs });
      if (hits.size > 50_000) hits.clear();
      return true;
    }
    h.n++;
    return h.n <= limit;
  };
}

function parseTaskId(s: string | undefined): bigint {
  if (!s || !/^\d{1,78}$/.test(s)) throw new HttpError(400, 'bad task id');
  return BigInt(s);
}

export function createArbiterServer(engine: Engine, attestation: AttestationSource | null): Server {
  const allow = rateLimiter(120, 60_000);
  const { cfg, keys } = engine;

  return createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') return send(res, 204, {});
      if (!allow(req.socket.remoteAddress ?? 'unknown')) throw new HttpError(429, 'rate limited');
      const url = new URL(req.url ?? '/', 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean);

      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true, mode: cfg.mode, version: cfg.version, sandboxReady: engine.sandboxReady });

      if (req.method === 'GET' && url.pathname === '/info') {
        return send(res, 200, {
          mode: cfg.mode,
          version: cfg.version,
          signer: keys.signer.address,
          sealPublicKey: keys.sealPublicKeyHex,
          chainId: cfg.chainId,
          escrow: cfg.escrow,
          composeHash: engine.composeHash,
          runner: engine.runner.kind,
          sandboxReady: engine.sandboxReady,
          limits: { maxSandboxMemoryMb: cfg.maxSandboxMemoryMb, maxSandboxCpus: cfg.maxSandboxCpus },
          revealWindowSec: cfg.revealWindowSec,
          reportDataScheme: 'sha256("Proofyr/arbiter-attest/v1" || signer || sealPublicKey || nonce)',
        });
      }

      if (req.method === 'GET' && url.pathname === '/attestation') {
        if (!attestation) throw new HttpError(501, 'attestation unavailable outside a TEE (dev mode)');
        const nonceHex = url.searchParams.get('nonce') ?? '';
        if (!/^[0-9a-fA-F]{64}$/.test(nonceHex)) throw new HttpError(400, 'nonce must be 32 bytes hex');
        const rd = arbiterReportData(keys.signer.address, keys.seal.publicKey, Buffer.from(nonceHex, 'hex'));
        const a = await attestation.attest(rd);
        return send(res, 200, { ...a, signer: keys.signer.address, sealPublicKey: keys.sealPublicKeyHex, nonce: nonceHex });
      }

      if (req.method === 'POST' && url.pathname === '/terms/check') {
        const { termsHash } = engine.checkTerms(await readJson(req, cfg.maxBodyBytes));
        return send(res, 200, { ok: true, termsHash });
      }

      if (parts[0] === 'tasks' && parts.length >= 2) {
        const taskId = parseTaskId(parts[1]);
        const sub = parts[2];

        if (req.method === 'POST' && sub === 'terms' && parts.length === 3) {
          return send(res, 200, await engine.registerTerms(taskId, await readJson(req, cfg.maxBodyBytes)));
        }
        if (req.method === 'POST' && sub === 'submissions' && parts.length === 3) {
          const body = (await readJson(req, cfg.maxBodyBytes)) as { worker?: unknown; salt?: unknown; sealed?: unknown };
          if (typeof body.worker !== 'string' || !isAddress(body.worker)) throw new HttpError(400, 'worker must be an address');
          if (typeof body.salt !== 'string' || !isHex(body.salt) || body.salt.length !== 66) throw new HttpError(400, 'salt must be 32 bytes hex');
          if (typeof body.sealed !== 'object' || body.sealed === null) throw new HttpError(400, 'sealed missing');
          const out = await engine.submit({ taskId, worker: body.worker as Address, salt: body.salt as Hex, sealed: body.sealed as SealedBox });
          return send(res, 202, out);
        }
        if (req.method === 'GET' && parts.length === 2) return send(res, 200, await engine.publicTask(taskId));
        if (req.method === 'POST' && sub === 'decide' && parts.length === 3) return send(res, 200, await engine.decide(taskId));
        if (req.method === 'GET' && sub === 'award' && parts.length === 3) {
          const d = await engine.decide(taskId);
          if (d.state !== 'awarded') return send(res, 404, d);
          return send(res, 200, d.award);
        }
      }
      throw new HttpError(404, 'not found');
    } catch (e) {
      if (e instanceof HttpError || e instanceof ArbiterError) return send(res, e.status, { error: e.message });
      console.error('[arbiter] internal error', e);
      return send(res, 500, { error: 'internal error' });
    }
  });
}
