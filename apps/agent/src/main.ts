// House agent entry point.

import { loadConfig } from './config.ts';
import { LlmSolver, OpenAiCompatibleLlm } from './solver.ts';
import { Worker } from './worker.ts';

const cfg = loadConfig();
const worker = new Worker({ cfg, solver: new LlmSolver(new OpenAiCompatibleLlm(cfg.llm)) });
await worker.preflight();

let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => (stopping = true));

while (!stopping) {
  try {
    await worker.tick();
  } catch (e) {
    console.error('[agent] tick failed:', (e as Error).message);
  }
  await new Promise((r) => setTimeout(r, cfg.pollIntervalMs));
}
