import { defineChain, type Address } from 'viem';

export const BRAND = 'Proofyr';
export const SITE_ORIGIN = 'https://proofyr.com';
/** Reown (WalletConnect) Cloud project id. Public by design: it identifies the app to the relay, it is not a secret. */
export const WALLETCONNECT_PROJECT_ID = '4d840eb10a0005206b4f293113ac78f1';
export const API = '/api';
export const RPC_URL = 'https://rpc.elysium.kinetiq.xyz';
export const EXPLORER = 'https://elysium.kinetiq.xyz';
export const REPO_URL = 'https://github.com/Proofyr/Proofyrutility';
export const X_URL = 'https://x.com/Proofyr';
export const USDC: Address = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65';
/** the $PROOF token (launched 13 Dec 2026 through Montra) */
export const PROOF_TOKEN: Address = '0x483ABb9cf2aD4fE4FF166cB682F7AD3Fe537F654';
/** The $PROOF economy contracts (deployments/elysium-99901-economy.json), all owned by the admin Safe. */
export const ECONOMY = {
  feeRouter: '0x57E9065c990a6dE3cefDf438BC8c866E8c04E04E',
  buybackBurner: '0xBCdc6fCE4225C6B6a5CE5e0F91cA713161CA0e75',
  freeTaskPool: '0xb4dd24A2BBf0E2d946820E8bFd42Fee4Ce5918d7',
} as const satisfies Record<string, Address>;
/**
 * The deployed contracts, built into the site. The API's /config must name exactly these (see api.ts),
 * so a compromised or misconfigured API cannot point a wallet at other contracts.
 */
export const ESCROW: Address = '0x397347Be169CC719C86F52398573DFfbD5bA7914';
export const REGISTRY: Address = '0xD8F701EbfB3F4C3a06d1DF47a0091E40014a5429';
export const FACTORY: Address = '0x06AeF8A7B1375C424F5F48aEb6204dc22c1EBD7f';
/** block the contracts were deployed in; no Proofyr event is older */
export const DEPLOY_BLOCK = 23_342_966n;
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
