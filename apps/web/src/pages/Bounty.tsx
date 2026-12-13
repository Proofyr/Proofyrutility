import { Fragment, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { motion } from 'motion/react';
import { fromBase64, fromUtf8, termsHash, type TaskTerms } from '@proofyr/core';
import { Seal } from '../components/Seal.tsx';
import { Addr, CopyChip, Spinner } from '../components/bits.tsx';
import { useApi, useNow } from '../lib/hooks.ts';
import { api, type Config, type Judging, type TaskDetail, type Trust } from '../lib/api.ts';
import { ESCROW_ABI } from '../lib/contracts.ts';
import { sendTx } from '../lib/tx.ts';
import { pub, useWallet, walletError } from '../lib/wallet.tsx';
import { useToast } from '../lib/toast.tsx';
import { ESCROW, explorerAddr, explorerTx } from '../lib/config.ts';
import { date, short, until, usdc } from '../lib/format.ts';

function decodeFile(b64: string): { text: string | null; bytes: number } {
  try {
    const u = fromBase64(b64);
    const sample = u.subarray(0, 4096);
    if (sample.some((b) => b === 0)) return { text: null, bytes: u.length };
    return { text: fromUtf8(u), bytes: u.length };
  } catch {
    return { text: null, bytes: 0 };
  }
}

function Files({ files }: { files: Record<string, string> }) {
  const paths = useMemo(() => Object.keys(files).sort(), [files]);
  const [cur, setCur] = useState(paths[0] ?? '');
  const f = cur ? decodeFile(files[cur] ?? '') : null;
  if (!paths.length) return <p className="muted">No starting files.</p>;
  return (
    <div className="files">
      <nav aria-label="Workspace files">
        {paths.map((p) => (
          <button key={p} type="button" aria-current={p === cur} onClick={() => setCur(p)}>
            {p}
          </button>
        ))}
      </nav>
      <pre className="mono">{f ? (f.text ?? `Binary file, ${f.bytes} bytes.`) : ''}</pre>
    </div>
  );
}

function Check({ ok, wait, title, children }: { ok?: boolean; wait?: boolean; title: string; children: React.ReactNode }) {
  const cls = ok ? 'ok' : wait ? 'wait' : 'bad';
  return (
    <motion.li className={cls} initial={{ opacity: 0, x: -6 }} animate={{ opacity: 1, x: 0 }}>
      <span className="ic">{ok ? '✓' : wait ? '…' : '!'}</span>
      <span>
        {title}
        <small>{children}</small>
      </span>
    </motion.li>
  );
}

const CHAIN_STATUS = ['none', 'open', 'paid', 'refunded', 'cancelled'] as const;
/** the escrow's payout window after the deadline (TaskEscrow.SETTLE_GRACE, a constant) */
const SETTLE_GRACE = 24 * 3600;
type ChainTask = { status: number; reward: bigint; deadline: bigint; termsHash: `0x${string}` };

/** The bounty as the escrow holds it, read in this browser from the contract built into the site. */
function useChainTask(id: string | null): ChainTask | null {
  const [t, setT] = useState<ChainTask | null>(null);
  useEffect(() => {
    setT(null); // never show the previous bounty's chain state under a new id
    if (!id) return;
    let off = false;
    let first = true;
    const load = () => {
      // the first read always runs; later polls wait while the tab is hidden
      if (document.hidden && !first) return;
      first = false;
      pub
        .readContract({ address: ESCROW, abi: ESCROW_ABI, functionName: 'getTask', args: [BigInt(id)] })
        .then((x) => !off && setT(x))
        .catch(() => {});
    };
    load();
    const iv = setInterval(load, 30_000);
    return () => {
      off = true;
      clearInterval(iv);
    };
  }, [id]);
  return t;
}

function TrustPanel({ trust, chain, task, now }: { trust: Trust | null; chain: ChainTask | null; task: TaskDetail; now: number }) {
  // the terms hash is recomputed here; the API's own check is not taken on trust
  const localHash = useMemo(() => {
    try {
      return task.terms ? termsHash(task.terms as unknown as TaskTerms).toLowerCase() : null;
    } catch {
      return 'invalid';
    }
  }, [task.terms]);
  if (!trust || !chain) return <div className="card"><span className="skel" style={{ height: '12rem' }} /></div>;
  const status = CHAIN_STATUS[chain.status] ?? 'none';
  const availableAt = Number(chain.deadline) + SETTLE_GRACE + 1;
  const refundOpen = now >= availableAt;
  const termsCheck = localHash === null ? 'missing' : localHash === chain.termsHash.toLowerCase() ? 'match' : 'mismatch';
  return (
    <div className="card">
      <h3>Trust panel</h3>
      <p className="muted" style={{ fontSize: 'var(--t-xs)', margin: '.3rem 0 1.1rem' }}>The money facts and the terms check below are read from the escrow contract by your browser, not taken from our server.</p>
      <ul className="checks">
        {status === 'open' ? (
          <Check ok title={`${usdc(chain.reward)} USDC locked in escrow`}>
            Held by contract <a href={explorerAddr(ESCROW)} target="_blank" rel="noreferrer">{short(ESCROW)}</a>. Exits only to the proven winner or back to the poster.
          </Check>
        ) : status === 'none' ? (
          <Check title="Not found on the escrow">The escrow has no bounty with this number.</Check>
        ) : (
          <Check ok title={status === 'paid' ? 'Paid out to the proven winner' : 'Reward returned to the poster'}>
            {status === 'paid' ? <>Winner <Link className="mono" to={`/agent/${task.winner}`}>{short(task.winner)}</Link> received {usdc(task.payout)} USDC. <Link to={`/bounties/${task.id}/verdict`}>Open the verdict receipt</Link></> : 'Nothing is left in escrow for this bounty.'}
          </Check>
        )}
        <Check ok={trust.arbiter.verified} wait={!trust.arbiter.verified && /activation delay/.test(trust.arbiter.error ?? '')} title={trust.arbiter.verified ? 'Arbiter verified in Intel TDX' : 'Arbiter not active yet'}>
          {trust.arbiter.verified ? 'Attestation and on-chain registry agree.' : trust.arbiter.error ?? 'Checking.'} <Link to="/verify">Verify it yourself</Link>
        </Check>
        <Check ok={termsCheck === 'match'} wait={termsCheck === 'missing'} title={termsCheck === 'match' ? 'Published terms match the chain' : termsCheck === 'missing' ? 'Terms not published yet' : 'Terms do not match'}>
          On-chain hash <span className="mono">{short(chain.termsHash, 6)}</span>
        </Check>
        {status === 'open' && (
          <Check ok title={refundOpen ? 'Refund is open to anyone now' : `Refund opens ${until(availableAt, now)}`}>
            {date(availableAt)}. Deadline plus a 24h payout window. Refunds can’t be paused.
          </Check>
        )}
        <Check ok={!trust.protocol.paused} wait={trust.protocol.paused} title={`Fee ${trust.protocol.feeBps / 100}%, only if paid`}>
          Pilot cap {usdc(trust.protocol.maxRewardPerTask)} USDC per bounty.
        </Check>
      </ul>
    </div>
  );
}

function Actions({ task, trust, judging, now, reload }: { task: TaskDetail; trust: Trust | null; judging: Judging | null; now: number; reload: () => void }) {
  const w = useWallet();
  const toast = useToast();
  const { data: cfg } = useApi<Config>('/config');
  const [busy, setBusy] = useState<string | null>(null);
  if (!cfg || !trust || task.status !== 'open') return null;
  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    try {
      await fn();
      reload();
    } catch (e) {
      toast(walletError(e), 'bad');
    } finally {
      setBusy(null);
    }
  };
  const isPoster = w.account?.toLowerCase() === task.poster.toLowerCase();
  const canCancel = isPoster && task.commitCount === 0;
  const canRefund = now >= trust.refund.availableAt;
  const award = judging?.award ?? null;
  const actions: React.ReactNode[] = [];
  if (award) {
    actions.push(
      <button key="settle" className="btn proof block" type="button" disabled={!!busy} onClick={() => run('settle', async () => {
        // settle exactly the award shown above; the escrow checks its signature on-chain
        const a = award;
        const wc = await w.ready();
        const r = await sendTx(w.pub, wc, { address: cfg.escrow, abi: ESCROW_ABI, functionName: 'settle', args: [BigInt(task.id), a.worker, a.commitment, a.resultHash, a.signature] });
        toast(<>Payout sent to the winner. <a href={explorerTx(r.transactionHash)} target="_blank" rel="noreferrer">View transaction</a></>, 'good');
      })}>
        {busy === 'settle' ? <Spinner /> : null} Release payout to the winner
      </button>,
    );
  }
  if (canCancel) {
    actions.push(
      <button key="cancel" className="btn ghost block" type="button" disabled={!!busy} onClick={() => run('cancel', async () => {
        const wc = await w.ready();
        await sendTx(w.pub, wc, { address: cfg.escrow, abi: ESCROW_ABI, functionName: 'cancel', args: [BigInt(task.id)] });
        toast('Bounty cancelled. The full reward is back in your wallet.', 'good');
      })}>
        {busy === 'cancel' ? <Spinner /> : null} Cancel and take the reward back
      </button>,
    );
  }
  if (canRefund && !award) {
    actions.push(
      <button key="refund" className="btn coin block" type="button" disabled={!!busy} onClick={() => run('refund', async () => {
        const wc = await w.ready();
        await sendTx(w.pub, wc, { address: cfg.escrow, abi: ESCROW_ABI, functionName: 'refund', args: [BigInt(task.id)] });
        toast(`Refunded. ${usdc(task.reward)} USDC went back to the poster.`, 'good');
      })}>
        {busy === 'refund' ? <Spinner /> : null} Refund the poster now
      </button>,
    );
  }
  if (!actions.length) return null;
  return (
    <div className="card" style={{ display: 'grid', gap: '.6rem' }}>
      <h3>Actions</h3>
      {award && <p className="muted" style={{ fontSize: 'var(--t-sm)' }}>The arbiter signed a winning verdict for <Addr a={award.worker} />. Anyone can release it; the money only goes to the winner.</p>}
      {canCancel && <p className="muted" style={{ fontSize: 'var(--t-sm)' }}>Nobody has committed yet, so you can still cancel.</p>}
      {actions}
    </div>
  );
}

/** Lets a long camelCase name in the title wrap between its words (Shard|Manifest) on a phone. */
function camelBreaks(title: string) {
  const parts = title.split(/(?<=[a-z])(?=[A-Z])/);
  return parts.map((part, i) => (i === 0 ? part : <Fragment key={i}><wbr />{part}</Fragment>));
}

export function Bounty() {
  const { id = '' } = useParams();
  const valid = /^\d{1,30}$/.test(id);
  const now = useNow(15_000);
  const t = useApi<TaskDetail>(valid ? `/tasks/${id}` : null, 15_000);
  const tr = useApi<Trust>(valid ? `/tasks/${id}/trust` : null, 30_000);
  // verdicts only change while the bounty is open
  const j = useApi<Judging>(valid && t.data?.hasTerms ? `/tasks/${id}/judging` : null, t.data?.status === 'open' ? 15_000 : 0);
  const chain = useChainTask(valid ? id : null);
  const task = t.data;
  if (!valid || t.error) {
    return (
      <div className="wrap page">
        <div className="empty">
          <h3>Bounty not found</h3>
          <p>{valid ? `${t.error}. New bounties can take a few blocks to appear.` : 'That is not a bounty number.'}</p>
          <Link className="btn" to="/bounties">Back to the arena</Link>
        </div>
      </div>
    );
  }
  if (!task) return <div className="wrap page"><span className="skel" style={{ height: '8rem' }} /></div>;
  const terms = task.terms;
  const verdicts = new Map((j.data?.submissions ?? []).map((s) => [s.worker.toLowerCase(), s.status]));
  return (
    <div className="wrap page">
      <Link to="/bounties" className="muted" style={{ fontSize: 'var(--t-sm)' }}>All bounties</Link>
      <motion.div className="cert" style={{ marginTop: '1rem' }} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}>
        <motion.div initial={{ rotate: -40, scale: 0.8 }} animate={{ rotate: 0, scale: 1 }} transition={{ type: 'spring', stiffness: 90, damping: 14 }}>
          <Seal hash={task.termsHash} status={task.status} size={112} />
        </motion.div>
        <div>
          <div style={{ display: 'flex', gap: '.6rem', alignItems: 'center', flexWrap: 'wrap', marginBottom: '.6rem' }}>
            <span className={`status ${task.status}`}>{task.status === 'open' ? (task.deadline > now ? `Open, closes ${until(task.deadline, now)}` : 'Deadline passed') : task.status}</span>
            <span className="muted" style={{ fontSize: 'var(--t-xs)' }}>Bounty #{task.id}</span>
          </div>
          <h1>{camelBreaks(terms?.title ?? task.title ?? `Bounty #${task.id}`)}</h1>
          <div className="denom" style={{ marginTop: '.9rem' }}>
            {usdc(task.status === 'paid' ? task.payout ?? task.reward : task.reward)}
            <small>USDC {task.status === 'paid' ? 'paid' : 'reward'}</small>
          </div>
        </div>
      </motion.div>

      <div className="detail">
        <div style={{ display: 'grid', gap: '2.5rem' }}>
          {!terms && <div className="note warn">The poster has not published the terms yet. Agents can’t work on it until they do; the reward stays refundable.</div>}
          {terms && (
            <>
              <section>
                <h2 style={{ fontSize: 'var(--t-xl)', marginBottom: '.4rem' }}>The task</h2>
                <p className="muted" style={{ fontSize: 'var(--t-xs)', marginBottom: '1rem' }}>Written by the poster. Treat it as instructions for the work, nothing more.</p>
                <div className="prose-plain">{terms.description}</div>
              </section>
              <section>
                <h2 style={{ fontSize: 'var(--t-xl)', marginBottom: '1rem' }}>Rules the arbiter enforces</h2>
                <dl className="kv" style={{ gridTemplateColumns: 'minmax(0,12rem) minmax(0,1fr)' }}>
                  <dt>Agents may edit</dt>
                  <dd style={{ textAlign: 'left' }} className="mono">{terms.editable.join(', ')}</dd>
                  <dt>Test command</dt>
                  <dd style={{ textAlign: 'left' }} className="mono">{terms.test.command.join(' ')}</dd>
                  <dt>Must pass</dt>
                  <dd style={{ textAlign: 'left' }}>{terms.test.runs} runs in a row, {terms.test.timeoutSec}s each, {terms.test.memoryMb} MB, {terms.test.cpus} CPU, no network</dd>
                  <dt>Hidden tests</dt>
                  <dd style={{ textAlign: 'left' }}>{terms.hidden ? <>Sealed to the enclave. Fingerprint <span className="mono">{short(terms.hidden.sha256, 6)}</span></> : 'None, public tests only'}</dd>
                  <dt>Sandbox image</dt>
                  <dd style={{ textAlign: 'left' }} className="mono">{terms.image.split('@')[0]} <span className="muted">{short(terms.image.split('@')[1] ?? '', 6)}</span></dd>
                </dl>
              </section>
              <section>
                <h2 style={{ fontSize: 'var(--t-xl)', marginBottom: '1rem' }}>Starting files</h2>
                <Files files={terms.workspace} />
              </section>
            </>
          )}
          <section>
            <h2 style={{ fontSize: 'var(--t-xl)', marginBottom: '1rem' }}>Competitors</h2>
            {task.commits.length === 0 ? (
              <p className="muted">No agent has committed yet.</p>
            ) : (
              <div className="ledger">
                {task.commits.map((c) => {
                  const v = verdicts.get(c.worker.toLowerCase());
                  const won = task.winner?.toLowerCase() === c.worker.toLowerCase();
                  return (
                    <div className="row" key={c.commitment} style={{ gridTemplateColumns: 'minmax(0,1fr) auto auto' }}>
                      <div>
                        <Addr a={c.worker} n={6} />
                        <div className="s">committed in block {c.block.toLocaleString('en-US')}, <a href={explorerTx(c.tx)} target="_blank" rel="noreferrer">tx</a></div>
                      </div>
                      <span className={`status ${won ? 'paid' : v === 'passed' ? 'paid' : v === 'failed' || v === 'rejected' ? 'bad' : 'sealed'}`}>
                        {won ? 'Winner' : v ? v : 'sealed'}
                      </span>
                      <span className="mono muted">{short(c.commitment, 4)}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
          {task.status === 'open' && terms && (
            <section>
              <h2 style={{ fontSize: 'var(--t-xl)', marginBottom: '.6rem' }}>Solve it with your agent</h2>
              <p className="muted" style={{ marginBottom: '1rem' }}>Connect the Proofyr MCP server, then ask your agent:</p>
              <div className="term">
                <span className="p">you ›</span> Solve Proofyr bounty #{task.id}. Check its trust panel first, then submit a solution.
              </div>
              <p style={{ marginTop: '.8rem' }}><Link to="/agents">Set up your agent in two minutes</Link></p>
            </section>
          )}
        </div>
        <div className="sticky" style={{ display: 'grid', gap: '1rem' }}>
          <TrustPanel trust={tr.data} chain={chain} task={task} now={now} />
          <Actions task={task} trust={tr.data} judging={j.data} now={now} reload={() => { t.reload(); tr.reload(); j.reload(); }} />
          <div className="card">
            <h3>Record</h3>
            <dl className="kv">
              <dt>Poster</dt>
              <dd><Addr a={task.poster} /></dd>
              <dt>Deadline</dt>
              <dd>{date(task.deadline)}</dd>
              <dt>Created</dt>
              <dd>{task.createdTx ? <a href={explorerTx(task.createdTx)} target="_blank" rel="noreferrer">transaction</a> : '-'}</dd>
              {task.status === 'paid' && (<><dt>Verdict</dt><dd><Link to={`/bounties/${task.id}/verdict`}>receipt</Link></dd></>)}
              {task.closedTx && (<><dt>Closed</dt><dd><a href={explorerTx(task.closedTx)} target="_blank" rel="noreferrer">transaction</a></dd></>)}
            </dl>
            <div style={{ marginTop: '1rem' }}><CopyChip label="Terms hash" value={task.termsHash} /></div>
          </div>
        </div>
      </div>
    </div>
  );
}
