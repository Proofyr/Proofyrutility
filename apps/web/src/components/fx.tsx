// Site-wide motion layer: smooth inertia scroll, a cursor aura on the black field, spotlight light on
// cards, magnetic buttons, per-word heading reveals, hex-to-letter decrypting text, the one-time seal
// intro and the curtain between pages. Everything here backs off under prefers-reduced-motion and on
// touch screens, and only ever writes styles through the CSSOM (the CSP forbids inline <style>).

import { createElement, useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import { AnimatePresence, motion, useReducedMotion, useScroll, useSpring } from 'motion/react';
import Lenis from 'lenis';
import { BRAND } from '../lib/config.ts';
import { MARK_END, MARK_INK, MARK_PASS, MARK_START, MARK_STROKE, MARK_TRACE } from '../lib/mark.ts';

const ease = [0.2, 0.7, 0.1, 1] as const;
const prefersReduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const finePointer = () => window.matchMedia('(pointer: fine)').matches;

/* ------------------------------------------------------------------ smooth scroll */

let lenis: Lenis | null = null;

export function scrollToTop() {
  if (lenis) lenis.scrollTo(0, { immediate: true, force: true });
  else window.scrollTo({ top: 0 });
}

export function setScrollLocked(locked: boolean) {
  if (!lenis) return;
  if (locked) lenis.stop();
  else lenis.start();
}

export function useSmoothScroll() {
  useEffect(() => {
    if (prefersReduced()) return;
    lenis = new Lenis({
      autoRaf: true,
      lerp: 0.09,
      wheelMultiplier: 0.95,
      anchors: { offset: -96 },
      allowNestedScroll: true,
      stopInertiaOnNavigate: true,
    });
    return () => {
      lenis?.destroy();
      lenis = null;
    };
  }, []);
}

/* ------------------------------------------------------------------ pointer effects */

/** Cards that catch a soft light under the cursor. Kept in sync with the `.fx-spot` rules in app.css. */
const SPOT = '.panel, .problem, .cant > div, .stat, .card, .wallet-card, .tool, .closing, .faq details, .aud';
const MAGNET = '.btn:not(.small):not([disabled]), .brand';

export function usePointerFx() {
  useEffect(() => {
    if (!finePointer() || prefersReduced()) return;
    const root = document.documentElement;
    let magnet: HTMLElement | null = null;
    let tx = window.innerWidth / 2;
    let ty = window.innerHeight / 3;
    let ax = tx;
    let ay = ty;
    let raf = 0;
    const aura = document.querySelector<HTMLElement>('.cursor-aura');

    const loop = () => {
      ax += (tx - ax) * 0.12;
      ay += (ty - ay) * 0.12;
      if (aura) {
        aura.style.transform = `translate3d(${ax}px, ${ay}px, 0)`;
        aura.classList.add("live");
      }
      raf = Math.abs(tx - ax) + Math.abs(ty - ay) > 0.4 ? requestAnimationFrame(loop) : 0;
    };

    const releaseMagnet = () => {
      if (magnet) magnet.style.translate = '';
      magnet = null;
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      tx = e.clientX;
      ty = e.clientY;
      if (!raf) raf = requestAnimationFrame(loop);
      root.style.setProperty('--px', `${e.clientX}px`);
      root.style.setProperty('--py', `${e.clientY}px`);

      const t = e.target instanceof Element ? e.target : null;
      const card = t?.closest<HTMLElement>(SPOT);
      if (card) {
        const r = card.getBoundingClientRect();
        card.style.setProperty('--mx', `${e.clientX - r.left}px`);
        card.style.setProperty('--my', `${e.clientY - r.top}px`);
      }

      const m = t?.closest<HTMLElement>(MAGNET) ?? null;
      if (m !== magnet) releaseMagnet();
      if (m) {
        magnet = m;
        const r = m.getBoundingClientRect();
        const dx = (e.clientX - (r.left + r.width / 2)) * 0.22;
        const dy = (e.clientY - (r.top + r.height / 2)) * 0.32;
        m.style.translate = `${dx.toFixed(1)}px ${dy.toFixed(1)}px`;
      }
    };
    const onLeave = () => releaseMagnet();

    document.addEventListener('pointermove', onMove, { passive: true });
    document.documentElement.addEventListener('pointerleave', onLeave);
    root.classList.add('fx-on');
    return () => {
      document.removeEventListener('pointermove', onMove);
      document.documentElement.removeEventListener('pointerleave', onLeave);
      root.classList.remove('fx-on');
      cancelAnimationFrame(raf);
      releaseMagnet();
    };
  }, []);
}

/** A faint pool of light that trails the cursor across the black page. */
export function CursorAura() {
  return <div className="cursor-aura" aria-hidden="true" />;
}

/** A hairline at the very top of the viewport that fills as you read. */
export function ScrollProgress() {
  const { scrollYProgress } = useScroll();
  const scaleX = useSpring(scrollYProgress, { stiffness: 140, damping: 30, mass: 0.4 });
  return <motion.div className="scroll-progress" style={{ scaleX }} aria-hidden="true" />;
}

/* ------------------------------------------------------------------ text */

type TextTag = 'h1' | 'h2' | 'h3' | 'p';

/** Heading that arrives word by word, each one lifting out of a blur. */
export function Words({ text, as = 'h2', className, delay = 0, id }: { text: string; as?: TextTag; className?: string; delay?: number; id?: string }) {
  const reduce = useReducedMotion();
  if (reduce) return createElement(as, { className, id }, text);
  const Tag = motion[as];
  const words = text.split(' ');
  return (
    <Tag
      className={className}
      id={id}
      aria-label={text}
      initial="hidden"
      whileInView="shown"
      viewport={{ once: true, margin: '0px 0px -12% 0px' }}
      transition={{ staggerChildren: 0.055, delayChildren: delay }}
    >
      {words.map((w, i) => (
        <span key={i} aria-hidden="true">
          <motion.span
            className="fx-word"
            variants={{
              hidden: { opacity: 0, y: '0.45em', filter: 'blur(12px)' },
              shown: { opacity: 1, y: 0, filter: 'blur(0px)', transition: { duration: 0.9, ease } },
            }}
          >
            {w}
          </motion.span>
          {i < words.length - 1 ? ' ' : null}
        </span>
      ))}
    </Tag>
  );
}

const GLYPHS = '0123456789abcdef';

/**
 * Text that starts as sealed hex and decrypts into letters from left to right, the way a hidden
 * test only becomes readable inside the enclave. The final text holds the layout from the first
 * frame, so nothing around it shifts while it resolves.
 */
export function Decrypt({ text, delay = 0, speed = 34, className }: { text: string; delay?: number; speed?: number; className?: string }) {
  const live = useRef<HTMLSpanElement>(null);
  const reduce = useReducedMotion();
  useEffect(() => {
    const el = live.current;
    if (!el) return;
    if (reduce) {
      el.textContent = '';
      return;
    }
    const plain = el.previousElementSibling as HTMLElement | null;
    const box = el.closest<HTMLElement>(".decrypt");
    box?.classList.remove("done");
    let raf = 0;
    let start = 0;
    const n = text.length;
    const step = (now: number) => {
      if (!start) start = now;
      const t = now - start - delay * 1000;
      const solved = Math.max(0, Math.min(n, Math.floor(t / speed)));
      if (solved >= n) {
        box?.classList.add("done");
        return;
      }
      let out = "";
      for (let i = solved; i < n; i++) {
        const c = text[i]!;
        // the front of the unsolved run flickers, the tail holds still like settled ciphertext
        out += c === " " ? " " : t < 0 || i < solved + 8 ? GLYPHS[(Math.random() * 16) | 0] : GLYPHS[(i * 7 + 3) % 16];
      }
      if (plain) plain.textContent = text.slice(0, solved);
      el.textContent = out;
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [text, delay, speed, reduce]);
  return (
    <span className={`decrypt${className ? ` ${className}` : ''}`} aria-label={text}>
      <span className="decrypt-ghost" aria-hidden="true">{text}</span>
      <span className="decrypt-run" aria-hidden="true">
        <span className="decrypt-plain">{reduce ? text : ''}</span>
        <span className="decrypt-sealed" ref={live} />
      </span>
    </span>
  );
}

/* ------------------------------------------------------------------ intro and page curtain */

const INTRO_MS = 1900;
const introWillShow = (() => {
  try {
    return !prefersReduced() && !sessionStorage.getItem("proofyr.intro");
  } catch {
    return false;
  }
})();
const introEndsAt = introWillShow ? performance.now() + INTRO_MS - 350 : 0;

/** Seconds left before the intro curtain starts lifting, so the hero can time its own entrance. */
export const introRemaining = () => Math.max(0, (introEndsAt - performance.now()) / 1000);

/** Once per browser session: the P rises, the check carves its counter, the name decrypts, and the curtain lifts. */
export function Intro() {
  const [show, setShow] = useState(introWillShow);
  useEffect(() => {
    if (!show) return;
    try {
      sessionStorage.setItem('proofyr.intro', '1');
    } catch {
      /* private mode: show it every time, harmless */
    }
    setScrollLocked(true);
    const t = setTimeout(() => setShow(false), INTRO_MS);
    return () => {
      clearTimeout(t);
      setScrollLocked(false);
    };
  }, [show]);
  return (
    <AnimatePresence>
      {show && (
        <motion.div
          className="intro"
          aria-hidden="true"
          initial={{ clipPath: 'inset(0% 0% 0% 0%)' }}
          exit={{ clipPath: 'inset(0% 0% 100% 0%)', transition: { duration: 0.9, ease: [0.76, 0, 0.24, 1] } }}
          onClick={() => setShow(false)}
        >
          <svg viewBox="0 0 64 64" width="112" height="112">
            <motion.circle cx={MARK_START.cx} cy={MARK_START.cy} r={MARK_START.r} fill="none" stroke={MARK_INK} strokeWidth={MARK_START.width} initial={{ scale: 0, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ duration: 0.3, ease }} />
            <motion.path d={MARK_TRACE} fill="none" stroke={MARK_INK} strokeWidth={MARK_STROKE} strokeLinejoin="round" initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ delay: 0.2, duration: 0.75, ease }} />
            <motion.circle cx={MARK_END.cx} cy={MARK_END.cy} r={MARK_END.r} fill={MARK_PASS} initial={{ scale: 0 }} animate={{ scale: 1 }} transition={{ delay: 0.92, type: 'spring', stiffness: 420, damping: 16 }} />
          </svg>
          <div className="intro-word">
            <Decrypt text={BRAND} delay={0.25} speed={90} />
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** A black curtain that lifts off each new section of the site, with a thin line of light at its edge. */
export function RouteCurtain() {
  const loc = useLocation();
  const section = loc.pathname.split('/')[1] ?? '';
  const first = useRef(true);
  const [key, setKey] = useState<string | null>(null);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (prefersReduced()) return;
    setKey(`${section}-${Date.now()}`);
  }, [section]);
  return (
    <AnimatePresence>
      {key && (
        <motion.div
          key={key}
          className="curtain"
          aria-hidden="true"
          initial={{ clipPath: 'inset(0% 0% 0% 0%)' }}
          animate={{ clipPath: 'inset(0% 0% 100% 0%)' }}
          transition={{ duration: 0.75, ease: [0.76, 0, 0.24, 1], delay: 0.05 }}
          onAnimationComplete={() => setKey(null)}
        />
      )}
    </AnimatePresence>
  );
}

/** Content that eases in under the curtain, keyed to the site section. No filter here: a filter on
 *  an ancestor would become the containing block for position: fixed elements inside pages. */
export function PageIn({ children }: { children: ReactNode }) {
  const loc = useLocation();
  const section = loc.pathname.split("/")[1] ?? "";
  const reduce = useReducedMotion();
  return (
    <motion.div key={section} initial={reduce ? false : { opacity: 0, y: 28 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.8, ease, delay: 0.18 }}>
      {children}
    </motion.div>
  );
}
