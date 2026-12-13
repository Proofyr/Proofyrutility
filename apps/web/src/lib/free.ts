import { useCallback, useEffect, useState } from 'react';
import { parseAbi, type Address, type WalletClient } from 'viem';
import { CuratorClient, FreeBountyClient } from '@proofyr/sdk/free';
import { API, ECONOMY, USDC, elysium } from './config.ts';
import { relayQuoteVerifier } from './poster.ts';
import { pub } from './wallet.tsx';

export const PROOF_DECIMALS = 18;

const opts = (walletClient: WalletClient) => ({ apiUrl: API, chainId: elysium.id, walletClient, publicClient: pub, verifyOptions: { verifyQuote: relayQuoteVerifier } });
export const freeClient = (w: WalletClient) => new FreeBountyClient(opts(w));
export const curatorClient = (w: WalletClient) => new CuratorClient(opts(w));

const POOL_PUBLIC_ABI = parseAbi([
  'function curator() view returns (address)',
  'function paused() view returns (bool)',
  'function params() view returns ((uint256 minLock, uint64 lockPeriod, uint256 maxReward, uint64 cooldown, uint256 epochBudget))',
  'function currentEpoch() view returns (uint256)',
  'function spentInEpoch(uint256) view returns (uint256)',
  'function EPOCH() view returns (uint64)',
]);
const BALANCE_ABI = parseAbi(['function balanceOf(address) view returns (uint256)']);

export interface PoolPublic {
  curator: Address | null;
  paused: boolean;
  minLock: bigint;
  lockPeriod: number;
  maxReward: bigint;
  cooldown: number;
  epochBudget: bigint;
  epochLeft: bigint;
  epochEndsAt: number;
  balance: bigint;
}

/** What anyone can see about the pool, without a wallet: read straight from the chain. */
export async function poolPublic(): Promise<PoolPublic> {
  const pool = ECONOMY.freeTaskPool;
  const read = <T>(functionName: string, args: unknown[] = []) => pub.readContract({ address: pool, abi: POOL_PUBLIC_ABI, functionName, args } as never) as Promise<T>;
  const [curator, paused, p, epoch, epochLen, balance] = await Promise.all([
    read<Address>('curator'), read<boolean>('paused'),
    read<{ minLock: bigint; lockPeriod: bigint; maxReward: bigint; cooldown: bigint; epochBudget: bigint }>('params'),
    read<bigint>('currentEpoch'), read<bigint>('EPOCH'),
    pub.readContract({ address: USDC, abi: BALANCE_ABI, functionName: 'balanceOf', args: [pool] }),
  ]);
  const spent = await read<bigint>('spentInEpoch', [epoch]);
  return {
    curator: /^0x0{40}$/i.test(curator) ? null : curator, paused,
    minLock: p.minLock, lockPeriod: Number(p.lockPeriod), maxReward: p.maxReward, cooldown: Number(p.cooldown), epochBudget: p.epochBudget,
    epochLeft: p.epochBudget > spent ? p.epochBudget - spent : 0n, epochEndsAt: Number((epoch + 1n) * epochLen), balance,
  };
}

export function usePoolPublic(): { data: PoolPublic | null; error: string | null; reload: () => void } {
  const [data, setData] = useState<PoolPublic | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    poolPublic().then(
      (d) => live && (setData(d), setError(null)),
      (e: unknown) => live && setError((e as Error).message),
    );
    return () => {
      live = false;
    };
  }, [n]);
  return { data, error, reload: useCallback(() => setN((x) => x + 1), []) };
}

/** Post transactions sent from this browser, kept until their outcome is known: never post twice. */
const SENT_KEY = 'proofyr.free.sent';
export const sentPosts = {
  all(): Record<string, { tx: `0x${string}`; at: number }> {
    try {
      return JSON.parse(localStorage.getItem(SENT_KEY) ?? '{}');
    } catch {
      return {};
    }
  },
  put(id: string, tx: `0x${string}`) {
    localStorage.setItem(SENT_KEY, JSON.stringify({ ...sentPosts.all(), [id]: { tx, at: Date.now() } }));
  },
  drop(id: string) {
    const all = sentPosts.all();
    delete all[id];
    localStorage.setItem(SENT_KEY, JSON.stringify(all));
  },
};

/** Whole days or hours, for lock periods and cooldowns. */
export const span = (sec: number) => (sec % 86_400 === 0 ? `${sec / 86_400} day${sec === 86_400 ? '' : 's'}` : `${Math.round(sec / 3600)} hours`);
