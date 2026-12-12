import { MARK_END, MARK_INK, MARK_PASS, MARK_START, MARK_STROKE, MARK_TRACE } from '../lib/mark.ts';

// A bounty's seal: a guilloche rosette whose shape is derived from its terms hash, so every bounty
// has its own mark and the same terms always draw the same seal.

const COLORS: Record<string, string> = { proven: 'var(--proof)', open: 'var(--coin)', paid: 'var(--proof)', refunded: 'var(--mist-2)', cancelled: 'var(--mist-2)', sealed: 'var(--seal)' };

export function Seal({ hash, status = 'sealed', size = 48 }: { hash: string; status?: string; size?: number }) {
  const b = (i: number) => parseInt(hash.slice(2 + i * 2, 4 + i * 2) || '7f', 16);
  const R = 40;
  const r = 6 + (b(0) % 11) + (b(1) % 3) * 0.5;
  const d = 8 + (b(2) % 14);
  const turns = 8 + (b(3) % 8);
  let path = '';
  for (let s = 0; s <= Math.PI * 2 * turns; s += 0.05) {
    const x = 50 + (R - r) * Math.cos(s) * 0.92 + d * Math.cos(((R - r) / r) * s) * 0.42;
    const y = 50 + (R - r) * Math.sin(s) * 0.92 - d * Math.sin(((R - r) / r) * s) * 0.42;
    path += `${s === 0 ? 'M' : 'L'}${x.toFixed(2)} ${y.toFixed(2)}`;
  }
  const color = COLORS[status] ?? COLORS.sealed;
  return (
    <svg viewBox="0 0 100 100" width={size} height={size} aria-hidden="true" style={{ color, flex: 'none' }}>
      <circle cx="50" cy="50" r="47" fill="none" stroke="currentColor" strokeOpacity=".35" strokeWidth="1" strokeDasharray="2 3" />
      <path d={path} fill="none" stroke="currentColor" strokeWidth=".55" strokeOpacity=".85" />
      {status === 'paid' && <path d="M38 51l8 8 16-18" fill="none" stroke="currentColor" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
}

/** Proofyr's mark: the P drawn as the track an agent runs, from an open start pad to a green finish.
 *  `ink` draws the whole mark in one flat colour. */
export function Brandmark({ size = 30, ink }: { size?: number; ink?: string }) {
  const line = ink ?? MARK_INK;
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} aria-hidden="true" className="mark">
      <path d={MARK_TRACE} fill="none" stroke={line} strokeWidth={MARK_STROKE} strokeLinejoin="round" />
      <circle cx={MARK_START.cx} cy={MARK_START.cy} r={MARK_START.r} fill="none" stroke={line} strokeWidth={MARK_START.width} />
      <circle cx={MARK_END.cx} cy={MARK_END.cy} r={MARK_END.r} fill={ink ?? MARK_PASS} />
    </svg>
  );
}
