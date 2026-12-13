// Sign-In With Ethereum (EIP-4361) and opaque session tokens.
//
// - Nonces are single-use and expire after 10 minutes.
// - The message must name our domain, our origin and our chain, and be freshly issued.
// - Signatures are checked through the RPC client, so EOAs and ERC-1271/6492 smart accounts work.
//   (GuardWallets deliberately have no ERC-1271; an agent logs in with its own session key and the
//   API links it to the wallet through the on-chain `agent` field.)
// - Session tokens are 256-bit random; only their sha256 is stored.

import { createHash, randomBytes } from 'node:crypto';
import { getAddress, type Address, type Hex, type PublicClient } from 'viem';
import { generateSiweNonce, parseSiweMessage } from 'viem/siwe';
import type { Db } from './db.ts';

const NONCE_TTL_SEC = 600;
const MAX_MESSAGE_AGE_SEC = 600;
const CLOCK_SKEW_SEC = 60;

export class AuthError extends Error {
  readonly status = 401;
}

export interface AuthOptions {
  publicOrigin: string;
  chainId: number;
  sessionTtlSec: number;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const nowSec = () => Math.floor(Date.now() / 1000);

export class Auth {
  private readonly db: Db;
  private readonly client: PublicClient;
  private readonly o: AuthOptions;
  private readonly domain: string;

  constructor(db: Db, client: PublicClient, o: AuthOptions) {
    this.db = db;
    this.client = client;
    this.o = o;
    this.domain = new URL(o.publicOrigin).host;
  }

  issueNonce(): { nonce: string; domain: string; uri: string; chainId: number; expiresAt: number } {
    this.gc();
    const count = (this.db.prepare('SELECT COUNT(*) AS n FROM auth_nonces').get() as { n: number }).n;
    if (count > 100_000) throw new AuthError('too many pending sign-ins, retry later');
    const nonce = generateSiweNonce();
    const expiresAt = nowSec() + NONCE_TTL_SEC;
    this.db.prepare('INSERT INTO auth_nonces(nonce, expires) VALUES (?, ?)').run(nonce, expiresAt);
    return { nonce, domain: this.domain, uri: this.o.publicOrigin, chainId: this.o.chainId, expiresAt };
  }

  /** Verify a signed SIWE message and open a session. Returns the raw token (shown once). */
  async signIn(message: string, signature: Hex): Promise<{ token: string; address: Address; expiresAt: number }> {
    if (typeof message !== 'string' || message.length > 4096) throw new AuthError('bad message');
    if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]+$/.test(signature) || signature.length > 20_000) throw new AuthError('bad signature');

    const m = parseSiweMessage(message);
    if (!m.address || !m.nonce || !m.domain || !m.uri || !m.issuedAt || m.chainId === undefined) throw new AuthError('incomplete SIWE message');
    if (m.domain !== this.domain) throw new AuthError('wrong domain');
    if (originOf(m.uri) !== this.o.publicOrigin) throw new AuthError('wrong uri');
    if (m.chainId !== this.o.chainId) throw new AuthError('wrong chain');
    if (m.version !== '1') throw new AuthError('wrong SIWE version');

    const t = nowSec();
    const bad = (d: Date | undefined) => d !== undefined && !Number.isFinite(d.getTime());
    if (bad(m.issuedAt) || bad(m.expirationTime) || bad(m.notBefore)) throw new AuthError('bad date in SIWE message');
    const issued = Math.floor(m.issuedAt.getTime() / 1000);
    if (issued > t + CLOCK_SKEW_SEC || issued < t - MAX_MESSAGE_AGE_SEC) throw new AuthError('message too old or from the future');
    if (m.expirationTime && m.expirationTime.getTime() / 1000 < t) throw new AuthError('message expired');
    if (m.notBefore && m.notBefore.getTime() / 1000 > t + CLOCK_SKEW_SEC) throw new AuthError('message not yet valid');

    // consume the nonce first: a nonce is single-use even if the signature turns out bad
    const used = this.db.prepare('DELETE FROM auth_nonces WHERE nonce = ? AND expires >= ?').run(m.nonce, t);
    if (used.changes !== 1) throw new AuthError('unknown or expired nonce');

    const valid = await this.client.verifySiweMessage({ message, signature, domain: this.domain, nonce: m.nonce });
    if (!valid) throw new AuthError('invalid signature');

    const address = getAddress(m.address);
    const token = randomBytes(32).toString('base64url');
    const expiresAt = t + this.o.sessionTtlSec;
    this.db.prepare('INSERT INTO sessions(token_hash, address, expires, created) VALUES (?, ?, ?, ?)').run(sha256(token), address.toLowerCase(), expiresAt, t);
    return { token, address, expiresAt };
  }

  /** Address for a session token, or null. */
  session(token: string | null): Address | null {
    if (!token || token.length > 100) return null;
    const r = this.db.prepare('SELECT address FROM sessions WHERE token_hash = ? AND expires >= ?').get(sha256(token), nowSec()) as
      | { address: string }
      | undefined;
    return r ? getAddress(r.address) : null;
  }

  signOut(token: string | null): void {
    if (token) this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  }

  gc(): void {
    const t = nowSec();
    this.db.prepare('DELETE FROM auth_nonces WHERE expires < ?').run(t);
    this.db.prepare('DELETE FROM sessions WHERE expires < ?').run(t);
  }
}

function originOf(uri: string): string | null {
  try {
    return new URL(uri).origin;
  } catch {
    return null;
  }
}
