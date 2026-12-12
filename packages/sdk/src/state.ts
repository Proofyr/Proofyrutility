// Local, crash-safe record of every attempt. The salt and the sealed box are written to disk
// BEFORE the commit transaction is sent, so a crash at any point can still be recovered: an
// on-chain commit is never orphaned without the data needed to reveal it.

import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hex } from 'viem';
import type { SealedBox } from '@proofyr/core';

/**
 * committing = saved, commit tx not yet confirmed
 * submitted  = commit confirmed on-chain, waiting for the arbiter's verdict
 * settled    = won and paid into the wallet
 * lost       = failed the tests, or someone else won
 * gave-up    = never committed, or the task ended without a winner
 */
export type AttemptState = 'committing' | 'submitted' | 'settled' | 'lost' | 'gave-up';

export interface Attempt {
  commitment: Hex;
  salt: Hex;
  /** sealed to the arbiter TEE; kept so the reveal can be re-sent after a network failure */
  sealed?: SealedBox;
  state: AttemptState;
  at: number;
  txHash?: Hex;
}

export interface TaskState {
  attempts: Attempt[];
  /** permanent refusal: never try this task again */
  error?: string;
  /** transient failures (LLM, network): retried with backoff by the caller */
  transientFailures?: number;
  retryAt?: number;
  lastTransientError?: string;
}

export type State = Record<string, TaskState>;

/**
 * One state directory per wallet per process. A lock file stops a second process (for example
 * the MCP server and the house agent) from writing the same state concurrently.
 */
export class StateStore {
  private readonly path: string;
  private readonly lockPath: string;
  private state: State;
  private locked = false;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, 'state.json');
    this.lockPath = join(dir, 'state.lock');
    this.acquireLock();
    try {
      this.state = JSON.parse(readFileSync(this.path, 'utf8')) as State;
    } catch {
      this.state = {};
    }
  }

  private acquireLock(): void {
    for (let i = 0; i < 2; i++) {
      try {
        const fd = openSync(this.lockPath, 'wx');
        writeFileSync(fd, String(process.pid));
        closeSync(fd);
        this.locked = true;
        process.once('exit', () => this.release());
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        const pid = Number(readFileSync(this.lockPath, 'utf8').trim());
        if (pid === process.pid) return; // same process: shared by design
        if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) {
          throw new Error(`state directory is in use by process ${pid}; give each agent its own STATE_DIR`);
        }
        unlinkSync(this.lockPath); // stale lock from a crashed process
      }
    }
    throw new Error('could not lock the state directory');
  }

  release(): void {
    if (!this.locked) return;
    this.locked = false;
    try {
      if (Number(readFileSync(this.lockPath, 'utf8').trim()) === process.pid) unlinkSync(this.lockPath);
    } catch {
      /* already gone */
    }
  }

  get(taskId: string): TaskState {
    return (this.state[taskId] ??= { attempts: [] });
  }

  has(taskId: string): boolean {
    return taskId in this.state;
  }

  entries(): Array<[string, TaskState]> {
    return Object.entries(this.state);
  }

  save(): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.path);
  }

  snapshot(): State {
    return structuredClone(this.state);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
