// Builds the public npm packages into release/npm/<name>/ as plain JavaScript plus type
// declarations. The workspace itself keeps running the TypeScript sources; only the
// staged copies are published. Usage: node tools/release/build-packages.mjs
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../..');
const OUT = join(ROOT, 'release/npm');
const LICENSE = 'MIT';
const HOMEPAGE = 'https://proofyr.com';
const REPO = 'https://github.com/Proofyr/Proofyrutility';

/** in dependency order */
const PACKAGES = [
  { dir: 'packages/core', keywords: ['proofyr', 'tee', 'attestation', 'escrow'] },
  { dir: 'packages/sdk', keywords: ['proofyr', 'ai-agents', 'bounty', 'elysium'] },
  { dir: 'apps/mcp', keywords: ['proofyr', 'mcp', 'model-context-protocol', 'ai-agents'] },
  { dir: 'apps/cli', keywords: ['proofyr', 'cli', 'bounty'] },
];

const js = (p) => p.replace(/^\.\/src\//, './dist/').replace(/\.ts$/, '.js');
const dts = (p) => p.replace(/^\.\/src\//, './dist/').replace(/\.ts$/, '.d.ts');

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const versions = {};

for (const { dir, keywords } of PACKAGES) {
  const src = join(ROOT, dir);
  const pkg = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'));
  const dest = join(OUT, pkg.name.replace('@proofyr/', ''));
  mkdirSync(dest, { recursive: true });
  versions[pkg.name] = pkg.version;

  // compile src only, rewriting './x.ts' imports to './x.js'
  const tsconfig = join(src, 'tsconfig.release.json');
  writeFileSync(
    tsconfig,
    JSON.stringify({
      extends: '../../tsconfig.base.json',
      include: ['src'],
      compilerOptions: { noEmit: false, outDir: join(dest, 'dist'), rootDir: 'src', declaration: true, rewriteRelativeImportExtensions: true, sourceMap: false },
    }),
  );
  try {
    execFileSync(process.execPath, [join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', tsconfig], { stdio: 'inherit', cwd: src });
  } finally {
    rmSync(tsconfig, { force: true });
  }

  const out = {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description ?? 'Proofyr core: canonical terms, sealing, award and attestation checks shared by the SDK, CLI and MCP server',
    license: LICENSE,
    homepage: HOMEPAGE,
    repository: { type: 'git', url: `git+${REPO}.git`, directory: dir },
    bugs: { url: `${REPO}/issues` },
    keywords,
    type: 'module',
    engines: pkg.engines ?? { node: '>=22.18' },
    files: ['dist', 'README.md', 'LICENSE'],
  };
  if (pkg.exports) {
    out.exports = Object.fromEntries(Object.entries(pkg.exports).map(([k, v]) => [k, { types: dts(v), default: js(v) }]));
    if (pkg.exports['.']) out.types = dts(pkg.exports['.']);
  }
  if (pkg.bin) out.bin = Object.fromEntries(Object.entries(pkg.bin).map(([k, v]) => [k, js(v).replace(/^\.\//, '')]));
  out.dependencies = Object.fromEntries(Object.entries(pkg.dependencies ?? {}).map(([k, v]) => [k, k.startsWith('@proofyr/') ? versions[k] ?? v : v]));
  out.publishConfig = { access: 'public' };
  writeFileSync(join(dest, 'package.json'), JSON.stringify(out, null, 2) + '\n');

  for (const bin of Object.values(out.bin ?? {})) chmodSync(join(dest, bin), 0o755);
  const readme = join(src, 'README.md');
  if (existsSync(readme)) cpSync(readme, join(dest, 'README.md'));
  cpSync(join(ROOT, 'tools/release/LICENSE'), join(dest, 'LICENSE'));
  console.log(`built ${pkg.name}@${pkg.version} -> ${dest}`);
}
