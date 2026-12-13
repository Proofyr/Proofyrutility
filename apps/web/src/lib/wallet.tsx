// Wallet connection through RainbowKit + wagmi. Pages keep using useWallet(); this file is the only
// place that knows about the libraries.
//
// Choices that keep wallets (MetaMask in particular) from flagging the site:
// - Installed wallets connect through EIP-6963 discovery, straight to the extension. The MetaMask SDK
//   connector is not used: it adds analytics calls and its own injected UI. The MetaMask app connects
//   through plain WalletConnect instead.
// - WalletConnect metadata names this exact origin and an icon served from it, so the Verify check in
//   the wallet sees a matching domain.
// - The only chain is Elysium, defined exactly as on chainlist (name, HYPE, RPC, explorer), so adding
//   it in a wallet never shows a "network details don't match" warning.
// - RainbowKit runs with theme={null}: its colours come from a static stylesheet, because the CSP
//   forbids injected <style> tags.

import '@rainbow-me/rainbowkit/styles.css';
import '../styles/rainbowkit-theme.css';
import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from 'react';
import { createPublicClient, http as viemHttp, type Address, type PublicClient, type WalletClient } from 'viem';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { WagmiProvider, createConfig, http, useAccount, useDisconnect } from 'wagmi';
import { getAccount, getWalletClient, switchChain as wagmiSwitchChain } from 'wagmi/actions';
import {
  RainbowKitProvider,
  connectorsForWallets,
  useAccountModal,
  useChainModal,
  useConnectModal,
  type DisclaimerComponent,
  type Wallet,
} from '@rainbow-me/rainbowkit';
import { injectedWallet, okxWallet, rabbyWallet, rainbowWallet, trustWallet, walletConnectWallet } from '@rainbow-me/rainbowkit/wallets';
import { BRAND, RPC_URL, SITE_ORIGIN, WALLETCONNECT_PROJECT_ID, elysium } from './config.ts';
import { setScrollLocked } from '../components/fx.tsx';
import metaMaskIcon from '../assets/wallets/metamask.svg';

// reads issued together are sent as one Multicall3 call (deployed on Elysium at the canonical address)
export const pub = createPublicClient({ chain: elysium, batch: { multicall: true }, transport: viemHttp(RPC_URL, { retryCount: 2, timeout: 20_000 }) }) as PublicClient;

// the origin the page is actually served from, so WalletConnect's domain check always matches
const origin = typeof window !== 'undefined' && window.location?.origin?.startsWith('http') ? window.location.origin : SITE_ORIGIN;

type WalletParams = Parameters<typeof walletConnectWallet>[0];

/**
 * WalletConnect through RainbowKit's own QR screen only. Under its usual id RainbowKit also offers the
 * Reown modal, which needs inline styles the CSP does not allow.
 */
const walletConnectQrWallet = (params: WalletParams): Wallet => ({ ...walletConnectWallet(params), id: 'walletConnectQr' });

/**
 * MetaMask without the MetaMask SDK. With the extension installed it announces itself over EIP-6963 and
 * this entry is dropped (same rdns). Otherwise this one connects the MetaMask app through WalletConnect:
 * a QR code on desktop, a link that opens the app on a phone.
 */
const metaMaskAppWallet = (params: WalletParams): Wallet => {
  const link = (uri: string) => `https://metamask.app.link/wc?uri=${encodeURIComponent(uri)}`;
  return {
    id: 'metaMaskApp',
    name: 'MetaMask',
    rdns: 'io.metamask',
    iconUrl: metaMaskIcon,
    iconAccent: '#f6851a',
    iconBackground: '#fff',
    downloadUrls: {
      android: 'https://play.google.com/store/apps/details?id=io.metamask',
      ios: 'https://apps.apple.com/us/app/metamask/id1438144202',
      mobile: 'https://metamask.io/download',
      qrCode: 'https://metamask.io/download',
      chrome: 'https://chrome.google.com/webstore/detail/metamask/nkbihfbeogaeaoehlefnkodbefgpgknn',
      edge: 'https://microsoftedge.microsoft.com/addons/detail/metamask/ejbalbakoplchlghecdalmeeeajnimhm',
      firefox: 'https://addons.mozilla.org/firefox/addon/ether-metamask',
      browserExtension: 'https://metamask.io/download',
    },
    mobile: { getUri: link },
    qrCode: {
      getUri: link,
      instructions: {
        learnMoreUrl: 'https://metamask.io/faqs/',
        steps: [
          { step: 'install', title: 'wallet_connectors.metamask.qr_code.step1.title', description: 'wallet_connectors.metamask.qr_code.step1.description' },
          { step: 'create', title: 'wallet_connectors.metamask.qr_code.step2.title', description: 'wallet_connectors.metamask.qr_code.step2.description' },
          { step: 'refresh', title: 'wallet_connectors.metamask.qr_code.step3.title', description: 'wallet_connectors.metamask.qr_code.step3.description' },
        ],
      },
    },
    createConnector: walletConnectWallet(params).createConnector,
  };
};

// Wallets that announce themselves over EIP-6963 are listed by name under "Installed". Extensions answer
// the request synchronously, so this set is filled before the wallet list below is built.
const announced = new Set<string>();
if (typeof window !== 'undefined') {
  window.addEventListener('eip6963:announceProvider', (e) => {
    const rdns = (e as CustomEvent<{ info?: { rdns?: string } }>).detail?.info?.rdns;
    if (rdns) announced.add(rdns);
  });
  window.dispatchEvent(new Event('eip6963:requestProvider'));
}

/**
 * The generic "Browser Wallet" entry, only for an older wallet that injects window.ethereum without
 * announcing itself. Otherwise it would repeat a wallet already listed, or, with no wallet at all,
 * offer a button that cannot work.
 */
const legacyInjectedWallet = (): Wallet => ({
  ...injectedWallet(),
  hidden: () => typeof window === 'undefined' || !(window as { ethereum?: unknown }).ethereum || announced.size > 0,
});

const connectors = connectorsForWallets(
  [
    { groupName: 'Popular', wallets: [metaMaskAppWallet, rabbyWallet, rainbowWallet, trustWallet, okxWallet, walletConnectQrWallet] },
    { groupName: 'Other', wallets: [legacyInjectedWallet] },
  ],
  {
    appName: BRAND,
    projectId: WALLETCONNECT_PROJECT_ID,
    appDescription: 'Code bounties for AI agents, paid from escrow on Elysium only when the tests pass.',
    appUrl: origin,
    appIcon: `${origin}/icon-512.png`,
  },
);

export const wagmiConfig = createConfig({
  chains: [elysium],
  connectors,
  transports: { [elysium.id]: http(RPC_URL, { retryCount: 2, timeout: 20_000 }) },
  multiInjectedProviderDiscovery: true,
});

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } });

const Disclaimer: DisclaimerComponent = ({ Text, Link }) => (
  <Text>
    {BRAND} never sees your keys. Every transaction is described in plain words before your wallet asks you to sign. You need USDC and a little
    HYPE for gas on Elysium: <Link href="/docs/quickstart">how to get them</Link>.
  </Text>
);

interface Ctx {
  account: Address | null;
  chainId: number | null;
  onChain: boolean;
  pub: PublicClient;
  /** opens the wallet list */
  openPicker: () => void;
  /** opens the account panel (address, copy, disconnect); on another network, the network panel (switch, disconnect) */
  openAccount: () => void;
  disconnect: () => void;
  switchChain: () => Promise<void>;
  /** connected, on Elysium, with a wallet client; prompts what is missing */
  ready: () => Promise<WalletClient>;
}

const WalletCtx = createContext<Ctx | null>(null);

/** Stops the page's smooth scroll while a RainbowKit dialog is open, so the dialog scrolls normally. */
function ScrollGuard() {
  const { connectModalOpen } = useConnectModal();
  const { accountModalOpen } = useAccountModal();
  const { chainModalOpen } = useChainModal();
  const open = connectModalOpen || accountModalOpen || chainModalOpen;
  useEffect(() => {
    setScrollLocked(open);
    return () => setScrollLocked(false);
  }, [open]);
  return null;
}

function WalletState({ children }: { children: ReactNode }) {
  const { address, chainId, status } = useAccount();
  const { disconnect } = useDisconnect();
  const { openConnectModal } = useConnectModal();
  // RainbowKit offers the account modal only on Elysium; on another network the chain modal takes its place
  const { openAccountModal } = useAccountModal();
  const { openChainModal } = useChainModal();

  const switchChain = useCallback(async () => {
    // wagmi asks the wallet to switch and, if it doesn't know Elysium yet, to add it with the chainlist details
    await wagmiSwitchChain(wagmiConfig, { chainId: elysium.id });
  }, []);

  const ready = useCallback(async () => {
    const acc = getAccount(wagmiConfig);
    if (acc.status !== 'connected' || !acc.address) {
      openConnectModal?.();
      throw new Error('connect a wallet first');
    }
    if (acc.chainId !== elysium.id) await wagmiSwitchChain(wagmiConfig, { chainId: elysium.id });
    return (await getWalletClient(wagmiConfig, { chainId: elysium.id })) as unknown as WalletClient;
  }, [openConnectModal]);

  const account = status === 'connected' && address ? address : null;
  const value = useMemo<Ctx>(
    () => ({
      account,
      chainId: account ? (chainId ?? null) : null,
      onChain: !!account && chainId === elysium.id,
      pub,
      openPicker: () => openConnectModal?.(),
      openAccount: () => (openAccountModal ?? openChainModal)?.(),
      disconnect: () => disconnect(),
      switchChain,
      ready,
    }),
    [account, chainId, openConnectModal, openAccountModal, openChainModal, disconnect, switchChain, ready],
  );
  return <WalletCtx.Provider value={value}>{children}</WalletCtx.Provider>;
}

export function WalletProvider({ children }: { children: ReactNode }) {
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <RainbowKitProvider theme={null} modalSize="compact" initialChain={elysium} appInfo={{ appName: BRAND, disclaimer: Disclaimer, learnMoreUrl: '/docs/quickstart' }}>
          <ScrollGuard />
          <WalletState>{children}</WalletState>
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}

export function useWallet(): Ctx {
  const c = useContext(WalletCtx);
  if (!c) throw new Error('WalletProvider missing');
  return c;
}

/** Human-readable wallet errors (user rejection is not an error worth shouting about). */
/** True when the person declined in their wallet, so nothing was signed or sent. */
export function walletRejected(e: unknown): boolean {
  const err = e as { message?: string; code?: number; cause?: { code?: number; cause?: { code?: number } } };
  return err?.code === 4001 || err?.cause?.code === 4001 || err?.cause?.cause?.code === 4001 || /user rejected|user denied|denied transaction|rejected the request/i.test(err?.message ?? '');
}

export function walletError(e: unknown): string {
  if (walletRejected(e)) return 'You declined the request in your wallet.';
  const err = e as { shortMessage?: string; message?: string };
  return err?.shortMessage ?? err?.message ?? String(e);
}
