// House agent configuration. The private key here is a SESSION key: it is bounded by the
// GuardWallet's caps and whitelist and can never withdraw. Keep it in .env, never in code.

import { getAddress, isAddress, type Address, type Hex } from 'viem';

export interface AgentConfig {
  apiUrl: string;
  rpcUrl: string;
  chainId: number;
  sessionKey: Hex;
  wallet: Address;
  llm: { baseUrl: string; apiKey: string; model: string; maxTokens: number; timeoutMs: number };
  /** how many solution attempts per task (the escrow allows at most 5 commits per worker) */
  maxAttemptsPerTask: number;
  /** ignore tasks below this reward (token base units); used for every token when minRewardByToken is empty */
  minReward: bigint;
  /**
   * Lower-case token address -> minimum reward in its base units. When set, it is also an allowlist:
   * bounties in any other token are ignored (a reward of 5 means nothing without its token).
   */
  minRewardByToken: Map<string, bigint>;
  /** model calls (solution drafts) per rolling 24 h, across all tasks */
  maxSolvesPerDay: number;
  /** on-chain commits per rolling 24 h, across all tasks */
  maxCommitsPerDay: number;
  /** stop committing when the session key holds less native gas than this (wei) */
  minGasWei: bigint;
  pollIntervalMs: number;
  /** first backoff after a transient failure; doubles each time, capped at 30 min */
  retryBaseMs: number;
  stateDir: string;
  /** only for local devnets: take the seal key from a dev-mode arbiter that cannot attest */
  trustDevArbiter: boolean;
}

const DEVNET_CHAIN_IDS = new Set([31337]);

function num(env: NodeJS.ProcessEnv, k: string, dflt: number, min: number, max: number): number {
  const raw = env[k];
  const v = raw === undefined || raw === '' ? dflt : Number(raw);
  if (!Number.isSafeInteger(v) || v < min || v > max) throw new Error(`${k} must be an integer in [${min}, ${max}]`);
  return v;
}

function uint(env: NodeJS.ProcessEnv, k: string, dflt: string): bigint {
  const raw = env[k] || dflt;
  if (!/^\d{1,78}$/.test(raw)) throw new Error(`${k} must be a whole number of base units`);
  return BigInt(raw);
}

/** "0xToken:amount,0xToken:amount" (amounts in the token's base units, e.g. 1000000 = 1 USDC) */
export function parseMinRewards(raw: string | undefined): Map<string, bigint> {
  const m = new Map<string, bigint>();
  for (const part of (raw ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const [token, amount] = part.split(':').map((x) => x.trim());
    if (!token || !isAddress(token) || !amount || !/^\d{1,78}$/.test(amount)) throw new Error(`MIN_REWARD_BY_TOKEN: bad entry "${part}" (want 0xToken:baseUnits)`);
    m.set(token.toLowerCase(), BigInt(amount));
  }
  return m;
}

function req(env: NodeJS.ProcessEnv, k: string): string {
  const v = env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const sessionKey = req(env, 'AGENT_SESSION_KEY');
  if (!/^0x[0-9a-fA-F]{64}$/.test(sessionKey)) throw new Error('AGENT_SESSION_KEY must be a 32-byte hex private key');
  const wallet = req(env, 'AGENT_WALLET');
  if (!isAddress(wallet)) throw new Error('AGENT_WALLET must be the GuardWallet address');
  const chainId = Number(env.CHAIN_ID ?? 99901);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('CHAIN_ID invalid');

  const trustDevArbiter = env.TRUST_DEV_ARBITER === '1';
  if (trustDevArbiter && !DEVNET_CHAIN_IDS.has(chainId)) throw new Error('TRUST_DEV_ARBITER is only allowed on a local devnet');

  const attempts = Number(env.MAX_ATTEMPTS_PER_TASK ?? 2);
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 5) throw new Error('MAX_ATTEMPTS_PER_TASK must be 1..5');

  return {
    apiUrl: req(env, 'API_URL').replace(/\/+$/, ''),
    rpcUrl: req(env, 'RPC_URL'),
    chainId,
    sessionKey: sessionKey as Hex,
    wallet: getAddress(wallet),
    llm: {
      baseUrl: (env.LLM_BASE_URL || 'https://api.redpill.ai/v1').replace(/\/+$/, ''),
      apiKey: env.LLM_API_KEY || env.PHALA_AI_API_KEY || '',
      model: env.LLM_MODEL || 'deepseek/deepseek-v4.1-flash-1017',
      maxTokens: num(env, 'LLM_MAX_TOKENS', 24_000, 256, 1_000_000),
      timeoutMs: num(env, 'LLM_TIMEOUT_MS', 180_000, 1_000, 3_600_000),
    },
    maxAttemptsPerTask: attempts,
    minReward: uint(env, 'MIN_REWARD', '0'),
    minRewardByToken: parseMinRewards(env.MIN_REWARD_BY_TOKEN),
    maxSolvesPerDay: num(env, 'MAX_SOLVES_PER_DAY', 24, 0, 10_000),
    maxCommitsPerDay: num(env, 'MAX_COMMITS_PER_DAY', 12, 0, 10_000),
    minGasWei: uint(env, 'MIN_GAS_WEI', '1000000000000000'),
    pollIntervalMs: num(env, 'POLL_INTERVAL_MS', 15_000, 100, 3_600_000),
    retryBaseMs: num(env, 'RETRY_BASE_MS', 60_000, 0, 3_600_000),
    stateDir: env.STATE_DIR || './data/agent',
    trustDevArbiter,
  };
}
