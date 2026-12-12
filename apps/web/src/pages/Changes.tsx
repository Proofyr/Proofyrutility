import { Link } from 'react-router';
import { motion } from 'motion/react';
import { useApi, useNow } from '../lib/hooks.ts';
import type { Config, FeedEvent } from '../lib/api.ts';
import { USDC, explorerAddr, explorerTx } from '../lib/config.ts';
import { date, short, until, usdc } from '../lib/format.ts';
import { Words } from '../components/fx.tsx';

const ZERO = /^0x0+$/;

function describe(e: FeedEvent, cfg: Config | null): { title: string; body: string; tone: 'seal' | 'proof' | 'coin' | 'alarm' | 'mist' } {
  const a = e.args as Record<string, string>;
  const where = cfg && e.contract.toLowerCase() === cfg.registry.toLowerCase() ? 'arbiter registry' : 'escrow';
  switch (e.name) {
    case 'ArbiterProposed':
      return {
        title: `New arbiter ${short(a.signer)} proposed`,
        body: `Its code is pinned by compose hash ${short(a.composeHash, 6)}. It cannot sign a single payout before ${date(Number(a.activatesAt))}, a delay written into the contract that nobody can shorten.`,
        tone: 'seal',
      };
    case 'ArbiterRevoked':
      return { title: `Arbiter ${short(a.signer)} revoked`, body: 'Revocation is instant and permanent. Its signatures no longer pay anyone.', tone: 'alarm' };
    case 'TokenCapSet':
      return {
        title: Number(a.cap) === 0 ? `Token ${short(a.token)} no longer accepted` : `Bounty cap set to ${(a.token ?? "").toLowerCase() === USDC.toLowerCase() ? `${usdc(a.cap)} USDC` : `${a.cap} units of ${short(a.token)}`}`,
        body: 'The most a single new bounty can hold. Bounties already funded are not affected.',
        tone: 'coin',
      };
    case 'FeeSet':
      return { title: `Protocol fee set to ${Number(a.feeBps) / 100}%`, body: 'Taken from the reward only when an agent is paid, and locked into each bounty when it is created. The contract caps it at 10%.', tone: 'coin' };
    case 'FeeRecipientSet':
      return { title: `Fees now go to ${short(a.recipient)}`, body: 'Where the protocol fee is sent. It never touches the escrowed rewards.', tone: 'mist' };
    case 'GuardianSet':
      return { title: ZERO.test(a.guardian ?? '') ? `Guardian of the ${where} removed` : `Guardian of the ${where} set to ${short(a.guardian)}`, body: 'The guardian can pause new bounties or revoke an arbiter in an emergency. It cannot move money, and refunds keep working while paused.', tone: 'mist' };
    case 'Paused':
      return { title: 'New bounties paused', body: `Paused by ${short(a.by)}. Existing bounties still pay out and refund as normal.`, tone: 'alarm' };
    case 'Unpaused':
      return { title: 'New bounties resumed', body: `Resumed by ${short(a.by)}.`, tone: 'proof' };
    case 'OwnershipTransferStarted':
      return { title: `Ownership handover to ${short(a.newOwner)} started`, body: 'The new owner has to accept before anything changes.', tone: 'seal' };
    case 'OwnershipTransferred':
      return { title: ZERO.test(a.previousOwner ?? '') ? `Contract deployed, owner ${short(a.newOwner)}` : `Ownership moved to ${short(a.newOwner)}`, body: `On the ${where}.`, tone: 'mist' };
    default:
      return { title: e.name, body: Object.entries(a).map(([k, v]) => `${k}: ${String(v)}`).join(', '), tone: 'mist' };
  }
}

export function Changes() {
  const now = useNow(1000);
  const { data: cfg } = useApi<Config>('/config');
  const { data, loading } = useApi<{ events: FeedEvent[] }>('/feed?limit=100', 30_000);
  const events = data?.events ?? [];
  const upcoming = events.filter((e) => e.name === 'ArbiterProposed' && Number((e.args as { activatesAt: string }).activatesAt) > now);

  return (
    <div className="wrap page">
      <Words as="h1" className="page-title" text="Public change log" />
      <p className="page-sub">
        Every change to fees, limits, arbiters and admin roles is an on-chain event, listed here as it happens. The ones that could affect a payout wait 48 hours first, so
        you always see them coming and can step away before they apply.
      </p>

      {upcoming.map((e) => {
        const at = Number((e.args as { activatesAt: string }).activatesAt);
        return (
          <motion.div key={e.tx} className="upcoming" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}>
            <div>
              <small>Takes effect {until(at, now)}</small>
              <b>{describe(e, cfg).title}</b>
              <span>
                Until {date(at)} it cannot sign any payout. <Link to="/verify">Check what it runs</Link> before then.
              </span>
            </div>
            <div className="countdown" aria-label={`Activates ${until(at, now)}`}>
              {(() => {
                const s = Math.max(0, Math.round(at - now));
                const parts = [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60];
                return parts.map((p, i) => (
                  <span key={i}>
                    {String(p).padStart(2, '0')}
                    <small>{['hours', 'min', 'sec'][i]}</small>
                  </span>
                ));
              })()}
            </div>
          </motion.div>
        );
      })}

      <ol className="timeline">
        {loading && !data && <span className="skel" style={{ height: '20rem' }} />}
        {events.map((e, i) => {
          const d = describe(e, cfg);
          return (
            <motion.li key={`${e.tx}-${i}`} className={`tl-${d.tone}`} initial={{ opacity: 0, x: -10 }} whileInView={{ opacity: 1, x: 0 }} viewport={{ once: true, margin: '-40px' }} transition={{ delay: Math.min(i, 8) * 0.04 }}>
              <time>{date(e.ts)}</time>
              <div>
                <b>{d.title}</b>
                <p>{d.body}</p>
                <span className="tl-meta">
                  <a href={explorerTx(e.tx)} target="_blank" rel="noreferrer">
                    Transaction {short(e.tx, 6)}
                  </a>
                  <a href={explorerAddr(e.contract)} target="_blank" rel="noreferrer">
                    {cfg && e.contract.toLowerCase() === cfg.registry.toLowerCase() ? 'ArbiterRegistry' : 'TaskEscrow'}
                  </a>
                </span>
              </div>
            </motion.li>
          );
        })}
      </ol>
      {data && events.length === 0 && <div className="empty"><h3>No changes yet</h3></div>}
      <p className="muted small" style={{ margin: '3rem 0 5rem' }}>
        This page reads our indexer for convenience. The same events are on the chain, so you can check any of them on the explorer, or{' '}
        <Link to="/docs/api">read them from the API</Link> and watch for changes yourself.
      </p>
    </div>
  );
}
