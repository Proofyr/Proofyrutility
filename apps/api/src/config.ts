// API configuration from environment variables. Fails fast on anything malformed.

import { getAddress, isAddress, type Address } from 'viem';

export interface ApiConfig {
  port: number;
  host: string;
  dbPath: string;
  chainId: number;
  rpcUrl: string;
  escrow: Address;
  registry: Address;
  factory: Address;
  /** the FreeTaskPool whose review requests this API keeps; null turns the /free routes off */
  freeTaskPool: Address | null;
  deployBlock: bigint;
  /** blocks behind head before an event is indexed; protects against reorgs */
  confirmations: bigint;
  /** max blocks per getLogs request */
  logChunk: bigint;
  pollIntervalMs: number;
  arbiterUrl: string;
  /** compose hash the arbiter must run; if unset, the on-chain registry entry is used */
  expectedComposeHash: `0x${string}` | null;
  /** https origin of the frontend, e.g. https://proofyr.com; used for SIWE domain + CORS */
  publicOrigin: string;
  sessionTtlSec: number;
  /** honour X-Forwarded-For (only behind a reverse proxy you control) */
  trustProxy: boolean;
  maxBodyBytes: number;
  /** cookies get the Secure flag unless explicitly disabled for local development */
  secureCookies: boolean;
}

function req(env: NodeJS.ProcessEnv, k: string): string {
  const v = env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
}

function addr(env: NodeJS.ProcessEnv, k: string): Address {
  const v = req(env, k);
  if (!isAddress(v)) throw new Error(`${k} is not an address`);
  return getAddress(v);
}

function int(env: NodeJS.ProcessEnv, k: string, dflt: number, min: number, max: number): number {
  const raw = env[k];
  const v = raw === undefined || raw === '' ? dflt : Number(raw);
  if (!Number.isSafeInteger(v) || v < min || v > max) throw new Error(`${k} must be an integer in [${min}, ${max}]`);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const publicOrigin = req(env, 'PUBLIC_ORIGIN');
  const u = new URL(publicOrigin);
  if (u.origin !== publicOrigin) throw new Error('PUBLIC_ORIGIN must be a bare origin like https://proofyr.com');
  const secureCookies = env.INSECURE_COOKIES !== '1';
  if (secureCookies && u.protocol !== 'https:') throw new Error('PUBLIC_ORIGIN must be https (set INSECURE_COOKIES=1 only for local dev)');

  const arbiterUrl = req(env, 'ARBITER_URL').replace(/\/+$/, '');
  new URL(arbiterUrl);

  const ech = env.EXPECTED_COMPOSE_HASH;
  if (ech && !/^0x[0-9a-fA-F]{64}$/.test(ech)) throw new Error('EXPECTED_COMPOSE_HASH must be 32-byte hex');

  return {
    port: int(env, 'PORT', 3000, 1, 65535),
    host: env.HOST || '127.0.0.1',
    dbPath: env.DB_PATH || './data/proofyr.db',
    chainId: int(env, 'CHAIN_ID', 99901, 1, 2 ** 40),
    rpcUrl: req(env, 'RPC_URL'),
    escrow: addr(env, 'ESCROW_ADDRESS'),
    registry: addr(env, 'REGISTRY_ADDRESS'),
    factory: addr(env, 'FACTORY_ADDRESS'),
    freeTaskPool: env.FREE_TASK_POOL_ADDRESS ? addr(env, 'FREE_TASK_POOL_ADDRESS') : null,
    deployBlock: BigInt(int(env, 'DEPLOY_BLOCK', 0, 0, Number.MAX_SAFE_INTEGER)),
    confirmations: BigInt(int(env, 'CONFIRMATIONS', 3, 0, 1000)),
    logChunk: BigInt(int(env, 'LOG_CHUNK', 2000, 1, 100_000)),
    pollIntervalMs: int(env, 'POLL_INTERVAL_MS', 3000, 100, 600_000),
    arbiterUrl,
    expectedComposeHash: (ech?.toLowerCase() as `0x${string}`) || null,
    publicOrigin,
    sessionTtlSec: int(env, 'SESSION_TTL_SEC', 7 * 24 * 3600, 60, 30 * 24 * 3600),
    trustProxy: env.TRUST_PROXY === '1',
    maxBodyBytes: int(env, 'MAX_BODY_BYTES', 6 * 1024 * 1024, 1024, 64 * 1024 * 1024),
    secureCookies,
  };
}
