// Live smoke test: the real Phala Confidential AI model (GPU TEE) solves a bounty on a local devnet.
// Usage (from repo root): node --env-file=.env apps/agent/scripts/live-smoke.ts
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { Hex } from 'viem';
import { foundry } from 'viem/chains';
import { canonicalJson, termsHash, sealJson, hiddenTestsContext, type FileMap } from '@proofyr/core';
import { startDevnet, createAgentWallet, DEV_KEYS, devAddr, ERC20_ABI } from '@proofyr/devnet';
import { loadConfig } from '../src/config.ts';
import { LlmSolver, OpenAiCompatibleLlm } from '../src/solver.ts';
import { Worker } from '../src/worker.ts';

const b64 = (s: string) => Buffer.from(s).toString('base64');
const d = await startDevnet();
const stateDir = mkdtempSync(join(tmpdir(), 'proofyr-live-'));
try {
  const wallet = await createAgentWallet(d.c, d.addrs.factory, {
    ownerKey: DEV_KEYS.agentOwner, agent: devAddr('agentKey'), validForSec: 86_400, guardian: devAddr('agentOwner'),
    escrow: d.addrs.escrow, token: d.usdc, perTx: 1_000_000n, daily: 5_000_000n,
  });
  // a small but non-trivial task: parse durations like "1h30m", with hidden edge cases
  const pub = `const parse=require('./src/duration.js');const a=require('assert');a.strictEqual(parse('1h30m'),5400);a.strictEqual(parse('45s'),45);`;
  const hiddenT = `const parse=require('../src/duration.js');const a=require('assert');a.strictEqual(parse('2h'),7200);a.strictEqual(parse('1h1m1s'),3661);a.strictEqual(parse('90m'),5400);a.throws(()=>parse('abc'));a.throws(()=>parse(''));`;
  const hidden: FileMap = { 'hidden.test.js': b64(hiddenT) };
  const nonce = `0x${randomBytes(32).toString('hex')}` as Hex;
  const terms = {
    v: 1 as const, kind: 'tests-pass' as const, title: 'Implement parseDuration',
    description: 'Implement src/duration.js exporting parse(str) that converts strings like "1h30m", "45s", "2h", "1h1m1s" into total seconds (number). Units h, m, s in that order, each optional but at least one. Throw an Error on invalid or empty input.',
    chainId: foundry.id, escrow: d.addrs.escrow, image: `node@sha256:${'0'.repeat(64)}`,
    workspace: { 'src/duration.js': b64('module.exports = function parse(str) {\n  // TODO\n};\n'), 'test.js': b64(pub), 'run-tests.js': b64(`require('./test.js');require('./.proofyr-hidden/hidden.test.js');`) },
    editable: ['src/'], test: { command: ['node', 'run-tests.js'], timeoutSec: 30, memoryMb: 256, cpus: 1, runs: 1 },
    hidden: { sealed: sealJson(d.keys.seal.publicKey, hidden, hiddenTestsContext(nonce)), sha256: `0x${createHash('sha256').update(canonicalJson(hidden)).digest('hex')}` as Hex },
    nonce,
  };
  const deadline = (await d.c.pub.getBlock()).timestamp + 86_400n;
  const r = await d.c.write(DEV_KEYS.poster, d.addrs.escrow, 'TaskEscrow', 'createTask', [d.usdc, 10_000_000n, deadline, termsHash(terms)]);
  const id = BigInt(r.logs.find((l) => l.address.toLowerCase() === d.addrs.escrow.toLowerCase())!.topics[1]!);
  await fetch(`${d.apiUrl}/tasks/${id}/terms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(terms) });
  await d.indexer.sync();

  const cfg = loadConfig({ ...process.env, API_URL: d.apiUrl, RPC_URL: d.rpc, CHAIN_ID: String(foundry.id), AGENT_SESSION_KEY: DEV_KEYS.agentKey, AGENT_WALLET: wallet, TRUST_DEV_ARBITER: '1', STATE_DIR: stateDir, MAX_ATTEMPTS_PER_TASK: '2' });
  console.log(`model: ${cfg.llm.model}`);
  const worker = new Worker({ cfg, solver: new LlmSolver(new OpenAiCompatibleLlm(cfg.llm)), chain: foundry });
  const t0 = Date.now();
  for (let round = 0; round < 4; round++) {
    await worker.tick();
    await d.engine.processQueue();
    const st = worker.stateSnapshot()[id.toString()];
    if (st?.attempts.some((a) => a.state === 'settled')) break;
    if (st?.error) { console.log('agent error:', st.error); break; }
  }
  await worker.tick();
  const st = worker.stateSnapshot()[id.toString()];
  const bal = await d.c.pub.readContract({ address: d.usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [wallet] });
  console.log(`attempts: ${JSON.stringify(st?.attempts.map((a) => a.state))}  wallet USDC: ${Number(bal) / 1e6}  time: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
} finally {
  d.stop();
  rmSync(stateDir, { recursive: true, force: true });
}
