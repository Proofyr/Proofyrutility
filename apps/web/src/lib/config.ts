import { defineChain, type Address } from 'viem';

export const BRAND = 'Proofyr';
export const SITE_ORIGIN = 'https://proofyr.com';
/** Reown (WalletConnect) Cloud project id. Public by design: it identifies the app to the relay, it is not a secret. */
export const WALLETCONNECT_PROJECT_ID = '4d840eb10a0005206b4f293113ac78f1';
export const API = '/api';
export const RPC_URL = 'https://rpc.elysium.kinetiq.xyz';
export const EXPLORER = 'https://elysium.kinetiq.xyz';
export const REPO_URL = 'https://github.com/Proofyr/Proofyrutility';
export const USDC: Address = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65';
export const USDC_DECIMALS = 6;
export const PILOT_CAP_USDC = 50;
export const FEE_BPS = 500;

export const elysium = defineChain({
  id: 99901,
  name: 'Elysium',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: 'Elysium explorer', url: EXPLORER } },
  // canonical Multicall3 (same code hash as on Ethereum), so pages can read many values in one request
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
});

export const explorerAddr = (a: string) => `${EXPLORER}/address/${a}`;
export const explorerTx = (h: string) => `${EXPLORER}/tx/${h}`;
