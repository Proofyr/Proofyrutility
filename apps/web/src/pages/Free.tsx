// Free bounties for $PROOF holders: lock, follow your review requests, post the approved ones.

import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { formatUnits, parseUnits, type Hex } from 'viem';
import type { FreePoolStatus, FreeRequestSummary } from '@proofyr/sdk/free';
import { createdTaskId } from '@proofyr/sdk/poster';
import { Addr, Spinner } from '../components/bits.tsx';
import { Words } from '../components/fx.tsx';
import { ECONOMY, ESCROW, explorerAddr, explorerTx } from '../lib/config.ts';
import { PROOF_DECIMALS, freeClient, sentPosts, span, usePoolPublic } from '../lib/free.ts';
import { date, usdc } from '../lib/format.ts';
import { useToast } from '../lib/toast.tsx';
import { pub, useWallet, walletError } from '../lib/wallet.tsx';

const proof = (u: bigint) => Number(formatUnits(u, PROOF_DECIMALS)).toLocaleString('en-US', { maximumFractionDigits: 2 });

/** PROOF base units from typed text, or null while it is not a valid amount. */
function proofUnits(s: string): bigint | null {
  const t = s.trim().replace(/,/g, '');
  if (!/^\d{1,12}(\.\d{1,18})?$/.test(t)) return null;
  const u = parseUnits(t, PROOF_DECIMALS);
  return u > 0n ? u : null;
}

const STATUS: Record<FreeRequestSummary['status'], { label: string; cls: string }> = {
  pending: { label: 'Waiting for review', cls: 'sealed' },
  approved: { label: 'Approved', cls: 'paid' },
  rejected: { label: 'Turned down', cls: 'bad' },
};

export function Free() {
  const wallet = useWallet();
  const toast = useToast();
  const pool = usePoolPublic();
  const [me, setMe] = useState<FreePoolStatus | null>(null);
  const [reqs, setReqs] = useState<FreeRequestSummary[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [sent, setSent] = useState(sentPosts.all());

  const load = useCallback(async () => {
    if (!wallet.account || !wallet.onChain) {
      setMe(null);
      setReqs(null);
      return;
    }
    try {
      const c = freeClient(await wallet.ready());
      const [s, r] = await Promise.all([c.status(), c.requests()]);
      setMe(s);
      setReqs(r);
      setErr(null);
    } catch (e) {
      setErr(walletError(e));
    }
  }, [wallet]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (me && !amount) setAmount(formatUnits(me.params.minLock > me.you.locked ? me.params.minLock - me.you.locked : me.params.minLock, PROOF_DECIMALS));
  }, [me, amount]);

  async function run(key: string, fn: () => Promise<string | void>) {
    setBusy(key);
    try {
      const msg = await fn();
      if (msg) toast(msg, 'good');
      pool.reload();
      await load();
    } catch (e) {
      toast(walletError(e), 'bad');
    } finally {
      setBusy(null);
      setSent(sentPosts.all());
    }
  }

  const lock = () =>
    run('lock', async () => {
      const u = proofUnits(amount);
      if (!u) throw new Error('Enter how much $PROOF to lock, for example 50000.');
      await freeClient(await wallet.ready()).lock(u);
      return `Locked ${proof(u)} $PROOF. The ${span(me?.params.lockPeriod ?? 0)} lock period starts now.`;
    });

  const unlock = () =>
    run('unlock', async () => {
      if (!me?.you.locked) return;
      if (!window.confirm(`Unlock all ${proof(me.you.locked)} $PROOF? Locking again restarts the ${span(me.params.lockPeriod)} lock period.`)) return;
      await freeClient(await wallet.ready()).unlock(me.you.locked);
      return 'Your $PROOF is back in your wallet.';
    });

  const post = (r: FreeRequestSummary) =>
    run(`post:${r.id}`, async () => {
      const res = await freeClient(await wallet.ready()).post(r.id, { onSent: (tx) => sentPosts.put(r.id, tx) });
      if (!res.published) {
        // the record stays, so "check it and finish" publishes the terms later
        toast(`Bounty #${res.taskId} is live, but publishing its terms failed (${res.publishError}). Use "check it and finish" below.`, 'bad');
        return;
      }
      sentPosts.drop(r.id);
      return `Bounty #${res.taskId} is live, paid from the pool.`;
    });

  /** A post transaction whose outcome this page did not see: look it up, never send it again. */
  const check = (id: Hex) =>
    run(`check:${id}`, async () => {
      const s = sentPosts.all()[id];
      if (!s) return;
      const rcpt = await pub.getTransactionReceipt({ hash: s.tx }).catch(() => null);
      if (!rcpt) return 'Not confirmed yet. Check again in a minute; do not post again.';
      if (rcpt.status !== 'success') {
        sentPosts.drop(id);
        return 'That transaction failed, so nothing was posted. You can post again.';
      }
      const taskId = createdTaskId(rcpt.logs, ESCROW);
      if (taskId === undefined) throw new Error('The transaction did not post a bounty.');
      await freeClient(await wallet.ready()).publishTerms(taskId.toString(), id);
      sentPosts.drop(id);
      return `Bounty #${taskId} is live and its terms are published.`;
    });

  const p = pool.data;
  const now = me?.now ?? Math.floor(Date.now() / 1000);
  const lockShort = me ? me.you.locked < me.params.minLock : true;

  return (
    <div className="wrap page">
      <Words as="h1" className="page-title" text="Free bounties" />
      <p className="page-sub">
        Hold $PROOF, lock it here, and post a bounty that the free task pool pays for. You write the task and its hidden tests; the curator reads them before the pool
        pays anything. <Link to="/docs/token#free-bounties-for-holders">The rules</Link>
      </p>

      {pool.error && <div className="note bad">Could not read the pool: {pool.error}</div>}
      {p && !p.curator && (
        <div className="note warn" role="status">
          Reviews open once a curator is set. You can lock $PROOF already: the lock period counts from the moment you lock.
        </div>
      )}
      {p?.paused && <div className="note warn" role="status">New free bounties are paused. Locked $PROOF can still be unlocked.</div>}

      <div className="free-grid">
        <section className="card">
          <h3>The pool</h3>
          {!p ? (
            <span className="skel" style={{ height: '9rem' }} />
          ) : (
            <dl className="kv">
              <dt>Holds</dt>
              <dd>{usdc(p.balance)} USDC</dd>
              <dt>Left this week</dt>
              <dd>
                {usdc(p.epochLeft)} of {usdc(p.epochBudget)} USDC, resets {date(p.epochEndsAt)}
              </dd>
              <dt>Per bounty</dt>
              <dd>up to {usdc(p.maxReward)} USDC</dd>
              <dt>Per wallet</dt>
              <dd>one bounty every {span(p.cooldown)}</dd>
              <dt>To post</dt>
              <dd>
                {proof(p.minLock)} $PROOF locked for {span(p.lockPeriod)}
              </dd>
              <dt>Curator</dt>
              <dd>{p.curator ? <Addr a={p.curator} /> : 'not set yet'}</dd>
              <dt>Contract</dt>
              <dd>
                <a className="mono" href={explorerAddr(ECONOMY.freeTaskPool)} target="_blank" rel="noreferrer">
                  {`${ECONOMY.freeTaskPool.slice(0, 8)}…${ECONOMY.freeTaskPool.slice(-6)}`}
                </a>
              </dd>
            </dl>
          )}
        </section>

        <section className="card">
          <h3>Your lock</h3>
          {!wallet.account ? (
            <p className="muted">
              <button type="button" className="btn small" onClick={wallet.openPicker}>Connect a wallet</button> to lock $PROOF and see your requests.
            </p>
          ) : !wallet.onChain ? (
            <p className="muted">
              Switch your wallet to Elysium. <button type="button" className="btn small" onClick={() => wallet.switchChain().catch((e) => toast(walletError(e), 'bad'))}>Switch</button>
            </p>
          ) : err ? (
            <div className="note bad">{err}</div>
          ) : !me ? (
            <Spinner />
          ) : (
            <>
              <dl className="kv">
                <dt>In your wallet</dt>
                <dd>{proof(me.you.proofBalance)} $PROOF</dd>
                <dt>Locked</dt>
                <dd>{proof(me.you.locked)} $PROOF</dd>
                <dt>You can post</dt>
                <dd>
                  {lockShort
                    ? `after locking ${proof(me.params.minLock - me.you.locked)} more`
                    : me.you.hasOpenBounty
                      ? <>when bounty <Link to={`/bounties/${me.you.openBounty}`}>#{me.you.openBounty}</Link> closes</>
                      : me.you.eligibleAt > now
                        ? `from ${date(me.you.eligibleAt)}`
                        : 'now'}
                </dd>
              </dl>
              <div className="field" style={{ marginTop: '1rem' }}>
                <label htmlFor="lock-amt">Lock more</label>
                <div className="money-in">
                  <input id="lock-amt" className="input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
                  <span>$PROOF</span>
                </div>
                <span className="hint">
                  Your wallet approves exactly this amount, then locks it. Locking more restarts the {span(me.params.lockPeriod)} lock period. Transfers into the pool pay
                  no trading tax.
                </span>
              </div>
              <div className="row-btns">
                <button type="button" className="btn" disabled={!!busy || !proofUnits(amount)} onClick={lock}>
                  {busy === 'lock' ? <><Spinner /> Locking</> : 'Lock'}
                </button>
                {me.you.locked > 0n && (
                  <button type="button" className="btn ghost" disabled={!!busy || me.you.hasOpenBounty} onClick={unlock}>
                    {busy === 'unlock' ? <><Spinner /> Unlocking</> : 'Unlock all'}
                  </button>
                )}
              </div>
              {me.you.hasOpenBounty && <p className="muted small">Your lock stays until bounty #{me.you.openBounty} can no longer be won.</p>}
            </>
          )}
        </section>
      </div>

      <section className="card">
        <h3>Your requests</h3>
        <p className="muted">
          Write the bounty on the post page and choose the free task pool as the payer. It goes to the curator for review; once approved, you post it from here.
        </p>
        <p>
          <Link to="/post?free=1" className="btn">Write a free bounty</Link>
        </p>
        {wallet.account && wallet.onChain && !reqs && !err && <Spinner />}
        {reqs && reqs.length === 0 && <p className="muted">No requests yet.</p>}
        {reqs && reqs.length > 0 && (
          <ul className="plain-list free-reqs">
            {reqs.map((r) => {
              const st = STATUS[r.status];
              const s = sent[r.id];
              return (
                <li key={r.id}>
                  <div className="free-req-head">
                    <b>{r.title}</b>
                    <span className={`status ${r.taskId ? 'open' : st.cls}`}>{r.taskId ? 'Posted' : st.label}</span>
                  </div>
                  <span className="muted small">
                    {usdc(r.reward)} USDC, open {span(r.durationSec)}, sent {date(r.created)}
                  </span>
                  {s ? (
                    <p className="small">
                      A post transaction was sent on {date(s.at / 1000)} and is not finished on this page. <a href={explorerTx(s.tx)} target="_blank" rel="noreferrer">See it</a> or{' '}
                      <button type="button" className="linkish" disabled={!!busy} onClick={() => void check(r.id)}>check it and finish</button>. Do not post again.
                    </p>
                  ) : r.taskId ? (
                    <p className="small">
                      <Link to={`/bounties/${r.taskId}`}>Bounty #{r.taskId}</Link>
                    </p>
                  ) : r.status === 'rejected' ? (
                    <p className="small">The curator's reason: {r.reason}</p>
                  ) : r.status === 'approved' && r.approval ? (
                    r.approvalExpired ? (
                      <p className="small muted">The approval ran out on {date(r.approval.expiry)} before it was posted. The curator can approve it again.</p>
                    ) : (
                      <div className="free-req-post">
                        <span className="small">
                          Post before {date(r.approval.expiry)}. It will run until {date(r.approval.deadline)}.
                        </span>
                        <button type="button" className="btn small" disabled={!!busy} onClick={() => void post(r)}>
                          {busy === `post:${r.id}` ? <><Spinner /> Posting</> : `Post it: the pool locks ${usdc(r.reward)} USDC`}
                        </button>
                      </div>
                    )
                  ) : (
                    <p className="small muted">The curator has not decided yet.</p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
