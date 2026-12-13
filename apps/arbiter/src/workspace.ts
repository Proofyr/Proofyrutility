// Build what a test run sees: the base workspace with the solution written over it (editable
// paths only), and, apart from it, the hidden tests. The sandbox gets the workspace read-write
// (tools write build output there) and the hidden tests as a separate READ-ONLY mount at
// .proofyr-hidden/, so no code in the run can change, blank or pre-empt them.

import { mkdtemp, mkdir, writeFile, rm, chmod, readdir } from 'node:fs/promises';
import { join, resolve, sep, dirname } from 'node:path';
import { assertSafePath, HIDDEN_DIR, type FileMap, type SolutionV1, type TaskTerms } from '@proofyr/core';

async function writeFiles(root: string, files: FileMap): Promise<void> {
  const rootAbs = resolve(root);
  for (const [p, b64] of Object.entries(files)) {
    assertSafePath(p);
    const target = resolve(rootAbs, ...p.split('/'));
    // Defence in depth: the resolved path must stay inside the directory.
    if (!target.startsWith(rootAbs + sep)) throw new Error(`path escapes workspace: ${p}`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, Buffer.from(b64, 'base64'));
  }
}

/**
 * Set modes on a whole tree: the sandbox runs as an unprivileged uid. Symbolic links are never
 * touched (chmod would follow them out of the tree); fileMode null leaves files as they are.
 */
async function chmodTree(dir: string, dirMode: number, fileMode: number | null): Promise<void> {
  await chmod(dir, dirMode);
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await chmodTree(p, dirMode, fileMode);
    else if (e.isFile() && fileMode !== null) await chmod(p, fileMode);
  }
}

export interface Workspace {
  /** mounted read-write at /work */
  dir: string;
  /** mounted read-only at /work/.proofyr-hidden, or null when the task has no hidden tests */
  hiddenDir: string | null;
  dispose(): Promise<void>;
}

export async function materialize(workRoot: string, terms: TaskTerms, solution: SolutionV1, hidden: FileMap | null): Promise<Workspace> {
  await mkdir(workRoot, { recursive: true });
  const run = await mkdtemp(join(workRoot, 'run-'));
  const dir = join(run, 'work');
  const hiddenDir = hidden ? join(run, 'hidden') : null;
  try {
    await mkdir(dir);
    for (const p of Object.keys(terms.workspace)) {
      if (p === HIDDEN_DIR.slice(0, -1) || p.startsWith(HIDDEN_DIR)) throw new Error(`workspace may not use ${HIDDEN_DIR}`);
    }
    await writeFiles(dir, terms.workspace);
    await writeFiles(dir, solution.files);
    // files keep an execute bit, so a test command such as ["./test.sh"] can run
    await chmodTree(dir, 0o777, 0o777);
    if (hiddenDir) {
      await mkdir(hiddenDir);
      await writeFiles(hiddenDir, hidden!);
      await chmodTree(hiddenDir, 0o555, 0o555);
      // the mount point; root-owned and not writable, so it cannot be swapped for a link
      await mkdir(join(dir, HIDDEN_DIR.slice(0, -1)), { mode: 0o555 });
      await chmod(join(dir, HIDDEN_DIR.slice(0, -1)), 0o555);
    }
    await chmod(run, 0o755);
  } catch (e) {
    await rmTree(run);
    throw e;
  }
  return { dir, hiddenDir, dispose: () => rmTree(run) };
}

async function rmTree(p: string): Promise<void> {
  // read-only directories must be made writable again before they can be removed; files and
  // links need no change (removal depends on the directory), and links are never followed
  await chmodTree(p, 0o777, null).catch(() => undefined);
  await rm(p, { recursive: true, force: true });
}
