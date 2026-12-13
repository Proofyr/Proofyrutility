import { isAddress, type Address, type Hex } from 'viem';

export type Mode = 'tee' | 'dev';
export type RunnerKind = 'docker' | 'process-unsafe';

export interface Config {
  mode: Mode;
  version: string;
  port: number;
  host: string;
  dataDir: string;
  /** where per-run workspaces are created. With the docker runner this path must be the
   *  same inside the arbiter container and on the CVM host (bind-mount it at the same path). */
  workRoot: string;
  chainId: number;
  rpcUrl: string;
  escrow: Address;
  /** first block to scan for Committed events */
  escrowDeployBlock: bigint;
  runner: RunnerKind;
  /** pinned images the docker runner may start; empty = any pinned image */
  allowedImages: string[];
  /** after the deadline, workers who committed in time have this long to reveal */
  revealWindowSec: number;
  maxBodyBytes: number;
  /** resource ceiling of this machine: terms asking for more are refused up front */
  maxSandboxMemoryMb: number;
  maxSandboxCpus: number;
  pollIntervalMs: number;
  /** dev only: 32-byte hex seed for deterministic keys */
  devSeed?: Hex;
}

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const need = (k: string): string => {
    const v = env[k];
    if (!v) throw new ConfigError(`missing env ${k}`);
    return v;
  };
  const mode = (env.PROOFYR_MODE ?? 'tee') as Mode;
  if (mode !== 'tee' && mode !== 'dev') throw new ConfigError('PROOFYR_MODE must be tee or dev');

  const escrow = need('ESCROW_ADDRESS');
  if (!isAddress(escrow)) throw new ConfigError('ESCROW_ADDRESS invalid');
  const runner = (env.RUNNER ?? 'docker') as RunnerKind;
  if (runner !== 'docker' && runner !== 'process-unsafe') throw new ConfigError('RUNNER must be docker or process-unsafe');

  const cfg: Config = {
    mode,
    version: env.ARBITER_VERSION ?? '0.1.0',
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? '0.0.0.0',
    dataDir: env.DATA_DIR ?? './data',
    workRoot: env.WORK_ROOT ?? '/var/proofyr-work',
    chainId: Number(need('CHAIN_ID')),
    rpcUrl: need('RPC_URL'),
    escrow,
    escrowDeployBlock: BigInt(env.ESCROW_DEPLOY_BLOCK ?? '0'),
    runner,
    allowedImages: (env.ALLOWED_IMAGES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    revealWindowSec: Number(env.REVEAL_WINDOW_SEC ?? 6 * 3600),
    maxBodyBytes: Number(env.MAX_BODY_BYTES ?? 8 * 1024 * 1024),
    maxSandboxMemoryMb: Number(env.MAX_SANDBOX_MEMORY_MB ?? 4096),
    maxSandboxCpus: Number(env.MAX_SANDBOX_CPUS ?? 4),
    pollIntervalMs: Number(env.POLL_INTERVAL_MS ?? 10_000),
    devSeed: env.DEV_SEED as Hex | undefined,
  };

  // Hard safety rules: a TEE deployment can never run with dev shortcuts.
  if (mode === 'tee') {
    if (cfg.runner !== 'docker') throw new ConfigError('tee mode requires RUNNER=docker');
    if (cfg.devSeed) throw new ConfigError('DEV_SEED is forbidden in tee mode');
    // an empty list would let terms name any pinned image, pulled over the network
    if (cfg.allowedImages.length === 0) throw new ConfigError('tee mode requires ALLOWED_IMAGES');
    if (!cfg.allowedImages.every((i) => /^[a-z0-9][a-z0-9._\-/:]*@sha256:[a-f0-9]{64}$/.test(i))) throw new ConfigError('ALLOWED_IMAGES must be pinned by digest');
  } else if (!cfg.devSeed || !/^0x[0-9a-fA-F]{64}$/.test(cfg.devSeed)) {
    throw new ConfigError('dev mode requires DEV_SEED (32 bytes hex)');
  }
  // The reveal window must end well before the escrow's 24h settle grace closes.
  if (!(cfg.revealWindowSec > 0 && cfg.revealWindowSec <= 12 * 3600)) throw new ConfigError('REVEAL_WINDOW_SEC must be in (0, 43200]');
  if (!Number.isInteger(cfg.chainId) || cfg.chainId <= 0) throw new ConfigError('CHAIN_ID invalid');
  return cfg;
}
