// The official contract addresses per chain. On these chains the SDK never takes an address from the
// API: a compromised or misconfigured API could otherwise name its own escrow, and the poster's
// approval and createTask would hand the reward to it.

import { getAddress, parseAbi, type Address, type PublicClient } from 'viem';

export interface Deployment {
  escrow: Address;
  registry: Address;
  factory: Address;
  usdc: Address;
  /** pays the free bounties $PROOF holders post (curated) */
  freeTaskPool?: Address;
}

export const CANONICAL_DEPLOYMENTS: Readonly<Record<number, Deployment>> = Object.freeze({
  99901: Object.freeze({
    escrow: '0x397347Be169CC719C86F52398573DFfbD5bA7914',
    registry: '0xD8F701EbfB3F4C3a06d1DF47a0091E40014a5429',
    factory: '0x06AeF8A7B1375C424F5F48aEb6204dc22c1EBD7f',
    usdc: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65',
    freeTaskPool: '0xb4dd24A2BBf0E2d946820E8bFd42Fee4Ce5918d7',
  }),
});

/** Canonical USDC per chain (Kinetiq docs); look-alike tokens exist on Elysium. */
export const CANONICAL_USDC: Readonly<Record<number, Address>> = Object.freeze(
  Object.fromEntries(Object.entries(CANONICAL_DEPLOYMENTS).map(([id, d]) => [id, d.usdc])),
);

/**
 * The escrow to use. On a chain with an official deployment it is always that one, and an API (or
 * an option) naming anything else is refused. Elsewhere (local devnets) the given address is used.
 */
export function checkedEscrow(chainId: number, fromApi: string, override?: string): Address {
  const pinned = CANONICAL_DEPLOYMENTS[chainId];
  if (!pinned) return getAddress(override ?? fromApi);
  if (override && getAddress(override) !== pinned.escrow) {
    throw new Error(`chain ${chainId} has an official escrow (${pinned.escrow}); another one cannot be configured`);
  }
  if (getAddress(fromApi) !== pinned.escrow) {
    throw new Error(`the API names escrow ${fromApi}, but the official escrow on chain ${chainId} is ${pinned.escrow}; refusing to continue`);
  }
  return pinned.escrow;
}

const ESCROW_REGISTRY_ABI = parseAbi(['function registry() view returns (address)']);

/** The arbiter registry the escrow itself trusts, read on-chain (it is immutable in the escrow). */
export async function registryOf(pub: PublicClient, chainId: number, escrow: Address): Promise<Address> {
  const registry = getAddress(await pub.readContract({ address: escrow, abi: ESCROW_REGISTRY_ABI, functionName: 'registry' }));
  const pinned = CANONICAL_DEPLOYMENTS[chainId];
  if (pinned && registry !== pinned.registry) throw new Error(`escrow ${escrow} points at an unexpected registry ${registry}`);
  return registry;
}
