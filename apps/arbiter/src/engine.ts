// The arbiter's decision logic.
//
// Rules:
//  1. Terms are accepted only if their hash equals the termsHash locked on-chain for the task,
//     they target this chain + escrow, and any hidden tests open with this arbiter's key. Hidden
//     tests bound to a poster open only for that poster's task, and a terms nonce (which the
//     hidden tests are sealed under) is registered for ONE task, first come: a copy of the terms
//     on another task is refused, so nobody gets a second feedback budget against them.
//  2. A submission is accepted only if it decrypts for (task, worker), stays inside the
//     editable paths, and recomputes to a commitment that the worker made on-chain.
//  3. The winner is the EARLIEST on-chain commit whose solution passes every run. A later
//     passing solution waits until every earlier commit has failed, or until the reveal
//     window after the deadline closes (unrevealed earlier commits then forfeit).
//  4. At most one Award is ever signed per task, decided and persisted under the task's lock
//     before being served.
//  5. Test output is never exposed through the API, so hidden tests cannot leak.
//  6. Anti-probing: each task reveals at most FEEDBACK_BUDGET verdicts (passes and failures).
//     After that every new verdict stays sealed, nothing about queue progress is shown, and
//     sealed submissions are not even evaluated before the deadline, so neither a verdict nor
//     the time an evaluation took can be observed while commits are still open.
//  7. Fair, bounded judging: each round evaluates at most one submission per task, tasks
//     nearest their deadline first, each task in on-chain commit order, and stops for a task
//     once its winner is known. Closed tasks and tasks past their settle grace are skipped.
//     A failure of the machine (docker, disk) is retried later and never becomes a verdict.
//  8. Once the deadline passes, every submission first gets a short screening run in commit
//     order: a pass or a plain failure there is final, and only runs that reach the short limit
//     are run again with the full timeout. Slow junk committed early cannot use up the time
//     the arbiter has to find a later honest pass.
//  9. A sealed box is deleted once its verdict is in, and a finished task's boxes go with it.

import type { Address, Hex } from 'viem';
import {
  validateTerms, termsHash, openJson, submissionContext, hiddenTestsContext, assertSealedBox,
  parseHiddenPayload, parseSubmissionPayload, solutionHash, commitmentOf, awardTypedData, resultHash,
  type TaskTerms, type SealedBox, type FileMap, type ResultReport, type SolutionV1,
} from '@proofyr/core';
import type { Config } from './config.ts';
import type { ArbiterKeys } from './keys.ts';
import { TaskStatus, type ChainSnapshot, type EscrowView } from './chain.ts';
import { InfraError, type SandboxRunner } from './runner.ts';
import { materialize } from './workspace.ts';
import { ClaimTaken, type Store, type SubmissionRecord, type TaskRecord, type AwardRecord } from './store.ts';

export class ArbiterError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** sealed boxes still waiting for a verdict, per task (a judged box is deleted) */
const MAX_PENDING_BYTES = 1024 ** 3;
/** submissions are refused while the data volume has less free space than this (above the run floor) */
const MIN_FREE_TO_ACCEPT = 3 * 1024 ** 3;
/** internal errors (not machine failures) a submission may cause before it is rejected */
const MAX_ATTEMPTS = 3;
/** sandbox failures on a healthy machine a submission may cause before it is rejected */
const MAX_INFRA_ATTEMPTS = 5;
/** after the deadline, the time limit of the first (screening) evaluation of each submission */
export const SCREEN_TIMEOUT_SEC = 60;
/** after the reveal window, a submission still not judged this much later stops blocking the decision */
const UNJUDGED_GRACE_SEC = 6n * 3600n;
/** one processQueue call works at most this long, then lets the loop decide and come back */
const ROUND_BUDGET_MS = 10 * 60_000;
/** verdicts a task may reveal before its verdicts are sealed until the deadline */
export const FEEDBACK_BUDGET = 10;

/** a verdict that is public: rejections say nothing about the hidden tests */
const isRevealed = (s: SubmissionRecord) =>
  s.status === 'rejected' || s.revealed === true || (s.revealed === undefined && (s.status === 'passed' || s.status === 'failed'));
/** verdicts (passes and failures) already revealed for this task, optionally ignoring one submission */
const revealedVerdicts = (rec: TaskRecord, except?: string) =>
  Object.entries(rec.submissions).filter(([k, s]) => k !== except && (s.status === 'failed' || s.status === 'passed') && isRevealed(s)).length;
/** true once the task has used its feedback budget */
export const isSealedMode = (rec: TaskRecord) => revealedVerdicts(rec) >= FEEDBACK_BUDGET;
const subKey = (worker: string, commitment: string) => `${worker.toLowerCase()}:${commitment.toLowerCase()}`;
const now = () => Math.floor(Date.now() / 1000);

export type Decision =
  | { state: 'awarded'; award: AwardRecord }
  | { state: 'pending'; reason: string }
  | { state: 'no-winner'; reason: string };

interface Choice {
  id: string;
  key: string;
  deadline: bigint;
  /** a short screening evaluation (after the deadline) rather than a full one */
  screen: boolean;
}

export class Engine {
  readonly cfg: Config;
  readonly keys: ArbiterKeys;
  readonly chain: EscrowView;
  readonly runner: SandboxRunner;
  readonly store: Store;
  readonly composeHash: Hex | null;
  private busy = false;
  private decisions = new Map<string, { at: number; p: Promise<Decision> }>();
  private lastTaskError = new Map<string, string>();
  /** false until the sandbox images are pulled; nothing is judged before that */
  sandboxReady = true;
  /** how long decideCached() reuses a decision (tests that move chain time set 0) */
  decideCacheMs = 5_000;
  /** time limit of a screening run (tests shorten it) */
  screenTimeoutSec = SCREEN_TIMEOUT_SEC;

  constructor(deps: { cfg: Config; keys: ArbiterKeys; chain: EscrowView; runner: SandboxRunner; store: Store; composeHash: Hex | null }) {
    this.cfg = deps.cfg;
    this.keys = deps.keys;
    this.chain = deps.chain;
    this.runner = deps.runner;
    this.store = deps.store;
    this.composeHash = deps.composeHash;
  }

  /** log a per-task problem once (not every tick) */
  private warn(id: string, e: unknown): void {
    const msg = (e as Error)?.message ?? String(e);
    if (this.lastTaskError.get(id) === msg) return;
    this.lastTaskError.set(id, msg);
    console.error(`[arbiter] task ${id}: ${msg}`);
  }

  // ------------------------------------------------------------- terms

  private openHidden(terms: TaskTerms): { files: FileMap; poster: Address | null } | null {
    if (!terms.hidden) return null;
    let raw: unknown;
    try {
      assertSealedBox(terms.hidden.sealed, this.cfg.maxBodyBytes);
      raw = openJson(this.keys.seal.secretKey, terms.hidden.sealed, hiddenTestsContext(terms.nonce));
    } catch {
      throw new ArbiterError(422, 'hidden tests are not sealed to this arbiter');
    }
    let parsed: ReturnType<typeof parseHiddenPayload>;
    try {
      parsed = parseHiddenPayload(raw);
    } catch (e) {
      throw new ArbiterError(422, (e as Error).message);
    }
    if (parsed.digest !== terms.hidden.sha256) throw new ArbiterError(422, 'hidden tests do not match their declared sha256');
    return { files: parsed.files, poster: parsed.poster };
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
    const id = taskId.toString();
    const task = await this.chain.getTask(taskId);
    if (task.status !== TaskStatus.Open) throw new ArbiterError(409, 'task is not open on-chain');
    if (task.termsHash.toLowerCase() !== h.toLowerCase()) throw new ArbiterError(422, 'terms hash does not match the on-chain task');
    const hidden = this.openHidden(terms);
    if (hidden?.poster && hidden.poster.toLowerCase() !== task.poster.toLowerCase()) {
      throw new ArbiterError(422, 'the hidden tests are bound to a different poster');
    }
    const existing = await this.store.get(id);
    if (existing) return { termsHash: existing.termsHash }; // idempotent

    // First come: a terms nonce is registered for one task only. Hidden tests are sealed under
    // their terms nonce and open with no other, so this also stops anyone from registering the
    // same hidden tests a second time to get a second feedback budget against them.
    try {
      await this.store.claim('nonce', terms.nonce, id);
    } catch (e) {
      if (e instanceof ClaimTaken) throw new ArbiterError(409, `these terms are already registered for task ${e.owner}; post with a fresh nonce and freshly sealed hidden tests`);
      throw e;
    }

    return this.store.update(id, async (rec) => {
      if (rec) return { rec: null, out: { termsHash: rec.termsHash } };
      const fresh: TaskRecord = { taskId: id, termsHash: h, terms, registeredAt: now(), deadline: task.deadline.toString(), submissions: {} };
      return { rec: fresh, out: { termsHash: h } };
    });
  }

  // -------------------------------------------------------- submissions

  private openSubmission(rec: TaskRecord, worker: Address, sealed: SealedBox): { solution: SolutionV1; salt: Hex | null } {
    let raw: unknown;
    try {
      raw = openJson(this.keys.seal.secretKey, sealed, submissionContext(this.cfg.chainId, this.cfg.escrow, BigInt(rec.taskId), worker));
    } catch {
      throw new ArbiterError(422, 'cannot open submission (wrong key, task or worker)');
    }
    try {
      return parseSubmissionPayload(raw, rec.terms);
    } catch (e) {
      throw new ArbiterError(422, (e as Error).message);
    }
  }

  /**
   * Accept a sealed submission. `onVerified` runs once the submission is known to match an
   * on-chain commitment of this worker (before it is stored), so per-worker budgets are charged
   * only for real reveals and nobody can spend a worker's budget for them.
   */
  async submit(input: { taskId: bigint; worker: Address; salt: Hex | null; sealed: unknown }, onVerified?: () => void): Promise<{ commitment: Hex; status: string }> {
    try {
      assertSealedBox(input.sealed, this.cfg.maxBodyBytes);
    } catch (e) {
      throw new ArbiterError(400, (e as Error).message);
    }
    const sealed = input.sealed;
    const id = input.taskId.toString();
    const rec = await this.store.get(id);
    if (!rec) throw new ArbiterError(404, 'terms for this task are not registered');
    if (rec.closed) throw new ArbiterError(409, 'task is not open');

    // cheap on-chain check before any decryption: only workers who committed can cost us work
    if ((await this.chain.commitsBy(input.taskId, input.worker)) === 0) {
      throw new ArbiterError(422, 'no matching on-chain commitment for this worker and solution');
    }
    const snap = await this.chain.snapshot();
    const task = await this.chain.getTask(input.taskId, snap);
    if (task.status !== TaskStatus.Open) throw new ArbiterError(409, 'task is not open');
    if (snap.time > task.deadline + BigInt(this.cfg.revealWindowSec)) throw new ArbiterError(409, 'reveal window closed');

    const opened = this.openSubmission(rec, input.worker, sealed);
    if (opened.salt && input.salt && opened.salt.toLowerCase() !== input.salt.toLowerCase()) throw new ArbiterError(422, 'salt does not match the sealed one');
    const salt = (opened.salt ?? input.salt)?.toLowerCase() as Hex | undefined;
    if (!salt) throw new ArbiterError(400, 'salt missing');
    const commitment = commitmentOf(input.taskId, input.worker, solutionHash(opened.solution), salt);
    if (!(await this.chain.hasCommitted(input.taskId, input.worker, commitment))) {
      throw new ArbiterError(422, 'no matching on-chain commitment for this worker and solution');
    }
    onVerified?.();
    if ((await this.store.freeBytes()) < MIN_FREE_TO_ACCEPT) throw new ArbiterError(507, 'the arbiter is out of storage; try again later');

    return this.store.update(id, async (r) => {
      const cur = r!;
      const key = subKey(input.worker, commitment);
      const existing = cur.submissions[key];
      if (existing) return { rec: null, out: { commitment, status: this.visibleStatus(cur, existing, false) } };
      const size = JSON.stringify(sealed).length;
      if ((cur.storedBytes ?? 0) + size > MAX_PENDING_BYTES) throw new ArbiterError(507, 'this task has too much unjudged data right now; try again shortly');
      const { blob, bytes } = await this.store.putSealed(id, key, sealed);
      cur.submissions[key] = { worker: input.worker, commitment, salt, blob, bytes, status: 'queued', receivedAt: now() };
      cur.storedBytes = (cur.storedBytes ?? 0) + bytes;
      return { rec: cur, out: { commitment, status: isSealedMode(cur) ? 'sealed' : 'queued' } };
    });
  }

  // --------------------------------------------------------- evaluation

  /**
   * Judge one submission. With `screen`, every run gets at most SCREEN_TIMEOUT_SEC: a pass or a
   * plain failure is final either way, but a run that reaches that short limit proves nothing,
   * and null is returned (the submission then waits for a full evaluation).
   */
  private async evaluate(rec: TaskRecord, sub: SubmissionRecord, screen = false): Promise<Pick<SubmissionRecord, 'status' | 'report' | 'resultHash' | 'outputTail' | 'error'> | null> {
    const fullTimeout = rec.terms.test.timeoutSec;
    const short = screen && this.screenTimeoutSec < fullTimeout;
    let solution: SolutionV1;
    let hidden: FileMap | null;
    try {
      solution = this.openSubmission(rec, sub.worker, await this.store.getSealed(rec.taskId, sub.blob)).solution;
      hidden = this.openHidden(rec.terms)?.files ?? null;
    } catch (e) {
      if (e instanceof ArbiterError) return { status: 'rejected', error: e.message };
      throw e;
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
          hiddenDir: ws.hiddenDir,
          command: rec.terms.test.command,
          timeoutSec: short ? this.screenTimeoutSec : fullTimeout,
          memoryMb: rec.terms.test.memoryMb,
          cpus: rec.terms.test.cpus,
        });
        if (short && r.timedOut) return null; // inconclusive: judged again with the full limit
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

  /** Mark a task finished for good and drop its sealed boxes (verdicts and award stay). */
  private async close(id: string): Promise<void> {
    await this.store.update(id, async (r) => {
      if (!r || r.closed) return { rec: null, out: null };
      r.closed = true;
      return { rec: r, out: null };
    });
    await this.store.dropSealed(id);
  }

  /** One submission per task that still needs judging, tasks nearest their deadline first. */
  private async pickRound(): Promise<Choice[]> {
    const snap = await this.chain.snapshot();
    const grace = await this.chain.settleGrace();
    const picks: Choice[] = [];
    for (const id of await this.store.list()) {
      try {
        const rec = await this.store.get(id);
        if (!rec || rec.award || rec.closed) continue;
        if (!Object.values(rec.submissions).some((s) => s.status === 'queued' || s.status === 'running')) continue;
        const task = await this.chain.getTask(BigInt(id), snap);
        if (task.status !== TaskStatus.Open || snap.time > task.deadline + grace) {
          await this.close(id);
          continue;
        }
        // sealed verdicts are not even computed while commits are open: no timing to observe
        if (isSealedMode(rec) && snap.time <= task.deadline) continue;
        const pending: string[] = []; // unjudged submissions before the earliest known pass, in commit order
        for (const c of await this.chain.commitsInOrder(BigInt(id), snap, task.commitCount)) {
          const sub = rec.submissions[subKey(c.worker, c.commitment)];
          if (!sub) continue;
          if (sub.status === 'passed') break; // the earliest pass is known: later ones cannot win
          if (sub.status === 'queued' || sub.status === 'running') pending.push(subKey(c.worker, c.commitment));
        }
        if (!pending.length) continue;
        // after the deadline every submission is screened once before any gets a full run
        const unscreened = snap.time > task.deadline ? pending.find((k) => !rec.submissions[k]!.screened) : undefined;
        picks.push({ id, key: unscreened ?? pending[0]!, deadline: task.deadline, screen: unscreened !== undefined });
      } catch (e) {
        this.warn(id, e); // one broken task never stops the others
      }
    }
    return picks.sort((a, b) => (a.deadline === b.deadline ? 0 : a.deadline < b.deadline ? -1 : 1));
  }

  /** Judge one submission. 'machine' means the sandbox host is down: stop and retry later. */
  private async evaluateOne(p: Choice): Promise<'done' | 'machine'> {
    const rec = await this.store.get(p.id);
    const sub = rec?.submissions[p.key];
    if (!rec || !sub || (sub.status !== 'queued' && sub.status !== 'running')) return 'done';
    await this.store.update(p.id, async (r) => {
      r!.submissions[p.key]!.status = 'running';
      return { rec: r, out: null };
    });
    let result: Awaited<ReturnType<Engine['evaluate']>> = null;
    let failure = '';
    let infra: InfraError | null = null;
    try {
      result = await this.evaluate(rec, sub, p.screen);
    } catch (e) {
      if (e instanceof InfraError) infra = e;
      else failure = (e as Error).message;
    }
    // A sandbox failure counts against the submission only while the machine itself is healthy;
    // otherwise nothing is recorded and judging pauses until the machine recovers.
    const machineDown = infra !== null && (infra.machine || !(await this.runner.healthy?.().catch(() => false) ?? true));
    const final = await this.store.update(p.id, async (r) => {
      const s = r!.submissions[p.key]!;
      if (infra) {
        if (!machineDown) {
          s.infraAttempts = (s.infraAttempts ?? 0) + 1;
          s.error = `sandbox: ${infra.message.slice(0, 300)}`;
        }
        s.status = (s.infraAttempts ?? 0) >= MAX_INFRA_ATTEMPTS ? 'rejected' : 'queued';
      } else if (result) {
        Object.assign(s, result);
        if (s.status === 'passed' || s.status === 'failed') s.revealed = revealedVerdicts(r!, p.key) < FEEDBACK_BUDGET;
      } else if (failure) {
        // something in the submission breaks evaluation: retry a few times, then reject it
        s.attempts = (s.attempts ?? 0) + 1;
        s.error = `internal: ${failure.slice(0, 300)}`;
        s.status = s.attempts >= MAX_ATTEMPTS ? 'rejected' : 'queued';
      } else {
        // screening was inconclusive: a full evaluation follows
        s.screened = true;
        s.status = 'queued';
      }
      const judged = s.status !== 'queued' && s.status !== 'running';
      if (judged) r!.storedBytes = Math.max(0, (r!.storedBytes ?? 0) - (s.bytes ?? 0));
      return { rec: r, out: judged };
    });
    if (infra) this.warn('sandbox', infra);
    // the verdict is in: the sealed box is no longer needed
    if (final) await this.store.dropBlob(p.id, sub.blob).catch((e) => this.warn(p.id, e));
    return machineDown ? 'machine' : 'done';
  }

  /** Evaluate queued submissions fairly, one at a time (bounded resource use), deciding as verdicts land. */
  async processQueue(): Promise<number> {
    if (this.busy || !this.sandboxReady) return 0;
    this.busy = true;
    let done = 0;
    const started = Date.now();
    try {
      while (Date.now() - started < ROUND_BUDGET_MS) {
        const picks = await this.pickRound();
        if (!picks.length) break;
        let machineDown = false;
        for (const p of picks) {
          if ((await this.evaluateOne(p)) === 'machine') {
            machineDown = true;
            break;
          }
          done++;
          await this.decide(BigInt(p.id)).catch((e) => this.warn(p.id, e));
        }
        if (machineDown) break;
      }
    } finally {
      this.busy = false;
    }
    return done;
  }

  /**
   * Housekeeping for every task, run by the main loop: decide what can be decided, and close
   * (dropping all sealed boxes) tasks that are awarded, no longer open, or past their settle grace.
   */
  async maintain(): Promise<void> {
    let snap: ChainSnapshot | null = null;
    let grace = 0n;
    for (const id of await this.store.list()) {
      try {
        const rec = await this.store.get(id);
        if (!rec || rec.closed) continue;
        const d = rec.award ? null : await this.decide(BigInt(id));
        if (rec.award || d?.state === 'awarded') {
          await this.close(id);
          continue;
        }
        snap ??= await this.chain.snapshot();
        grace ||= await this.chain.settleGrace();
        const task = await this.chain.getTask(BigInt(id), snap);
        if (task.status !== TaskStatus.Open || snap.time > task.deadline + grace) await this.close(id);
      } catch (e) {
        this.warn(id, e); // one task that cannot be handled right now never stops the others
      }
    }
  }

  /** Put submissions interrupted by a crash back in the queue. */
  async recover(): Promise<void> {
    for (const id of await this.store.list()) {
      try {
        await this.store.update(id, async (r) => {
          if (!r) return { rec: null, out: null };
          let changed = false;
          for (const s of Object.values(r.submissions)) if (s.status === 'running') { s.status = 'queued'; changed = true; }
          return { rec: changed ? r : null, out: null };
        });
      } catch (e) {
        this.warn(id, e); // a damaged record must not keep the arbiter from starting
      }
    }
  }

  // ------------------------------------------------------------ decision

  async decide(taskId: bigint): Promise<Decision> {
    const d = await this.decideNow(taskId);
    // a fresh decision replaces any cached one, so a signed award is served at once
    this.decisions.set(taskId.toString(), { at: Date.now(), p: Promise.resolve(d) });
    return d;
  }

  private async decideNow(taskId: bigint): Promise<Decision> {
    const id = taskId.toString();
    const existing = await this.store.get(id);
    if (!existing) throw new ArbiterError(404, 'unknown task');
    if (existing.award) return { state: 'awarded', award: existing.award };
    if (existing.closed) return { state: 'no-winner', reason: 'task is no longer open' };

    const snap: ChainSnapshot = await this.chain.snapshot();
    const task = await this.chain.getTask(taskId, snap);
    if (task.status !== TaskStatus.Open) return { state: 'no-winner', reason: 'task is no longer open' };
    const commits = await this.chain.commitsInOrder(taskId, snap, task.commitCount);
    const t = snap.time;
    const revealClosed = t > task.deadline + BigInt(this.cfg.revealWindowSec);
    const giveUpUnjudged = t > task.deadline + BigInt(this.cfg.revealWindowSec) + UNJUDGED_GRACE_SEC;

    // the winner is chosen from the record as it is under the lock, so a submission stored a
    // moment ago is never treated as missing
    return this.store.update(id, async (r): Promise<{ rec: TaskRecord | null; out: Decision }> => {
      const cur = r!;
      if (cur.award) return { rec: null, out: { state: 'awarded', award: cur.award } }; // never sign twice
      // A signed award would reveal a pass. Once the feedback budget is used, wait until commits close.
      if (isSealedMode(cur) && t <= task.deadline) return { rec: null, out: { state: 'pending', reason: 'verdicts are sealed until the deadline' } };

      let winner: SubmissionRecord | undefined;
      for (const c of commits) {
        const sub = cur.submissions[subKey(c.worker, c.commitment)];
        if (!sub) {
          if (revealClosed) continue; // never revealed: forfeits
          return { rec: null, out: { state: 'pending', reason: 'waiting for an earlier commit to be revealed' } };
        }
        if (sub.status === 'passed') { winner = sub; break; }
        if (sub.status === 'failed' || sub.status === 'rejected') continue;
        if (giveUpUnjudged) continue; // could not be judged in time: it cannot hold the task hostage
        return { rec: null, out: { state: 'pending', reason: 'an earlier submission is still being evaluated' } };
      }
      if (!winner) {
        return { rec: null, out: { state: revealClosed ? 'no-winner' : 'pending', reason: revealClosed ? 'no passing submission' : 'no passing submission yet' } };
      }

      const award = { taskId, termsHash: cur.termsHash, worker: winner.worker, commitment: winner.commitment, resultHash: winner.resultHash! };
      const signature = await this.keys.signer.signTypedData(awardTypedData(this.cfg.chainId, this.cfg.escrow, award));
      const rec: AwardRecord = {
        taskId: id, termsHash: award.termsHash, worker: award.worker, commitment: award.commitment,
        resultHash: award.resultHash, signature, signer: this.keys.signer.address, signedAt: now(),
      };
      cur.award = rec;
      return { rec: cur, out: { state: 'awarded', award: rec } };
    });
  }

  /** decide() for public callers: one computation per task per few seconds, shared by concurrent calls */
  decideCached(taskId: bigint): Promise<Decision> {
    const id = taskId.toString();
    const hit = this.decisions.get(id);
    if (hit && Date.now() - hit.at < this.decideCacheMs) return hit.p;
    const p = this.decideNow(taskId);
    this.decisions.set(id, { at: Date.now(), p });
    p.catch(() => this.decisions.delete(id));
    if (this.decisions.size > 10_000) for (const k of [...this.decisions.keys()].slice(0, 5_000)) this.decisions.delete(k);
    return p;
  }

  // ------------------------------------------------------------- views

  /** Status as the public sees it: never 'running' (no timing), nothing but rejections while sealed. */
  private visibleStatus(rec: TaskRecord, s: SubmissionRecord, open: boolean): string {
    if (open || isRevealed(s)) return s.status === 'running' ? 'queued' : s.status;
    if (s.revealed === false || isSealedMode(rec)) return 'sealed';
    return s.status === 'running' ? 'queued' : s.status;
  }

  async publicTask(taskId: bigint) {
    const rec = await this.store.get(taskId.toString());
    if (!rec) throw new ArbiterError(404, 'unknown task');
    let open = !!rec.award || !!rec.closed;
    if (!open && Object.values(rec.submissions).some((s) => this.visibleStatus(rec, s, false) === 'sealed')) {
      const snap = await this.chain.snapshot();
      open = snap.time > BigInt(rec.deadline) + BigInt(this.cfg.revealWindowSec); // commits and reveals are over
    }
    const commitsClosed = open || now() > Number(rec.deadline);
    return {
      taskId: rec.taskId,
      termsHash: rec.termsHash,
      feedback: { budget: FEEDBACK_BUDGET, used: Math.min(revealedVerdicts(rec), FEEDBACK_BUDGET), sealed: isSealedMode(rec) },
      submissions: Object.values(rec.submissions).map((s) => {
        const status = this.visibleStatus(rec, s, open);
        const shown = status !== 'sealed';
        return {
          worker: s.worker, commitment: s.commitment, status, receivedAt: s.receivedAt,
          // The report holds exit codes only (test output is never exposed). While commits are
          // open even those stay hidden: an exit code could carry a few bits of the hidden tests.
          report: shown && commitsClosed ? s.report ?? null : null, resultHash: shown ? s.resultHash ?? null : null,
        };
      }),
      award: rec.award ?? null,
    };
  }
}

