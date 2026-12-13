// The curator's desk: read each free-bounty request, hidden tests included, and approve or turn it down.
// The hidden tests are opened here, in this browser, with a key derived from the curator's wallet
// signature. The server only ever holds them sealed.

import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { getAddress, type Hex } from 'viem';
import { fromBase64, fromUtf8, type FileMap } from '@proofyr/core';
import { failedCheck, type CuratorClient, type FreeRequestSummary, type ReviewedRequest } from '@proofyr/sdk/free';
import { Addr, Spinner } from '../components/bits.tsx';
import { Words } from '../components/fx.tsx';
import { curatorClient, span, usePoolPublic } from '../lib/free.ts';
import { date, usdc } from '../lib/format.ts';
import { useToast } from '../lib/toast.tsx';
import { useWallet, walletError } from '../lib/wallet.tsx';

/** File text for reading; binary files are named, not dumped. */
function text(b64: string): string {
  const bytes = fromBase64(b64);
  const t = fromUtf8(bytes);
  return /[\u0000-\u0008\u000e-\u001f]/.test(t) ? `(binary file, ${bytes.length} bytes)` : t;
}

function Files({ files, open = false }: { files: FileMap; open?: boolean }) {
  return (
    <div className="cur-files">
      {Object.keys(files).sort().map((p) => (
        <details key={p} open={open}>
          <summary className="mono">{p}</summary>
          <div className="codebox">
            <pre>{text(files[p]!)}</pre>
          </div>
        </details>
      ))}
    </div>
  );
}

export function Curator() {
  const wallet = useWallet();
  const toast = useToast();
  const pool = usePoolPublic();
  const [client, setClient] = useState<CuratorClient | null>(null);
  const [published, setPublished] = useState<boolean | null>(null);
  const [queue, setQueue] = useState<FreeRequestSummary[] | null>(null);
  const [tab, setTab] = useState<FreeRequestSummary['status']>('pending');
  const [open, setOpen] = useState<ReviewedRequest | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const me = wallet.account ? getAddress(wallet.account) : null;
  const curator = pool.data?.curator ?? null;
  const isCurator = !!me && !!curator && me === curator;

  // a new account or a new curator locks the desk again
  useEffect(() => {
    setClient(null);
    setPublished(null);
    setQueue(null);
    setOpen(null);
  }, [me, curator]);

  const loadQueue = useCallback(async (c: CuratorClient, status: FreeRequestSummary['status']) => {
    setQueue(null);
    setQueue(await c.queue(status));
  }, []);

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key);
    try {
      await fn();
    } catch (e) {
      toast(walletError(e), 'bad');
    } finally {
      setBusy(null);
    }
  }

  const unlock = () =>
    run('unlock', async () => {
      const c = curatorClient(await wallet.ready());
      await c.unlock();
      setPublished(await c.keyPublished());
      setClient(c);
      await loadQueue(c, tab);
    });

  const publish = () =>
    run('publish', async () => {
      if (!client) return;
      await client.publishKey();
      setPublished(await client.keyPublished());
      toast('Review key published. Holders can send requests now.', 'good');
    });

  const show = (id: Hex) =>
    run(`open:${id}`, async () => {
      if (!client) return;
      setReason('');
      setOpen(await client.open(id));
    });

  const approve = () =>
    run('approve', async () => {
      if (!client || !open) return;
      await client.approve(open.request.id);
      toast(`Approved "${open.request.title}". The holder can post it now.`, 'good');
      setOpen(null);
      await loadQueue(client, tab);
    });

  const reject = () =>
    run('reject', async () => {
      if (!client || !open) return;
      await client.reject(open.request.id, reason);
      toast(`Turned down "${open.request.title}".`, 'good');
      setOpen(null);
      await loadQueue(client, tab);
    });

  const switchTab = (t: FreeRequestSummary['status']) => {
    setTab(t);
    setOpen(null);
    if (client) void loadQueue(client, t).catch((e) => toast(walletError(e), 'bad'));
  };

  const c = open?.checks;
  const allOk = !!c && c.termsMatch && c.holderSigned && c.opened && c.sameAsArbiter && !c.arbiterRefuses;
  const decidable = !!open && (open.request.status === 'pending' || (open.request.status === 'approved' && open.request.approvalExpired && !open.request.taskId));

  return (
    <div className="wrap page">
      <Words as="h1" className="page-title" text="Curator review" />
      <p className="page-sub">
        Every free bounty is paid from the pool, so each one is read here first. Check that the hidden tests are fair: they must test the work the description asks for, and
        nothing only the holder could know. <Link to="/free">Free bounties</Link>
      </p>

      {!pool.data ? (
        <Spinner />
      ) : !curator ? (
        <div className="note warn">The pool has no curator yet. The admin Safe sets one.</div>
      ) : !me ? (
        <div className="note">
          <button type="button" className="btn small" onClick={wallet.openPicker}>Connect the curator wallet</button>
        </div>
      ) : !isCurator ? (
        <div className="note warn">
          This wallet is not the curator. The curator is <Addr a={curator} />.
        </div>
      ) : !client ? (
        <section className="card">
          <h3>Unlock the review key</h3>
          <p className="muted">
            Holders seal their hidden tests to your review key. Your wallet signs a fixed message, and the key is derived from that signature in this browser. Nothing is
            sent or stored, and the same wallet always gets the same key.
          </p>
          <button type="button" className="btn" disabled={!!busy} onClick={unlock}>
            {busy === 'unlock' ? <><Spinner /> Waiting for your wallet</> : 'Sign to unlock'}
          </button>
        </section>
      ) : (
        <>
          {published === false && (
            <div className="note warn">
              Holders cannot send requests until your review key is published (or after a change of wallet, the new one).{' '}
              <button type="button" className="btn small" disabled={!!busy} onClick={publish}>
                {busy === 'publish' ? <Spinner /> : null} Publish the review key
              </button>
            </div>
          )}

          <div className="tabs" role="tablist" aria-label="Requests">
            {(['pending', 'approved', 'rejected'] as const).map((t) => (
              <button key={t} type="button" className="tab" role="tab" aria-selected={tab === t} onClick={() => switchTab(t)}>
                {t === 'pending' ? 'Waiting' : t === 'approved' ? 'Approved' : 'Turned down'}
              </button>
            ))}
          </div>

          <div className="post-grid">
            <div>
              {!queue ? (
                <Spinner />
              ) : queue.length === 0 ? (
                <p className="muted">Nothing here.</p>
              ) : (
                <ul className="plain-list free-reqs">
                  {queue.map((r) => (
                    <li key={r.id} className={open?.request.id === r.id ? 'on' : ''}>
                      <div className="free-req-head">
                        <b>{r.title}</b>
                        <button type="button" className="btn small ghost" disabled={!!busy} onClick={() => show(r.id)}>
                          {busy === `open:${r.id}` ? <Spinner /> : 'Read'}
                        </button>
                      </div>
                      <span className="muted small">
                        {usdc(r.reward)} USDC, {span(r.durationSec)}, from <Addr a={r.holder} />, {date(r.created)}
                        {r.taskId && <>, <Link to={`/bounties/${r.taskId}`}>bounty #{r.taskId}</Link></>}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <aside>
              {open && (
                <section className="card cur-detail">
                  <h3>{open.request.title}</h3>
                  <dl className="kv">
                    <dt>Holder</dt>
                    <dd><Addr a={open.request.holder} /></dd>
                    <dt>Reward</dt>
                    <dd>{usdc(open.request.reward)} USDC from the pool</dd>
                    <dt>Runs for</dt>
                    <dd>{span(open.request.durationSec)} from your approval</dd>
                  </dl>
                  <ul className="checks cur-checks">
                    <li className={c!.termsMatch ? 'ok' : 'bad'}><span className="ic">{c!.termsMatch ? '✓' : '✗'}</span><span>The terms match the request</span></li>
                    <li className={c!.holderSigned ? 'ok' : 'bad'}><span className="ic">{c!.holderSigned ? '✓' : '✗'}</span><span>Signed by the holder</span></li>
                    <li className={c!.opened ? 'ok' : 'bad'}><span className="ic">{c!.opened ? '✓' : '✗'}</span><span>The hidden tests open with your key</span></li>
                    <li className={c!.sameAsArbiter ? 'ok' : 'bad'}><span className="ic">{c!.sameAsArbiter ? '✓' : '✗'}</span><span>They are the hidden tests the arbiter will run</span></li>
                    <li className={!c!.arbiterRefuses ? 'ok' : 'bad'}><span className="ic">{!c!.arbiterRefuses ? '✓' : '✗'}</span><span>{c!.arbiterRefuses ? `The arbiter refuses the terms: ${c!.arbiterRefuses}` : 'The arbiter accepts the terms'}</span></li>
                  </ul>

                  <h4>Description</h4>
                  <div className="codebox">
                    <pre className="cur-desc">{open.request.terms.description}</pre>
                  </div>
                  <h4>Hidden tests</h4>
                  {open.hiddenFiles ? <Files files={open.hiddenFiles} open /> : <p className="muted">Could not open them.</p>}
                  <h4>Starting files</h4>
                  <Files files={open.request.terms.workspace} />
                  <p className="muted small">
                    Test command <span className="mono">{open.request.terms.test.command.join(' ')}</span>, editable {open.request.terms.editable.join(', ')}, image{' '}
                    <span className="mono">{open.request.terms.image.slice(0, 48)}…</span>
                  </p>

                  {decidable ? (
                    <>
                      {!allOk && <div className="note bad">Cannot approve: {failedCheck(open)}.</div>}
                      <div className="row-btns">
                        <button type="button" className="btn proof" disabled={!allOk || !!busy} onClick={approve}>
                          {busy === 'approve' ? <Spinner /> : null} Approve
                        </button>
                      </div>
                      <div className="field" style={{ marginTop: '1rem' }}>
                        <label htmlFor="why">Or turn it down</label>
                        <input id="why" className="input" maxLength={500} value={reason} placeholder="What the holder should change" onChange={(e) => setReason(e.target.value)} />
                        <span className="hint">The holder reads this. A rejection is final; they can send a new request.</span>
                      </div>
                      <button type="button" className="btn ghost" disabled={!reason.trim() || !!busy} onClick={reject}>
                        {busy === 'reject' ? <Spinner /> : null} Turn down
                      </button>
                      <p className="muted small">
                        Approving signs the exact reward, terms and a deadline of {span(open.request.durationSec)} from now. The holder has up to 48 hours to post it; the
                        pool and the contract check your signature again.
                      </p>
                    </>
                  ) : (
                    <p className="muted small">
                      {open.request.status === 'rejected' ? `Turned down: ${open.request.reason}` : open.request.taskId ? `Posted as bounty #${open.request.taskId}.` : 'Approved; waiting for the holder to post it.'}
                    </p>
                  )}
                </section>
              )}
            </aside>
          </div>
        </>
      )}
    </div>
  );
}
