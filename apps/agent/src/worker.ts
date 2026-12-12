// House agent loop: find open bounties -> solve -> submit (via @proofyr/sdk) -> collect awards.
// Every value-moving step lives in ProofyrClient; the LLM only ever produces file contents.
// This file adds the agent's own policy: which tasks to take, how often to retry, and backoff.

import type { Chain, PublicClient } from 'viem';
import type { VerifyOptions } from '@proofyr/core';
import { InvalidSolutionError, PermanentError, ProofyrClient, type State } from '@proofyr/sdk';
import type { AgentConfig } from './config.ts';
import type { Solver } from './solver.ts';

export { PermanentError };

const MAX_TRANSIENT_FAILURES = 5;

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

  constructor(d: WorkerDeps) {
    this.cfg = d.cfg;
    this.solver = d.solver;
    this.log = d.log ?? ((m) => console.log(`[agent] ${m}`));
    this.client = new ProofyrClient({
      apiUrl: d.cfg.apiUrl, rpcUrl: d.cfg.rpcUrl, chainId: d.cfg.chainId, sessionKey: d.cfg.sessionKey, wallet: d.cfg.wallet,
      stateDir: d.cfg.stateDir, trustDevArbiter: d.cfg.trustDevArbiter,
      fetchImpl: d.fetchImpl, publicClient: d.publicClient, chain: d.chain, log: this.log, verifyOptions: d.verifyOptions,
    });
  }

  async preflight(): Promise<void> {
    const p = await this.client.preflight();
    this.log(`ready: agent ${p.agent} drives wallet ${p.wallet}`);
  }

  /** One pass over the board. Returns how many new submissions were made. */
  async tick(): Promise<number> {
    await this.client.ensureReady();
    await this.collectAwards();
    const board = await this.client.listTasks({ status: 'open', limit: 50 });
    const now = await this.client.chainTime();
    let made = 0;
    for (const t of board.tasks) {
      if (!t.hasTerms || BigInt(t.reward) < this.cfg.minReward || t.deadline <= now + 120) continue;
      const st = this.client.taskState(t.id);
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
