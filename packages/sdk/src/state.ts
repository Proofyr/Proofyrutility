// Local, crash-safe record of every attempt. The salt and the sealed box are written to disk
// BEFORE the commit transaction is sent, so a crash at any point can still be recovered: an
// on-chain commit is never orphaned without the data needed to reveal it.

import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Hex } from 'viem';
import type { SealedBox } from '@proofyr/core';

/**
 * committing = saved, commit tx signed (maybe sent), not yet confirmed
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
  /** hash of the signed commit transaction, saved before it is sent */
  txHash?: Hex;
  /** the session key's nonce used by that transaction */
  nonce?: number;
  /** the task's deadline (unix seconds): a commit still unconfirmed after it can no longer land */
  deadline?: number;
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

/** One store per state directory per process: clients in the same process share it. */
const open = new Map<string, { store: StateStore; refs: number }>();
/**
 * Written into the lock with the pid. A container restarts its program as the same pid (often 1),
 * so the pid alone cannot tell a lock left by the previous run from one held by this process.
 */
const INSTANCE = randomBytes(8).toString('hex');

/**
 * One state directory per wallet. A lock file stops a second process (for example the MCP server
 * and the house agent) from writing the same state concurrently; inside one process, every client
 * on the same directory gets the same store, so none can overwrite another's salts.
 */
export class StateStore {
  private readonly path: string;
  private readonly lockPath: string;
  private readonly key: string;
  private state: State;
  private locked = false;
  /** task ids with a submission or follow-up in progress, shared by every client on this store */
  readonly busy = new Set<string>();

  /** The shared store for this directory; call release() once per open(). */
  static open(dir: string): StateStore {
    const key = resolve(dir);
    const entry = open.get(key);
    if (entry) {
      entry.refs++;
      return entry.store;
    }
    const store = new StateStore(key);
    open.set(key, { store, refs: 1 });
    return store;
  }

  private constructor(dir: string) {
    this.key = dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.path = join(dir, 'state.json');
    this.lockPath = join(dir, 'state.lock');
    this.acquireLock();
    try {
      this.state = load(this.path);
    } catch (e) {
      this.unlock();
      throw e;
    }
  }

  private acquireLock(): void {
    for (let i = 0; i < 3; i++) {
      try {
        const fd = openSync(this.lockPath, 'wx', 0o600);
        writeSync(fd, `${process.pid} ${INSTANCE}`);
        closeSync(fd);
        this.locked = true;
        process.once('exit', () => this.unlock());
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        let pid = NaN;
        try {
          [pid] = parseLock(readFileSync(this.lockPath, 'utf8'));
        } catch {
          continue; // removed meanwhile: try again
        }
        // A lock naming this process's own pid is never live: every store of this process is shared
        // through open(), so it was left by an earlier run that got the same pid (a restarted container
        // runs its program as pid 1 again) and is taken over like any other stale lock.
        const held = Number.isInteger(pid) && pid > 0 && pid !== process.pid && isAlive(pid);
        if (held) throw new Error(`state directory is in use by process ${pid}; give each agent its own STATE_DIR`);
        // stale lock from a crashed process: move it aside (only one racer can win the rename), retry
        try {
          renameSync(this.lockPath, `${this.lockPath}.stale-${process.pid}-${Date.now()}`);
        } catch {
          /* another process took it over first */
        }
      }
    }
    throw new Error('could not lock the state directory');
  }

  private unlock(): void {
    if (!this.locked) return;
    this.locked = false;
    try {
      const [pid, owner] = parseLock(readFileSync(this.lockPath, 'utf8'));
      if (pid === process.pid && owner === INSTANCE) unlinkSync(this.lockPath);
    } catch {
      /* already gone */
    }
  }

  /** Give back one open(); the lock is dropped when the last client in this process lets go. */
  release(): void {
    const entry = open.get(this.key);
    if (entry && entry.store === this && --entry.refs > 0) return;
    open.delete(this.key);
    this.unlock();
  }

  get(taskId: string): TaskState {
    return (this.state[taskId] ??= { attempts: [] });
  }

  /** Read without creating an entry. */
  peek(taskId: string): TaskState | undefined {
    return this.state[taskId];
  }

  has(taskId: string): boolean {
    return taskId in this.state;
  }

  entries(): Array<[string, TaskState]> {
    return Object.entries(this.state);
  }

  /** Write atomically and durably: temp file, fsync, rename. Readable by the owner only. */
  save(): void {
    const tmp = `${this.path}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, JSON.stringify(this.state, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.path);
    try {
      const dfd = openSync(this.key, 'r');
      try {
        fsyncSync(dfd);
      } finally {
        closeSync(dfd);
      }
    } catch {
      /* directories cannot be fsynced on every platform (Windows) */
    }
  }

  snapshot(): State {
    return structuredClone(this.state);
  }
}

/**
 * A missing file is an empty state. A file that cannot be read as state is NOT: it may hold the
 * salts of commits already on-chain, so it is moved aside and the caller gets an error instead of
 * silently starting over and overwriting it.
 */
function load(path: string): State {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw e;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as State;
  } catch {
    /* handled below */
  }
  const aside = `${path}.corrupt-${Date.now()}`;
  renameSync(path, aside);
  throw new Error(`the state file could not be read and was moved to ${aside}; restore it from a backup before running again (it holds the salts needed to reveal commits)`);
}

/** "<pid> <instance>" (older versions wrote only the pid) */
function parseLock(text: string): [number, string] {
  const [pid = '', owner = ''] = text.trim().split(/\s+/);
  return [Number(pid), owner];
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
