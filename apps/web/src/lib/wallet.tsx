// Wallet connection without third-party SDKs: EIP-6963 discovery (every injected wallet announces
// itself), with window.ethereum as a fallback. Nothing is stored except which wallet was used last.

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { createPublicClient, createWalletClient, custom, getAddress, http, numberToHex, type Address, type EIP1193Provider, type PublicClient, type WalletClient } from 'viem';
import { elysium, EXPLORER, RPC_URL } from './config.ts';

export interface WalletInfo {
  uuid: string;
  name: string;
  icon: string;
  rdns: string;
  provider: EIP1193Provider;
}

interface Ctx {
  wallets: WalletInfo[];
  active: WalletInfo | null;
  account: Address | null;
  chainId: number | null;
  onChain: boolean;
  pub: PublicClient;
  walletClient: WalletClient | null;
  picker: boolean;
  openPicker: () => void;
  closePicker: () => void;
  connect: (w: WalletInfo) => Promise<void>;
  disconnect: () => void;
  switchChain: () => Promise<void>;
  /** connected, on Elysium, with a wallet client; prompts what is missing */
  ready: () => Promise<WalletClient>;
}

const WalletCtx = createContext<Ctx | null>(null);
export const pub = createPublicClient({ chain: elysium, transport: http(RPC_URL, { retryCount: 2, timeout: 20_000 }) }) as PublicClient;

const LAST = 'proofyr.wallet';

export function WalletProvider({ children }: { children: ReactNode }) {
  const [wallets, setWallets] = useState<WalletInfo[]>([]);
  const [active, setActive] = useState<WalletInfo | null>(null);
  const [account, setAccount] = useState<Address | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);
  const [picker, setPicker] = useState(false);

  // discover wallets
  useEffect(() => {
    const seen = new Map<string, WalletInfo>();
    const onAnnounce = (e: Event) => {
      const d = (e as CustomEvent<{ info: { uuid: string; name: string; icon: string; rdns: string }; provider: EIP1193Provider }>).detail;
      if (!d?.info?.uuid || seen.has(d.info.uuid)) return;
      // only data: image icons (a wallet could otherwise make us load a remote URL)
      const icon = typeof d.info.icon === 'string' && d.info.icon.startsWith('data:image/') ? d.info.icon : '';
      seen.set(d.info.uuid, { uuid: d.info.uuid, name: String(d.info.name).slice(0, 40), icon, rdns: String(d.info.rdns), provider: d.provider });
      setWallets([...seen.values()]);
    };
    window.addEventListener('eip6963:announceProvider', onAnnounce);
    window.dispatchEvent(new Event('eip6963:requestProvider'));
    const t = setTimeout(() => {
      const eth = (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
      if (seen.size === 0 && eth) {
        seen.set('injected', { uuid: 'injected', name: 'Browser wallet', icon: '', rdns: 'injected', provider: eth });
        setWallets([...seen.values()]);
      }
    }, 400);
    return () => {
      window.removeEventListener('eip6963:announceProvider', onAnnounce);
      clearTimeout(t);
    };
  }, []);

  // silently restore the last wallet if it already authorised this site
  useEffect(() => {
    const last = localStorage.getItem(LAST);
    if (!last || active) return;
    const w = wallets.find((x) => x.rdns === last);
    if (!w) return;
    (async () => {
      const accs = (await w.provider.request({ method: 'eth_accounts' }).catch(() => [])) as string[];
      if (accs[0]) {
        setActive(w);
        setAccount(getAddress(accs[0]));
        setChainId(Number(await w.provider.request({ method: 'eth_chainId' })));
      }
    })();
  }, [wallets, active]);

  // follow account / chain changes
  useEffect(() => {
    if (!active) return;
    const p = active.provider as EIP1193Provider & { on?: (e: string, f: (...a: unknown[]) => void) => void; removeListener?: (e: string, f: (...a: unknown[]) => void) => void };
    const onAcc = (accs: unknown) => {
      const a = (accs as string[])[0];
      setAccount(a ? getAddress(a) : null);
      if (!a) setActive(null);
    };
    const onChain = (id: unknown) => setChainId(Number(id));
    p.on?.('accountsChanged', onAcc);
    p.on?.('chainChanged', onChain);
    return () => {
      p.removeListener?.('accountsChanged', onAcc);
      p.removeListener?.('chainChanged', onChain);
    };
  }, [active]);

  const connect = useCallback(async (w: WalletInfo) => {
    const accs = (await w.provider.request({ method: 'eth_requestAccounts' })) as string[];
    if (!accs[0]) throw new Error('the wallet returned no account');
    setActive(w);
    setAccount(getAddress(accs[0]));
    setChainId(Number(await w.provider.request({ method: 'eth_chainId' })));
    localStorage.setItem(LAST, w.rdns);
    setPicker(false);
  }, []);

  const disconnect = useCallback(() => {
    setActive(null);
    setAccount(null);
    setChainId(null);
    localStorage.removeItem(LAST);
  }, []);

  const switchChain = useCallback(async () => {
    if (!active) throw new Error('connect a wallet first');
    const hex = numberToHex(elysium.id);
    try {
      await active.provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: hex }] });
    } catch (e) {
      if ((e as { code?: number }).code !== 4902 && !/unrecognized|not added|unknown chain/i.test(String((e as Error).message))) throw e;
      await active.provider.request({
        method: 'wallet_addEthereumChain',
        params: [{ chainId: hex, chainName: 'Elysium', nativeCurrency: elysium.nativeCurrency, rpcUrls: [RPC_URL], blockExplorerUrls: [EXPLORER] }],
      });
    }
    setChainId(Number(await active.provider.request({ method: 'eth_chainId' })));
  }, [active]);

  const walletClient = useMemo(
    () => (active && account ? createWalletClient({ account, chain: elysium, transport: custom(active.provider) }) : null),
    [active, account],
  );

  const ready = useCallback(async () => {
    if (!active || !account || !walletClient) {
      setPicker(true);
      throw new Error('connect a wallet first');
    }
    const id = Number(await active.provider.request({ method: 'eth_chainId' }));
    if (id !== elysium.id) await switchChain();
    return walletClient;
  }, [active, account, walletClient, switchChain]);

  const value: Ctx = {
    wallets, active, account, chainId, onChain: chainId === elysium.id, pub, walletClient, picker,
    openPicker: () => setPicker(true), closePicker: () => setPicker(false), connect, disconnect, switchChain, ready,
  };
  return <WalletCtx.Provider value={value}>{children}</WalletCtx.Provider>;
}

export function useWallet(): Ctx {
  const c = useContext(WalletCtx);
  if (!c) throw new Error('WalletProvider missing');
  return c;
}

/** Human-readable wallet errors (user rejection is not an error worth shouting about). */
export function walletError(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string; code?: number; cause?: { code?: number } };
  if (err?.code === 4001 || err?.cause?.code === 4001 || /user rejected|denied/i.test(err?.message ?? '')) return 'You declined the request in your wallet.';
  return err?.shortMessage ?? err?.message ?? String(e);
}
