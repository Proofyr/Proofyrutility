import { formatUnits } from 'viem';
import { USDC_DECIMALS } from './config.ts';

export const short = (a?: string | null, n = 4) => (a ? `${a.slice(0, 2 + n)}…${a.slice(-n)}` : '');

export function usdc(raw: string | bigint | number | null | undefined, digits = 2): string {
  if (raw === null || raw === undefined || raw === '') return '0';
  const v = Number(formatUnits(BigInt(raw), USDC_DECIMALS));
  return v.toLocaleString('en-US', { minimumFractionDigits: v % 1 === 0 && digits === 2 ? 0 : digits, maximumFractionDigits: digits });
}

export function until(ts: number, now = Date.now() / 1000): string {
  const s = Math.round(ts - now);
  const abs = Math.abs(s);
  const d = Math.floor(abs / 86400);
  const h = Math.floor((abs % 86400) / 3600);
  const m = Math.floor((abs % 3600) / 60);
  const txt = d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : m ? `${m}m` : `${abs % 60}s`;
  return s >= 0 ? `in ${txt}` : `${txt} ago`;
}

export const date = (ts: number) =>
  new Date(ts * 1000).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
