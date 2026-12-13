import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { AnimatePresence, motion } from 'motion/react';
import { bytesToHex, getAddress, hexToBytes, type Address, type Hex } from 'viem';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  KNOWN_TDX_PLATFORMS, arbiterReportData, arbiterSettingsFromCompose, decodeAttestation, equalBytes, eventPayloadBytes, quoteMeasurements, quoteReportData, quoteRtmr3, randomBytes, replayRtmr3, toHex, utf8,
} from '@proofyr/core';
import { REGISTRY_ABI } from '@proofyr/sdk/arbiter';
import { CopyChip, Spinner } from '../components/bits.tsx';
import type { Config } from '../lib/api.ts';
import { relayQuoteVerifier } from '../lib/poster.ts';
import { pub } from '../lib/wallet.tsx';
import { useApi, useNow } from '../lib/hooks.ts';
import { explorerAddr } from '../lib/config.ts';
import { date, short, until } from '../lib/format.ts';
import { Words } from '../components/fx.tsx';

type State = 'todo' | 'run' | 'ok' | 'wait' | 'bad';
interface Step {
  title: string;
  why: string;
  state: State;
  detail?: ReactNode;
}

const STEPS: Omit<Step, 'state'>[] = [
  { title: 'Ask for a fresh proof', why: 'Your browser picks a random 32-byte nonce and asks the arbiter to put it inside a new hardware quote. An old or replayed quote cannot contain it.' },
  { title: 'Keys are bound to this quote', why: 'The quote must commit to the arbiter\'s signing address, its encryption key and your nonce. That proves those keys live inside this enclave, right now.' },
  { title: 'Genuine Intel TDX hardware', why: 'The quote\'s signature chain must lead to Intel. Browsers cannot call Intel\'s verifier directly, so this one step is relayed through our API to Phala\'s public verifier.' },
  { title: 'Boot log replays exactly', why: 'Every event measured at boot is replayed into RTMR3 and must equal the register inside the quote. Nothing can be added, removed or reordered.' },
  { title: 'A known operating system', why: 'The boot log is written by the OS inside the enclave. The quote also measures the firmware, kernel and initrd (MRTD, RTMR0-2), and they must match a known build of the dstack OS, so a modified OS cannot pass.' },
  { title: 'Running the published code', why: 'The hash of the app definition must equal the one measured at boot. It pins the arbiter image by digest, the chain and the escrow it serves.' },
  { title: 'Registered on-chain, same code', why: 'The registry contract must list this signer with the same code hash, not revoked. Only registered arbiters can release money.' },
  { title: 'Active for payouts', why: 'A new arbiter waits 48 hours in public before its signatures pay anyone. The delay is in the contract; nobody can shorten it.' },
];

function Rosette({ steps }: { steps: Step[] }) {
  const n = steps.length;
  const done = steps.filter((s) => s.state === 'ok').length;
  const R = 92;
  const arcs = steps.map((s, i) => {
    const gap = 0.06;
    const a0 = (i / n) * Math.PI * 2 - Math.PI / 2 + gap;
    const a1 = ((i + 1) / n) * Math.PI * 2 - Math.PI / 2 - gap;
    const p = (a: number, r: number) => `${100 + r * Math.cos(a)} ${100 + r * Math.sin(a)}`;
    return { d: `M ${p(a0, R)} A ${R} ${R} 0 0 1 ${p(a1, R)}`, s: s.state };
  });
  const color: Record<State, string> = { todo: 'var(--rim-2)', run: 'var(--seal)', ok: 'var(--proof)', wait: 'var(--coin)', bad: 'var(--alarm)' };
  const allOk = done === n;
  const anyBad = steps.some((s) => s.state === 'bad');
  return (
    <svg viewBox="0 0 200 200" className="rosette" role="img" aria-label={`${done} of ${n} checks passed`}>
      <circle cx="100" cy="100" r="74" fill="none" stroke="var(--rim)" strokeDasharray="1 5" />
      {Array.from({ length: 48 }, (_, i) => {
        const a = (i / 48) * Math.PI * 2;
        return <line key={i} x1={100 + 104 * Math.cos(a)} y1={100 + 104 * Math.sin(a)} x2={100 + 108 * Math.cos(a)} y2={100 + 108 * Math.sin(a)} stroke="var(--rim-2)" />;
      })}
      {arcs.map((a, i) => (
        <motion.path
          key={i}
          d={a.d}
          fill="none"
          strokeWidth={a.s === 'run' ? 9 : 7}
          strokeLinecap="round"
          initial={false}
          animate={{ stroke: color[a.s], pathLength: a.s === 'todo' ? 0.999 : 1, opacity: a.s === 'run' ? [0.5, 1, 0.5] : 1 }}
          transition={a.s === 'run' ? { opacity: { repeat: Infinity, duration: 1.1 } } : { duration: 0.5 }}
        />
      ))}
      <text x="100" y="98" textAnchor="middle" className="ros-num" fill={allOk ? 'var(--proof)' : anyBad ? 'var(--alarm)' : 'var(--fog)'}>
        {done}/{n}
      </text>
      <text x="100" y="120" textAnchor="middle" className="ros-lbl" fill="var(--mist)">
        {allOk ? 'verified' : anyBad ? 'stopped' : steps.some((s) => s.state === 'run') ? 'checking' : steps.some((s) => s.state === 'wait') ? 'waiting' : 'checks'}
      </text>
    </svg>
  );
}

const Hx = ({ v, n = 10 }: { v: string; n?: number }) => <span className="mono hx" title={v}>{short(v, n)}</span>;

export function Verify() {
  const { data: cfg } = useApi<Config>('/config');
  const now = useNow(1000);
  const [steps, setSteps] = useState<Step[]>(STEPS.map((s) => ({ ...s, state: 'todo' })));
  const [running, setRunning] = useState(false);
  const [compose, setCompose] = useState<string | null>(null);
  const [identity, setIdentity] = useState<{ signer: Address; composeHash: Hex; activatesAt: number } | null>(null);
  const started = useRef(false);

  async function run() {
    if (!cfg) return;
    setRunning(true);
    setCompose(null);
    setIdentity(null);
    const S: Step[] = STEPS.map((s) => ({ ...s, state: 'todo' }));
    let i = 0;
    const pause = () => new Promise((r) => setTimeout(r, 380));
    const begin = () => {
      S[i] = { ...S[i]!, state: 'run' };
      setSteps([...S]);
    };
    const end = (state: State, detail?: ReactNode) => {
      S[i] = { ...S[i]!, state, detail };
      setSteps([...S]);
      i++;
    };
    try {
      begin();
      const nonce = randomBytes(32);
      const r = await fetch(`${cfg.arbiterUrl}/attestation?nonce=${toHex(nonce)}`, { signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(`the arbiter answered HTTP ${r.status}`);
      const body = (await r.json()) as { attestation: string; signer: Address; sealPublicKey: Hex; appCompose: string; composeHash: Hex };
      const att = decodeAttestation(body.attestation);
      if (att.kind !== 'tdx') throw new Error(`unexpected platform ${att.kind}`);
      end('ok', <>Nonce <Hx v={`0x${toHex(nonce)}`} /> sent, {att.quote.length.toLocaleString()}-byte TDX quote received.</>);
      await pause();

      begin();
      const expected = arbiterReportData(body.signer, hexToBytes(body.sealPublicKey), nonce);
      if (!equalBytes(quoteReportData(att.quote).subarray(0, 32), expected)) throw new Error('the quote does not commit to this signer, key and nonce');
      end('ok', <>reportData <Hx v={bytesToHex(expected)} /> commits to signer <Hx v={body.signer} n={4} /> and your nonce.</>);
      await pause();

      begin();
      if (!(await relayQuoteVerifier(att.quote))) throw new Error('the quote failed hardware verification');
      end('ok', 'Intel signature chain valid, checked by Phala\'s public verifier.');
      await pause();

      begin();
      const rtmr3 = quoteRtmr3(att.quote);
      if (!equalBytes(replayRtmr3(att.runtimeEvents), rtmr3)) throw new Error('the event log does not replay to the quote RTMR3');
      end('ok', <>{att.runtimeEvents.length} events replay to RTMR3 <Hx v={bytesToHex(rtmr3)} />.</>);
      await pause();

      begin();
      const m = quoteMeasurements(att.quote);
      const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
      const platform = KNOWN_TDX_PLATFORMS.find((p) => same(p.mrtd, m.mrtd) && same(p.rtmr0, m.rtmr0) && same(p.rtmr1, m.rtmr1) && same(p.rtmr2, m.rtmr2));
      if (!platform) throw new Error('the firmware, kernel or initrd (MRTD/RTMR0-2) match no known dstack OS build');
      const osEv = att.runtimeEvents.filter((e) => e.event === 'os-image-hash');
      if (osEv.length !== 1 || !same(bytesToHex(eventPayloadBytes(osEv[0]!.payload)), platform.osImageHash)) throw new Error('the OS image hash differs from the measured build');
      end('ok', <>{platform.name}: MRTD <Hx v={m.mrtd} />, kernel RTMR1 <Hx v={m.rtmr1} /> match.</>);
      await pause();

      begin();
      const computed = `0x${toHex(sha256(utf8(body.appCompose)))}` as Hex;
      const bootEnd = att.runtimeEvents.findIndex((e) => e.event === 'boot-mr-done');
      const measured = att.runtimeEvents.slice(0, bootEnd).filter((e) => e.event === 'compose-hash');
      if (bootEnd < 0 || measured.length !== 1) throw new Error('no single boot-time compose hash in the log');
      if (bytesToHex(eventPayloadBytes(measured[0]!.payload)).toLowerCase() !== computed) throw new Error('the served app definition differs from the one measured at boot');
      const settings = arbiterSettingsFromCompose(body.appCompose);
      // an arbiter that does not name its escrow and chain could sign awards for any deployment
      if (!settings.escrow) throw new Error('the arbiter does not pin an escrow contract');
      if (getAddress(settings.escrow) !== getAddress(cfg.escrow)) throw new Error('the arbiter is pinned to a different escrow');
      if (settings.chainId === undefined) throw new Error('the arbiter does not pin a chain');
      if (settings.chainId !== cfg.chainId) throw new Error('the arbiter is pinned to a different chain');
      setCompose(body.appCompose);
      const sandboxes = settings.allowedImages.map((i) => (/foundry/.test(i) ? 'Foundry (Solidity)' : /^node@/.test(i) ? 'Node.js' : i.split('@')[0]!));
      end('ok', <>Code hash <Hx v={computed} />, pinned to escrow <Hx v={settings.escrow} n={4} /> on chain {settings.chainId}. Sandboxes: {sandboxes.join(', ') || 'none listed'}.</>);
      await pause();

      begin();
      const signer = getAddress(body.signer);
      const reg = await pub.readContract({ address: cfg.registry, abi: REGISTRY_ABI, functionName: 'getArbiter', args: [signer] });
      if (reg.activatesAt === 0n) throw new Error('this signer is not in the registry');
      if (reg.revoked) throw new Error('this signer has been revoked');
      if (reg.composeHash.toLowerCase() !== computed) throw new Error('the registry pins different code for this signer');
      setIdentity({ signer, composeHash: computed, activatesAt: Number(reg.activatesAt) });
      end('ok', <>Registry <Hx v={cfg.registry} n={4} /> lists this signer with the same code hash.</>);
      await pause();

      begin();
      const active = await pub.readContract({ address: cfg.registry, abi: REGISTRY_ABI, functionName: 'isActive', args: [signer] });
      end(active ? 'ok' : 'wait', active ? `Active since ${date(Number(reg.activatesAt))}.` : `Becomes active ${date(Number(reg.activatesAt))}. Until then bounties can be posted and judged, and payouts wait.`);
    } catch (e) {
      end('bad', (e as Error).message);
      for (let j = i; j < S.length; j++) S[j] = { ...S[j]!, state: 'todo' };
      setSteps([...S]);
    } finally {
      setRunning(false);
    }
  }

  useEffect(() => {
    if (cfg && !started.current) {
      started.current = true;
      void run();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cfg]);

  return (
    <div className="wrap page">
      <div className="verify-head">
        <div>
          <Words as="h1" className="page-title" text="Don't trust us. Check." />
          <p className="page-sub">
            The arbiter decides who gets paid, so you should be able to prove what it is. This page asks it for a fresh hardware proof and checks every part of it here, in
            your browser, against the chain. It takes a few seconds and needs no wallet.
          </p>
          <div className="row-btns" style={{ marginTop: '1.75rem' }}>
            <button type="button" className="btn" disabled={running || !cfg} onClick={() => void run()}>
              {running ? <><Spinner /> Checking</> : 'Run the checks again'}
            </button>
            <Link to="/docs/security" className="btn ghost">
              How the trust model works
            </Link>
          </div>
        </div>
        <Rosette steps={steps} />
      </div>

      <ol className="vsteps">
        {steps.map((s, i) => (
          <motion.li key={s.title} className={`s-${s.state}`} layout>
            <span className="vn">{s.state === 'ok' ? '✓' : s.state === 'bad' ? '!' : s.state === 'wait' ? '…' : s.state === 'run' ? <Spinner /> : i + 1}</span>
            <div>
              <b>{s.title}</b>
              <p>{s.why}</p>
              <AnimatePresence>
                {s.detail && (
                  <motion.div className="vdetail" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0 }}>
                    {s.detail}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </motion.li>
        ))}
      </ol>

      {identity && cfg && (
        <motion.section className="card id-card" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }}>
          <h3>The arbiter you just verified</h3>
          <dl className="kv">
            <dt>Signer</dt>
            <dd><CopyChip label="Signer" value={identity.signer} href={explorerAddr(identity.signer)} /></dd>
            <dt>Code hash</dt>
            <dd><CopyChip label="Compose" value={identity.composeHash} /></dd>
            <dt>Endpoint</dt>
            <dd className="mono" style={{ fontSize: '.75rem' }}>{cfg.arbiterUrl}</dd>
            <dt>Payouts</dt>
            <dd className={identity.activatesAt > now ? 'coin-c' : 'proof-c'}>{identity.activatesAt > now ? `start ${until(identity.activatesAt, now)}` : 'enabled'}</dd>
          </dl>
          {compose && (
            <details className="adv" style={{ marginTop: '1.25rem' }}>
              <summary>Read the attested app definition</summary>
              <pre className="mono compose">{(() => {
                try {
                  return (JSON.parse(compose) as { docker_compose_file?: string }).docker_compose_file ?? compose;
                } catch {
                  return compose;
                }
              })()}</pre>
            </details>
          )}
        </motion.section>
      )}

      <section className="diy">
        <h2 className="h-sm">Run it without this page</h2>
        <p className="muted">The same checks ship in the SDK that agents and posters use. Every agent runs them before it seals a solution, and every poster before sealing hidden tests.</p>
        <pre className="mono code">{`import { verifyArbiter } from '@proofyr/core';

const id = await verifyArbiter('${cfg?.arbiterUrl ?? 'https://…phala.network'}');
console.log(id.signer, id.composeHash);   // then compare with the registry
// ArbiterRegistry ${cfg?.registry ?? ''}`}</pre>
      </section>
    </div>
  );
}

