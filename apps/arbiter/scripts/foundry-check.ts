// Foundry sandbox check: runs the example audit bounty (sandbox/foundry/ex) through the real
// DockerRunner, exactly as the arbiter does, with three solutions:
//   fix   -> must pass (exit 0), including test helpers that call cheatcodes after being
//            deployed under vm.prank and through a salted `new` (test/Helpers.t.sol)
//   src   -> the vulnerable original: the hidden exploit test must fail it (exit 1)
//   cheat      -> refills itself through a cheatcode, still caught by the exploit test (exit 1)
//   cheat-pass -> passes every test but calls a cheatcode from solution code: rejected (exit 2)
// Run inside the arbiter container:  ALLOWED_IMAGES=<foundry image> node scripts/foundry-check.ts <ex dir>

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { FileMap, SolutionV1, TaskTerms } from '@proofyr/core';
import { DockerRunner } from '../src/runner.ts';
import { materialize } from '../src/workspace.ts';

const image = (process.env.ALLOWED_IMAGES ?? '').split(',')[0]!.trim();
const ex = process.argv[2]!;
const workRoot = process.env.WORK_ROOT ?? '/var/proofyr-work';
const files = (dir: string, prefix = ''): FileMap => {
  const out: FileMap = {};
  for (const e of readdirSync(join(ex, dir), { withFileTypes: true })) {
    if (e.isDirectory()) Object.assign(out, files(join(dir, e.name), `${prefix}${e.name}/`));
    else out[`${prefix}${e.name}`] = readFileSync(join(ex, dir, e.name)).toString('base64');
  }
  return out;
};
const workspace: FileMap = {};
for (const [p, c] of Object.entries(files('src'))) workspace[`src/${p}`] = c;
for (const [p, c] of Object.entries(files('test'))) workspace[`test/${p}`] = c;
const hidden = files('hidden');
const terms = { workspace } as unknown as TaskTerms;
const runner = new DockerRunner([image]);
await runner.prepare((m) => console.log(m));

let bad = 0;
for (const [name, want] of [['fix', 0], ['src', 1], ['cheat', 1], ['cheat-pass', 2]] as const) {
  const solution: SolutionV1 = { v: 1, files: Object.fromEntries(Object.entries(files(name)).map(([p, c]) => [`src/${p}`, c])) };
  const ws = await materialize(workRoot, terms, solution, hidden);
  try {
    const r = await runner.run({ image, workdir: ws.dir, hiddenDir: ws.hiddenDir, command: ['proofyr-forge'], timeoutSec: 180, memoryMb: 1024, cpus: 1 });
    const ok = r.exitCode === want && !r.timedOut;
    if (!ok) bad++;
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}: exit ${r.exitCode} (want ${want}) ${r.durationMs}ms | ${r.outputTail.trim().split('\n').slice(-1)[0]?.slice(0, 160)}`);
  } finally {
    await ws.dispose();
  }
}
console.log(bad ? `${bad} case(s) wrong` : 'foundry sandbox verified');
process.exit(bad ? 1 : 0);
