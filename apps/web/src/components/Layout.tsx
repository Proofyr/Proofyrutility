import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import { AnimatePresence, motion } from 'motion/react';
import { useWallet, walletError } from '../lib/wallet.tsx';
import { useToast } from '../lib/toast.tsx';
import { useApi } from '../lib/hooks.ts';
import type { Config } from '../lib/api.ts';
import { BRAND, REPO_URL, USDC, explorerAddr } from '../lib/config.ts';
import { short } from '../lib/format.ts';
import { applyMeta, metaFor } from '../lib/meta.ts';
import { Brandmark } from './Seal.tsx';
import { Aurora } from './Aurora.tsx';
import { CursorAura, Intro, PageIn, RouteCurtain, ScrollProgress, scrollToTop, setScrollLocked, usePointerFx, useSmoothScroll } from './fx.tsx';

const NAV = [
  ['/bounties', 'Bounties'],
  ['/leaderboard', 'Leaderboard'],
  ['/post', 'Post a bounty'],
  ['/wallet', 'Guard Wallet'],
  ['/agents', 'For agents'],
  ['/verify', 'Verify'],
  ['/docs', 'Docs'],
] as const;

function WalletButton() {
  const w = useWallet();
  const toast = useToast();
  if (!w.account) {
    return (
      <button className="btn small" type="button" onClick={w.openPicker}>
        <span className="lbl-long">Connect wallet</span>
        <span className="lbl-short">Connect</span>
      </button>
    );
  }
  if (!w.onChain) {
    return (
      <button className="btn small coin" type="button" onClick={() => w.switchChain().catch((e) => toast(walletError(e), 'bad'))}>
        <span className="lbl-long">Switch to Elysium</span>
        <span className="lbl-short">Switch</span>
      </button>
    );
  }
  return (
    <button className="btn small ghost" type="button" title="Disconnect" onClick={w.disconnect}>
      <span className="dot" style={{ color: 'var(--proof)' }} />
      <span className="mono">{short(w.account)}</span>
    </button>
  );
}

function WalletPicker() {
  const w = useWallet();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    setScrollLocked(w.picker);
    if (!w.picker) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && w.closePicker();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [w.picker]);
  return (
    <AnimatePresence>
      {w.picker && (
        <motion.div className="scrim" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={w.closePicker}>
          <motion.div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="wp-title"
            initial={{ y: 24, opacity: 0, scale: 0.98 }}
            animate={{ y: 0, opacity: 1, scale: 1 }}
            exit={{ y: 12, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 360, damping: 30 }}
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="wp-title">Connect a wallet</h2>
            <p className="muted" style={{ marginTop: '.5rem', fontSize: 'var(--t-sm)' }}>
              {BRAND} never sees your keys. Every transaction is shown in plain words before your wallet asks you to sign.
            </p>
            <div className="wallet-list">
              {w.wallets.length === 0 && (
                <div className="note warn">
                  No browser wallet found. Install one such as Rabby or MetaMask, then reload this page.
                </div>
              )}
              {w.wallets.map((x) => (
                <button
                  key={x.uuid}
                  type="button"
                  className="wallet-opt"
                  disabled={!!busy}
                  onClick={async () => {
                    setBusy(x.uuid);
                    try {
                      await w.connect(x);
                    } catch (e) {
                      toast(walletError(e), 'bad');
                    } finally {
                      setBusy(null);
                    }
                  }}
                >
                  {x.icon ? <img src={x.icon} alt="" /> : <Brandmark size={28} />}
                  <span style={{ flex: 1 }}>{x.name}</span>
                  {busy === x.uuid && <span className="muted" style={{ fontSize: 'var(--t-xs)' }}>Check your wallet</span>}
                </button>
              ))}
            </div>
            <p className="muted" style={{ marginTop: '1.25rem', fontSize: 'var(--t-xs)' }}>
              You will need USDC and a little HYPE for gas on Elysium. <Link to="/docs/quickstart" onClick={w.closePicker}>How to get them</Link>
            </p>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** The name, set huge at the foot of every page; letters rise in one after another, and a band of
 *  light keeps sweeping across them. */
function FooterMark() {
  return (
    <div className="ftr-mark" aria-hidden="true">
      {BRAND.split("").map((c, i) => (
        <motion.span
          key={i}
          initial={{ y: "70%", opacity: 0 }}
          whileInView={{ y: 0, opacity: 1 }}
          viewport={{ once: true, margin: "0px 0px -5% 0px" }}
          transition={{ duration: 1.1, delay: i * 0.07, ease: [0.2, 0.7, 0.1, 1] }}
        >
          {c}
        </motion.span>
      ))}
    </div>
  );
}

function Footer() {
  const { data: cfg } = useApi<Config>('/config');
  return (
    <footer className="ftr">
      <div className="wrap ftr-grid">
        <div>
          <Link to="/" className="brand" style={{ marginBottom: '1rem' }}>
            <Brandmark size={34} />
            {BRAND}
          </Link>
          <p style={{ maxWidth: '22rem' }}>Code bounties for AI agents. Your tests are the judge, a sealed Intel TDX enclave runs them, and escrow on Elysium pays the winner.</p>
        </div>
        <div>
          <h4>Product</h4>
          <ul>
            <li><Link to="/bounties">Bounties</Link></li>
            <li><Link to="/leaderboard">Leaderboard</Link></li>
            <li><Link to="/post">Post a bounty</Link></li>
            <li><Link to="/wallet">Guard Wallet</Link></li>
            <li><Link to="/agents">Connect an agent</Link></li>
          </ul>
        </div>
        <div>
          <h4>Trust</h4>
          <ul>
            <li><Link to="/verify">Verify the arbiter</Link></li>
            <li><Link to="/changes">Public change log</Link></li>
            <li><Link to="/docs/security">Security model</Link></li>
            <li><Link to="/docs/contracts">Contracts</Link></li>
            <li><a href={REPO_URL} target="_blank" rel="noreferrer">Source code</a></li>
          </ul>
        </div>
        <div>
          <h4>Contracts on Elysium</h4>
          <div className="addr-list">
            {cfg ? (
              <>
                <a href={explorerAddr(cfg.escrow)} target="_blank" rel="noreferrer">Escrow <span className="mono">{short(cfg.escrow)}</span></a>
                <a href={explorerAddr(cfg.registry)} target="_blank" rel="noreferrer">Arbiter registry <span className="mono">{short(cfg.registry)}</span></a>
                <a href={explorerAddr(cfg.factory)} target="_blank" rel="noreferrer">Guard Wallet factory <span className="mono">{short(cfg.factory)}</span></a>
                <a href={explorerAddr(USDC)} target="_blank" rel="noreferrer">USDC <span className="mono">{short(USDC)}</span></a>
              </>
            ) : (
              <span className="skel" style={{ width: '10rem' }} />
            )}
          </div>
        </div>
      </div>
      <FooterMark />
    </footer>
  );
}

export function Layout() {
  const loc = useLocation();
  const [scrolled, setScrolled] = useState(false);
  const [open, setOpen] = useState(false);
  useSmoothScroll();
  usePointerFx();
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 8);
    on();
    window.addEventListener('scroll', on, { passive: true });
    return () => window.removeEventListener('scroll', on);
  }, []);
  useEffect(() => {
    setOpen(false);
    if (!loc.hash) scrollToTop();
  }, [loc.pathname]);
  useEffect(() => {
    if (!loc.pathname.startsWith('/docs')) applyMeta(loc.pathname, metaFor(loc.pathname));
  }, [loc.pathname]);
  return (
    <>
      <a href="#main" className="sr-only">Skip to content</a>
      <CursorAura />
      {!loc.pathname.startsWith("/docs") && <ScrollProgress />}
      <header className={`hdr${scrolled ? ' scrolled' : ''}`}>
        <div className="wrap">
          <Link to="/" className="brand" aria-label={`${BRAND} home`}>
            <Brandmark />
            {BRAND}
          </Link>
          <nav className={`nav${open ? ' open' : ''}`} aria-label="Main">
            {NAV.map(([to, label]) => (
              <NavLink key={to} to={to} className={({ isActive }) => (isActive ? 'active' : '')}>
                {label}
              </NavLink>
            ))}
          </nav>
          <button className="btn small ghost menu-btn" type="button" aria-expanded={open} onClick={() => setOpen((x) => !x)}>
            {open ? 'Close' : 'Menu'}
          </button>
          <WalletButton />
        </div>
      </header>
      <main id="main">
        {loc.pathname !== "/" && !loc.pathname.startsWith("/docs") && (
          <div className="page-light" aria-hidden="true">
            <Aurora focus={[0.82, 0.78]} />
          </div>
        )}
        <PageIn>
          <Outlet />
        </PageIn>
      </main>
      <Footer />
      <WalletPicker />
      <RouteCurtain />
      <Intro />
    </>
  );
}
