import { createHash } from 'node:crypto';
import { bytesToHex, type Hex } from 'viem';
import { loadConfig } from './config.ts';
import { loadKeys } from './keys.ts';
import { ViemEscrowView } from './chain.ts';
import { DockerRunner, ProcessRunner } from './runner.ts';
import { Store } from './store.ts';
import { Engine } from './engine.ts';
import { createArbiterServer, type AttestationSource } from './server.ts';

async function main() {
  const cfg = loadConfig();
  const keys = await loadKeys(cfg);

  let composeHash: Hex | null = null;
  let attestation: AttestationSource | null = null;
  if (cfg.mode === 'tee') {
    const { DstackClient } = await import('@phala/dstack-sdk');
    const client = new DstackClient();
    const info = await client.info();
    composeHash = bytesToHex(info.compose_hash);
    const appCompose = info.app_compose;
    const computed = `0x${createHash('sha256').update(appCompose).digest('hex')}`;
    if (computed !== composeHash) throw new Error('compose hash mismatch reported by guest agent');
    attestation = {
      async attest(reportData) {
        const r = await client.attest(Buffer.from(reportData));
        return { attestation: bytesToHex(r.attestation), appCompose, composeHash: composeHash! };
      },
    };
  } else {
    console.warn('[arbiter] DEV MODE: keys from DEV_SEED, no attestation. Never register this signer on mainnet.');
    if (cfg.runner === 'process-unsafe') console.warn('[arbiter] DEV MODE: process runner executes submissions WITHOUT a sandbox.');
  }

  const store = new Store(cfg.dataDir);
  await store.init();
  const engine = new Engine({
    cfg,
    keys,
    chain: new ViemEscrowView(cfg.rpcUrl, cfg.escrow, cfg.escrowDeployBlock),
    runner: cfg.runner === 'docker' ? new DockerRunner(cfg.allowedImages) : new ProcessRunner(),
    store,
    composeHash,
  });
  await engine.recover();
  if (engine.runner.prepare) {
    engine.sandboxReady = false;
    void engine.runner.prepare((m) => console.log(`[arbiter] ${m}`)).then(() => {
      engine.sandboxReady = true;
      console.log('[arbiter] sandbox ready; judging enabled');
    });
  }

  const server = createArbiterServer(engine, attestation);
  server.listen(cfg.port, cfg.host, () => {
    console.log(`[arbiter] ${cfg.mode} v${cfg.version} signer=${keys.signer.address} chain=${cfg.chainId} escrow=${cfg.escrow} on :${cfg.port}`);
  });

  const tick = async () => {
    try {
      await engine.processQueue();
      for (const id of await store.list()) {
        const rec = await store.get(id);
        if (rec && !rec.award) await engine.decide(BigInt(id)).catch(() => undefined);
      }
    } catch (e) {
      console.error('[arbiter] loop error', e);
    }
  };
  const timer = setInterval(tick, cfg.pollIntervalMs);
  const stop = () => { clearInterval(timer); server.close(() => process.exit(0)); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((e) => {
  console.error('[arbiter] fatal', e);
  process.exit(1);
});
