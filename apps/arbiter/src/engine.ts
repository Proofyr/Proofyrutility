// The arbiter's decision logic.
//
// Rules:
//  1. Terms are accepted only if their hash equals the termsHash locked on-chain for the task,
//     they target this chain + escrow, and any hidden tests open with this arbiter's key.
//  2. A submission is accepted only if it decrypts for (task, worker), stays inside the
//     editable paths, and recomputes to a commitment that the worker made on-chain.
//  3. The winner is the EARLIEST on-chain commit whose solution passes every run. A later
//     passing solution waits until every earlier commit has failed, or until the reveal
//     window after the deadline closes (unrevealed earlier commits then forfeit).
//  4. At most one Award is ever signed per task, and it is persisted before being served.
//  5. Test output is never exposed through the API, so hidden tests cannot leak.
//  6. Anti-probing: each task reveals at most FEEDBACK_BUDGET failed verdicts. After that every
//     new verdict (pass or fail) stays sealed, queue progress is hidden too, and no award is
//     signed before the deadline. No number of wallets can then learn about the hidden tests
//     from the arbiter before commits close. Sealed verdicts open once the reveal window ends.

import { createHash } from 'node:crypto';
import type { Address, Hex } from 'viem';
import {
  validateTerms, validateSolution, termsHash, assertFileMap, canonicalJson,
  openJson, submissionContext, hiddenTestsContext,
  solutionHash, commitmentOf, awardTypedData, resultHash,
  type TaskTerms, type SealedBox, type FileMap, type ResultReport, type SolutionV1,
} from '@proofyr/core';
import type { Config } from './config.ts';
import type { ArbiterKeys } from './keys.ts';
import { TaskStatus, type EscrowView } from './chain.ts';
import type { SandboxRunner } from './runner.ts';
import { materialize } from './workspace.ts';
import type { Store, SubmissionRecord, TaskRecord, AwardRecord } from './store.ts';

export class ArbiterError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MAX_SUBMISSIONS_PER_TASK = 500;
/** failed verdicts a task may reveal before its verdicts are sealed until the deadline */
export const FEEDBACK_BUDGET = 10;

/** a verdict that is public: rejections say nothing about the hidden tests */
const isRevealed = (s: SubmissionRecord) =>
  s.status === 'rejected' || s.revealed === true || (s.revealed === undefined && (s.status === 'passed' || s.status === 'failed'));
/** failed verdicts already revealed for this task (optionally ignoring one submission) */
const revealedFailures = (rec: TaskRecord, except?: string) =>
  Object.entries(rec.submissions).filter(([k, s]) => k !== except && s.status === 'failed' && isRevealed(s)).length;
/** true once the task has used its feedback budget */
export const isSealedMode = (rec: TaskRecord) => revealedFailures(rec) >= FEEDBACK_BUDGET;
const subKey = (worker: string, commitment: string) => `${worker.toLowerCase()}:${commitment.toLowerCase()}`;
const now = () => Math.floor(Date.now() / 1000);

export type Decision =
  | { state: 'awarded'; award: AwardRecord }
  | { state: 'pending'; reason: string }
  | { state: 'no-winner'; reason: string };

export class Engine {
  readonly cfg: Config;
  readonly keys: ArbiterKeys;
  readonly chain: EscrowView;
  readonly runner: SandboxRunner;
  readonly store: Store;
  readonly composeHash: Hex | null;
  private busy = false;
  /** false until the sandbox images are pulled; nothing is judged before that */
  sandboxReady = true;

  constructor(deps: { cfg: Config; keys: ArbiterKeys; chain: EscrowView; runner: SandboxRunner; store: Store; composeHash: Hex | null }) {
    this.cfg = deps.cfg;
    this.keys = deps.keys;
    this.chain = deps.chain;
    this.runner = deps.runner;
    this.store = deps.store;
    this.composeHash = deps.composeHash;
  }

  // ------------------------------------------------------------- terms

  private openHidden(terms: TaskTerms): FileMap | null {
    if (!terms.hidden) return null;
    let files: unknown;
    try {
      files = openJson(this.keys.seal.secretKey, terms.hidden.sealed, hiddenTestsContext(terms.nonce));
    } catch {
      throw new ArbiterError(422, 'hidden tests are not sealed to this arbiter');
    }
    assertFileMap(files, 'hidden tests');
    const digest = `0x${createHash('sha256').update(canonicalJson(files)).digest('hex')}`;
    if (digest !== terms.hidden.sha256) throw new ArbiterError(422, 'hidden tests do not match their declared sha256');
    return files;
  }

  /** Check terms without storing them (lets a poster test before locking funds). */
  checkTerms(raw: unknown): { terms: TaskTerms; termsHash: Hex } {
    let terms: TaskTerms;
    try {
      terms = validateTerms(raw);
    } catch (e) {
      throw new ArbiterError(422, (e as Error).message);
    }
    if (terms.chainId !== this.cfg.chainId || terms.escrow.toLowerCase() !== this.cfg.escrow.toLowerCase()) {
      throw new ArbiterError(422, 'terms target a different chain or escrow');
    }
    if (this.cfg.allowedImages.length && !this.cfg.allowedImages.includes(terms.image)) {
      throw new ArbiterError(422, 'image is not on the arbiter allowlist');
    }
    if (terms.test.memoryMb > this.cfg.maxSandboxMemoryMb || terms.test.cpus > this.cfg.maxSandboxCpus) {
      throw new ArbiterError(422, `tests ask for more than this arbiter provides (max ${this.cfg.maxSandboxMemoryMb} MB, ${this.cfg.maxSandboxCpus} cpus)`);
    }
    this.openHidden(terms);
    return { terms, termsHash: termsHash(terms) };
  }

  async registerTerms(taskId: bigint, raw: unknown): Promise<{ termsHash: Hex }> {
    const { terms, termsHash: h } = this.checkTerms(raw);
    const task = await this.chain.getTask(taskId);
    if (task.status !== TaskStatus.Open) throw new ArbiterError(409, 'task is not open on-chain');
    if (task.termsHash.toLowerCase() !== h.toLowerCase()) throw new ArbiterError(422, 'terms hash does not match the on-chain task');

    return this.store.update(taskId.toString(), async (rec) => {
      if (rec) return { rec: null, out: { termsHash: rec.termsHash } }; // idempotent
      const fresh: TaskRecord = { taskId: taskId.toString(), termsHash: h, terms, registeredAt: now(), submissions: {} };
      return { rec: fresh, out: { termsHash: h } };
    });
  }

  // -------------------------------------------------------- submissions

  private openSolution(rec: TaskRecord, worker: Address, sealed: SealedBox): SolutionV1 {
    let raw: unknown;
    try {
      raw = openJson(this.keys.seal.secretKey, sealed, submissionContext(this.cfg.chainId, this.cfg.escrow, BigInt(rec.taskId), worker));
    } catch {
      throw new ArbiterError(422, 'cannot open submission (wrong key, task or worker)');
    }
    try {
      return validateSolution(raw, rec.terms);
    } catch (e) {
      throw new ArbiterError(422, (e as Error).message);
    }
  }

  async submit(input: { taskId: bigint; worker: Address; salt: Hex; sealed: SealedBox }): Promise<{ commitment: Hex; status: string }> {
    const id = input.taskId.toString();
    const rec = await this.store.get(id);
    if (!rec) throw new ArbiterError(404, 'terms for this task are not registered');

    const [task, t] = await Promise.all([this.chain.getTask(input.taskId), this.chain.now()]);
    if (task.status !== TaskStatus.Open) throw new ArbiterError(409, 'task is not open');
    if (t > task.deadline + BigInt(this.cfg.revealWindowSec)) throw new ArbiterError(409, 'reveal window closed');

    const solution = this.openSolution(rec, input.worker, input.sealed);
    const commitment = commitmentOf(input.taskId, input.worker, solutionHash(solution), input.salt);
    if (!(await this.chain.hasCommitted(input.taskId, input.worker, commitment))) {
      throw new ArbiterError(422, 'no matching on-chain commitment for this worker and solution');
    }

    return this.store.update(id, async (r) => {
      const cur = r!;
      const key = subKey(input.worker, commitment);
      const existing = cur.submissions[key];
      if (existing) return { rec: null, out: { commitment, status: this.visibleStatus(cur, existing, false) } };
      if (Object.keys(cur.submissions).length >= MAX_SUBMISSIONS_PER_TASK) throw new ArbiterError(429, 'too many submissions for this task');
      cur.submissions[key] = { worker: input.worker, commitment, salt: input.salt, sealed: input.sealed, status: 'queued', receivedAt: now() };
      return { rec: cur, out: { commitment, status: isSealedMode(cur) ? 'sealed' : 'queued' } };
    });
  }

  // --------------------------------------------------------- evaluation

  private async evaluate(rec: TaskRecord, sub: SubmissionRecord): Promise<Pick<SubmissionRecord, 'status' | 'report' | 'resultHash' | 'outputTail' | 'error'>> {
    let solution: SolutionV1;
    let hidden: FileMap | null;
    try {
      solution = this.openSolution(rec, sub.worker, sub.sealed);
      hidden = this.openHidden(rec.terms);
    } catch (e) {
      return { status: 'rejected', error: (e as Error).message };
    }
    const runs: ResultReport['runs'] = [];
    let tail = '';
    for (let i = 0; i < rec.terms.test.runs; i++) {
      // Fresh workspace per run: one run cannot leave state for the next.
      const ws = await materialize(this.cfg.workRoot, rec.terms, solution, hidden);
      try {
        const r = await this.runner.run({
          image: rec.terms.image,
          workdir: ws.dir,
          command: rec.terms.test.command,
          timeoutSec: rec.terms.test.timeoutSec,
          memoryMb: rec.terms.test.memoryMb,
          cpus: rec.terms.test.cpus,
        });
        runs.push({ exitCode: r.exitCode, timedOut: r.timedOut });
        tail = r.outputTail;
        if (r.exitCode !== 0 || r.timedOut) break; // no need to keep running a failure
      } finally {
        await ws.dispose();
      }
    }
    const passed = runs.length === rec.terms.test.runs && runs.every((r) => r.exitCode === 0 && !r.timedOut);
    const report: ResultReport = {
      v: 1,
      chainId: this.cfg.chainId,
      escrow: this.cfg.escrow,
      taskId: rec.taskId,
      termsHash: rec.termsHash,
      worker: sub.worker,
      commitment: sub.commitment,
      passed,
      runs,
      arbiter: { signer: this.keys.signer.address, version: this.cfg.version, composeHash: this.composeHash },
    };
    return { status: passed ? 'passed' : 'failed', report, resultHash: resultHash(report), outputTail: tail };
  }

  /** Evaluate queued submissions one at a time (bounded resource use), then try to decide. */
  async processQueue(): Promise<number> {
    if (this.busy || !this.sandboxReady) return 0;
    this.busy = true;
    let done = 0;
    try {
      for (const id of await this.store.list()) {
        const rec = await this.store.get(id);
        if (!rec || rec.award) continue;
        const queued = Object.entries(rec.submissions).filter(([, s]) => s.status === 'queued');
        for (const [key, sub] of queued) {
          await this.store.update(id, async (r) => {
            r!.submissions[key]!.status = 'running';
            return { rec: r, out: null };
          });
          const result = await this.evaluate(rec, sub).catch((e: Error) => ({ status: 'queued' as const, error: `internal: ${e.message}` }));
          await this.store.update(id, async (r) => {
            const s = r!.submissions[key]!;
            Object.assign(s, result);
            if (s.status === 'passed' || s.status === 'failed') s.revealed = revealedFailures(r!, key) < FEEDBACK_BUDGET;
            return { rec: r, out: null };
          });
          done++;
        }
        if (queued.length) await this.decide(BigInt(id)).catch(() => undefined);
      }
    } finally {
      this.busy = false;
    }
    return done;
  }

  /** Put submissions interrupted by a crash back in the queue. */
  async recover(): Promise<void> {
    for (const id of await this.store.list()) {
      await this.store.update(id, async (r) => {
        if (!r) return { rec: null, out: null };
        let changed = false;
        for (const s of Object.values(r.submissions)) if (s.status === 'running') { s.status = 'queued'; changed = true; }
        return { rec: changed ? r : null, out: null };
      });
    }
  }

  // ------------------------------------------------------------ decision

  async decide(taskId: bigint): Promise<Decision> {
    const id = taskId.toString();
    const existing = await this.store.get(id);
    if (!existing) throw new ArbiterError(404, 'unknown task');
    if (existing.award) return { state: 'awarded', award: existing.award };

    const [task, t, commits] = await Promise.all([this.chain.getTask(taskId), this.chain.now(), this.chain.commitsInOrder(taskId)]);
    if (task.status !== TaskStatus.Open) return { state: 'no-winner', reason: 'task is no longer open' };
    const revealClosed = t > task.deadline + BigInt(this.cfg.revealWindowSec);
    // A signed award would reveal a pass. Once the feedback budget is used, wait until commits close.
    if (isSealedMode(existing) && t <= task.deadline) return { state: 'pending', reason: 'verdicts are sealed until the deadline' };

    let winner: SubmissionRecord | undefined;
    for (const c of commits) {
      const sub = existing.submissions[subKey(c.worker, c.commitment)];
      if (!sub) {
        if (revealClosed) continue; // never revealed: forfeits
        return { state: 'pending', reason: 'waiting for an earlier commit to be revealed' };
      }
      if (sub.status === 'passed') { winner = sub; break; }
      if (sub.status === 'failed' || sub.status === 'rejected') continue;
      return { state: 'pending', reason: 'an earlier submission is still being evaluated' };
    }
    if (!winner) return { state: revealClosed ? 'no-winner' : 'pending', reason: revealClosed ? 'no passing submission' : 'no passing submission yet' };

    const w = winner;
    return this.store.update(id, async (r) => {
      if (r!.award) return { rec: null, out: { state: 'awarded' as const, award: r!.award } }; // never sign twice
      const award = { taskId, termsHash: r!.termsHash, worker: w.worker, commitment: w.commitment, resultHash: w.resultHash! };
      const signature = await this.keys.signer.signTypedData(awardTypedData(this.cfg.chainId, this.cfg.escrow, award));
      const rec: AwardRecord = {
        taskId: id, termsHash: award.termsHash, worker: award.worker, commitment: award.commitment,
        resultHash: award.resultHash, signature, signer: this.keys.signer.address, signedAt: now(),
      };
      r!.award = rec;
      return { rec: r, out: { state: 'awarded' as const, award: rec } };
    });
  }

  // ------------------------------------------------------------- views

  /** Status as the public sees it. In sealed mode nothing but rejections is shown until `open`. */
  private visibleStatus(rec: TaskRecord, s: SubmissionRecord, open: boolean): string {
    if (open || isRevealed(s)) return s.status;
    return s.revealed === false || isSealedMode(rec) ? 'sealed' : s.status;
  }

  async publicTask(taskId: bigint) {
    const rec = await this.store.get(taskId.toString());
    if (!rec) throw new ArbiterError(404, 'unknown task');
    let open = !!rec.award;
    if (!open && Object.values(rec.submissions).some((s) => this.visibleStatus(rec, s, false) === 'sealed')) {
      const [task, t] = await Promise.all([this.chain.getTask(taskId), this.chain.now()]);
      open = t > task.deadline + BigInt(this.cfg.revealWindowSec); // commits and reveals are over
    }
    return {
      taskId: rec.taskId,
      termsHash: rec.termsHash,
      feedback: { budget: FEEDBACK_BUDGET, used: Math.min(revealedFailures(rec), FEEDBACK_BUDGET), sealed: isSealedMode(rec) },
      submissions: Object.values(rec.submissions).map((s) => {
        const status = this.visibleStatus(rec, s, open);
        const shown = status !== 'sealed';
        return {
          worker: s.worker, commitment: s.commitment, status, receivedAt: s.receivedAt,
          // the report holds exit codes only; test output is never exposed
          report: shown ? s.report ?? null : null, resultHash: shown ? s.resultHash ?? null : null,
        };
      }),
      award: rec.award ?? null,
    };
  }
}

