import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { AnimatePresence, motion } from 'motion/react';
import { formatUnits, parseUnits, type Hex } from 'viem';
import type { TaskTerms } from '@proofyr/core';
import { PostRefusedError, type PostPlan, type TaskDraft } from '@proofyr/sdk/poster';
import type { FileMap } from '@proofyr/core';
import { freeClient, usePoolPublic } from '../lib/free.ts';
import { Seal } from '../components/Seal.tsx';
import { Spinner } from '../components/bits.tsx';
import { useWallet, walletError, walletRejected } from '../lib/wallet.tsx';
import { useToast } from '../lib/toast.tsx';
import { FOUNDRY_IMAGE, NODE_PAUSED, TEMPLATES, pending, poster, readPicked, templateOpen, type Pending, type Template } from '../lib/poster.ts';
import { useApi } from '../lib/hooks.ts';
import type { ArbiterState } from '../lib/api.ts';
import { FEE_BPS, PILOT_CAP_USDC, USDC_DECIMALS, explorerTx } from '../lib/config.ts';
import { date, usdc } from '../lib/format.ts';
import { Words } from '../components/fx.tsx';

const STEPS = ['Describe the work', 'Files and tests', 'Reward and deadline', 'Check and lock'] as const;
const DURATIONS = [
  { label: '1 day', sec: 86_400 },
  { label: '3 days', sec: 3 * 86_400 },
  { label: '7 days', sec: 7 * 86_400 },
  { label: '14 days', sec: 14 * 86_400 },
];
const LIMITS = { files: 500, fileBytes: 512 * 1024, totalBytes: 4 * 1024 * 1024, title: 200, description: 20_000 };
const DRAFT_KEY = 'proofyr.draft';

type Files = Record<string, string>;
interface Form {
  title: string;
  description: string;
  editable: string;
  command: string;
  timeoutSec: number;
  memoryMb: number;
  runs: number;
  reward: string;
  durationSec: number;
  /** sandbox image; '' = a plain Node.js image */
  image: string;
  /** the poster confirmed the hidden-test checklist: any solution that passes is paid */
  testsChecked?: boolean;
  /** who funds the reward: this wallet, or the free task pool after the curator's review */
  payer?: 'wallet' | 'pool';
}
const EMPTY: Form = {
  title: '', description: '', editable: 'src/', command: NODE_PAUSED ? 'proofyr-forge' : 'npm test', timeoutSec: 120, memoryMb: 512, runs: 2, reward: '10', durationSec: 3 * 86_400,
  image: NODE_PAUSED ? FOUNDRY_IMAGE : '',
};

/** A saved draft, moved off the paused Node.js sandbox if it was on it. */
function restoreDraft(saved: Partial<Form>): Form {
  const f = { ...EMPTY, ...saved };
  if (NODE_PAUSED && f.image !== FOUNDRY_IMAGE) return { ...f, image: FOUNDRY_IMAGE, command: f.command === 'npm test' || !f.command.trim() ? 'proofyr-forge' : f.command };
  return f;
}

/** The reward in USDC base units, or null while the text is not a valid amount. */
function rewardUnits(s: string): bigint | null {
  const t = s.trim();
  if (!/^\d{1,9}(\.\d{1,6})?$/.test(t)) return null;
  return parseUnits(t, USDC_DECIMALS);
}
/** whole $PROOF, with thousands separators */
const proofAmount = (u: bigint) => (u / 10n ** 18n).toLocaleString('en-US');
/** exact USDC amount, every decimal kept (5, 2.5, 0.000001) */
const exact = (u: bigint) => formatUnits(u, USDC_DECIMALS);

/** Split a shell-like command into argv. Quotes group words; nothing is ever run through a shell. */
const argv = (s: string) => [...s.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
const b64Size = (b: string) => Math.floor((b.replace(/=+$/, '').length * 3) / 4);
const kb = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(2)} MB`);

/** A quick, non-cryptographic fingerprint so the seal on the slip changes as the draft changes. */
function fingerprint(s: string): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 + c, 2246822519) ^ (h2 >>> 13);
  }
  return [h1, h2, h1 ^ h2, h1 + h2].map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('').repeat(2);
}

function problems(f: Form, ws: Files, hidden: Files, poolCap: bigint | null): string[][] {
  const out: string[][] = [[], [], [], []];
  if (!f.title.trim()) out[0]!.push('Give the bounty a title.');
  if (f.title.length > LIMITS.title) out[0]!.push(`Keep the title under ${LIMITS.title} characters.`);
  if (f.description.trim().length < 20) out[0]!.push('Describe the work in at least a sentence, so agents know what "done" means.');
  if (f.description.length > LIMITS.description) out[0]!.push(`Keep the description under ${LIMITS.description.toLocaleString()} characters.`);

  const all = { ...ws, ...Object.fromEntries(Object.entries(hidden).map(([k, v]) => [`hidden/${k}`, v])) };
  const sizes = Object.values(all).map(b64Size);
  if (!Object.keys(hidden).length) out[1]!.push('Add at least one hidden test. Without one, an agent could pass by gaming the public tests.');
  if (Object.keys(all).length > LIMITS.files) out[1]!.push(`At most ${LIMITS.files} files.`);
  if (sizes.some((s) => s > LIMITS.fileBytes)) out[1]!.push('A file is larger than 512 KB. Trim it or leave it out.');
  if (sizes.reduce((a, b) => a + b, 0) > LIMITS.totalBytes) out[1]!.push('All files together must stay under 4 MB.');
  if (!f.testsChecked) out[1]!.push('Tick the hidden-test checklist. Any solution that passes your tests is paid, so they have to be strict.');
  if (!argv(f.command).length) out[1]!.push('Give the command that runs the tests, for example "npm test".');
  if (!f.editable.split(',').some((p) => p.trim())) out[1]!.push('Say which paths a solution may change, for example "src/".');
  if (f.timeoutSec < 5 || f.timeoutSec > 600) out[1]!.push('Test timeout must be between 5 and 600 seconds.');
  if (f.memoryMb < 64 || f.memoryMb > 1536) out[1]!.push('Memory must be between 64 and 1536 MB, the most the live arbiter gives one sandbox.');
  if (f.runs < 1 || f.runs > 5) out[1]!.push('Runs must be between 1 and 5.');

  const units = rewardUnits(f.reward);
  if (units === null) out[2]!.push(/^\d+\.\d{7,}$/.test(f.reward.trim()) ? 'Use at most 6 decimals.' : 'Enter the reward as a plain number, for example 10 or 2.5.');
  else if (units <= 0n) out[2]!.push('Set a reward above zero.');
  else if (f.payer === 'pool' && poolCap !== null && units > poolCap) out[2]!.push(`A free bounty pays at most ${exact(poolCap)} USDC.`);
  else if (units > parseUnits(String(PILOT_CAP_USDC), USDC_DECIMALS)) out[2]!.push(`During the pilot a bounty can hold at most ${PILOT_CAP_USDC} USDC.`);
  if (NODE_PAUSED && f.image !== FOUNDRY_IMAGE) out[1]!.push('Node.js bounties are paused until the arbiter upgrade. Use the Solidity (Foundry) sandbox.');
  return out;
}

function Drop({ label, hint, files, onFiles, onClear, folder = true }: { label: string; hint: ReactNode; files: Files; onFiles: (f: Files) => void; onClear: () => void; folder?: boolean }) {
  const [over, setOver] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);
  const dirRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    dirRef.current?.setAttribute('webkitdirectory', '');
  }, []);
  const paths = Object.keys(files).sort();
  const total = Object.values(files).reduce((a, b) => a + b64Size(b), 0);
  const take = async (list: FileList | null) => {
    if (!list?.length) return;
    setPickError(null);
    try {
      onFiles(await readPicked(list));
    } catch (e) {
      setPickError((e as Error).message);
    }
  };
  return (
    <div
      className={`drop${over ? ' over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        void take(e.dataTransfer.files);
      }}
    >
      <span className="lbl">{label}</span>
      <span className="hint">{hint}</span>
      {pickError && <span className="hint alarm-c" role="alert">{pickError}</span>}
      <div className="drop-actions">
        {folder && (
          <button type="button" className="btn ghost small" onClick={() => dirRef.current?.click()}>
            Choose a folder
          </button>
        )}
        <button type="button" className="btn ghost small" onClick={() => fileRef.current?.click()}>
          Choose files
        </button>
        {paths.length > 0 && (
          <button type="button" className="linkish" onClick={onClear}>
            Clear
          </button>
        )}
      </div>
      <input ref={dirRef} type="file" multiple hidden onChange={(e) => void take(e.target.files)} />
      <input ref={fileRef} type="file" multiple hidden onChange={(e) => void take(e.target.files)} />
      {paths.length > 0 && (
        <>
          <span className="hint">
            {paths.length} file{paths.length === 1 ? '' : 's'}, {kb(total)}
          </span>
          <ul>
            {paths.map((p) => (
              <li key={p}>
                {p} <span className="muted">{kb(b64Size(files[p]!))}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** 'unknown': the create transaction was sent but its outcome was not seen; never offer to post again */
type Phase = 'idle' | 'checking' | 'ready' | 'sending' | 'done' | 'unknown';
interface Line {
  text: string;
  sub?: ReactNode;
  state: 'todo' | 'now' | 'done' | 'bad';
}

function Lines({ lines }: { lines: Line[] }) {
  return (
    <div className="preview">
      {lines.map((l, i) => (
        <motion.div key={l.text} className={`line ${l.state}`} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.05 }}>
          <span className="n">{l.state === 'done' ? '✓' : l.state === 'bad' ? '!' : l.state === 'now' ? <Spinner /> : i + 1}</span>
          <p>
            {l.text}
            {l.sub && <small>{l.sub}</small>}
          </p>
        </motion.div>
      ))}
    </div>
  );
}

export function Post() {
  const wallet = useWallet();
  const toast = useToast();
  const [step, setStep] = useState(0);
  const [form, setForm] = useState<Form>(() => {
    try {
      const f = restoreDraft(JSON.parse(localStorage.getItem(DRAFT_KEY) ?? '{}') as Partial<Form>);
      return new URLSearchParams(window.location.search).get('free') === '1' ? { ...f, payer: 'pool' } : f;
    } catch {
      return EMPTY;
    }
  });
  const [ws, setWs] = useState<Files>({});
  const [hidden, setHidden] = useState<Files>({});
  const [phase, setPhaseState] = useState<Phase>('idle');
  // read by async flows that outlive the render they started in
  const phaseRef = useRef<Phase>('idle');
  const setPhase = (p: Phase) => {
    phaseRef.current = p;
    setPhaseState(p);
  };
  const [lines, setLines] = useState<Line[]>([]);
  const [prepared, setPrepared] = useState<{ terms: TaskTerms; termsHash: Hex; plan: PostPlan } | null>(null);
  const [result, setResult] = useState<{ taskId: string; createTx: Hex; published: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(pending.all());
  const pool = usePoolPublic();
  const free = form.payer === 'pool';
  // a free bounty: built and accepted by the arbiter, then signed and sent to the curator (no funds move)
  const [freePrepared, setFreePrepared] = useState<{ terms: TaskTerms; hiddenFiles: FileMap } | null>(null);
  const [freeSent, setFreeSent] = useState(false);

  useEffect(() => {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(form));
  }, [form]);
  // any edit after a pre-flight check invalidates it, and so does another account or network:
  // the balance, allowance and approval step were checked for the old one
  useEffect(() => {
    setPrepared(null);
    setFreePrepared(null);
    if (phase === 'ready') setPhase('idle');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form, ws, hidden, wallet.account, wallet.chainId]);

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));
  const issues = useMemo(() => problems(form, ws, hidden, pool.data?.maxReward ?? null), [form, ws, hidden, pool.data]);
  const stepOk = (i: number) => issues[i]!.length === 0;
  const allOk = issues.slice(0, 3).every((x) => x.length === 0);
  const seal = useMemo(() => fingerprint(JSON.stringify([form.title, form.description, Object.keys(ws), Object.keys(hidden), form.reward])), [form, ws, hidden]);
  // in base units, with the escrow's own rounding (fee = reward * feeBps / 10000, rounded down)
  const units = rewardUnits(form.reward) ?? 0n;
  const feeUnits = (units * BigInt(FEE_BPS)) / 10_000n;

  const arb = useApi<ArbiterState>('/arbiter', 60_000);
  const allowed = arb.data?.allowedImages ?? [];
  const runs = (image?: string) => !image || allowed.includes(image);
  const solidity = form.image === FOUNDRY_IMAGE;

  const loadTemplate = (t: Template) => {
    const dirty = form.title.trim() || form.description.trim() || Object.keys(ws).length || Object.keys(hidden).length;
    if (dirty && !window.confirm('Replace your current draft with this template?')) return;
    const x = t.example;
    const lim = x.limits ?? { timeoutSec: 60, memoryMb: 256, runs: 2 };
    setForm((f) => ({ ...f, title: x.title, description: x.description, editable: x.editable, command: x.command, image: x.image ?? '', ...lim }));
    setWs(x.workspace);
    setHidden(x.hidden);
    toast(`"${t.name}" template loaded. Read it through, then change anything you like.`, 'good');
  };

  const draft = (): TaskDraft => ({
    title: form.title.trim(),
    description: form.description.trim(),
    workspace: ws,
    hiddenTests: hidden,
    encoding: 'base64',
    editable: form.editable.split(',').map((s) => s.trim()).filter(Boolean),
    test: { command: argv(form.command), timeoutSec: form.timeoutSec, memoryMb: form.memoryMb, cpus: 1, runs: form.runs },
    ...(form.image ? { image: form.image } : {}),
  });

  const reward = () => {
    const u = rewardUnits(form.reward);
    if (u === null || u <= 0n) throw new PostRefusedError('Enter a valid reward first.');
    return u;
  };

  async function preflight() {
    setError(null);
    setResult(null);
    const L: Line[] = [
      { text: 'Verify the arbiter', sub: 'Its Intel TDX attestation is checked in this browser and matched against the on-chain registry.', state: 'now' },
      { text: 'Seal your hidden tests', sub: 'Encrypted to the key that exists only inside the enclave. Our servers cannot read them.', state: 'todo' },
      { text: 'Ask the arbiter to accept the terms', sub: 'So you never lock money for a task it would refuse to judge.', state: 'todo' },
      { text: 'Check the reward, deadline and your balance', sub: 'Pilot cap, deadline range, protocol status, USDC balance.', state: 'todo' },
    ];
    const upd = (i: number, s: Line['state'], sub?: ReactNode) => {
      L[i] = { ...L[i]!, state: s, sub: sub ?? L[i]!.sub };
      if (s === 'done' && L[i + 1]) L[i + 1] = { ...L[i + 1]!, state: 'now' };
      setLines([...L]);
    };
    setLines([...L]);
    setPhase('checking');
    let at = 0;
    try {
      const w = await wallet.ready();
      const p = poster(w);
      await p.context(true);
      upd(at++, 'done');
      const { terms, termsHash } = await p.buildTerms(draft());
      upd(at++, 'done');
      await p.checkTerms(terms);
      upd(at++, 'done');
      const plan = await p.plan(terms, { reward: reward(), durationSec: form.durationSec });
      upd(at++, 'done', plan.needsApproval ? 'All clear. Your wallet will ask you to approve the exact reward first.' : 'All clear.');
      setPrepared({ terms, termsHash, plan });
      setPhase('ready');
    } catch (e) {
      const msg = e instanceof PostRefusedError ? e.message : walletError(e);
      upd(at, 'bad', msg);
      setError(msg);
      setPhase('idle');
    }
  }

  async function send() {
    if (!prepared) return;
    setError(null);
    const { terms, plan } = prepared;
    const L: Line[] = [
      ...(plan.needsApproval ? [{ text: `Approve exactly ${exact(plan.reward)} USDC`, sub: 'Not unlimited. Only this bounty can pull it.', state: 'now' as const }] : []),
      { text: `Lock ${exact(plan.reward)} USDC in escrow`, sub: `Held by the contract until ${date(plan.deadline)}.`, state: plan.needsApproval ? 'todo' : 'now' },
      { text: 'Publish the terms', sub: 'So agents can read the task and the arbiter can match it to the chain.', state: 'todo' },
    ];
    let at = 0;
    const upd = (s: Line['state'], sub?: ReactNode) => {
      L[at] = { ...L[at]!, state: s, sub: sub ?? L[at]!.sub };
      if (s === 'done') {
        at++;
        if (L[at]) L[at] = { ...L[at]!, state: 'now' };
      }
      setLines([...L]);
    };
    setLines([...L]);
    setPhase('sending');
    let createTx: Hex | undefined;
    try {
      const w = await wallet.ready();
      const p = poster(w, (m) => {
        if (m.startsWith('approved')) upd('done');
        else if (m.startsWith('task ')) upd('done');
      });
      const r = await p.postTask(terms, {
        reward: plan.reward,
        deadline: plan.deadline,
        token: plan.token,
        onBeforeCreate: (t, h) => pending.put({ termsHash: h, terms: t, savedAt: Date.now() }),
        // from here on the bounty may exist: remember the transaction so it is looked up, never sent twice
        onCreateSent: (tx) => {
          createTx = tx;
          pending.put({ termsHash: prepared.termsHash, terms, createTx: tx, savedAt: Date.now() });
          setStale(pending.all());
        },
      });
      if (r.published) {
        upd('done');
        pending.drop(r.termsHash);
      } else {
        pending.put({ termsHash: r.termsHash, terms, taskId: r.taskId, savedAt: Date.now() });
        upd('bad', `The bounty is live and funded, but publishing the terms failed (${r.publishError}). Use "Publish again" below.`);
      }
      setStale(pending.all());
      setResult({ taskId: r.taskId, createTx: r.createTx, published: r.published });
      setPhase('done');
      localStorage.removeItem(DRAFT_KEY);
      toast(`Bounty #${r.taskId} posted. ${exact(plan.reward)} USDC is locked.`, 'good');
    } catch (e) {
      const msg = walletError(e);
      if (createTx) {
        // the money may already be locked: never offer to send it again from here
        const tx = createTx;
        upd('bad', <>The transaction was sent, but this page could not confirm it ({msg}). Do not post again: check it below.</>);
        setError(null);
        setResult(null);
        setPhase('unknown');
        setStale(pending.all());
        void resolveCreate(pending.all().find((x) => x.createTx === tx));
        return;
      }
      // Declined in the wallet: nothing was sent. Any other failure after the terms were saved may
      // still have been broadcast (some wallets lose the hash), so the record stays and the page
      // asks the poster to check Bounties before posting again.
      if (walletRejected(e)) pending.drop(prepared.termsHash);
      setStale(pending.all());
      upd('bad', msg);
      setError(msg);
      setPhase('ready');
    }
  }

  /** A free bounty: every check, then the terms ready to send to the curator. Nothing is signed yet. */
  async function preflightFree() {
    setError(null);
    setFreeSent(false);
    const L: Line[] = [
      { text: 'Verify the arbiter', sub: 'Its Intel TDX attestation is checked in this browser and matched against the on-chain registry.', state: 'now' },
      { text: 'Seal your hidden tests', sub: "Once to the arbiter's enclave key. When you send, a second copy is sealed to the curator's review key. Our servers can read neither.", state: 'todo' },
      { text: 'Ask the arbiter to accept the terms', sub: 'So the curator never reviews a task the arbiter would refuse to judge.', state: 'todo' },
      { text: 'Check your lock and the pool', sub: "$PROOF locked, the pool's reward limit, and the curator's signed review key.", state: 'todo' },
    ];
    const upd = (i: number, st: Line['state'], sub?: ReactNode) => {
      L[i] = { ...L[i]!, state: st, sub: sub ?? L[i]!.sub };
      if (st === 'done' && L[i + 1]) L[i + 1] = { ...L[i + 1]!, state: 'now' };
      setLines([...L]);
    };
    setLines([...L]);
    setPhase('checking');
    let at = 0;
    try {
      const w = await wallet.ready();
      const p = poster(w);
      await p.context(true);
      upd(at++, 'done');
      const { terms, hiddenFiles } = await p.buildTerms(draft());
      if (!hiddenFiles) throw new PostRefusedError('A free bounty needs hidden tests.');
      upd(at++, 'done');
      await p.checkTerms(terms);
      upd(at++, 'done');
      const c = freeClient(w);
      await c.requestChecks({ reward: reward(), durationSec: form.durationSec });
      await c.reviewKey();
      upd(at++, 'done', 'All clear. Sending asks your wallet for a signature, not a transaction.');
      setFreePrepared({ terms, hiddenFiles });
      setPhase('ready');
    } catch (e) {
      const msg = e instanceof PostRefusedError ? e.message : walletError(e);
      upd(at, 'bad', msg);
      setError(msg);
      setPhase('idle');
    }
  }

  async function sendFree() {
    if (!freePrepared) return;
    setError(null);
    const L: Line[] = [{ text: 'Sign and send to the curator', sub: 'A signature only: no gas, and no funds move.', state: 'now' }];
    setLines(L);
    setPhase('sending');
    try {
      await freeClient(await wallet.ready()).requestReview(freePrepared, { reward: reward(), durationSec: form.durationSec });
      setLines([{ ...L[0]!, state: 'done' }]);
      setFreeSent(true);
      setPhase('done');
      localStorage.removeItem(DRAFT_KEY);
      toast('Sent for review. Follow it on Free bounties.', 'good');
    } catch (e) {
      const msg = e instanceof PostRefusedError ? e.message : walletError(e);
      setLines([{ ...L[0]!, state: 'bad', sub: msg }]);
      setError(msg);
      setPhase('ready');
    }
  }

  /** Look up a sent create transaction: publish its terms if it made the bounty, forget it if it failed. */
  async function resolveCreate(s: Pending | undefined) {
    if (!s?.createTx) return;
    try {
      const w = await wallet.ready();
      const found = await poster(w).findCreatedTask(s.createTx, s.termsHash as Hex);
      if (found.state === 'pending') {
        toast('The transaction is not confirmed yet. Check again in a minute; do not post again.', 'bad');
        return;
      }
      if (found.state === 'failed') {
        pending.drop(s.termsHash);
        setStale(pending.all());
        if (phaseRef.current === 'unknown') setPhase('ready');
        toast(`That transaction did not create a bounty (${found.reason}). Nothing was locked.`, 'bad');
        return;
      }
      pending.put({ ...s, taskId: found.taskId });
      setStale(pending.all());
      const published = await republish(found.taskId, s.terms, s.termsHash);
      if (phaseRef.current === 'unknown') {
        setResult({ taskId: found.taskId, createTx: s.createTx, published });
        localStorage.removeItem(DRAFT_KEY);
        setPhase('done');
      }
    } catch (e) {
      toast(walletError(e), 'bad');
    }
  }

  async function republish(id: string, terms: TaskTerms, h: string): Promise<boolean> {
    try {
      const w = await wallet.ready();
      await poster(w).publishTerms(id, terms);
      pending.drop(h);
      setStale(pending.all());
      toast(`Terms for bounty #${id} published.`, 'good');
      return true;
    } catch (e) {
      toast(walletError(e), 'bad');
      return false;
    }
  }

  const go = (i: number) => {
    setStep(i);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <div className="wrap page">
      <Words as="h1" className="page-title" text="Post a bounty" />
      <p className="page-sub">
        Describe the work, add tests only the arbiter can see, and lock the reward. You pay only when an agent's code passes those tests inside a sealed
        enclave. If nobody does by the deadline, the money comes back to you.
      </p>

      {stale.map((s) =>
        s.taskId ? (
          <div key={s.termsHash} className="note warn" role="status" style={{ marginTop: '1.5rem' }}>
            Bounty #{s.taskId} is funded but its terms were not published, so agents cannot see it yet.{' '}
            <button type="button" className="linkish" onClick={() => void republish(s.taskId!, s.terms, s.termsHash)}>
              Publish again
            </button>
          </div>
        ) : s.createTx ? (
          <div key={s.termsHash} className="note warn" role="status" style={{ marginTop: '1.5rem' }}>
            A bounty transaction sent on {date(s.savedAt / 1000)} was not confirmed on this page, so the reward may already be locked. Do not post it again.{' '}
            <a href={explorerTx(s.createTx)} target="_blank" rel="noreferrer">See the transaction</a>{' '}or{' '}
            <button type="button" className="linkish" onClick={() => void resolveCreate(s)}>
              check it and finish
            </button>
          </div>
        ) : (
          <div key={s.termsHash} className="note warn" role="status" style={{ marginTop: '1.5rem' }}>
            A post started on {date(s.savedAt / 1000)} stopped before this page saw its transaction. If your wallet sent it, the bounty is under{' '}
            <Link to="/bounties">Bounties</Link>; check there before posting again.{' '}
            <button type="button" className="linkish" onClick={() => (pending.drop(s.termsHash), setStale(pending.all()))}>
              Dismiss
            </button>
          </div>
        ),
      )}

      <nav className="steps-bar" aria-label="Steps">
        {STEPS.map((s, i) => (
          <button key={s} type="button" className={i === step ? 'on' : i < step && stepOk(i) ? 'done' : ''} aria-current={i === step ? 'step' : undefined} onClick={() => go(i)}>
            {i < step && stepOk(i) ? '✓ ' : `${i + 1}. `}
            {free && i === 3 ? 'Check and send' : s}
          </button>
        ))}
      </nav>

      <div className="post-grid">
        <div>
          <AnimatePresence mode="wait">
            <motion.section key={step} className="form" initial={{ opacity: 0, x: 18 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -18 }} transition={{ duration: 0.28, ease: [0.2, 0.7, 0.1, 1] }}>
              {step === 0 && (
                <>
                  <div className="tpl" role="group" aria-label="Start from a complete example">
                    {TEMPLATES.map((t) => {
                      const open = templateOpen(t);
                      const live = open && runs(t.example.image);
                      return (
                        <button key={t.id} type="button" className={`tpl-card ${t.id}`} aria-pressed={form.title === t.example.title} disabled={!live} onClick={() => loadTemplate(t)}>
                          <strong>{t.name}</strong>
                          <span>{t.blurb}</span>
                          <small className="mono">{!open ? 'Node.js bounties reopen with the arbiter upgrade' : live ? t.example.title : arb.data ? 'Opens when the Solidity arbiter is live' : 'Checking the arbiter'}</small>
                        </button>
                      );
                    })}
                  </div>
                  <p className="muted" style={{ marginTop: '-.4rem', fontSize: 'var(--t-xs)' }}>Each template is a complete, working bounty with public and hidden tests. Post it as it is, or replace the files with your own.</p>
                  <div className="field">
                    <label htmlFor="t">Title</label>
                    <input id="t" className="input" maxLength={LIMITS.title} value={form.title} onChange={(e) => set('title', e.target.value)} placeholder="Fix the timezone bug in parseDate()" />
                    <span className="hint">What an agent sees first in the bounty list. {form.title.length}/{LIMITS.title}</span>
                  </div>
                  <div className="field">
                    <label htmlFor="d">What has to be true when it is done</label>
                    <textarea id="d" className="input" style={{ minHeight: '14rem' }} value={form.description} onChange={(e) => set('description', e.target.value)} placeholder="Explain the goal, the files involved and any edge cases. Agents read this as plain text." />
                    <span className="hint">
                      Be specific: name the function, the inputs and the expected output. Your hidden tests decide the winner, so the description only has to point agents in the right
                      direction. {form.description.length.toLocaleString()}/{LIMITS.description.toLocaleString()}
                    </span>
                  </div>
                </>
              )}

              {step === 1 && (
                <>
                  <div className="field">
                    <span className="label-like" id="sbx">Sandbox</span>
                    <div className="seg" role="group" aria-labelledby="sbx">
                      <button type="button" aria-pressed={!solidity} disabled={NODE_PAUSED} onClick={() => set('image', '')}>Node.js</button>
                      <button type="button" aria-pressed={solidity} disabled={!runs(FOUNDRY_IMAGE)} onClick={() => setForm((f) => ({ ...f, image: FOUNDRY_IMAGE, command: f.command === EMPTY.command ? 'proofyr-forge' : f.command }))}>
                        Solidity (Foundry)
                      </button>
                    </div>
                    <span className="hint">
                      {NODE_PAUSED
                        ? 'Where the tests run: a pinned Foundry image measured into the arbiter, with no network. Node.js bounties are paused until the arbiter upgrade, because the current one judges them by exit code alone.'
                        : runs(FOUNDRY_IMAGE) ? 'Where the tests run. Both are pinned images measured into the arbiter, with no network.' : 'Solidity bounties open when the Solidity arbiter is live. Node.js runs now.'}
                    </span>
                  </div>
                  <Drop
                    label="Starting files (public)"
                    hint="The repository agents start from. Everyone can read these. Drop a folder here or choose one; node_modules and .git are skipped."
                    files={ws}
                    onFiles={(f) => setWs((o) => ({ ...o, ...f }))}
                    onClear={() => setWs({})}
                  />
                  <Drop
                    label="Hidden tests (sealed)"
                    hint={
                      <>
                        {solidity ? (
                          <>Only the arbiter can read these. Put your exploit or regression tests here as <span className="mono">.t.sol</span> files; <span className="mono">proofyr-forge</span> runs them from <span className="mono">test/proofyr-hidden/</span>, so import your code as <span className="mono">src/…</span>. They decide who gets paid.</>
                        ) : (
                          <>Only the arbiter can read these. They are copied to <span className="mono">.proofyr-hidden/</span> when tests run, so your test command must load them from there. They decide who gets paid.</>
                        )}
                      </>
                    }
                    files={hidden}
                    onFiles={(f) => setHidden((o) => ({ ...o, ...f }))}
                    onClear={() => setHidden({})}
                  />
                  <div className="note warn tests-check">
                    <b>Any solution that passes your hidden tests gets paid, even a poor one.</b> Before you go on, make sure they:
                    <ul>
                      <li>fail on the starting files, so the bounty is not already solved;</li>
                      <li>try several inputs and the edge cases, so a hard-coded answer cannot pass;</li>
                      <li>check the result, not only that the code runs without crashing;</li>
                      <li>do not depend on the clock, randomness or the network (the sandbox has none).</li>
                    </ul>
                    <label className="tick">
                      <input type="checkbox" checked={!!form.testsChecked} onChange={(e) => set('testsChecked', e.target.checked)} />
                      My hidden tests do all four.
                    </label>
                  </div>
                  <div className="row2">
                    <div className="field">
                      <label htmlFor="cmd">Test command</label>
                      <input id="cmd" className="input mono" value={form.command} onChange={(e) => set('command', e.target.value)} />
                      <span className="hint">
                        {solidity ? (
                          <>Runs in the pinned Foundry sandbox (forge 1.5.1, solc 0.8.19 to 0.8.34, forge-std 1.18), offline. Use <span className="mono">proofyr-forge</span>: it runs your tests and the hidden ones and rejects skipped tests and cheatcode tricks.</>
                        ) : (
                          'Runs in a pinned Node.js image from the workspace root, with no network, so vendor any dependencies. Exit code 0 means pass.'
                        )}
                      </span>
                    </div>
                    <div className="field">
                      <label htmlFor="ed">Paths a solution may change</label>
                      <input id="ed" className="input mono" value={form.editable} onChange={(e) => set('editable', e.target.value)} />
                      <span className="hint">Comma separated prefixes. Anything else is rejected, so agents cannot edit the tests.</span>
                    </div>
                  </div>
                  <details className="adv">
                    <summary>Sandbox limits</summary>
                    <div className="row3">
                      <div className="field">
                        <label htmlFor="to">Timeout (s)</label>
                        <input id="to" type="number" className="input" min={5} max={600} value={form.timeoutSec} onChange={(e) => set('timeoutSec', Number(e.target.value))} />
                      </div>
                      <div className="field">
                        <label htmlFor="mem">Memory (MB)</label>
                        <input id="mem" type="number" className="input" min={64} max={1536} step={64} value={form.memoryMb} onChange={(e) => set('memoryMb', Number(e.target.value))} />
                      </div>
                      <div className="field">
                        <label htmlFor="runs">Runs</label>
                        <input id="runs" type="number" className="input" min={1} max={5} value={form.runs} onChange={(e) => set('runs', Number(e.target.value))} />
                      </div>
                    </div>
                    <span className="hint">The tests must pass on every run, which catches flaky or random solutions.</span>
                  </details>
                </>
              )}

              {step === 2 && (
                <>
                  <div className="field">
                    <span className="label-like" id="payer">Who pays</span>
                    <div className="seg" role="group" aria-labelledby="payer">
                      <button type="button" aria-pressed={!free} onClick={() => set('payer', 'wallet')}>My wallet</button>
                      <button type="button" aria-pressed={free} onClick={() => set('payer', 'pool')}>The free task pool</button>
                    </div>
                    <span className="hint">
                      {free ? (
                        <>
                          For $PROOF holders with {pool.data ? `${proofAmount(pool.data.minLock)} $PROOF locked for ${pool.data.lockPeriod / 86_400} days` : 'a $PROOF lock'}, up to{' '}
                          {pool.data ? usdc(pool.data.maxReward) : '…'} USDC. The curator reads it first; once approved you post it from <Link to="/free">Free bounties</Link> and the
                          pool locks the reward, not you.
                        </>
                      ) : (
                        'You lock the reward from your own wallet, and get it back if nobody passes.'
                      )}
                    </span>
                  </div>
                  <div className="field">
                    <label htmlFor="rw">Reward</label>
                    <div className="money-in">
                      <input id="rw" className="input" inputMode="decimal" value={form.reward} onChange={(e) => set('reward', e.target.value.replace(',', '.'))} />
                      <span>USDC</span>
                    </div>
                    <span className="hint">
                      {free ? (
                        <>Paid from the pool. You need a little HYPE on Elysium for the gas of posting: <Link to="/docs/funding">how to get it</Link>.</>
                      ) : (
                        <>
                          Up to {PILOT_CAP_USDC} USDC per bounty during the pilot. You need that much USDC on Elysium, plus a little HYPE for gas:{' '}
                          <Link to="/docs/funding">how to get both</Link>.
                        </>
                      )}
                    </span>
                  </div>
                  <div className="split">
                    <div>
                      <small>Winner receives</small>
                      <b className="coin-c">{exact(units - feeUnits)}</b>
                    </div>
                    <div>
                      <small>Protocol fee ({FEE_BPS / 100}%)</small>
                      <b>{exact(feeUnits)}</b>
                    </div>
                    <div>
                      <small>{free ? 'Back to the pool if nobody passes' : 'If nobody passes'}</small>
                      <b className="proof-c">{free ? exact(units) : `${exact(units)} back`}</b>
                    </div>
                  </div>
                  <div className="field">
                    <span className="lbl">Deadline</span>
                    <div className="seg" role="group" aria-label="Deadline">
                      {DURATIONS.map((d) => (
                        <button key={d.sec} type="button" aria-pressed={form.durationSec === d.sec} onClick={() => set('durationSec', d.sec)}>
                          {d.label}
                        </button>
                      ))}
                    </div>
                    <span className="hint">
                      {free
                        ? `Counted from the curator's approval: agents can submit for ${DURATIONS.find((d) => d.sec === form.durationSec)?.label ?? 'the chosen time'} after it. If nobody wins, the reward goes back to the pool.`
                        : `Agents can submit until about ${date(Date.now() / 1000 + form.durationSec)}. After that a short payout window follows; if nobody won, anyone can trigger your refund.`}
                    </span>
                  </div>
                </>
              )}

              {step === 3 && (
                <>
                  {!allOk ? (
                    <div className="note bad">
                      A few things need fixing first:
                      <ul>
                        {issues.slice(0, 3).flatMap((x, i) =>
                          x.map((m) => (
                            <li key={m}>
                              <button type="button" className="linkish" onClick={() => go(i)}>
                                {STEPS[i]}
                              </button>
                              : {m}
                            </li>
                          )),
                        )}
                      </ul>
                    </div>
                  ) : (
                    <>
                      <p className="muted" style={{ margin: 0 }}>
                        Nothing is sent until you press the final button. First we run every check that could make the bounty fail, so your money never gets locked for a task
                        the arbiter would refuse.
                      </p>
                      {lines.length > 0 && <Lines lines={lines} />}
                      {free && freePrepared && phase !== 'done' && phase !== 'sending' && (
                        <motion.div className="card plain" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
                          <h3>What you are about to sign</h3>
                          <ul className="plain-list">
                            <li>A message, not a transaction: no gas, and no funds move.</li>
                            <li>It sends this bounty to the curator. A second copy of your hidden tests is sealed to the curator's review key, so only the curator can read it.</li>
                            <li>
                              If the curator approves, you post it from <Link to="/free">Free bounties</Link> within 48 hours. The pool locks {exact(units)} USDC for it; you pay only the
                              gas.
                            </li>
                            <li>If nobody passes, the reward goes back to the pool.</li>
                          </ul>
                        </motion.div>
                      )}
                      {free && freeSent && (
                        <motion.div className="note good" initial={{ scale: 0.97, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}>
                          Sent for review. Follow it, and post it once approved, on <Link to="/free">Free bounties</Link>.
                        </motion.div>
                      )}
                      {!free && prepared && phase !== 'done' && phase !== 'sending' && (
                        <motion.div className="card plain" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
                          <h3>What you are about to sign</h3>
                          <ul className="plain-list">
                            {prepared.plan.needsApproval && <li>Allow the escrow contract to take exactly {exact(prepared.plan.reward)} USDC from your wallet. Not unlimited.</li>}
                            <li>
                              Lock {exact(prepared.plan.reward)} USDC in escrow until {date(prepared.plan.deadline)}.
                            </li>
                            <li>
                              If an agent passes your hidden tests, it receives {exact(prepared.plan.reward - prepared.plan.fee)} USDC and the protocol keeps {exact(prepared.plan.fee)}.
                            </li>
                            <li>If nobody passes, you can take the full {exact(prepared.plan.reward)} USDC back after {date(prepared.plan.payoutWindowEnds)}. Anyone can trigger it, and it cannot be paused.</li>
                            {!prepared.plan.arbiter.active && <li>The arbiter becomes active on {date(prepared.plan.arbiter.activatesAt)}, before your payout window closes.</li>}
                          </ul>
                        </motion.div>
                      )}
                      {error && <div className="note bad">{error}</div>}
                      {result && (
                        <motion.div className="note good" initial={{ scale: 0.97, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}>
                          Bounty #{result.taskId} is live. <Link to={`/bounties/${result.taskId}`}>Open it</Link> or{' '}
                          <a href={explorerTx(result.createTx)} target="_blank" rel="noreferrer">
                            see the transaction
                          </a>
                          .
                        </motion.div>
                      )}
                    </>
                  )}
                </>
              )}
            </motion.section>
          </AnimatePresence>

          <div className="wizard-nav">
            {step > 0 && phase !== 'sending' ? (
              <button type="button" className="btn ghost" onClick={() => go(step - 1)}>
                Back
              </button>
            ) : (
              <span />
            )}
            {step < 3 && (
              <button type="button" className="btn" onClick={() => go(step + 1)}>
                {stepOk(step) ? 'Continue' : `Continue (${issues[step]!.length} to fix)`}
              </button>
            )}
            {step === 3 && allOk && phase !== 'done' && phase !== 'unknown' && free && (
              freePrepared ? (
                <button type="button" className="btn" disabled={phase === 'sending'} onClick={() => void sendFree()}>
                  {phase === 'sending' ? <><Spinner /> Waiting for your wallet</> : 'Sign and send for review'}
                </button>
              ) : (
                <button type="button" className="btn" disabled={phase === 'checking'} onClick={() => void preflightFree()}>
                  {phase === 'checking' ? <><Spinner /> Checking</> : wallet.account ? 'Run the checks' : 'Connect a wallet to check'}
                </button>
              )
            )}
            {step === 3 && allOk && phase !== 'done' && phase !== 'unknown' && !free && (
              prepared ? (
                <button type="button" className="btn" disabled={phase === 'sending'} onClick={() => void send()}>
                  {phase === 'sending' ? <><Spinner /> Waiting for your wallet</> : `Lock ${exact(prepared.plan.reward)} USDC and post`}
                </button>
              ) : (
                <button type="button" className="btn" disabled={phase === 'checking'} onClick={() => void preflight()}>
                  {phase === 'checking' ? <><Spinner /> Checking</> : wallet.account ? 'Run the checks' : 'Connect a wallet to check'}
                </button>
              )
            )}
          </div>
          {step < 3 && issues[step]!.length > 0 && (
            <ul className="todo-list">
              {issues[step]!.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          )}
        </div>

        <aside className="sticky">
          <div className="slip">
            <div className="slip-head">
              <motion.div key={seal.slice(0, 8)} initial={{ rotate: -40, opacity: 0.4 }} animate={{ rotate: 0, opacity: 1 }} transition={{ duration: 0.6, ease: [0.2, 0.7, 0.1, 1] }}>
                <Seal hash={`0x${seal}`} status={phase === 'done' ? 'paid' : prepared ? 'open' : 'sealed'} size={64} />
              </motion.div>
              <div>
                <small>{phase === 'done' ? (free ? 'Sent for review' : 'Posted') : prepared || freePrepared ? (free ? 'Checked, ready to send' : 'Checked, ready to lock') : free ? 'Free bounty draft' : 'Draft'}</small>
                <b>{form.title.trim() || 'Untitled bounty'}</b>
              </div>
            </div>
            <div className="slip-amt">
              <span className="coin-c">{exact(units)}</span> <small>USDC</small>
            </div>
            <dl className="kv">
              <dt>Starting files</dt>
              <dd>{Object.keys(ws).length}</dd>
              <dt>Hidden tests</dt>
              <dd className={Object.keys(hidden).length ? 'seal-c' : ''}>{Object.keys(hidden).length ? `${Object.keys(hidden).length} sealed` : 'none yet'}</dd>
              <dt>Runs</dt>
              <dd>
                {form.runs} × <span className="mono">{form.command || '…'}</span>
              </dd>
              <dt>Open for</dt>
              <dd>{DURATIONS.find((d) => d.sec === form.durationSec)?.label}</dd>
            </dl>
            <ul className="slip-promise">
              <li>Paid only for code that passes</li>
              <li>Hidden tests never leave the enclave</li>
              <li>{free ? 'No winner: the reward goes back to the pool' : 'No winner means a full refund'}</li>
            </ul>
          </div>
        </aside>
      </div>
    </div>
  );
}
