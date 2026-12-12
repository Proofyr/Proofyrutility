// Small durable store: one JSON document per task, written atomically (tmp + rename).
// In the TEE the data volume is encrypted by dstack with an app-bound key.

import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { Address, Hex } from 'viem';
import type { ResultReport, SealedBox, TaskTerms } from '@proofyr/core';

export type SubmissionStatus = 'queued' | 'running' | 'passed' | 'failed' | 'rejected';

export interface SubmissionRecord {
  worker: Address;
  commitment: Hex;
  salt: Hex;
  /** kept sealed at rest; opened only when evaluated */
  sealed: SealedBox;
  status: SubmissionStatus;
  receivedAt: number;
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
  submissions: Record<string, SubmissionRecord>; // key: commitment
  award?: AwardRecord;
}

export class Store {
  readonly dir: string;
  private locks = new Map<string, Promise<unknown>>();

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'tasks');
  }

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  private file(taskId: string): string {
    if (!/^\d{1,78}$/.test(taskId)) throw new Error('bad task id');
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
    const f = this.file(rec.taskId);
    const tmp = `${f}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(rec));
    await rename(tmp, f);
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
    const { readdir } = await import('node:fs/promises');
    return (await readdir(this.dir)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));
  }
}
