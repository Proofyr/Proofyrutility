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
  /** ignore tasks below this reward (token base units) */
  minReward: bigint;
  pollIntervalMs: number;
  /** first backoff after a transient failure; doubles each time, capped at 30 min */
  retryBaseMs: number;
  stateDir: string;
  /** only for local devnets: take the seal key from a dev-mode arbiter that cannot attest */
  trustDevArbiter: boolean;
}

const DEVNET_CHAIN_IDS = new Set([31337]);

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
      maxTokens: Number(env.LLM_MAX_TOKENS ?? 24000),
      timeoutMs: Number(env.LLM_TIMEOUT_MS ?? 180_000),
    },
    maxAttemptsPerTask: attempts,
    minReward: BigInt(env.MIN_REWARD ?? '0'),
    pollIntervalMs: Number(env.POLL_INTERVAL_MS ?? 15_000),
    retryBaseMs: Number(env.RETRY_BASE_MS ?? 60_000),
    stateDir: env.STATE_DIR || './data/agent',
    trustDevArbiter,
  };
}
