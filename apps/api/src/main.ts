// Proofyr API entry point. Runs on ordinary hosting (Hostinger); it holds no keys and moves no funds.

import { createPublicClient, http } from 'viem';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { Indexer } from './indexer.ts';
import { Auth } from './auth.ts';
import { ArbiterMonitor } from './arbiter-monitor.ts';
import { createApiServer } from './server.ts';

const cfg = loadConfig();
const db = openDb(cfg.dbPath);
const client = createPublicClient({ transport: http(cfg.rpcUrl, { retryCount: 3, timeout: 20_000 }) });

const chainId = await client.getChainId();
if (chainId !== cfg.chainId) throw new Error(`RPC is chain ${chainId}, expected ${cfg.chainId}`);

const indexer = new Indexer(db, { ...cfg }, client);
const auth = new Auth(db, client, cfg);
const monitor = new ArbiterMonitor(client, cfg.arbiterUrl, cfg.registry, cfg.expectedComposeHash ? { expectedComposeHash: cfg.expectedComposeHash } : {});

const server = createApiServer({ cfg, db, client, auth, monitor, indexer, audited: process.env.AUDITED === '1' });
server.requestTimeout = 60_000;
server.headersTimeout = 20_000;
server.listen(cfg.port, cfg.host, () => console.log(`[api] listening on ${cfg.host}:${cfg.port}, chain ${cfg.chainId}`));

let stopping = false;
const registryEvents = () => (db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'registry'").get() as { n: number }).n;
let checkNow: (() => void) | null = null;

async function indexLoop() {
  let seen = registryEvents();
  while (!stopping) {
    try {
      await indexer.sync();
    } catch (e) {
      console.error('[api] indexer error', (e as Error).message);
    }
    // an arbiter was proposed or revoked: re-check now instead of at the next scheduled check
    const n = registryEvents();
    if (n !== seen) {
      seen = n;
      checkNow?.();
    }
    await new Promise((r) => setTimeout(r, cfg.pollIntervalMs));
  }
}
async function monitorLoop() {
  while (!stopping) {
    const s = await monitor.refresh();
    if (!s.ok) console.warn('[api] arbiter NOT verified:', s.error, monitor.lastFailure ?? '');
    await new Promise<void>((r) => {
      const t = setTimeout(r, 10 * 60_000);
      checkNow = () => {
        clearTimeout(t);
        r();
      };
    });
    checkNow = null;
  }
}
void indexLoop();
void monitorLoop();
setInterval(() => auth.gc(), 15 * 60_000).unref();

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    stopping = true;
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
