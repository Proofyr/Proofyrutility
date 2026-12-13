// House agent loop: find open bounties -> solve -> submit (via @proofyr/sdk) -> collect awards.
// Every value-moving step lives in ProofyrClient; the LLM only ever produces file contents.
// This file adds the agent's own policy: which tasks to take, how often to retry, and backoff.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Chain, PublicClient } from 'viem';
import type { VerifyOptions } from '@proofyr/core';
import { InvalidSolutionError, PermanentError, ProofyrClient, type State } from '@proofyr/sdk';
import type { AgentConfig } from './config.ts';
import type { Solver } from './solver.ts';

export { PermanentError };

const MAX_TRANSIENT_FAILURES = 5;
const DAY_MS = 24 * 3600_000;
/** pages of 50 open bounties read per pass (newest first) */
const MAX_PAGES = 6;

export interface WorkerDeps {
  cfg: AgentConfig;
  solver: Solver;
  fetchImpl?: typeof fetch;
  publicClient?: PublicClient;
  chain?: Chain;
  log?: (msg: string) => void;
  verifyOptions?: VerifyOptions;
}

export class Worker {
  readonly client: ProofyrClient;
  private readonly cfg: AgentConfig;
  private readonly solver: Solver;
  private readonly log: (msg: string) => void;
  /** start times of model calls in the last 24 h, persisted so a restart loop cannot reset the budget */
  private solves: number[];
  private readonly budgetFile: string;
  private quiet = new Set<string>();

  constructor(d: WorkerDeps) {
    this.cfg = d.cfg;
    this.solver = d.solver;
    this.log = d.log ?? ((m) => console.log(`[agent] ${m}`));
    this.client = new ProofyrClient({
      apiUrl: d.cfg.apiUrl, rpcUrl: d.cfg.rpcUrl, chainId: d.cfg.chainId, sessionKey: d.cfg.sessionKey, wallet: d.cfg.wallet,
      stateDir: d.cfg.stateDir, trustDevArbiter: d.cfg.trustDevArbiter,
      fetchImpl: d.fetchImpl, publicClient: d.publicClient, chain: d.chain, log: this.log, verifyOptions: d.verifyOptions,
    });
    this.budgetFile = join(d.cfg.stateDir, 'budget.json');
    try {
      const b = JSON.parse(readFileSync(this.budgetFile, 'utf8')) as { solves?: unknown };
      this.solves = Array.isArray(b.solves) ? b.solves.filter((x): x is number => typeof x === 'number') : [];
    } catch {
      this.solves = [];
    }
  }

  /** Is this bounty worth the model call and the gas? Tokens without a configured minimum are not taken. */
  rewardOk(token: string, reward: bigint): boolean {
    const byToken = this.cfg.minRewardByToken;
    if (byToken.size === 0) return reward >= this.cfg.minReward;
    const min = byToken.get(token.toLowerCase());
    return min !== undefined && reward >= min;
  }

  private commitsToday(): number {
    const since = Date.now() - DAY_MS;
    return Object.values(this.client.stateSnapshot()).reduce((n, st) => n + st.attempts.filter((a) => a.at > since).length, 0);
  }

  private solvesToday(): number {
    const since = Date.now() - DAY_MS;
    this.solves = this.solves.filter((t) => t > since);
    return this.solves.length;
  }

  private recordSolve(): void {
    this.solves.push(Date.now());
    mkdirSync(this.cfg.stateDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.budgetFile}.tmp`;
    writeFileSync(tmp, JSON.stringify({ solves: this.solves }), { mode: 0o600 });
    renameSync(tmp, this.budgetFile);
  }

  /** log a recurring condition once, until it clears */
  private note(key: string, msg: string | null): void {
    if (msg === null) this.quiet.delete(key);
    else if (!this.quiet.has(key)) {
      this.quiet.add(key);
      this.log(msg);
    }
  }

  async preflight(): Promise<void> {
    const p = await this.client.preflight();
    this.log(`ready: agent ${p.agent} drives wallet ${p.wallet}`);
  }

  /** One pass over the board. Returns how many new submissions were made. */
  async tick(): Promise<number> {
    await this.client.ensureReady();
    await this.collectAwards();
    const tasks = [];
    let before: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const board = await this.client.listTasks({ status: 'open', limit: 50, before });
      tasks.push(...board.tasks);
      if (!board.next) break;
      before = board.next;
    }
    const now = await this.client.chainTime();
    // the listing is the API's (unverified) view: it only picks candidates; attempt() re-checks on-chain
    const candidates = tasks.filter((t) => t.hasTerms && this.rewardOk(t.token, BigInt(t.reward)) && t.deadline > now + 120);
    if (candidates.length === 0) return 0;
    const gas = await this.client.gasBalance();
    if (gas < this.cfg.minGasWei) {
      this.note('gas', `session key gas is low (${gas} wei < ${this.cfg.minGasWei}); not committing until it is topped up`);
      return 0;
    }
    this.note('gas', null);
    let made = 0;
    for (const t of candidates) {
      if (this.commitsToday() >= this.cfg.maxCommitsPerDay) {
        this.note('commits', `daily commit budget reached (${this.cfg.maxCommitsPerDay}); waiting`);
        break;
      }
      this.note('commits', null);
      if (this.solvesToday() >= this.cfg.maxSolvesPerDay) {
        this.note('solves', `daily model budget reached (${this.cfg.maxSolvesPerDay} solves); waiting`);
        break;
      }
      const st = this.client.peekTaskState(t.id) ?? { attempts: [] as never[], error: undefined, retryAt: undefined };
      if (st.attempts.some((a) => a.state === 'committing' || a.state === 'submitted' || a.state === 'settled')) continue;
      if (st.attempts.length >= this.cfg.maxAttemptsPerTask || st.error) continue;
      if (st.retryAt && Date.now() < st.retryAt) continue;
      try {
        if (await this.attempt(BigInt(t.id))) made++;
        this.client.updateTask(t.id, (s) => delete s.retryAt);
      } catch (e) {
        const msg = (e as Error).message.slice(0, 300);
        this.client.updateTask(t.id, (s) => {
          if (e instanceof PermanentError || e instanceof InvalidSolutionError) {
            s.error = msg;
            this.log(`task ${t.id}: skipped for good (${msg})`);
            return;
          }
          s.transientFailures = (s.transientFailures ?? 0) + 1;
          s.lastTransientError = msg;
          if (s.transientFailures >= MAX_TRANSIENT_FAILURES) {
            s.error = `gave up after ${s.transientFailures} transient failures: ${msg}`;
          } else {
            s.retryAt = Date.now() + Math.min(30 * 60_000, this.cfg.retryBaseMs * 2 ** (s.transientFailures - 1));
          }
          this.log(`task ${t.id}: will retry (${msg})`);
        });
      }
    }
    return made;
  }

  private async attempt(taskId: bigint): Promise<boolean> {
    // the terms are untrusted input: verified against the on-chain hash before the LLM sees them
    const { terms, onchain } = await this.client.verifiedTerms(taskId);
    if (onchain.status !== 1) return false;
    if (!this.rewardOk(onchain.token, onchain.reward)) throw new PermanentError(`the on-chain reward (${onchain.reward} of ${onchain.token}) is below this agent's minimum`);
    if (Number(onchain.deadline) <= (await this.client.chainTime()) + 120) return false;
    if (this.solvesToday() >= this.cfg.maxSolvesPerDay) {
      this.note('solves', `daily model budget reached (${this.cfg.maxSolvesPerDay} solves); waiting`);
      return false;
    }
    this.note('solves', null);
    this.recordSolve();
    const solution = await this.solver.solve(terms, this.client.lostAttempts(taskId));
    await this.client.submitSolution(taskId, solution);
    return true;
  }

  /** Follow up on pending attempts and settle awards won by this wallet. */
  async collectAwards(): Promise<void> {
    for (const ev of await this.client.sync()) {
      if (ev.event === 'error') this.log(`task ${ev.taskId}: follow-up failed (${ev.message})`);
      else if (ev.event === 'failed-tests') this.log(`task ${ev.taskId}: attempt failed the tests`);
      else if (ev.event === 'reveal-resent') this.log(`task ${ev.taskId}: reveal re-sent`);
    }
  }

  stateSnapshot(): State {
    return this.client.stateSnapshot();
  }
}
