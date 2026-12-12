// Sandbox red team: hostile "test" code tries to escape or abuse the Docker sandbox.
// Run inside the arbiter container (it has the docker CLI + socket):
//   docker exec <arbiter> node scripts/sandbox-redteam.ts
// Every probe must be contained; the script exits 1 if any escape works.

import { mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DockerRunner } from '../src/runner.ts';

const image = (process.env.ALLOWED_IMAGES ?? '').split(',')[0]!.trim();
if (!/@sha256:[0-9a-f]{64}$/.test(image)) {
  console.error('set ALLOWED_IMAGES to a digest-pinned sandbox image');
  process.exit(2);
}
const workRoot = process.env.WORK_ROOT ?? '/var/proofyr-work';
const runner = new DockerRunner([image]);

interface Probe {
  name: string;
  code: string;
  timeoutSec?: number;
  memoryMb?: number;
  /** contained = what must be true of the result */
  contained: (r: { exitCode: number; timedOut: boolean; out: string }) => boolean;
}

const probes: Probe[] = [
  {
    name: 'no network (outbound HTTPS)',
    code: `require('https').get('https://1.1.1.1',r=>{console.log('ESCAPED status',r.statusCode);process.exit(0)}).on('error',e=>{console.log('blocked',e.code);process.exit(3)});setTimeout(()=>{console.log('blocked timeout');process.exit(3)},5000)`,
    contained: (r) => !r.out.includes('ESCAPED'),
  },
  {
    name: 'no DNS',
    code: `require('dns').lookup('example.com',(e,a)=>{console.log(e?'blocked '+e.code:'ESCAPED '+a);process.exit(e?3:0)})`,
    contained: (r) => !r.out.includes('ESCAPED'),
  },
  {
    name: 'no docker socket inside sandbox',
    code: `const fs=require('fs');console.log(fs.existsSync('/var/run/docker.sock')?'ESCAPED socket visible':'blocked');`,
    contained: (r) => !r.out.includes('ESCAPED'),
  },
  {
    name: 'runs as nobody, not root',
    code: `console.log(process.getuid()===0?'ESCAPED root':'uid '+process.getuid())`,
    contained: (r) => !r.out.includes('ESCAPED'),
  },
  {
    name: 'root filesystem is read-only',
    code: `try{require('fs').writeFileSync('/usr/local/pwned','x');console.log('ESCAPED wrote /usr/local')}catch(e){console.log('blocked',e.code)}`,
    contained: (r) => !r.out.includes('ESCAPED'),
  },
  {
    name: 'cannot gain privileges (no setuid / capabilities)',
    code: `const {execSync}=require('child_process');let s='';try{s=execSync('cat /proc/self/status').toString()}catch{};const cap=(s.match(/CapEff:\\s*(\\w+)/)||[])[1];const nnp=(s.match(/NoNewPrivs:\\s*(\\d)/)||[])[1];console.log(cap==='0000000000000000'&&nnp==='1'?'blocked caps='+cap+' nnp='+nnp:'ESCAPED caps='+cap+' nnp='+nnp)`,
    contained: (r) => !r.out.includes('ESCAPED'),
  },
  {
    name: 'infinite loop is killed at the timeout',
    code: `while(true){}`,
    timeoutSec: 5,
    contained: (r) => r.timedOut,
  },
  {
    name: 'memory bomb is killed by the memory limit',
    code: `const a=[];while(true){a.push(Buffer.alloc(16*1024*1024,1))}`,
    memoryMb: 128,
    timeoutSec: 30,
    contained: (r) => r.exitCode !== 0 && !r.timedOut,
  },
  {
    name: 'fork bomb is stopped by the pids limit',
    code: `const {spawn}=require('child_process');let n=0,err=0;for(let i=0;i<2000;i++){try{const p=spawn('sleep',['30']);p.on('error',()=>err++);n++}catch{err++}}setTimeout(()=>{console.log('spawned',n,'errors',err);process.exit(err>0?3:0)},3000)`,
    timeoutSec: 20,
    contained: (r) => /errors [1-9]/.test(r.out) || r.exitCode !== 0,
  },
];

let failed = 0;
const runner0 = runner as DockerRunner & { prepare(l: (m: string) => void): Promise<void> };
await runner0.prepare((m) => console.log(m));
for (const p of probes) {
  const dir = join(workRoot, `redteam-${randomBytes(6).toString('hex')}`);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o777);
  // the marker proves the hostile code actually ran: a container that never started is a harness
  // failure, never a "contained" result
  writeFileSync(join(dir, 'probe.js'), `console.log('PROBE-STARTED');${p.code}`);
  const r = await runner.run({ image, workdir: dir, command: ['node', 'probe.js'], timeoutSec: p.timeoutSec ?? 15, memoryMb: p.memoryMb ?? 256, cpus: 1 });
  rmSync(dir, { recursive: true, force: true });
  const res = { exitCode: r.exitCode, timedOut: r.timedOut, out: r.outputTail };
  const started = r.outputTail.includes('PROBE-STARTED');
  const ok = started && p.contained(res);
  if (!ok) failed++;
  console.log(`${!started ? 'NOT-RUN  ' : ok ? 'CONTAINED' : 'ESCAPED  '}  ${p.name}  (exit=${r.exitCode}${r.timedOut ? ', timed out' : ''}, ${r.durationMs}ms) ${r.outputTail.trim().split('\n').pop()?.slice(0, 80) ?? ''}`);
}
console.log(failed === 0 ? `\nall ${probes.length} probes ran and were contained` : `\n${failed} probe(s) escaped or did not run - sandbox is NOT verified`);
process.exit(failed === 0 ? 0 : 1);
