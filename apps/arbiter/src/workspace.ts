// Build the directory a test run sees: base workspace, then the solution (editable paths
// only), then the hidden tests written last so nothing can overwrite or pre-empt them.

import { mkdtemp, mkdir, writeFile, rm, chmod } from 'node:fs/promises';
import { join, resolve, sep, dirname } from 'node:path';
import { assertSafePath, HIDDEN_DIR, type FileMap, type SolutionV1, type TaskTerms } from '@proofyr/core';

async function writeFiles(root: string, files: FileMap): Promise<void> {
  const rootAbs = resolve(root);
  for (const [p, b64] of Object.entries(files)) {
    assertSafePath(p);
    const target = resolve(rootAbs, ...p.split('/'));
    // Defence in depth: the resolved path must stay inside the workspace.
    if (!target.startsWith(rootAbs + sep)) throw new Error(`path escapes workspace: ${p}`);
    await mkdir(dirname(target), { recursive: true, mode: 0o777 });
    await writeFile(target, Buffer.from(b64, 'base64'), { mode: 0o666 });
  }
}

async function chmodTree(dir: string): Promise<void> {
  // The sandbox runs as an unprivileged uid; make the throwaway tree writable for it.
  const { readdir } = await import('node:fs/promises');
  await chmod(dir, 0o777);
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await chmodTree(p);
    else await chmod(p, 0o666);
  }
}

export interface Workspace {
  dir: string;
  dispose(): Promise<void>;
}

export async function materialize(workRoot: string, terms: TaskTerms, solution: SolutionV1, hidden: FileMap | null): Promise<Workspace> {
  await mkdir(workRoot, { recursive: true });
  const dir = await mkdtemp(join(workRoot, 'run-'));
  try {
    await writeFiles(dir, terms.workspace);
    await writeFiles(dir, solution.files);
    if (hidden) {
      const prefixed: FileMap = {};
      for (const [p, c] of Object.entries(hidden)) prefixed[`${HIDDEN_DIR}${p}`] = c;
      await writeFiles(dir, prefixed);
    }
    await chmodTree(dir);
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
  return { dir, dispose: () => rm(dir, { recursive: true, force: true }) };
}
