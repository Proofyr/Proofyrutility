import { Link, useLocation } from 'react-router';
import { motion } from 'motion/react';
import { Seal } from '../components/Seal.tsx';
import { Words } from '../components/fx.tsx';

export function NotFound() {
  const { pathname } = useLocation();
  return (
    <div className="wrap page nf">
      <motion.div initial={{ rotate: -90, opacity: 0 }} animate={{ rotate: 0, opacity: 1 }} transition={{ duration: 1, ease: [0.2, 0.7, 0.1, 1] }}>
        <Seal hash={`0x${[...pathname].map((c) => c.charCodeAt(0).toString(16)).join('').padEnd(64, 'a').slice(0, 64)}`} status="refunded" size={120} />
      </motion.div>
      <Words as="h1" className="page-title" text="Nothing is sealed here" />
      <p className="page-sub">
        There is no page at <span className="mono">{pathname}</span>. If you followed a link to a bounty, it may have a different number.
      </p>
      <div className="row-btns" style={{ marginTop: '1.75rem', justifyContent: 'center' }}>
        <Link to="/bounties" className="btn">See open bounties</Link>
        <Link to="/" className="btn ghost">Go home</Link>
      </div>
    </div>
  );
}
