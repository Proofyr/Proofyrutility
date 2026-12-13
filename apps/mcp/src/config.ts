// MCP server configuration, read from the environment of the MCP client (Claude Desktop, Cursor,
// Claude Code...). The session key is bounded by the GuardWallet and can never withdraw; still,
// prefer PROOFYR_SESSION_KEY_FILE over putting the key itself into a client config file.

import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getAddress, isAddress, type Address, type Hex } from 'viem';

export interface McpConfig {
  apiUrl: string;
  rpcUrl: string;
  chainId: number;
  sessionKey: Hex;
  wallet: Address;
  stateDir: string;
  trustDevArbiter: boolean;
}

const DEVNET_CHAIN_IDS = new Set([31337]);

function req(env: NodeJS.ProcessEnv, k: string): string {
  const v = env[k]?.trim();
  if (!v) throw new Error(`missing env ${k}`);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  let sessionKey = env.PROOFYR_SESSION_KEY?.trim();
  if (!sessionKey && env.PROOFYR_SESSION_KEY_FILE) sessionKey = readKeyFile(env.PROOFYR_SESSION_KEY_FILE);
  if (!sessionKey) throw new Error('missing env PROOFYR_SESSION_KEY_FILE (or PROOFYR_SESSION_KEY)');
  if (!/^0x[0-9a-fA-F]{64}$/.test(sessionKey)) throw new Error('the session key must be a 32-byte hex private key');

  const wallet = req(env, 'PROOFYR_WALLET');
  if (!isAddress(wallet)) throw new Error('PROOFYR_WALLET must be your GuardWallet address');
  const chainId = Number(env.PROOFYR_CHAIN_ID ?? 99901);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('PROOFYR_CHAIN_ID invalid');

  const trustDevArbiter = env.PROOFYR_TRUST_DEV_ARBITER === '1';
  if (trustDevArbiter && !DEVNET_CHAIN_IDS.has(chainId)) throw new Error('PROOFYR_TRUST_DEV_ARBITER is only allowed on a local devnet');

  const apiUrl = req(env, 'PROOFYR_API_URL').replace(/\/+$/, '');
  if (!apiUrl.startsWith('https://') && !DEVNET_CHAIN_IDS.has(chainId)) throw new Error('PROOFYR_API_URL must use https');

  const rpcUrl = req(env, 'PROOFYR_RPC_URL');
  if (!rpcUrl.startsWith('https://') && !DEVNET_CHAIN_IDS.has(chainId)) throw new Error('PROOFYR_RPC_URL must use https');

  return {
    apiUrl,
    rpcUrl,
    chainId,
    sessionKey: sessionKey as Hex,
    wallet: getAddress(wallet),
    stateDir: env.PROOFYR_STATE_DIR || defaultStateDir(`${chainId}-${getAddress(wallet)}`),
    trustDevArbiter,
  };
}

function readKeyFile(file: string): string {
  if (process.platform !== 'win32' && (statSync(file).mode & 0o077) !== 0) {
    throw new Error(`${file} can be read by other users of this machine. Run: chmod 600 ${file}`);
  }
  return readFileSync(file, 'utf8').trim();
}

/** ~/.proofyr/mcp/<chain>-<wallet> */
function defaultStateDir(name: string): string {
  return join(homedir(), '.proofyr', 'mcp', name);
}
