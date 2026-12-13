// A complete local Proofyr stack in one process, for tests:
// anvil + contracts + the real arbiter (dev mode) + the real API.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { Address } from 'viem';
import { DEV_KEYS, devAddr, ERC20_ABI } from './keys.ts';
import { foundry } from 'viem/chains';
import { Chainer, deployProtocol, artifact, DEFAULT_ARTIFACTS, type ProtocolAddresses } from './deploy.ts';
import { loadConfig as loadArbiterConfig } from '../../../apps/arbiter/src/config.ts';
import { loadKeys, type ArbiterKeys } from '../../../apps/arbiter/src/keys.ts';
import { ViemEscrowView } from '../../../apps/arbiter/src/chain.ts';
import { ProcessRunner } from '../../../apps/arbiter/src/runner.ts';
import { Store } from '../../../apps/arbiter/src/store.ts';
import { Engine } from '../../../apps/arbiter/src/engine.ts';
import { createArbiterServer } from '../../../apps/arbiter/src/server.ts';
import { loadConfig as loadApiConfig } from '../../../apps/api/src/config.ts';
import { openDb, type Db } from '../../../apps/api/src/db.ts';
import { Indexer } from '../../../apps/api/src/indexer.ts';
import { Auth } from '../../../apps/api/src/auth.ts';
import { ArbiterMonitor } from '../../../apps/api/src/arbiter-monitor.ts';
import { createApiServer } from '../../../apps/api/src/server.ts';

export * from './deploy.ts';

export * from './keys.ts';

export interface Devnet {
  c: Chainer;
  rpc: string;
  usdc: Address;
  addrs: ProtocolAddresses;
  keys: ArbiterKeys;
  engine: Engine;
  apiUrl: string;
  arbiterUrl: string;
  db: Db;
  indexer: Indexer;
  /** with startDevnet({ freePool: true }): a FreeTaskPool (curator = DEV_KEYS.curator) and a mock $PROOF */
  free: { pool: Address; proof: Address } | null;
  warp(seconds: number): Promise<void>;
  stop(): void;
}

export async function startDevnet(o: { revealWindowSec?: number; freePool?: boolean } = {}): Promise<Devnet> {
  const contracts = resolve(DEFAULT_ARTIFACTS, '..');
  if (!existsSync(join(DEFAULT_ARTIFACTS, 'GuardWallet.sol', 'GuardWallet.json'))) {
    if (spawnSync('forge', ['build'], { cwd: contracts, stdio: 'inherit' }).status !== 0) throw new Error('forge build failed');
  }
  const port = 20000 + Math.floor(Math.random() * 20000);
  const rpc = `http://127.0.0.1:${port}`;
  const anvil: ChildProcess = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore' });
  const c = new Chainer(rpc, foundry);
  for (let i = 0; ; i++) {
    try { await c.pub.getBlockNumber(); break; } catch { if (i > 100) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 100)); }
  }
  const warp = async (s: number) => {
    await c.pub.request({ method: 'evm_increaseTime' as never, params: [s] as never });
    await c.pub.request({ method: 'evm_mine' as never, params: [] as never });
  };
  const tmp = mkdtempSync(join(tmpdir(), 'proofyr-devnet-'));

  const arbEnv = {
    // the arbiter keeps its pre-rename env name: its config is part of the measured TEE image
    PROOFYR_MODE: 'dev', DEV_SEED: `0x${'ef'.repeat(32)}`, RUNNER: 'process-unsafe', CHAIN_ID: String(foundry.id), RPC_URL: rpc,
    ESCROW_ADDRESS: '0x0000000000000000000000000000000000000001', DATA_DIR: join(tmp, 'arb'), WORK_ROOT: join(tmp, 'work'),
    REVEAL_WINDOW_SEC: String(o.revealWindowSec ?? 3600),
  };
  const keys = await loadKeys(loadArbiterConfig(arbEnv));

  const usdc = (await c.deploy(DEV_KEYS.owner, 'MockUSDC')).address;
  const owner = devAddr('owner');
  const addrs = await deployProtocol(c, { deployerKey: DEV_KEYS.owner, owner, guardian: owner, feeRecipient: owner, feeBps: 500, tokens: [{ address: usdc, maxReward: 50_000_000n }] });
  await c.write(DEV_KEYS.owner, addrs.registry, 'ArbiterRegistry', 'proposeArbiter', [keys.signer.address, `0x${'cc'.repeat(32)}`, 'dev']);
  await warp(48 * 3600);
  await c.write(DEV_KEYS.owner, usdc, ERC20_ABI, 'mint', [devAddr('poster'), 1_000_000_000n]);
  await c.write(DEV_KEYS.poster, usdc, ERC20_ABI, 'approve', [addrs.escrow, 2n ** 255n]);

  let free: Devnet['free'] = null;
  if (o.freePool) {
    const proof = (await c.deploy(DEV_KEYS.owner, 'MockProof')).address;
    const params = { minLock: 50_000n * 10n ** 18n, lockPeriod: 7n * 86_400n, maxReward: 10_000_000n, cooldown: 7n * 86_400n, epochBudget: 20_000_000n };
    const pool = (await c.deploy(DEV_KEYS.owner, 'FreeTaskPool', [owner, owner, devAddr('curator'), addrs.escrow, usdc, proof, params])).address;
    await c.write(DEV_KEYS.owner, usdc, ERC20_ABI, 'mint', [pool, 100_000_000n]);
    await c.write(DEV_KEYS.owner, proof, ERC20_ABI, 'mint', [devAddr('poster'), 1_000_000n * 10n ** 18n]);
    free = { pool, proof };
  }

  const acfg = loadArbiterConfig({ ...arbEnv, ESCROW_ADDRESS: addrs.escrow });
  const store = new Store(acfg.dataDir);
  await store.init();
  const engine = new Engine({ cfg: acfg, keys, chain: new ViemEscrowView(rpc, addrs.escrow, 0n), runner: new ProcessRunner(), store, composeHash: null });
  const arbiterServer: Server = createArbiterServer(engine, null);
  await new Promise<void>((r) => arbiterServer.listen(0, '127.0.0.1', r));
  const arbiterUrl = `http://127.0.0.1:${(arbiterServer.address() as AddressInfo).port}`;

  const cfg = loadApiConfig({
    PUBLIC_ORIGIN: 'http://localhost:5173', INSECURE_COOKIES: '1', CHAIN_ID: String(foundry.id), RPC_URL: rpc,
    ESCROW_ADDRESS: addrs.escrow, REGISTRY_ADDRESS: addrs.registry, FACTORY_ADDRESS: addrs.factory, DEPLOY_BLOCK: '0', CONFIRMATIONS: '0',
    ARBITER_URL: arbiterUrl, DB_PATH: join(tmp, 'api', 'proofyr.db'), ...(free ? { FREE_TASK_POOL_ADDRESS: free.pool } : {}),
  });
  const db = openDb(cfg.dbPath);
  const indexer = new Indexer(db, cfg, c.pub as never);
  const apiServer: Server = createApiServer({
    cfg, db, client: c.pub as never, auth: new Auth(db, c.pub as never, cfg), monitor: new ArbiterMonitor(c.pub as never, arbiterUrl, addrs.registry), indexer, cacheMs: 0, writesPerMinute: 10_000,
  });
  await new Promise<void>((r) => apiServer.listen(0, '127.0.0.1', r));
  const apiUrl = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

  return {
    c, rpc, usdc, addrs, keys, engine, apiUrl, arbiterUrl, db, indexer, free, warp,
    stop() {
      apiServer.close();
      arbiterServer.close();
      db.close();
      anvil.kill();
      if (process.platform === 'win32' && anvil.pid) spawnSync('taskkill', ['/pid', String(anvil.pid), '/T', '/F'], { stdio: 'ignore' });
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

export { artifact };
