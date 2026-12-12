// proofyr-forge: the test command for Solidity bounties. Runs inside the arbiter's sandbox (no network,
// read-only root, unprivileged), in the workspace at the current directory.
//
// Exit 0 only if ALL of this holds:
//   1. every test passed and none was skipped, and at least one test ran;
//   2. if the poster sealed hidden tests, at least one of them ran and passed;
//   3. no source outside the test tree mentions the cheatcode address, "hevm cheat code" or forge-std
//      (so solution code cannot reach Foundry's cheatcodes by name);
//   4. at run time, cheatcodes were called only by contracts compiled from the test tree or forge-std.
//      Solution code calling vm.store / vm.prank / vm.mockCall to fake a pass is rejected.
//
// Hidden tests arrive in .proofyr-hidden/ and are copied to <test>/proofyr-hidden/ so forge compiles them.
// Arguments are passed through to `forge test` (for example --match-contract).

import { spawnSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const CHEATS = '0x7109709ecfa91a80626ff3989d68f67f5b1dd12d';
const MAX_JSON = 256 * 1024 * 1024;
const root = process.cwd();
const say = (m) => process.stdout.write(`proofyr-forge: ${m}\n`);
const die = (code, m) => {
  say(m);
  process.exit(code);
};
const posix = (p) => p.split(sep).join('/');

// ---- toolchain: offline solc and forge-std
const home = process.env.HOME || '/tmp';
mkdirSync(home, { recursive: true });
if (!existsSync(join(home, '.svm'))) symlinkSync('/opt/svm', join(home, '.svm'));

const cfgRun = spawnSync('forge', ['config', '--json'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
if (cfgRun.status !== 0) die(1, `forge config failed: ${(cfgRun.stderr || '').slice(-800)}`);
let cfg;
try {
  cfg = JSON.parse(cfgRun.stdout);
} catch {
  die(1, 'forge config returned invalid JSON');
}
const rel = (p, d) => posix(relative(root, join(root, p || d))) || d;
const testDir = rel(cfg.test, 'test');
const outDir = rel(cfg.out, 'out');
const libDirs = (cfg.libs?.length ? cfg.libs : ['lib']).map((l) => rel(l, 'lib'));
if (!existsSync(join(root, 'lib', 'forge-std'))) {
  mkdirSync(join(root, 'lib'), { recursive: true });
  symlinkSync('/opt/forge-std', join(root, 'lib', 'forge-std'));
}

// ---- hidden tests
const hiddenSrc = join(root, '.proofyr-hidden');
const hiddenDst = join(root, testDir, 'proofyr-hidden');
const hasHidden = existsSync(hiddenSrc);
rmSync(hiddenDst, { recursive: true, force: true });
if (hasHidden) {
  mkdirSync(hiddenDst, { recursive: true });
  cpSync(hiddenSrc, hiddenDst, { recursive: true, dereference: false });
}

// ---- static scan of everything that is not test code, a library, or build output
const skip = new Set([testDir, outDir, '.proofyr-hidden', 'cache', 'node_modules', '.git', ...libDirs].map((d) => d.replace(/\/+$/, '')));
const banned = [CHEATS.slice(2), 'hevm cheat code', 'forge-std'];
function scan(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    const r = posix(relative(root, p));
    if (skip.has(r)) continue;
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) scan(p);
    else if (e.isFile() && r.endsWith('.sol')) {
      const text = readFileSync(p, 'utf8').toLowerCase();
      for (const b of banned) if (text.includes(b)) die(2, `rejected: ${r} references "${b}". Code outside ${testDir}/ may not use Foundry cheatcodes.`);
    }
  }
}
scan(root);

// ---- run the tests
const args = ['test', '--json', '-vvvv', ...process.argv.slice(2)];
const child = spawn('forge', args, { stdio: ['ignore', 'pipe', 'pipe'] });
const chunks = [];
let size = 0;
let errTail = '';
child.stdout.on('data', (d) => {
  size += d.length;
  if (size > MAX_JSON) child.kill('SIGKILL');
  else chunks.push(d);
});
child.stderr.on('data', (d) => (errTail = (errTail + d.toString('utf8')).slice(-4000)));
const code = await new Promise((r) => child.on('close', r));
if (size > MAX_JSON) die(1, 'forge output too large');

let results;
try {
  results = JSON.parse(Buffer.concat(chunks).toString('utf8'));
} catch {
  die(1, `forge did not produce results (exit ${code}). ${errTail}`);
}

// ---- 1, 2: outcomes
let total = 0;
let hiddenRan = 0;
const bad = [];
for (const [suite, s] of Object.entries(results)) {
  const isHidden = suite.startsWith(`${testDir}/proofyr-hidden/`);
  for (const [name, t] of Object.entries(s.test_results ?? {})) {
    total++;
    if (isHidden) hiddenRan++;
    if (t.status !== 'Success') bad.push(`${suite} ${name}: ${t.status}${t.reason ? ` (${String(t.reason).slice(0, 200)})` : ''}`);
  }
}
if (total === 0) die(1, 'no tests ran');
if (hasHidden && hiddenRan === 0) die(1, 'the hidden tests did not run (no test contract found in them)');
if (bad.length) die(1, `${bad.length} of ${total} tests did not pass:\n${bad.slice(0, 20).join('\n')}`);

// ---- 4: who called the cheatcodes
// Map every deployed address to the source it was compiled from, by matching its init code
// against the compiled artifacts. Unknown deployers are treated as solution code.
const artifacts = [];
function loadArtifacts(dir) {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) loadArtifacts(p);
    else if (e.name.endsWith('.json')) {
      let a;
      try {
        a = JSON.parse(readFileSync(p, 'utf8'));
      } catch {
        continue;
      }
      const code = (a?.bytecode?.object ?? '').toLowerCase().replace(/^0x/, '');
      const source = Object.keys(a?.metadata?.settings?.compilationTarget ?? {})[0] ?? a?.ast?.absolutePath;
      if (code.length < 20 || !source) continue;
      const parts = code.split(/__\$[0-9a-f]{34}\$__/);
      artifacts.push({ source: posix(source), parts });
    }
  }
}
loadArtifacts(join(root, outDir));

const matches = (initcode, parts) => {
  let at = 0;
  for (let i = 0; i < parts.length; i++) {
    if (initcode.slice(at, at + parts[i].length) !== parts[i]) return false;
    at += parts[i].length + (i < parts.length - 1 ? 40 : 0);
  }
  return true;
};
const sourceOf = new Map();
const nodesOf = (t) => (t.traces ?? []).flatMap(([, arena]) => arena?.arena ?? []);
for (const s of Object.values(results)) {
  for (const t of Object.values(s.test_results ?? {})) {
    for (const n of nodesOf(t)) {
      const x = n.trace;
      if (!x || !/^CREATE/.test(x.kind) || !x.success) continue;
      const init = (x.data ?? '').toLowerCase().replace(/^0x/, '');
      const hit = artifacts.find((a) => matches(init, a.parts));
      sourceOf.set(x.address.toLowerCase(), hit ? hit.source : null);
    }
  }
}
const trusted = (src) => !!src && (src.startsWith(`${testDir}/`) || src.startsWith('lib/forge-std/') || src.startsWith('/opt/forge-std/'));
for (const [suite, s] of Object.entries(results)) {
  for (const [name, t] of Object.entries(s.test_results ?? {})) {
    for (const n of nodesOf(t)) {
      const x = n.trace;
      if (!x || x.address?.toLowerCase() !== CHEATS) continue;
      const caller = x.caller.toLowerCase();
      const src = sourceOf.get(caller);
      if (!trusted(src)) die(2, `rejected: ${src ?? `unknown contract ${caller}`} called a Foundry cheatcode during ${suite} ${name}. Only test code may.`);
    }
  }
}

say(`ok: ${total} tests passed${hasHidden ? `, ${hiddenRan} of them hidden` : ''}; no cheatcode use outside test code`);
process.exit(0);
