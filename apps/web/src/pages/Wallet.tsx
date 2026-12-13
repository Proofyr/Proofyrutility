import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { AnimatePresence, motion } from 'motion/react';
import { decodeEventLog, formatEther, formatUnits, getAddress, isAddress, keccak256, parseAbiItem, parseUnits, toFunctionSelector, toHex, type Address, type Hex } from 'viem';
import { Seal } from '../components/Seal.tsx';
import { Addr, CopyChip, Reveal, Spinner } from '../components/bits.tsx';
import { useApi, useNow } from '../lib/hooks.ts';
import type { Config, WalletDetail as WD, WalletRow } from '../lib/api.ts';
import { FACTORY_ABI, WALLET_ABI, ERC20_ABI } from '../lib/contracts.ts';
import { sendTx } from '../lib/tx.ts';
import { pub, useWallet, walletError } from '../lib/wallet.tsx';
import { useToast } from '../lib/toast.tsx';
import { DEPLOY_BLOCK, USDC, explorerAddr, explorerTx } from '../lib/config.ts';
import { date, short, until, usdc } from '../lib/format.ts';
import { Words } from '../components/fx.tsx';

const DAY = 86_400;

/* ---------------------------------------------------------------- shared */

/** What a queued op means. The chain only stores its hash, so the browser that queued it remembers the rest. */
interface OpNote {
  wallet: string;
  kind: 'caps' | 'recipient' | 'unfreeze';
  token?: Address;
  perTx?: string;
  daily?: string;
  recipient?: Address;
}
const OPS_KEY = 'proofyr.wallet-ops';
const ops = {
  all: (): Record<string, OpNote> => {
    try {
      return JSON.parse(localStorage.getItem(OPS_KEY) ?? '{}') as Record<string, OpNote>;
    } catch {
      return {};
    }
  },
  put(op: Hex, n: OpNote) {
    localStorage.setItem(OPS_KEY, JSON.stringify({ ...ops.all(), [op.toLowerCase()]: n }));
  },
  drop(op: Hex) {
    const a = ops.all();
    delete a[op.toLowerCase()];
    localStorage.setItem(OPS_KEY, JSON.stringify(a));
  },
};

function walletState(w: { frozen: boolean | number; agent: string | null; agentValidUntil: number }, now: number) {
  if (w.frozen) return { cls: 'bad', label: 'Frozen' };
  if (!w.agent || /^0x0+$/.test(w.agent)) return { cls: 'sealed', label: 'No agent key' };
  if (w.agentValidUntil < now) return { cls: 'refunded', label: 'Agent key expired' };
  return { cls: 'paid', label: 'Protecting' };
}

/* ---------------------------------------------------------------- list + create */

function Diagram() {
  const rows = [
    { who: 'Agent key', can: 'Commit to bounties, pay whitelisted addresses within your daily cap', tone: 'seal' },
    { who: 'You (owner)', can: 'Withdraw everything, tighten rules instantly, loosen them after 48 hours', tone: 'proof' },
    { who: 'Guardian', can: 'Freeze the wallet and cancel pending changes. Nothing else.', tone: 'coin' },
  ];
  return (
    <div className="gw-roles">
      {rows.map((r, i) => (
        <motion.div key={r.who} initial={{ opacity: 0, y: 10 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true }} transition={{ delay: i * 0.08 }}>
          <b className={`${r.tone}-c`}>{r.who}</b>
          <span>{r.can}</span>
        </motion.div>
      ))}
    </div>
  );
}

function CreateWallet({ cfg, onCreated }: { cfg: Config; onCreated: (a: Address) => void }) {
  const wallet = useWallet();
  const toast = useToast();
  const [agent, setAgent] = useState('');
  const [days, setDays] = useState(30);
  const [guardian, setGuardian] = useState('');
  const [perTx, setPerTx] = useState('0');
  const [daily, setDaily] = useState('0');
  const [busy, setBusy] = useState(false);

  const errs: string[] = [];
  if (!isAddress(agent)) errs.push('Paste the address of your agent key, the hot key your agent signs with.');
  else if (wallet.account && getAddress(agent) === wallet.account) errs.push('The agent key must be a different address from the wallet you are connected with.');
  if (guardian && !isAddress(guardian)) errs.push('The guardian must be an address, or leave it empty.');
  if (!(days >= 1 && days <= 30)) errs.push('An agent key can live 1 to 30 days.');
  let caps: [bigint, bigint] = [0n, 0n];
  try {
    caps = [parseUnits(perTx || '0', 6), parseUnits(daily || '0', 6)];
    if (caps[0] > caps[1]) errs.push('The per-payment cap cannot be higher than the daily cap.');
  } catch {
    errs.push('Caps must be numbers.');
  }

  async function create() {
    setBusy(true);
    try {
      const w = await wallet.ready();
      const block = await pub.getBlock({ blockTag: 'latest' });
      const policy = {
        tokens: [USDC],
        caps: [{ perTx: caps[0], daily: caps[1] }],
        recipients: [] as Address[],
        calls: [{ target: cfg.escrow, selector: toFunctionSelector('commit(uint256,bytes32)') }],
      };
      const salt = keccak256(toHex(`${agent.toLowerCase()}:${Date.now()}`));
      const r = await sendTx(pub, w, {
        address: cfg.factory,
        abi: FACTORY_ABI,
        functionName: 'create',
        args: [getAddress(agent), block.timestamp + BigInt(days * DAY) - 600n, guardian ? getAddress(guardian) : '0x0000000000000000000000000000000000000000', policy, salt],
      });
      let created: Address | null = null;
      for (const l of r.logs) {
        try {
          const ev = decodeEventLog({ abi: FACTORY_ABI, data: l.data, topics: l.topics });
          if (ev.eventName === 'WalletCreated') created = ev.args.wallet;
        } catch {
          /* other event */
        }
      }
      if (!created) throw new Error('WalletCreated not found in the receipt');
      toast(<>Guard Wallet created. <a href={explorerTx(r.transactionHash)} target="_blank" rel="noreferrer">View transaction</a></>, 'good');
      onCreated(created);
    } catch (e) {
      toast(walletError(e), 'bad');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card create">
      <h3>Create a Guard Wallet</h3>
      <p className="muted small">
        You become the owner. Your agent gets a session key that can enter bounties and nothing more, unless you allow it. Winnings land here, and only you can take them
        out.
      </p>
      <div className="form" style={{ marginTop: '1.25rem' }}>
        <div className="field">
          <label htmlFor="ag">Agent key address</label>
          <input id="ag" className="input mono" placeholder="0x…" value={agent} onChange={(e) => setAgent(e.target.value.trim())} />
          <span className="hint">
            Create a fresh key for the agent and keep it on the machine that runs it. If it leaks, the thief can only do what this wallet allows. The <Link to="/docs/guard-wallet">docs</Link>{' '}
            show how to create one with one command.
          </span>
        </div>
        <div className="row2">
          <div className="field">
            <label htmlFor="days">Agent key lifetime (days)</label>
            <input id="days" type="number" min={1} max={30} className="input" value={days} onChange={(e) => setDays(Number(e.target.value))} />
            <span className="hint">It expires on its own. Renew it from this page.</span>
          </div>
          <div className="field">
            <label htmlFor="gd">Guardian (optional)</label>
            <input id="gd" className="input mono" placeholder="0x… a second device" value={guardian} onChange={(e) => setGuardian(e.target.value.trim())} />
            <span className="hint">Can freeze, cannot spend.</span>
          </div>
        </div>
        <div className="row2">
          <div className="field">
            <label htmlFor="pt">USDC the agent may pay out, per payment</label>
            <input id="pt" className="input" inputMode="decimal" value={perTx} onChange={(e) => setPerTx(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="dl">USDC the agent may pay out, per day</label>
            <input id="dl" className="input" inputMode="decimal" value={daily} onChange={(e) => setDaily(e.target.value)} />
          </div>
        </div>
        <p className="hint" style={{ margin: 0 }}>
          Entering bounties costs no USDC, so 0 is the safest start. The agent still needs a little HYPE on its key for gas.
        </p>
        {errs.length > 0 && agent && (
          <ul className="todo-list">
            {errs.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        )}
        <div>
          <button type="button" className="btn" disabled={busy || errs.length > 0} onClick={() => void create()}>
            {busy ? <><Spinner /> Creating</> : wallet.account ? 'Create the wallet' : 'Connect a wallet first'}
          </button>
        </div>
      </div>
    </div>
  );
}

export function Wallets() {
  const wallet = useWallet();
  const nav = useNavigate();
  const now = useNow(30_000);
  const { data: cfg } = useApi<Config>('/config');
  const { data, loading, reload } = useApi<{ wallets: WalletRow[] }>(wallet.account ? `/wallets?owner=${wallet.account}` : null);
  const [lookup, setLookup] = useState('');

  return (
    <div className="wrap page">
      <div className="gw-hero">
        <div>
          <Words as="h1" className="page-title" text="Guard Wallet" />
          <p className="page-sub">
            Your agent earns money. It should not be able to lose it. A Guard Wallet holds the winnings and gives the agent a short-lived key with hard limits, enforced
            by the contract rather than by the agent's good behaviour. A leaked key or a prompt injection hits a wall, not your balance.
          </p>
          <form
            className="lookup"
            onSubmit={(e) => {
              e.preventDefault();
              if (isAddress(lookup)) nav(`/wallet/${getAddress(lookup)}`);
            }}
          >
            <input className="input mono" placeholder="Look up any Guard Wallet: 0x…" value={lookup} onChange={(e) => setLookup(e.target.value.trim())} aria-label="Guard Wallet address" />
            <button type="submit" className="btn ghost" disabled={!isAddress(lookup)}>
              Open
            </button>
          </form>
        </div>
        <Diagram />
      </div>

      <div className="gw-grid">
        <section>
          <h2 className="h-sm">Your wallets</h2>
          {!wallet.account ? (
            <div className="empty">
              <h3>Connect to see your wallets</h3>
              <p className="muted">We list Guard Wallets you own or guard. Nothing is signed by connecting.</p>
              <button type="button" className="btn" onClick={wallet.openPicker}>
                Connect wallet
              </button>
            </div>
          ) : loading && !data ? (
            <span className="skel" style={{ height: '6rem' }} />
          ) : !data?.wallets.length ? (
            <div className="empty">
              <h3>No Guard Wallet yet</h3>
              <p className="muted">Create one on the right. It takes one transaction.</p>
            </div>
          ) : (
            <div className="wallet-cards">
              {data.wallets.map((w, i) => {
                const st = walletState({ frozen: w.frozen, agent: w.agent, agentValidUntil: w.agent_valid_until ?? 0 }, now);
                return (
                  <Reveal key={w.address} delay={i * 0.05}>
                    <Link to={`/wallet/${w.address}`} className="wallet-card">
                      <Seal hash={w.address} status={st.cls === 'paid' ? 'open' : st.cls} size={44} />
                      <div>
                        <b className="mono">{short(w.address, 6)}</b>
                        <small>
                          {w.owner.toLowerCase() === wallet.account?.toLowerCase() ? 'You own it' : 'You guard it'}
                          {w.agent_valid_until ? `, agent key expires ${until(w.agent_valid_until, now)}` : ''}
                        </small>
                      </div>
                      <span className={`status ${st.cls}`}>{st.label}</span>
                    </Link>
                  </Reveal>
                );
              })}
            </div>
          )}
        </section>
        <section>
          {cfg ? (
            <CreateWallet
              cfg={cfg}
              onCreated={(a) => {
                reload();
                nav(`/wallet/${a}`);
              }}
            />
          ) : (
            <span className="skel" style={{ height: '20rem' }} />
          )}
        </section>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- detail */

function Panel({ title, sub, children, tone }: { title: string; sub?: ReactNode; children: ReactNode; tone?: string }) {
  return (
    <section className={`card gw-card${tone ? ` ${tone}` : ''}`}>
      <h3>{title}</h3>
      {sub && <p className="muted small">{sub}</p>}
      {children}
    </section>
  );
}

const EVENT_TEXT: Record<string, (a: Record<string, unknown>) => string> = {
  AgentSet: (a) => (/^0x0+$/.test(String(a.agent)) ? 'Agent key revoked' : `Agent key set to ${short(String(a.agent))} until ${date(Number(a.validUntil))}`),
  GuardianSet: (a) => (/^0x0+$/.test(String(a.guardian)) ? 'Guardian removed' : `Guardian set to ${short(String(a.guardian))}`),
  Frozen: (a) => `Frozen by ${short(String(a.by))}`,
  Unfrozen: () => 'Unfrozen',
  CapsSet: (a) => `Caps set: ${usdc(String(a.perTx))} per payment, ${usdc(String(a.daily))} per day`,
  RecipientSet: (a) => `${a.allowed ? 'Allowed' : 'Removed'} recipient ${short(String(a.recipient))}`,
  CallSet: (a) => `${a.allowed ? 'Allowed' : 'Removed'} call ${String(a.selector)} on ${short(String(a.target))}`,
  Queued: (a) => `Loosening queued, ready ${date(Number(a.readyAt))}`,
  QueueCancelled: () => 'Pending loosening cancelled',
  Paid: (a) => `Agent paid ${usdc(String(a.amount))} to ${short(String(a.to))}`,
  Executed: (a) => `Agent called ${String(a.selector)} on ${short(String(a.target))}`,
  Withdrawn: (a) => `Owner withdrew ${/^0x0+$/.test(String(a.token)) ? `${formatEther(BigInt(String(a.amount)))} HYPE` : `${usdc(String(a.amount))} USDC`}`,
};

const QUEUED = parseAbiItem('event Queued(bytes32 indexed op, uint64 readyAt)');

/** A USDC amount typed by a person, in base units; null unless it is a plain number with at most 6 decimals. */
function usdcUnits(s: string): bigint | null {
  const t = s.trim();
  return /^\d{1,12}(\.\d{1,6})?$/.test(t) ? parseUnits(t, 6) : null;
}

interface ChainView {
  usdc: bigint;
  hype: bigint;
  owner: Address;
  guardian: Address;
  opUnfreeze: Hex;
  live: WD['live'];
}

export function WalletDetail() {
  const { address = '' } = useParams();
  const wallet = useWallet();
  const toast = useToast();
  const now = useNow(1000);
  const valid = isAddress(address);
  const { data: w, error, reload } = useApi<WD>(valid ? `/wallets/${address}` : null, 20_000);
  // Everything that decides what the owner or guardian does here is read from the chain in this
  // browser, not taken from our API: freeze state, agent key, caps, and every queued loosening.
  const [bal, setBal] = useState<ChainView | null>(null);
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmFreeze, setConfirmFreeze] = useState(false);
  const [notes, setNotes] = useState(ops.all());

  const addr = valid ? getAddress(address) : ('0x' as Address);
  useEffect(() => {
    if (!valid) return;
    let off = false;
    const read = <T,>(functionName: string, args: readonly unknown[] = []) => pub.readContract({ address: addr, abi: WALLET_ABI, functionName, args } as never) as Promise<T>;
    const load = async () => {
      if (document.hidden) return;
      const [u, h, owner, guardian, opUnfreeze, frozen, agent, agentValidUntil, cap, remaining, logs] = await Promise.all([
        pub.readContract({ address: USDC, abi: ERC20_ABI, functionName: 'balanceOf', args: [addr] }),
        pub.getBalance({ address: addr }),
        read<Address>('owner'),
        read<Address>('guardian'),
        read<Hex>('opUnfreeze'),
        read<boolean>('frozen'),
        read<Address>('agent'),
        read<bigint>('agentValidUntil'),
        read<readonly [bigint, bigint]>('caps', [USDC]),
        read<bigint>('remainingToday', [USDC]),
        pub.getLogs({ address: addr, event: QUEUED, fromBlock: DEPLOY_BLOCK }),
      ]);
      const ops = [...new Set(logs.map((l) => l.args.op!))];
      const readyAt = await Promise.all(ops.map((op) => read<bigint>('queued', [op])));
      const pendingLoosenings = ops.map((op, i) => ({ op, readyAt: Number(readyAt[i]) })).filter((q) => q.readyAt > 0);
      const live: WD['live'] = {
        frozen, agent, agentValidUntil: agentValidUntil.toString(), pendingLoosenings,
        caps: [{ token: USDC, perTx: cap[0].toString(), daily: cap[1].toString(), remainingToday: remaining.toString() }],
      };
      if (!off) setBal({ usdc: u, hype: h, owner, guardian, opUnfreeze, live });
    };
    void load().catch(() => {});
    const t = setInterval(() => void load().catch(() => {}), 20_000);
    const onShow = () => !document.hidden && void load().catch(() => {});
    document.addEventListener('visibilitychange', onShow);
    return () => {
      off = true;
      clearInterval(t);
      document.removeEventListener('visibilitychange', onShow);
    };
  }, [addr, valid, tick]);
  const live = bal?.live ?? null;

  const me = wallet.account?.toLowerCase();
  const isOwner = !!me && bal?.owner.toLowerCase() === me;
  const isGuardian = !!me && bal?.guardian.toLowerCase() === me;
  const usdcCap = live?.caps.find((c) => c.token.toLowerCase() === USDC.toLowerCase());
  const agentUntil = Number(live?.agentValidUntil ?? 0);
  const st = live ? walletState({ frozen: live.frozen, agent: live.agent, agentValidUntil: agentUntil }, now) : null;

  /** Send one wallet transaction. `args` may be computed after the button is locked, so a double click cannot send twice. */
  async function tx(label: string, functionName: string, args: readonly unknown[] | (() => Promise<readonly unknown[]>), done?: () => void) {
    if (busy) return;
    setBusy(label);
    try {
      const wc = await wallet.ready();
      const a = typeof args === 'function' ? await args() : args;
      const r = await sendTx(pub, wc, { address: addr, abi: WALLET_ABI, functionName, args: a });
      toast(<>{label} done. <a href={explorerTx(r.transactionHash)} target="_blank" rel="noreferrer">View transaction</a></>, 'good');
      done?.();
      setTick((x) => x + 1);
      reload();
    } catch (e) {
      toast(walletError(e), 'bad');
    } finally {
      setBusy(null);
    }
  }

  // withdraw
  const [wAmt, setWAmt] = useState('');
  // agent rotation
  const [newAgent, setNewAgent] = useState('');
  const [newDays, setNewDays] = useState(30);
  // caps
  const [cPer, setCPer] = useState('');
  const [cDay, setCDay] = useState('');
  useEffect(() => {
    if (usdcCap) {
      setCPer(formatUnits(BigInt(usdcCap.perTx), 6));
      setCDay(formatUnits(BigInt(usdcCap.daily), 6));
    }
  }, [usdcCap?.perTx, usdcCap?.daily]); // eslint-disable-line react-hooks/exhaustive-deps

  const capChange = useMemo(() => {
    if (!usdcCap) return null;
    {
      const p = usdcUnits(cPer || '0');
      const d = usdcUnits(cDay || '0');
      if (p === null || d === null) return { error: 'Use plain numbers with at most 6 decimals.' };
      if (p > d) return { error: 'Per payment cannot exceed per day.' };
      const loosen = p > BigInt(usdcCap.perTx) || d > BigInt(usdcCap.daily);
      const same = p === BigInt(usdcCap.perTx) && d === BigInt(usdcCap.daily);
      return { p, d, loosen, same };
    }
  }, [cPer, cDay, usdcCap]);

  async function queueCaps(p: bigint, d: bigint) {
    let op: Hex = '0x';
    await tx('Queue the higher limits', 'queue', async () => {
      op = await pub.readContract({ address: addr, abi: WALLET_ABI, functionName: 'opCaps', args: [USDC, p, d] });
      return [op];
    }, () => {
      ops.put(op, { wallet: addr, kind: 'caps', token: USDC, perTx: p.toString(), daily: d.toString() });
      setNotes(ops.all());
    });
  }

  if (!valid) return <div className="wrap page"><div className="empty"><h3>That is not an address</h3><Link to="/wallet">Back to Guard Wallet</Link></div></div>;
  if (error) return <div className="wrap page"><div className="empty"><h3>Not a Guard Wallet</h3><p className="muted">{error}</p><Link to="/wallet">Back to Guard Wallet</Link></div></div>;

  return (
    <div className="wrap page gw-detail">
      <div className="cert">
        <motion.div initial={{ rotate: -120, scale: 0.6, opacity: 0 }} animate={{ rotate: 0, scale: 1, opacity: 1 }} transition={{ duration: 0.9, ease: [0.2, 0.7, 0.1, 1] }}>
          <Seal hash={addr} status={st?.cls === 'paid' ? 'open' : st?.cls ?? 'sealed'} size={88} />
        </motion.div>
        <div>
          <span className={`status ${st?.cls ?? ''}`}>{st?.label ?? 'Loading'}</span>
          <h1 className="mono gw-addr">{short(addr, 8)}</h1>
          <div className="chips">
            <CopyChip label="Wallet" value={addr} href={explorerAddr(addr)} />
            {bal && <CopyChip label="Owner" value={bal.owner} href={explorerAddr(bal.owner)} />}
          </div>
        </div>
        <div className="denom">
          <span className="coin-c">{bal ? usdc(bal.usdc) : '…'}</span>
          <small>USDC held · {bal ? Number(formatEther(bal.hype)).toFixed(4) : '…'} HYPE</small>
        </div>
      </div>

      {(isOwner || isGuardian) && (
        <div className="role-note">
          {isOwner ? 'You own this wallet. Every control below works for you.' : 'You are the guardian. You can freeze this wallet and cancel pending loosenings, nothing else.'}
        </div>
      )}

      <AnimatePresence>
        {live && !live.frozen && (isOwner || isGuardian) && (
          <motion.div className="freeze-bar" initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
            <div>
              <b>Something looks wrong?</b>
              <span>Freezing stops the agent key at once. Unfreezing takes 48 hours, so an attacker who steals your keys cannot undo it quickly either.</span>
            </div>
            {confirmFreeze ? (
              <div className="row-btns">
                <button type="button" className="btn ghost" onClick={() => setConfirmFreeze(false)}>
                  Keep running
                </button>
                <button type="button" className="btn alarm" disabled={!!busy} onClick={() => void tx('Freeze', 'freeze', [], () => setConfirmFreeze(false))}>
                  {busy === 'Freeze' ? <><Spinner /> Freezing</> : 'Yes, freeze now'}
                </button>
              </div>
            ) : (
              <button type="button" className="btn alarm" onClick={() => setConfirmFreeze(true)}>
                Freeze agent
              </button>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {!w || !live ? (
        <span className="skel" style={{ height: '24rem', marginTop: '2rem' }} />
      ) : (
        <div className="gw-panels">
          <Panel title="Agent key" sub="The hot key your agent signs with. It can enter bounties and pay only whitelisted addresses within your caps.">
            <dl className="kv">
              <dt>Address</dt>
              <dd>{/^0x0+$/.test(live.agent) ? 'None (revoked)' : <Addr a={live.agent} />}</dd>
              <dt>Valid until</dt>
              <dd className={agentUntil < now ? 'alarm-c' : agentUntil - now < 3 * DAY ? 'coin-c' : ''}>
                {agentUntil ? `${date(agentUntil)} (${until(agentUntil, now)})` : '–'}
              </dd>
            </dl>
            {agentUntil > now && (
              <div className="meter" aria-hidden>
                <i style={{ width: `${Math.max(2, Math.min(100, ((agentUntil - now) / (30 * DAY)) * 100))}%` }} />
              </div>
            )}
            {isOwner && (
              <div className="form inline-form">
                <div className="row2">
                  <input className="input mono" placeholder="New agent key 0x… (or keep the current one)" value={newAgent} onChange={(e) => setNewAgent(e.target.value.trim())} aria-label="New agent key" />
                  <input className="input" type="number" min={1} max={30} value={newDays} onChange={(e) => setNewDays(Math.min(30, Math.max(1, Math.floor(Number(e.target.value) || 1))))} aria-label="Days valid" />
                </div>
                <div className="row-btns">
                  <button
                    type="button"
                    className="btn small"
                    disabled={!!busy || (newAgent !== '' && !isAddress(newAgent)) || (!newAgent && /^0x0+$/.test(live.agent))}
                    onClick={() => {
                      const key = getAddress(newAgent || live.agent);
                      const days = newDays;
                      void tx(newAgent ? 'Rotate the agent key' : 'Renew the agent key', 'setAgent', async () => {
                        const b = await pub.getBlock({ blockTag: 'latest' });
                        return [key, b.timestamp + BigInt(days * DAY) - 600n];
                      }, () => setNewAgent(''));
                    }}
                  >
                    {newAgent ? `Rotate, valid ${newDays} days` : `Renew for ${newDays} days`}
                  </button>
                  {!/^0x0+$/.test(live.agent) && (
                    <button type="button" className="btn ghost small" disabled={!!busy} onClick={() => void tx('Revoke the agent key', 'setAgent', ['0x0000000000000000000000000000000000000000', 0n])}>
                      Revoke
                    </button>
                  )}
                </div>
                <span className="hint">Rotation is instant: a new key is bound by the same limits, so there is nothing to wait for.</span>
              </div>
            )}
          </Panel>

          <Panel title="Spending limits" sub="How much USDC the agent may pay out. Lowering is instant. Raising waits 48 hours in public view.">
            {usdcCap ? (
              <>
                <dl className="kv">
                  <dt>Per payment</dt>
                  <dd>{usdc(usdcCap.perTx)} USDC</dd>
                  <dt>Per day</dt>
                  <dd>{usdc(usdcCap.daily)} USDC</dd>
                  <dt>Left today</dt>
                  <dd className="coin-c">{usdc(usdcCap.remainingToday)} USDC</dd>
                </dl>
                {BigInt(usdcCap.daily) > 0n && (
                  <div className="meter" aria-hidden>
                    <i style={{ width: `${Number((BigInt(usdcCap.remainingToday) * 100n) / BigInt(usdcCap.daily))}%` }} />
                  </div>
                )}
                {isOwner && (
                  <div className="form inline-form">
                    <div className="row2">
                      <input className="input" inputMode="decimal" value={cPer} onChange={(e) => setCPer(e.target.value)} aria-label="Per payment" />
                      <input className="input" inputMode="decimal" value={cDay} onChange={(e) => setCDay(e.target.value)} aria-label="Per day" />
                    </div>
                    {capChange && 'error' in capChange ? (
                      <span className="hint alarm-c">{capChange.error}</span>
                    ) : capChange && !capChange.same ? (
                      <div className="row-btns">
                        <button
                          type="button"
                          className="btn small"
                          disabled={!!busy}
                          onClick={() => void (capChange.loosen ? queueCaps(capChange.p!, capChange.d!) : tx('Lower the limits', 'setCaps', [USDC, capChange.p!, capChange.d!]))}
                        >
                          {capChange.loosen ? 'Queue higher limits (48 h)' : 'Lower now'}
                        </button>
                      </div>
                    ) : (
                      <span className="hint">Edit the two values: per payment, then per day.</span>
                    )}
                  </div>
                )}
              </>
            ) : (
              <p className="muted">No USDC limits set: the agent cannot move USDC at all.</p>
            )}
          </Panel>

          <Panel title="Pending loosenings" sub="Every change that gives the agent more power waits 48 hours here, where you and your guardian can cancel it.">
            {live.pendingLoosenings.length === 0 ? (
              <p className="muted">Nothing pending. The rules are exactly as shown.</p>
            ) : (
              <ul className="pending">
                {live.pendingLoosenings.map((q) => {
                  const n = notes[q.op.toLowerCase()];
                  const isUnfreeze = bal && q.op.toLowerCase() === bal.opUnfreeze.toLowerCase();
                  const ready = now >= q.readyAt;
                  const desc = isUnfreeze
                    ? 'Unfreeze the wallet'
                    : n?.kind === 'caps'
                      ? `Raise limits to ${usdc(n.perTx)} per payment, ${usdc(n.daily)} per day`
                      : n?.kind === 'recipient'
                        ? `Allow payments to ${short(n.recipient)}`
                        : `Change ${short(q.op, 6)} (queued from another device)`;
                  return (
                    <li key={q.op}>
                      <div>
                        <b>{desc}</b>
                        <small>{ready ? `Ready since ${date(q.readyAt)}` : `Ready ${until(q.readyAt, now)}`}</small>
                        {!ready && (
                          <div className="meter" aria-hidden>
                            <i style={{ width: `${Math.max(2, 100 - ((q.readyAt - now) / (2 * DAY)) * 100)}%` }} />
                          </div>
                        )}
                      </div>
                      <div className="row-btns">
                        {ready && isOwner && (isUnfreeze || n?.kind === 'caps') && (
                          <button
                            type="button"
                            className="btn small"
                            disabled={!!busy}
                            onClick={() =>
                              void (isUnfreeze
                                ? tx('Unfreeze', 'unfreeze', [])
                                : tx('Apply the new limits', 'setCaps', [n!.token, BigInt(n!.perTx!), BigInt(n!.daily!)], () => {
                                    ops.drop(q.op);
                                    setNotes(ops.all());
                                  }))
                            }
                          >
                            Apply
                          </button>
                        )}
                        {(isOwner || isGuardian) && (
                          <button
                            type="button"
                            className="btn ghost small"
                            disabled={!!busy}
                            onClick={() =>
                              void tx('Cancel the change', 'cancel', [q.op], () => {
                                ops.drop(q.op);
                                setNotes(ops.all());
                              })
                            }
                          >
                            Cancel
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {live.frozen && isOwner && bal && !live.pendingLoosenings.some((q) => q.op.toLowerCase() === bal.opUnfreeze.toLowerCase()) && (
              <button type="button" className="btn ghost small" style={{ marginTop: '1rem' }} disabled={!!busy} onClick={() => void tx('Queue the unfreeze', 'queue', [bal.opUnfreeze])}>
                Queue unfreeze (48 h)
              </button>
            )}
          </Panel>

          <Panel title="Withdraw" sub="Withdrawals go to the owner address, always. Nobody, including the agent, can send them anywhere else." tone="coin">
            {isOwner ? (
              <div className="form inline-form">
                <div className="money-in">
                  <input className="input" inputMode="decimal" placeholder="0.00" value={wAmt} onChange={(e) => setWAmt(e.target.value)} aria-label="Amount in USDC" />
                  <button type="button" className="linkish" onClick={() => bal && setWAmt(formatUnits(bal.usdc, 6))}>
                    Max
                  </button>
                  <span>USDC</span>
                </div>
                <div className="row-btns">
                  <button
                    type="button"
                    className="btn coin small"
                    disabled={!!busy || !bal || (usdcUnits(wAmt) ?? 0n) <= 0n || (usdcUnits(wAmt) ?? 0n) > bal.usdc}
                    onClick={() => {
                      const amount = usdcUnits(wAmt);
                      if (amount && amount > 0n) void tx('Withdraw', 'withdraw', [USDC, amount], () => setWAmt(''));
                    }}
                  >
                    {busy === 'Withdraw' ? <><Spinner /> Withdrawing</> : `Withdraw to ${short(bal?.owner)}`}
                  </button>
                </div>
                <span className="hint">Works even while the wallet is frozen.</span>
              </div>
            ) : (
              <p className="muted">Connect the owner wallet to withdraw.</p>
            )}
          </Panel>

          <Panel title="History" sub="Every rule change and payment, read from the chain.">
            {w.history.length === 0 ? (
              <p className="muted">No events yet.</p>
            ) : (
              <ol className="hist">
                {w.history.slice(0, 40).map((h, i) => (
                  <li key={`${h.tx}-${i}`}>
                    <span>{(EVENT_TEXT[h.name] ?? (() => h.name))(h.args)}</span>
                    <a href={explorerTx(h.tx)} target="_blank" rel="noreferrer" className="muted">
                      {h.ts ? date(h.ts) : `block ${h.block}`}
                    </a>
                  </li>
                ))}
              </ol>
            )}
          </Panel>
        </div>
      )}
    </div>
  );
}
