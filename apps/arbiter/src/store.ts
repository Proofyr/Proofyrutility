// Small durable store. In the TEE the data volume is encrypted by dstack with an app-bound key.
//
//   tasks/<id>.json              one small record per task (terms + submission metadata)
//   subs/<id>/<sha256(key)>.json the sealed box of one submission, kept apart so a task record
//                                stays small however large or numerous its submissions are
//   claims/<kind>-<value>        first-come claims (a terms nonce) so the same terms, and the
//                                hidden tests sealed under them, are registered for one task only
//
// Every write is atomic (tmp + fsync + rename + directory fsync): a power loss leaves either the
// old or the new file, never a truncated one.

import { mkdir, open, readFile, readdir, rename, rm, statfs } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Address, Hex } from 'viem';
import type { ResultReport, SealedBox, TaskTerms } from '@proofyr/core';

export type SubmissionStatus = 'queued' | 'running' | 'passed' | 'failed' | 'rejected';

export interface SubmissionRecord {
  worker: Address;
  commitment: Hex;
  salt: Hex;
  /** file under subs/<taskId>/ holding the sealed box; opened only when evaluated */
  blob: string;
  /** size of the sealed box as stored */
  bytes: number;
  status: SubmissionStatus;
  receivedAt: number;
  /** evaluations that ended in an internal error (a broken workspace, say); capped */
  attempts?: number;
  /** sandbox failures this submission met while the machine was healthy; capped */
  infraAttempts?: number;
  /** its screening run (after the deadline) was inconclusive: it gets a full evaluation next */
  screened?: boolean;
  error?: string;
  report?: ResultReport;
  resultHash?: Hex;
  outputTail?: string;
  /** set when the verdict lands: false keeps it sealed until the reveal window closes (anti-probing) */
  revealed?: boolean;
}

export interface AwardRecord {
  taskId: string;
  termsHash: Hex;
  worker: Address;
  commitment: Hex;
  resultHash: Hex;
  signature: Hex;
  signer: Address;
  signedAt: number;
}

export interface TaskRecord {
  taskId: string;
  termsHash: Hex;
  terms: TaskTerms;
  registeredAt: number;
  /** on-chain deadline (immutable in TaskEscrow), cached so scheduling needs no RPC call */
  deadline: string;
  submissions: Record<string, SubmissionRecord>; // key: worker:commitment
  /** total bytes of stored sealed boxes */
  storedBytes?: number;
  award?: AwardRecord;
  /** set once the task is no longer open on-chain or is past its settle grace: never looked at again */
  closed?: boolean;
}

const ID = /^\d{1,78}$/;

async function writeAtomic(file: string, data: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  const fh = await open(tmp, 'w', 0o600);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, file);
  await syncDir(join(file, '..'));
}

async function syncDir(dir: string): Promise<void> {
  // makes the rename itself durable; not supported on every platform (Windows dev), which is fine there
  try {
    const d = await open(dir, 'r');
    try {
      await d.sync();
    } finally {
      await d.close();
    }
  } catch {
    /* best effort outside Linux */
  }
}

export class ClaimTaken extends Error {
  readonly owner: string;
  constructor(owner: string) {
    super(`already registered for task ${owner}`);
    this.owner = owner;
  }
}

export class Store {
  readonly root: string;
  readonly dir: string;
  private locks = new Map<string, Promise<unknown>>();

  constructor(dataDir: string) {
    this.root = dataDir;
    this.dir = join(dataDir, 'tasks');
  }

  async init(): Promise<void> {
    for (const d of ['tasks', 'subs', 'claims']) await mkdir(join(this.root, d), { recursive: true });
  }

  private file(taskId: string): string {
    if (!ID.test(taskId)) throw new Error('bad task id');
    return join(this.dir, `${taskId}.json`);
  }

  async get(taskId: string): Promise<TaskRecord | null> {
    try {
      return JSON.parse(await readFile(this.file(taskId), 'utf8')) as TaskRecord;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  async put(rec: TaskRecord): Promise<void> {
    await writeAtomic(this.file(rec.taskId), JSON.stringify(rec));
  }

  /** Serialize read-modify-write per task. */
  async update<T>(taskId: string, fn: (rec: TaskRecord | null) => Promise<{ rec: TaskRecord | null; out: T }>): Promise<T> {
    const prev = this.locks.get(taskId) ?? Promise.resolve();
    const run = prev.then(async () => {
      const { rec, out } = await fn(await this.get(taskId));
      if (rec) await this.put(rec);
      return out;
    });
    const settled = run.catch(() => undefined);
    this.locks.set(taskId, settled);
    try {
      return await run;
    } finally {
      if (this.locks.get(taskId) === settled) this.locks.delete(taskId);
    }
  }

  async list(): Promise<string[]> {
    return (await readdir(this.dir)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).filter((id) => ID.test(id));
  }

  // ---------------------------------------------------------- sealed boxes

  static blobName(key: string): string {
    return `${createHash('sha256').update(key).digest('hex')}.json`;
  }

  async putSealed(taskId: string, key: string, sealed: SealedBox): Promise<{ blob: string; bytes: number }> {
    if (!ID.test(taskId)) throw new Error('bad task id');
    const dir = join(this.root, 'subs', taskId);
    await mkdir(dir, { recursive: true });
    const blob = Store.blobName(key);
    const data = JSON.stringify(sealed);
    await writeAtomic(join(dir, blob), data);
    return { blob, bytes: Buffer.byteLength(data) };
  }

  async getSealed(taskId: string, blob: string): Promise<SealedBox> {
    if (!ID.test(taskId) || !/^[0-9a-f]{64}\.json$/.test(blob)) throw new Error('bad blob reference');
    return JSON.parse(await readFile(join(this.root, 'subs', taskId, blob), 'utf8')) as SealedBox;
  }

  /** Drop one sealed box once its verdict is in. */
  async dropBlob(taskId: string, blob: string): Promise<void> {
    if (!ID.test(taskId) || !/^[0-9a-f]{64}\.json$/.test(blob)) throw new Error('bad blob reference');
    await rm(join(this.root, 'subs', taskId, blob), { force: true });
  }

  /** Drop the sealed boxes of a finished task; the verdicts and the award stay in its record. */
  async dropSealed(taskId: string): Promise<void> {
    if (!ID.test(taskId)) throw new Error('bad task id');
    await rm(join(this.root, 'subs', taskId), { recursive: true, force: true });
  }

  // ---------------------------------------------------------------- claims

  /**
   * Claim `value` of `kind` for a task. The first task to claim it keeps it for good; claiming
   * again for the same task is a no-op. Throws ClaimTaken when another task holds it.
   */
  async claim(kind: 'nonce' | 'hidden', value: string, taskId: string): Promise<void> {
    if (!/^0x[0-9a-f]{64}$/.test(value) || !ID.test(taskId)) throw new Error('bad claim');
    const file = join(this.root, 'claims', `${kind}-${value}`);
    try {
      const fh = await open(file, 'wx', 0o600); // exclusive create: atomic first-come
      try {
        await fh.writeFile(taskId);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await syncDir(join(this.root, 'claims'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const owner = (await readFile(file, 'utf8')).trim();
      if (owner === '') {
        // a crash between creating and writing the claim: it never named a task, so take it
        await writeAtomic(file, taskId);
        return;
      }
      if (owner !== taskId) throw new ClaimTaken(owner);
    }
  }

  /** Free bytes on the data volume. */
  async freeBytes(): Promise<number> {
    const s = await statfs(this.root);
    return Number(s.bavail) * Number(s.bsize);
  }
}
