// Find and check the arbiter that will judge: attested (TEE quote, RTMR3 replay) AND registered
// on-chain with the same compose hash, not revoked. Shared by workers (who seal solutions to it)
// and posters (who seal hidden tests to it and need it active before their deadline).

import { getAddress, hexToBytes, parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { arbiterSettingsFromCompose, verifyArbiter, type ArbiterSettings, type VerifyOptions } from '@proofyr/core';

export const REGISTRY_ABI = parseAbi([
  'function getArbiter(address signer) view returns ((bytes32 composeHash, uint64 activatesAt, bool revoked, string attestationURI))',
  'function isActive(address signer) view returns (bool)',
]);

export interface ApiConfig {
  chainId: number;
  escrow: Address;
  registry: Address;
  factory: Address;
  /** the FreeTaskPool, where this deployment has one */
  freeTaskPool?: Address | null;
  arbiterUrl: string;
}

export interface ResolvedArbiter {
  url: string;
  signer: Address;
  sealPublicKey: Uint8Array;
  composeHash: Hex | null;
  /** 'tee-attested' on real chains; 'dev-unattested' only on local devnets */
  mode: 'tee-attested' | 'dev-unattested';
  /** unix seconds when the registry lets this signer settle awards */
  activatesAt: number;
  active: boolean;
  /** pinned settings read from the attested compose (empty in dev mode) */
  settings: ArbiterSettings;
}

export class ArbiterUnavailableError extends Error {}

/**
 * `config.escrow` and `config.registry` must already be checked by the caller (pinned escrow, registry
 * read from the escrow on-chain); `chainId` is the caller's own, never the API's.
 */
export async function resolveArbiter(o: {
  config: ApiConfig;
  chainId: number;
  pub: PublicClient;
  trustDevArbiter?: boolean;
  fetchImpl?: typeof fetch;
  verifyOptions?: VerifyOptions;
}): Promise<ResolvedArbiter> {
  const f = o.fetchImpl ?? fetch;
  let signer: Address;
  let sealPublicKey: Hex;
  let composeHash: Hex | null = null;
  let settings: ArbiterSettings = { allowedImages: [] };
  if (o.trustDevArbiter) {
    if (o.chainId !== 31337 || o.config.chainId !== 31337) throw new Error('trustDevArbiter is only allowed on a local devnet');
    const info = (await (await f(`${o.config.arbiterUrl}/info`)).json()) as { signer: Address; sealPublicKey: Hex };
    signer = getAddress(info.signer);
    sealPublicKey = info.sealPublicKey;
  } else {
    const id = await verifyArbiter(o.config.arbiterUrl, { ...o.verifyOptions, fetchImpl: o.verifyOptions?.fetchImpl ?? o.fetchImpl });
    signer = getAddress(id.signer);
    sealPublicKey = id.sealPublicKey;
    composeHash = id.composeHash;
    settings = arbiterSettingsFromCompose(id.appCompose);
    if (settings.chainId !== undefined && settings.chainId !== o.chainId) throw new ArbiterUnavailableError('arbiter is pinned to another chain');
    if (settings.escrow && getAddress(settings.escrow) !== getAddress(o.config.escrow)) throw new ArbiterUnavailableError('arbiter is pinned to another escrow');
  }

  const reg = await o.pub.readContract({ address: o.config.registry, abi: REGISTRY_ABI, functionName: 'getArbiter', args: [signer] });
  if (reg.activatesAt === 0n) throw new ArbiterUnavailableError('the arbiter signer is not registered on-chain');
  if (reg.revoked) throw new ArbiterUnavailableError('the arbiter signer has been revoked');
  if (composeHash && reg.composeHash.toLowerCase() !== composeHash.toLowerCase()) {
    throw new ArbiterUnavailableError('the arbiter runs different code than the registry pins');
  }
  const active = await o.pub.readContract({ address: o.config.registry, abi: REGISTRY_ABI, functionName: 'isActive', args: [signer] });
  return {
    url: o.config.arbiterUrl, signer, sealPublicKey: hexToBytes(sealPublicKey), composeHash,
    mode: o.trustDevArbiter ? 'dev-unattested' : 'tee-attested', activatesAt: Number(reg.activatesAt), active, settings,
  };
}
