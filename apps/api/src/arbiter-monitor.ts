// Watches the live arbiter: verifies its TEE attestation end-to-end and cross-checks the attested
// identity against ArbiterRegistry on-chain. The result feeds the "arbiter verified" badge.
//
// This is a convenience for the UI. The "Verify yourself" button must repeat the same check in the
// user's browser (core.verifyArbiter is isomorphic), so nobody has to trust this server.

import { parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { arbiterSettingsFromCompose, verifyArbiter, type VerifyOptions } from '@proofyr/core';

const REGISTRY_ABI = parseAbi([
  'function getArbiter(address signer) view returns ((bytes32 composeHash, uint64 activatesAt, bool revoked, string attestationURI))',
  'function isActive(address signer) view returns (bool)',
]);

export interface ArbiterStatus {
  ok: boolean;
  checkedAt: number;
  error: string | null;
  signer: Address | null;
  sealPublicKey: Hex | null;
  composeHash: Hex | null;
  /** sandbox images the attested compose allows (measured, so this list is part of the verified code) */
  allowedImages: string[];
  registry: { active: boolean; activatesAt: number; revoked: boolean; composeHash: Hex; attestationURI: string } | null;
}

export class ArbiterMonitor {
  private status: ArbiterStatus = {
    ok: false, checkedAt: 0, error: 'not checked yet', signer: null, sealPublicKey: null, composeHash: null, allowedImages: [], registry: null,
  };
  private readonly client: PublicClient;
  private readonly arbiterUrl: string;
  private readonly registry: Address;
  private readonly verifyOpts: VerifyOptions;

  constructor(client: PublicClient, arbiterUrl: string, registry: Address, verifyOpts: VerifyOptions = {}) {
    this.client = client;
    this.arbiterUrl = arbiterUrl;
    this.registry = registry;
    this.verifyOpts = verifyOpts;
  }

  current(): ArbiterStatus {
    return this.status;
  }

  async refresh(): Promise<ArbiterStatus> {
    const checkedAt = Math.floor(Date.now() / 1000);
    try {
      const id = await verifyArbiter(this.arbiterUrl, this.verifyOpts);
      const [reg, active] = await Promise.all([
        this.client.readContract({ address: this.registry, abi: REGISTRY_ABI, functionName: 'getArbiter', args: [id.signer] }),
        this.client.readContract({ address: this.registry, abi: REGISTRY_ABI, functionName: 'isActive', args: [id.signer] }),
      ]);
      const registry = {
        active, activatesAt: Number(reg.activatesAt), revoked: reg.revoked, composeHash: reg.composeHash, attestationURI: reg.attestationURI,
      };
      let error: string | null = null;
      if (!active) error = reg.activatesAt === 0n ? 'arbiter key is not registered on-chain' : reg.revoked ? 'arbiter key was revoked' : 'arbiter key is still in its activation delay';
      else if (reg.composeHash.toLowerCase() !== id.composeHash.toLowerCase()) error = 'running code differs from the code registered on-chain';
      const allowedImages = arbiterSettingsFromCompose(id.appCompose).allowedImages;
      this.status = { ok: error === null, checkedAt, error, signer: id.signer, sealPublicKey: id.sealPublicKey, composeHash: id.composeHash, allowedImages, registry };
    } catch (e) {
      this.status = { ...this.status, ok: false, checkedAt, error: (e as Error).message };
    }
    return this.status;
  }
}
