import { useEffect, useRef, useState, type ReactNode } from 'react';
import { animate, motion, useInView, useReducedMotion } from 'motion/react';
import { explorerAddr } from '../lib/config.ts';
import { short } from '../lib/format.ts';

export function CopyChip({ label, value, href }: { label: string; value: string; href?: string }) {
  const [done, setDone] = useState(false);
  return (
    <span className="chip">
      {label}
      {href ? (
        <a className="mono" href={href} target="_blank" rel="noreferrer">
          {short(value)}
        </a>
      ) : (
        <span className="mono">{short(value)}</span>
      )}
      <button
        type="button"
        aria-label={`Copy ${label}`}
        onClick={() => {
          // the clipboard can be refused (no permission, insecure context): say nothing rather than claim it worked
          void navigator.clipboard?.writeText(value).then(
            () => {
              setDone(true);
              setTimeout(() => setDone(false), 1400);
            },
            () => {},
          );
        }}
      >
        {done ? <Check /> : <CopyIcon />}
      </button>
    </span>
  );
}

export const Addr = ({ a, n = 4 }: { a?: string | null; n?: number }) =>
  a ? (
    <a className="mono" href={explorerAddr(a)} target="_blank" rel="noreferrer" title={a}>
      {short(a, n)}
    </a>
  ) : (
    <span className="muted">none</span>
  );

export function CountUp({ value, decimals = 0, suffix }: { value: number; decimals?: number; suffix?: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const inView = useInView(ref, { once: true });
  const reduce = useReducedMotion();
  useEffect(() => {
    const el = ref.current;
    if (!el || !inView) return;
    const fmt = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    if (reduce) {
      el.textContent = fmt(value);
      return;
    }
    const c = animate(0, value, { duration: 1.4, ease: [0.2, 0.7, 0.1, 1], onUpdate: (v) => (el.textContent = fmt(v)) });
    return () => c.stop();
  }, [inView, value, decimals, reduce]);
  return (
    <>
      <span ref={ref} className="num">
        0
      </span>
      {suffix}
    </>
  );
}

/** One reveal per block: fade and lift once, the first time it scrolls into view. */
export function Reveal({ children, delay = 0, className }: { children: ReactNode; delay?: number; className?: string }) {
  const reduce = useReducedMotion();
  return (
    <motion.div
      className={className}
      initial={reduce ? false : { opacity: 0, y: 22 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: '0px 0px -10% 0px' }}
      transition={{ duration: 0.7, delay, ease: [0.2, 0.7, 0.1, 1] }}
    >
      {children}
    </motion.div>
  );
}

export function Spinner() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" style={{ animation: 'spin .9s linear infinite' }}>
      <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity=".25" strokeWidth="2" />
      <path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export const Check = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
export const CopyIcon = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="5" y="5" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
    <path d="M3 10.5V4a1 1 0 0 1 1-1h6.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
  </svg>
);
export const Arrow = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 8h10M9 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
