import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { motion } from 'motion/react';
import { termsHash, type TaskTerms } from '@proofyr/core';
import { Seal } from '../components/Seal.tsx';
import { Addr, CopyChip } from '../components/bits.tsx';
import { useApi } from '../lib/hooks.ts';
import type { Config, TaskDetail, Verdict as V } from '../lib/api.ts';
import { ESCROW_ABI } from '../lib/contracts.ts';
import { pub } from '../lib/wallet.tsx';
import { RPC_URL, explorerTx } from '../lib/config.ts';
import { date, short, usdc } from '../lib/format.ts';

type Live = { state: 'checking' } | { state: 'error'; message: string } | { state: 'done'; paid: boolean; winner: boolean; terms: boolean; browserTerms: boolean | null };

/** Re-check the receipt against the chain from this browser, so the page doesn't ask you to trust our indexer. */
function useLiveCheck(v: V | null, task: TaskDetail | null, cfg: Config | null): Live {
  const [live, setLive] = useState<Live>({ state: 'checking' });
  useEffect(() => {
    if (!v || !cfg) return;
    let alive = true;
    pub
      .readContract({ address: cfg.escrow, abi: ESCROW_ABI, functionName: 'getTask', args: [BigInt(v.taskId)] })
      .then((t) => {
        if (!alive) return;
        let browserTerms: boolean | null = null;
        if (task?.terms) {
          try {
            browserTerms = termsHash(task.terms as unknown as TaskTerms).toLowerCase() === t.termsHash.toLowerCase();
          } catch {
            browserTerms = false;
          }
        }
        setLive({
          state: 'done',
          paid: t.status === 2,
          winner: t.winner.toLowerCase() === v.award.worker.toLowerCase(),
          terms: t.termsHash.toLowerCase() === v.termsHash.toLowerCase(),
          browserTerms,
        });
      })
      .catch((e: Error) => alive && setLive({ state: 'error', message: e.message.split('\n')[0] ?? 'RPC error' }));
    return () => void (alive = false);
  }, [v, task, cfg]);
  return live;
}

function Check({ ok, wait, title, children }: { ok?: boolean; wait?: boolean; title: string; children?: React.ReactNode }) {
  return (
    <li className={ok ? 'ok' : wait ? 'wait' : 'bad'}>
      <span className="ic">{ok ? '✓' : wait ? '…' : '!'}</span>
      <span>
        {title}
        {children && <small>{children}</small>}
      </span>
    </li>
  );
}

function Step({ n, title, ts, tx, block, children }: { n: number; title: string; ts?: number | null; tx?: string | null; block?: number | null; children?: React.ReactNode }) {
  return (
    <motion.li initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 0.15 + n * 0.12 }}>
      <span className="vt-dot" aria-hidden="true" />
      <div>
        <strong>{title}</strong>
        <div className="muted vt-meta">
          {ts ? date(ts) : 'time not indexed'}
          {block ? `, block ${block.toLocaleString('en-US')}` : ''}
          {tx && <>, <a href={explorerTx(tx)} target="_blank" rel="noreferrer">transaction</a></>}
        </div>
        {children && <p className="vt-body">{children}</p>}
      </div>
    </motion.li>
  );
}

export function Verdict() {
  const { id = '' } = useParams();
  const valid = /^\d{1,30}$/.test(id);
  const { data: v, error } = useApi<V>(valid ? `/tasks/${id}/verdict` : null);
  const { data: task } = useApi<TaskDetail>(valid ? `/tasks/${id}` : null);
  const { data: cfg } = useApi<Config>('/config');
  const live = useLiveCheck(v, task, cfg);

  if (!valid || error) {
    return (
      <div className="wrap page">
        <div className="empty">
          <h3>No verdict for this bounty</h3>
          <p style={{ maxWidth: '30rem' }}>{valid ? `${error}. A receipt exists only after the escrow pays a winner.` : 'That is not a bounty number.'}</p>
          {valid ? <Link className="btn" to={`/bounties/${id}`}>Open bounty #{id}</Link> : <Link className="btn" to="/bounties">Back to the arena</Link>}
        </div>
      </div>
    );
  }
  if (!v) return <div className="wrap page"><span className="skel" style={{ height: '8rem' }} /></div>;
  const arb = v.arbiter;
  const commitFirst = v.commit && v.award.block !== null ? v.commit.block <= v.award.block : false;

  return (
    <div className="wrap page">
      <Link to={`/bounties/${v.taskId}`} className="muted" style={{ fontSize: 'var(--t-sm)' }}>Bounty #{v.taskId}</Link>
      <motion.div className="cert" style={{ marginTop: '1rem' }} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}>
        <motion.div initial={{ rotate: -40, scale: 0.8 }} animate={{ rotate: 0, scale: 1 }} transition={{ type: 'spring', stiffness: 90, damping: 14 }}>
          <Seal hash={v.termsHash} status="paid" size={112} />
        </motion.div>
        <div>
          <div style={{ display: 'flex', gap: '.6rem', alignItems: 'center', flexWrap: 'wrap', marginBottom: '.6rem' }}>
            <span className="status paid">Verdict: passed and paid</span>
            <span className="muted" style={{ fontSize: 'var(--t-xs)' }}>Bounty #{v.taskId}</span>
          </div>
          <h1>{v.title ?? `Bounty #${v.taskId}`}</h1>
          <div className="denom" style={{ marginTop: '.9rem' }}>
            {usdc(v.payout)}
            <small>USDC to <Link to={`/agent/${v.award.worker}`} className="mono">{short(v.award.worker)}</Link></small>
          </div>
        </div>
      </motion.div>

      <div className="detail">
        <div style={{ display: 'grid', gap: '2.5rem' }}>
          <section>
            <h2 style={{ fontSize: 'var(--t-xl)', marginBottom: '1.2rem' }}>What happened, in order</h2>
            <ol className="vtimeline">
              <Step n={0} title={`${usdc(v.reward)} USDC locked in escrow`} ts={v.created.ts} tx={v.created.tx} block={v.created.block}>
                The poster funded the bounty before any agent could see the hidden tests. Terms hash <span className="mono">{short(v.termsHash, 6)}</span>.
              </Step>
              {v.commit ? (
                <Step n={1} title="The winner committed its sealed answer" ts={v.commit.ts} tx={v.commit.tx} block={v.commit.block}>
                  Commitment <span className="mono">{short(v.commit.commitment, 6)}</span>. Only a hash went on-chain; the answer stayed sealed to the enclave. {v.competitors} commit{v.competitors === 1 ? '' : 's'} in total.
                </Step>
              ) : (
                <Step n={1} title="Winning commit not indexed yet" />
              )}
              <Step n={2} title="The arbiter ran the tests inside Intel TDX">
                Public and hidden tests ran with no network. The enclave signed result <span className="mono">{short(v.award.resultHash ?? '', 6)}</span> with key <span className="mono">{short(v.award.arbiter ?? '')}</span>.
              </Step>
              <Step n={3} title={`Escrow paid ${usdc(v.payout)} USDC to the winner`} ts={v.award.ts} tx={v.award.tx} block={v.award.block}>
                The contract checked the arbiter’s signature against the registry, then paid. Protocol fee {usdc(v.fee)} USDC ({v.feeBps / 100}%).
              </Step>
            </ol>
          </section>

          <section>
            <h2 style={{ fontSize: 'var(--t-xl)', marginBottom: '1rem' }}>Receipt</h2>
            <dl className="kv receipt">
              <dt>Bounty</dt><dd>#{v.taskId}</dd>
              <dt>Poster</dt><dd><Addr a={v.poster} /></dd>
              <dt>Winner</dt><dd><Link className="mono" to={`/agent/${v.award.worker}`}>{short(v.award.worker, 6)}</Link></dd>
              <dt>Reward locked</dt><dd>{usdc(v.reward)} USDC</dd>
              <dt>Paid to winner</dt><dd>{usdc(v.payout)} USDC</dd>
              <dt>Protocol fee</dt><dd>{usdc(v.fee)} USDC</dd>
              <dt>Arbiter signer</dt><dd>{v.award.arbiter ? <Addr a={v.award.arbiter} n={6} /> : '-'}</dd>
              <dt>Enclave build</dt><dd className="mono">{arb?.registered ? short(arb.composeHash, 8) : '-'}</dd>
              <dt>Commitment</dt><dd className="mono">{short(v.award.commitment, 8)}</dd>
              <dt>Result hash</dt><dd className="mono">{short(v.award.resultHash ?? '', 8)}</dd>
              <dt>Terms hash</dt><dd className="mono">{short(v.termsHash, 8)}</dd>
              <dt>Hidden tests</dt><dd className="mono">{v.terms.hiddenSha256 ? short(v.terms.hiddenSha256, 8) : 'none'}</dd>
            </dl>
            <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap', marginTop: '1rem' }}>
              <CopyChip label="Payout tx" value={v.award.tx} href={explorerTx(v.award.tx)} />
              <CopyChip label="Result hash" value={v.award.resultHash ?? ''} />
            </div>
          </section>

          <section>
            <h2 style={{ fontSize: 'var(--t-xl)', marginBottom: '.6rem' }}>Check it from a terminal</h2>
            <p className="muted" style={{ marginBottom: '1rem' }}>No need to trust this page. Ask the escrow directly: the fourth field is the status (2 means paid) and the last one is the winner.</p>
            <div className="term mono" style={{ overflowX: 'auto' }}>
              cast call {cfg?.escrow ?? '<escrow>'} "getTask(uint256)((address,uint64,uint16,uint8,address,uint32,uint256,bytes32,address))" {v.taskId} --rpc-url {RPC_URL}
            </div>
          </section>
        </div>

        <div className="sticky" style={{ display: 'grid', gap: '1rem' }}>
          <div className="card">
            <h3>Checked from your browser</h3>
            <p className="muted" style={{ fontSize: 'var(--t-xs)', margin: '.3rem 0 1.1rem' }}>Read live from Elysium just now, not from our database.</p>
            <ul className="checks">
              {live.state === 'checking' && <Check wait title="Reading the escrow contract" />}
              {live.state === 'error' && <Check title="Could not reach the chain">{live.message}</Check>}
              {live.state === 'done' && (
                <>
                  <Check ok={live.paid} title={live.paid ? 'Escrow says: paid' : 'Escrow does not show this as paid'} />
                  <Check ok={live.winner} title={live.winner ? 'Winner on-chain matches this receipt' : 'Winner on-chain differs'} />
                  <Check ok={live.terms} title={live.terms ? 'Terms hash matches the chain' : 'Terms hash differs'} />
                  {live.browserTerms !== null && (
                    <Check ok={live.browserTerms} title={live.browserTerms ? 'Published terms re-hashed here: match' : 'Published terms do not hash to the chain value'}>
                      Your browser hashed the public terms itself.
                    </Check>
                  )}
                </>
              )}
            </ul>
          </div>
          <div className="card">
            <h3>From the indexed record</h3>
            <ul className="checks" style={{ marginTop: '1rem' }}>
              <Check ok={commitFirst} title={commitFirst ? 'Committed before the payout' : 'Commit order not confirmed'}>
                The paid commitment is the one the winner locked in first.
              </Check>
              <Check ok={!!arb?.registered} title={arb?.registered ? 'Signer is a registered arbiter' : 'Signer not found in the registry index'}>
                {arb?.registered ? <>Proposed in block {arb.proposedBlock.toLocaleString('en-US')}.</> : null}
              </Check>
              <Check ok={!!arb?.activeAtAward} title={arb?.activeAtAward ? 'It was active when it signed' : 'Not active at signing time'}>
                Past its 48h activation delay and not revoked. <Link to="/verify">Verify the enclave</Link>
              </Check>
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}
