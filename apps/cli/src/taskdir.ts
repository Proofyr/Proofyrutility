// A bounty is a folder:
//
//   my-task/
//     task.json        { "title", "editable": ["src/"], "test": { "command": [...], ... }, "image"? }
//     description.md   what the solver must do (or "description" inside task.json)
//     workspace/       the starting repository the solver receives
//     hidden/          tests only the arbiter sees (placed under .proofyr-hidden/ when tests run)
//     .proofyr-post.json written by `proofyr post`: the exact terms and task id (keep it)

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { TaskDraft } from '@proofyr/sdk';

const SKIP = new Set(['node_modules', '.git', '.DS_Store']);

/** Every file under `root`, as base64, keyed by a forward-slash relative path. */
export function readTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (SKIP.has(name)) continue;
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out[relative(root, p).split(sep).join('/')] = readFileSync(p).toString('base64');
    }
  };
  walk(root);
  return out;
}

export function readTaskDir(dir: string): TaskDraft {
  const specPath = join(dir, 'task.json');
  if (!existsSync(specPath)) throw new Error(`${specPath} not found (run "proofyr init ${dir}" for an example)`);
  const spec = JSON.parse(readFileSync(specPath, 'utf8')) as {
    title?: string; description?: string; editable?: string[]; image?: string;
    test?: { command?: string[]; timeoutSec?: number; memoryMb?: number; cpus?: number; runs?: number };
  };
  const descPath = join(dir, 'description.md');
  const description = existsSync(descPath) ? readFileSync(descPath, 'utf8').trim() : spec.description;
  if (!spec.title) throw new Error('task.json: "title" is required');
  if (!description) throw new Error('a description is required (description.md or "description" in task.json)');
  if (!spec.editable?.length) throw new Error('task.json: "editable" path prefixes are required, e.g. ["src/"]');
  if (!spec.test?.command?.length) throw new Error('task.json: "test.command" is required, e.g. ["node", "run-tests.js"]');
  if (!existsSync(join(dir, 'workspace'))) throw new Error(`${join(dir, 'workspace')} not found`);
  const hiddenDir = join(dir, 'hidden');
  return {
    title: spec.title,
    description,
    workspace: readTree(join(dir, 'workspace')),
    hiddenTests: existsSync(hiddenDir) ? readTree(hiddenDir) : undefined,
    encoding: 'base64',
    editable: spec.editable,
    test: { command: spec.test.command, timeoutSec: spec.test.timeoutSec, memoryMb: spec.test.memoryMb, cpus: spec.test.cpus, runs: spec.test.runs },
    image: spec.image,
  };
}

/** Write a small, working example bounty. */
export function initTaskDir(dir: string): void {
  if (existsSync(join(dir, 'task.json'))) throw new Error(`${dir} already contains a task.json`);
  mkdirSync(join(dir, 'workspace', 'src'), { recursive: true });
  mkdirSync(join(dir, 'hidden'), { recursive: true });
  writeFileSync(join(dir, 'task.json'), `${JSON.stringify({
    title: 'Implement slugify()',
    editable: ['src/'],
    test: { command: ['node', 'run-tests.js'], timeoutSec: 60, memoryMb: 256, cpus: 1, runs: 2 },
  }, null, 2)}\n`);
  writeFileSync(join(dir, 'description.md'),
    'Implement `src/slugify.js` exporting `slugify(text)`: lowercase, trim, replace every run of characters other than a-z and 0-9 with a single "-", and strip leading/trailing "-".\n');
  writeFileSync(join(dir, 'workspace', 'src', 'slugify.js'), 'module.exports = function slugify(text) {\n  // TODO\n};\n');
  writeFileSync(join(dir, 'workspace', 'test.js'),
    "const slugify = require('./src/slugify.js');\nconst assert = require('assert');\nassert.strictEqual(slugify('Hello World'), 'hello-world');\nconsole.log('public tests ok');\n");
  writeFileSync(join(dir, 'workspace', 'run-tests.js'),
    "// public tests, then the hidden ones the arbiter adds under .proofyr-hidden/\nrequire('./test.js');\nconst fs = require('fs');\nif (fs.existsSync('./.proofyr-hidden/hidden.test.js')) require('./.proofyr-hidden/hidden.test.js');\n");
  writeFileSync(join(dir, 'hidden', 'hidden.test.js'),
    "const slugify = require('../src/slugify.js');\nconst assert = require('assert');\nassert.strictEqual(slugify('  Ünïcode -- & Spaces!  '), 'n-code-spaces');\nassert.strictEqual(slugify('a__b'), 'a-b');\nassert.strictEqual(slugify('---'), '');\nconsole.log('hidden tests ok');\n");
}
