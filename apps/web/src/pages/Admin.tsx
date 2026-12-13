// Protocol admin through the admin Safe. Safe{Wallet} does not list Elysium, so the two signers
// act here with plain transactions: one calls approveHash(safeTxHash), the other executes. No
// off-chain signatures, nothing stored: every step is a transaction you can check on the explorer.

import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { createPublicClient, encodeFunctionData, getAddress, http, parseAbi, zeroAddress, type Address, type Hex, type PublicClient } from 'viem';
import { Addr, CopyChip, Spinner } from '../components/bits.tsx';
import { Words } from '../components/fx.tsx';
import type { Config } from '../lib/api.ts';
import { ECONOMY, RPC_URL, elysium, explorerAddr, explorerTx } from '../lib/config.ts';
import { useApi } from '../lib/hooks.ts';
import { useToast } from '../lib/toast.tsx';
import { SAFE_ABI, approvedSignatures, safeTx } from '../lib/safe.ts';
import { sendTx } from '../lib/tx.ts';
import { useWallet, walletError } from '../lib/wallet.tsx';

export const ADMIN_SAFE: Address = '0xe9fD5d6a6FA3f0e963c125819eD9188cb9423f3A';

// The public RPC rate-limits bursts: reads made together go out as one Multicall3 call, with patient retries.
const pub = createPublicClient({
  chain: elysium,
  transport: http(RPC_URL, { retryCount: 5, retryDelay: 800, timeout: 20_000 }),
  batch: { multicall: { wait: 30 } },
}) as PublicClient;
const RETRY_MS = 4000;

const OWNABLE_ABI = parseAbi([
  'function owner() view returns (address)',
  'function pendingOwner() view returns (address)',
  'function acceptOwnership()',
  'function guardian() view returns (address)',
  'function feeRecipient() view returns (address)',
  'function setFeeRecipient(address recipient)',
]);
const REGISTRY_ABI = parseAbi([
  'function proposeArbiter(address signer, bytes32 composeHash, string attestationURI)',
  'function getArbiter(address signer) view returns ((bytes32 composeHash, uint64 activatesAt, bool revoked, string attestationURI))',
]);

/**
 * Arbiter releases to register. Each one is a TEE app whose signer key, compose hash and public
 * attestation endpoint were published with its release; registering starts the registry's fixed
 * 48-hour delay, during which anyone can check the attestation before the key can sign awards.
 */
const ARBITER_PROPOSALS: { version: string; signer: Address; composeHash: Hex; attestationURI: string }[] = [
  {
    version: '0.3.0',
    signer: '0x5DF6A996E4828E40b4615f7D6D11668e2A0c467c',
    composeHash: '0xdf03100d747c5f32dd95c692af9c66a6699063c5b7a33f6268abf1c4edd61f4d',
    attestationURI: 'https://5998abf5989b9c32d7b6665879cc46cbbbb81a8e-8080.dstack-pha1-prod9.phala.network',
  },
];

interface Call {
  to: Address;
  label: string;
  data: Hex;
}
interface Action {
  id: string;
  title: string;
  body: string;
  calls: Call[];
  /** can the Safe run it now (e.g. the handover was started) */
  ready: () => Promise<boolean>;
  done: () => Promise<boolean>;
  waiting: string;
}

function actionsFor(cfg: Config): Action[] {
  const contracts = [
    { name: 'Escrow', address: cfg.escrow },
    { name: 'Arbiter registry', address: cfg.registry },
  ];
  const read = (address: Address, functionName: 'owner' | 'pendingOwner') => pub.readContract({ address, abi: OWNABLE_ABI, functionName }).then((a) => getAddress(a));
  return [
    {
      id: 'accept-ownership',
      title: 'Accept ownership of the Escrow and Arbiter registry',
      body: 'The deployer key started a two-step handover to this Safe. Until the Safe accepts, the deployer stays owner. After this, every owner action needs both signers.',
      calls: contracts.map((c) => ({ to: c.address, label: `${c.name}: acceptOwnership()`, data: encodeFunctionData({ abi: OWNABLE_ABI, functionName: 'acceptOwnership' }) })),
      ready: async () => (await Promise.all(contracts.map((c) => read(c.address, 'pendingOwner')))).every((a) => a === ADMIN_SAFE),
      done: async () => (await Promise.all(contracts.map((c) => read(c.address, 'owner')))).every((a) => a === ADMIN_SAFE),
      waiting: 'The handover has not been started from the current owner yet.',
    },
    ...ARBITER_PROPOSALS.map((p): Action => ({
      id: `propose-arbiter-${p.version}`,
      title: `Register arbiter ${p.version}`,
      body: `Proposes signer ${p.signer} with compose hash ${p.composeHash.slice(0, 10)}…${p.composeHash.slice(-6)} in the Arbiter registry. It can sign awards only after the registry's fixed 48-hour delay, and anyone can check its attestation at ${p.attestationURI} meanwhile.`,
      calls: [{
        to: cfg.registry,
        label: `Arbiter registry: proposeArbiter(${p.signer.slice(0, 8)}…, ${p.composeHash.slice(0, 10)}…)`,
        data: encodeFunctionData({ abi: REGISTRY_ABI, functionName: 'proposeArbiter', args: [p.signer, p.composeHash, p.attestationURI] }),
      }],
      ready: async () => (await read(cfg.registry, 'owner')) === ADMIN_SAFE,
      done: async () => (await pub.readContract({ address: cfg.registry, abi: REGISTRY_ABI, functionName: 'getArbiter', args: [p.signer] })).activatesAt !== 0n,
      waiting: 'The Safe does not own the Arbiter registry.',
    })),
    {
      id: 'fee-router',
      title: 'Send protocol fees to the FeeRouter',
      body: `Points the Escrow's fee recipient at the FeeRouter ${ECONOMY.feeRouter}. From then on every fee is split by contract: 40% to this Safe as treasury, 35% to the FreeTaskPool, 25% to the BuybackBurner. Anyone can trigger the payout; the split changes only through a 48-hour timelock.`,
      calls: [{
        to: cfg.escrow,
        label: `Escrow: setFeeRecipient(${ECONOMY.feeRouter.slice(0, 8)}…)`,
        data: encodeFunctionData({ abi: OWNABLE_ABI, functionName: 'setFeeRecipient', args: [ECONOMY.feeRouter] }),
      }],
      ready: async () => (await read(cfg.escrow, 'owner')) === ADMIN_SAFE,
      done: async () => getAddress(await pub.readContract({ address: cfg.escrow, abi: OWNABLE_ABI, functionName: 'feeRecipient' })) === ECONOMY.feeRouter,
      waiting: 'The Safe does not own the Escrow.',
    },
  ];
}

interface SafeState {
  owners: Address[];
  threshold: number;
  nonce: bigint;
  guardian: Address;
  feeRecipient: Address;
}

export function Admin() {
  const { data: cfg, error } = useApi<Config>('/config');
  const wallet = useWallet();
  const [safe, setSafe] = useState<SafeState | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    if (!cfg) return;
    let live = true;
    (async () => {
      const [owners, threshold, nonce, guardian, feeRecipient] = await Promise.all([
        pub.readContract({ address: ADMIN_SAFE, abi: SAFE_ABI, functionName: 'getOwners' }),
        pub.readContract({ address: ADMIN_SAFE, abi: SAFE_ABI, functionName: 'getThreshold' }),
        pub.readContract({ address: ADMIN_SAFE, abi: SAFE_ABI, functionName: 'nonce' }),
        pub.readContract({ address: cfg.escrow, abi: OWNABLE_ABI, functionName: 'guardian' }),
        pub.readContract({ address: cfg.escrow, abi: OWNABLE_ABI, functionName: 'feeRecipient' }),
      ]);
      if (live) setSafe({ owners: owners.map((o) => getAddress(o)), threshold: Number(threshold), nonce, guardian: getAddress(guardian), feeRecipient: getAddress(feeRecipient) });
    })().catch(() => {
      if (live) setTimeout(reload, RETRY_MS);
    });
    return () => {
      live = false;
    };
  }, [cfg, tick, reload]);

  const me = wallet.account ? getAddress(wallet.account) : null;
  const isSigner = !!(me && safe?.owners.includes(me));

  return (
    <div className="wrap page admin">
      <Words as="h1" className="page-title" text="Protocol admin" />
      <p className="page-sub">
        The Escrow and Arbiter registry are run by a Safe multisig: no single key can change fees, limits or arbiters. Each change needs every signer below, and each
        one shows up in the <Link to="/changes">public change log</Link>.
      </p>

      {error && <div className="note bad">Could not load the contract addresses: {error}</div>}

      <section className="card">
        <h3>Admin Safe</h3>
        <dl className="kv">
          <dt>Safe</dt>
          <dd><a className="mono" href={explorerAddr(ADMIN_SAFE)} target="_blank" rel="noreferrer">{`${ADMIN_SAFE.slice(0, 8)}…${ADMIN_SAFE.slice(-6)}`}</a></dd>
          <dt>Signers</dt>
          <dd>
            {safe ? safe.owners.map((o) => (
              <span key={o} className="signer">
                <Addr a={o} />
                {o === me && <em> (you)</em>}
              </span>
            )) : <Spinner />}
          </dd>
          <dt>Required</dt>
          <dd>{safe ? `${safe.threshold} of ${safe.owners.length}` : '…'}</dd>
          <dt>Fee recipient</dt>
          <dd>{safe ? <>{safe.feeRecipient === ADMIN_SAFE ? 'This Safe' : safe.feeRecipient === ECONOMY.feeRouter ? 'FeeRouter' : <Addr a={safe.feeRecipient} />}</> : '…'}</dd>
          <dt>Guardian</dt>
          <dd>{safe ? <Addr a={safe.guardian} /> : '…'}</dd>
        </dl>
        <p className="muted small admin-why">
          The guardian can only tighten things: pause new bounties or revoke an arbiter. It cannot move money, and refunds keep working while paused.
        </p>
      </section>

      {!me && (
        <div className="note">
          Signers: <button type="button" className="btn small" onClick={wallet.openPicker}>Connect wallet</button> to approve or run a pending action.
        </div>
      )}
      {me && safe && !isSigner && <div className="note warn">The connected wallet {`${me.slice(0, 6)}…${me.slice(-4)}`} is not a signer of this Safe. You can follow along, but not approve.</div>}

      {cfg && safe && actionsFor(cfg).map((a) => <ActionCard key={a.id} action={a} safe={safe} me={me} isSigner={isSigner} onDone={reload} />)}
    </div>
  );
}

function ActionCard({ action, safe, me, isSigner, onDone }: { action: Action; safe: SafeState; me: Address | null; isSigner: boolean; onDone: () => void }) {
  const wallet = useWallet();
  const toast = useToast();
  const [st, setSt] = useState<{ hash: Hex; approved: Address[]; ready: boolean; done: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [lastTx, setLastTx] = useState<Hex | null>(null);
  const tx = safeTx(action.calls);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let live = true;
    (async () => {
      const [done, ready] = await Promise.all([action.done(), action.ready()]);
      const hash = await pub.readContract({
        address: ADMIN_SAFE,
        abi: SAFE_ABI,
        functionName: 'getTransactionHash',
        args: [tx.to, 0n, tx.data, tx.operation, 0n, 0n, 0n, zeroAddress, zeroAddress, safe.nonce],
      });
      const flags = await Promise.all(safe.owners.map((o) => pub.readContract({ address: ADMIN_SAFE, abi: SAFE_ABI, functionName: 'approvedHashes', args: [o, hash] })));
      if (live) setSt({ hash, approved: safe.owners.filter((_, i) => flags[i] !== 0n), ready, done });
    })().catch(() => {
      if (live) setTimeout(() => setRetry((r) => r + 1), RETRY_MS);
    });
    return () => {
      live = false;
    };
    // tx is derived from the action, which only changes with the config
  }, [action.id, safe, retry]);

  const valid = st ? [...new Set([...st.approved, ...(isSigner && me ? [me] : [])])] : [];
  const canExecute = !!st && isSigner && valid.length >= safe.threshold;
  const meApproved = !!(st && me && st.approved.includes(me));

  async function approve() {
    if (!st) return;
    setBusy(true);
    try {
      const w = await wallet.ready();
      const r = await sendTx(pub, w, { address: ADMIN_SAFE, abi: SAFE_ABI, functionName: 'approveHash', args: [st.hash] });
      setLastTx(r.transactionHash);
      toast('Approval recorded on-chain.', 'good');
      onDone();
    } catch (e) {
      toast(walletError(e), 'bad');
    } finally {
      setBusy(false);
    }
  }

  async function execute() {
    if (!st) return;
    setBusy(true);
    try {
      const w = await wallet.ready();
      const signatures = approvedSignatures(valid, safe.threshold);
      const r = await sendTx(pub, w, {
        address: ADMIN_SAFE,
        abi: SAFE_ABI,
        functionName: 'execTransaction',
        args: [tx.to, 0n, tx.data, tx.operation, 0n, 0n, 0n, zeroAddress, zeroAddress, signatures],
      });
      setLastTx(r.transactionHash);
      if (!(await action.done())) throw new Error(`The Safe ran the transaction (${r.transactionHash}) but the result is not as expected. Check it on the explorer.`);
      toast('Done. The Safe now owns both contracts.', 'good');
      onDone();
    } catch (e) {
      toast(walletError(e), 'bad');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card admin-action">
      <h3>{action.title}</h3>
      <p className="muted">{action.body}</p>
      <ul className="admin-calls mono small">
        {action.calls.map((c) => (
          <li key={c.label}>
            <a href={explorerAddr(c.to)} target="_blank" rel="noreferrer">{c.label}</a>
          </li>
        ))}
      </ul>

      {!st ? (
        <Spinner />
      ) : st.done ? (
        <div className="note good">Done: the Safe owns both contracts.</div>
      ) : !st.ready ? (
        <div className="note warn">{action.waiting}</div>
      ) : (
        <>
          <dl className="kv">
            <dt>Pending</dt>
            <dd><CopyChip label="Hash" value={st.hash} /></dd>
            {safe.owners.map((o) => (
              <div key={o} className="kv-row">
                <dt><Addr a={o} />{o === me && ' (you)'}</dt>
                <dd className={st.approved.includes(o) ? 'ok' : 'muted'}>{st.approved.includes(o) ? 'Approved' : 'Not yet'}</dd>
              </div>
            ))}
          </dl>
          <div className="admin-act">
            {isSigner && canExecute && (
              <button type="button" className="btn proof" disabled={busy} onClick={execute}>
                {busy ? <Spinner /> : null} Execute
              </button>
            )}
            {isSigner && !canExecute && !meApproved && (
              <button type="button" className="btn proof" disabled={busy} onClick={approve}>
                {busy ? <Spinner /> : null} Approve
              </button>
            )}
            {isSigner && !canExecute && meApproved && <span className="muted">You approved. Now connect the other signer to execute.</span>}
          </div>
          <p className="muted small">
            Approve records your yes for this exact transaction on-chain. Once {safe.threshold - 1} other signer has approved, any signer can execute it, which counts as
            their approval too.
          </p>
        </>
      )}
      {lastTx && (
        <p className="small">
          <a href={explorerTx(lastTx)} target="_blank" rel="noreferrer">Your last transaction</a>
        </p>
      )}
    </section>
  );
}
