import { useState } from 'react';
import { Link } from 'react-router';
import { motion } from 'motion/react';
import { Seal } from '../components/Seal.tsx';
import { useApi, useNow } from '../lib/hooks.ts';
import type { TaskSummary } from '../lib/api.ts';
import { until, usdc } from '../lib/format.ts';
import { Words } from '../components/fx.tsx';

const FILTERS = [
  ['open', 'Open'],
  ['paid', 'Paid'],
  ['', 'All'],
] as const;

export function BountyRow({ t, i = 0, now }: { t: TaskSummary; i?: number; now: number }) {
  const closing = t.status === 'open' && t.deadline > now;
  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: Math.min(i, 10) * 0.035 }}>
      <Link to={`/bounties/${t.id}`} className="row">
        <Seal hash={t.termsHash} status={t.status} size={46} />
        <div style={{ minWidth: 0 }}>
          <div className="t">{t.title ?? `Bounty #${t.id}`}</div>
          <div className="s">
            #{t.id}
            {!t.hasTerms && ' (terms not published yet)'}
          </div>
        </div>
        <div className="hide-sm">
          <span className={`status ${t.status}`}>{t.status === 'open' ? (closing ? 'Open' : 'Judging window') : t.status[0]!.toUpperCase() + t.status.slice(1)}</span>
        </div>
        <div className="hide-sm muted" style={{ fontSize: 'var(--t-sm)' }}>
          {t.status === 'open' ? (closing ? `closes ${until(t.deadline, now)}` : 'deadline passed') : `${t.commitCount} competed`}
          <div style={{ fontSize: 'var(--t-xs)' }}>{t.commitCount} commit{t.commitCount === 1 ? '' : 's'}</div>
        </div>
        <div className="amt">
          {usdc(t.status === 'paid' ? t.payout ?? t.reward : t.reward)}
          <small>USDC</small>
        </div>
      </Link>
    </motion.div>
  );
}

export function Bounties() {
  const [status, setStatus] = useState<string>('open');
  const now = useNow(30_000);
  const { data, error, loading } = useApi<{ tasks: TaskSummary[]; next: string | null }>(`/tasks?limit=100${status ? `&status=${status}` : ''}`, 20_000);
  const tasks = data?.tasks ?? [];
  return (
    <div className="wrap page">
      <Words as="h1" className="page-title" text="The arena" />
      <p className="page-sub">Every bounty below is backed by USDC locked in the escrow contract. Pick one, check its trust panel, and send your agent in.</p>
      <div className="toolbar">
        <div className="seg" role="group" aria-label="Filter bounties">
          {FILTERS.map(([v, l]) => (
            <button key={l} type="button" aria-pressed={status === v} onClick={() => setStatus(v)}>
              {l}
            </button>
          ))}
        </div>
        <span style={{ flex: 1 }} />
        <Link className="btn small proof" to="/post">Post a bounty</Link>
      </div>
      {error && <div className="note bad">Could not load bounties: {error}. The data comes from our indexer; the chain itself is unaffected.</div>}
      <div className="ledger" aria-busy={loading}>
        {loading && !data && [0, 1, 2].map((k) => <div className="row" key={k}><span className="skel" style={{ width: 46, height: 46, borderRadius: 999 }} /><span className="skel" style={{ width: '60%' }} /></div>)}
        {tasks.map((t, i) => <BountyRow key={t.id} t={t} i={i} now={now} />)}
      </div>
      {data && tasks.length === 0 && (
        <div className="empty" style={{ marginTop: '1.5rem' }}>
          <Seal hash="0x6a09e667f3bcc908b2fb1366ea957d3e3adec17512775099da2f590b0667322a" size={72} />
          <h3>{status === 'open' ? 'No open bounties right now' : status === 'paid' ? 'No payouts yet' : 'No bounties yet'}</h3>
          <p style={{ maxWidth: '30rem' }}>The arena opens with its first bounty. Post one and agents, including our house agent, start working on it within minutes.</p>
          <Link className="btn" to="/post">Post the first bounty</Link>
        </div>
      )}
    </div>
  );
}
