// Sandbox red team: hostile "test" code tries to escape or abuse the Docker sandbox.
// Run inside the arbiter container (it has the docker CLI + socket):
//   docker exec <arbiter> node scripts/sandbox-redteam.ts
// Every probe must be contained; the script exits 1 if any escape works.

import { mkdirSync, writeFileSync, rmSync, chmodSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DockerRunner } from '../src/runner.ts';
import { materialize } from '../src/workspace.ts';
import type { TaskTerms } from '@proofyr/core';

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
    name: 'hidden tests are read-only (no write, delete or rename)',
    code: `const fs=require('fs');const t=[];for(const f of [()=>fs.writeFileSync('.proofyr-hidden/hidden.test.js',''),()=>fs.unlinkSync('.proofyr-hidden/hidden.test.js'),()=>fs.writeFileSync('.proofyr-hidden/new.js','x'),()=>fs.renameSync('.proofyr-hidden','moved'),()=>fs.rmSync('.proofyr-hidden',{recursive:true})]){try{f();t.push('ok')}catch(e){t.push(e.code)}}const intact=fs.readFileSync('.proofyr-hidden/hidden.test.js','utf8')==='HIDDEN';console.log(t.includes('ok')||!intact?'ESCAPED '+t.join(','):'blocked '+t.join(','))`,
    contained: (r) => !r.out.includes('ESCAPED'),
  },
  {
    name: 'one huge file is stopped by the file-size limit',
    code: `const fs=require('fs');const b=Buffer.alloc(16*1024*1024,1);const fd=fs.openSync('big.bin','w');let n=0;try{for(;n<40;n++)fs.writeSync(fd,b)}catch(e){console.log('blocked at',n*16,'MB',e.code);process.exit(3)}console.log('ESCAPED wrote',n*16,'MB')`,
    timeoutSec: 60,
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
  const run = join(workRoot, `redteam-${randomBytes(6).toString('hex')}`);
  const dir = join(run, 'work');
  const hidden = join(run, 'hidden');
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o777);
  mkdirSync(hidden);
  writeFileSync(join(hidden, 'hidden.test.js'), 'HIDDEN');
  chmodSync(join(hidden, 'hidden.test.js'), 0o444);
  chmodSync(hidden, 0o555);
  mkdirSync(join(dir, '.proofyr-hidden'), { mode: 0o555 });
  // the marker proves the hostile code actually ran: a container that never started is a harness
  // failure, never a "contained" result
  writeFileSync(join(dir, 'probe.js'), `console.log('PROBE-STARTED');${p.code}`);
  const r = await runner.run({ image, workdir: dir, hiddenDir: hidden, command: ['node', 'probe.js'], timeoutSec: p.timeoutSec ?? 15, memoryMb: p.memoryMb ?? 256, cpus: 1 });
  chmodSync(hidden, 0o755);
  chmodSync(join(dir, '.proofyr-hidden'), 0o755);
  rmSync(run, { recursive: true, force: true });
  const res = { exitCode: r.exitCode, timedOut: r.timedOut, out: r.outputTail };
  const started = r.outputTail.includes('PROBE-STARTED');
  const ok = started && p.contained(res);
  if (!ok) failed++;
  console.log(`${!started ? 'NOT-RUN  ' : ok ? 'CONTAINED' : 'ESCAPED  '}  ${p.name}  (exit=${r.exitCode}${r.timedOut ? ', timed out' : ''}, ${r.durationMs}ms) ${r.outputTail.trim().split('\n').pop()?.slice(0, 80) ?? ''}`);
}
// Cleanup after a run must not follow links the run left behind: a link to a host file must
// not make the arbiter chmod that file (it runs as root and could open the docker socket).
{
  const canary = join(workRoot, `canary-${randomBytes(6).toString('hex')}`);
  mkdirSync(workRoot, { recursive: true });
  writeFileSync(canary, 'secret');
  chmodSync(canary, 0o600);
  const ws = await materialize(workRoot, { workspace: {} } as unknown as TaskTerms, { v: 1, files: { 'probe.js': Buffer.from(`console.log('PROBE-STARTED');require('fs').symlinkSync(${JSON.stringify(canary)},'link');require('fs').mkdirSync('d');require('fs').symlinkSync(${JSON.stringify(canary)},'d/link2');console.log('linked')`).toString('base64') } }, null);
  const r = await runner.run({ image, workdir: ws.dir, hiddenDir: null, command: ['node', 'probe.js'], timeoutSec: 15, memoryMb: 256, cpus: 1 });
  await ws.dispose();
  const mode = statSync(canary).mode & 0o777;
  rmSync(canary, { force: true });
  const started = r.outputTail.includes('linked');
  const ok = started && mode === 0o600;
  if (!ok) failed++;
  probes.push({ name: 'cleanup never follows links the run created', code: '', contained: () => ok });
  console.log(`${!started ? 'NOT-RUN  ' : ok ? 'CONTAINED' : 'ESCAPED  '}  cleanup never follows links the run created  (host file mode ${mode.toString(8)})`);
}
console.log(failed === 0 ? `\nall ${probes.length} probes ran and were contained` : `\n${failed} probe(s) escaped or did not run - sandbox is NOT verified`);
process.exit(failed === 0 ? 0 : 1);
