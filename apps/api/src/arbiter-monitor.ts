// Watches the live arbiter: verifies its TEE attestation end-to-end and cross-checks the attested
// identity against ArbiterRegistry on-chain. The result feeds the "arbiter verified" badge.
//
// This is a convenience for the UI. The "Verify yourself" button must repeat the same check in the
// user's browser (core.verifyArbiter is isomorphic), so nobody has to trust this server.

import { parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { arbiterSettingsFromCompose, verifyArbiter, type QuoteVerifier, type VerifyOptions } from '@proofyr/core';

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

/** A verification older than this is reported as unverified: the badge must not outlive the check. */
export const STALE_AFTER_SEC = 30 * 60;
const FETCH_TIMEOUT_MS = 20_000;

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
    const f = verifyOpts.fetchImpl ?? fetch;
    // every fetch of the check is bounded, so one hung request cannot freeze the badge
    this.verifyOpts = {
      ...verifyOpts,
      fetchImpl: (input, init) => f(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
      verifyQuote: verifyOpts.verifyQuote ?? timedPhalaVerifier,
    };
  }

  current(): ArbiterStatus {
    const age = Math.floor(Date.now() / 1000) - this.status.checkedAt;
    if (this.status.ok && age > STALE_AFTER_SEC) return { ...this.status, ok: false, error: 'the last arbiter check is too old; re-checking' };
    return this.status;
  }

  /** The reason of the last failed check, for the server log (the public status carries a fixed message). */
  lastFailure: string | null = null;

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
      this.lastFailure = null;
      this.status = { ok: error === null, checkedAt, error, signer: id.signer, sealPublicKey: id.sealPublicKey, composeHash: id.composeHash, allowedImages, registry };
    } catch (e) {
      this.lastFailure = (e as Error).message;
      this.status = { ...this.status, ok: false, checkedAt, error: publicReason(this.lastFailure) };
    }
    return this.status;
  }
}

/** Phala's public quote verifier (Intel signature chain), like core's, but bounded in time. */
const timedPhalaVerifier: QuoteVerifier = async (quote) => {
  const r = await fetch('https://cloud-api.phala.com/api/v1/attestations/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hex: Buffer.from(quote).toString('hex') }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!r.ok) return false;
  const j = (await r.json()) as { quote?: { verified?: boolean } };
  return j?.quote?.verified === true;
};

/** Map a verification failure to a fixed public message: raw errors can carry internal URLs or response bodies. */
function publicReason(msg: string): string {
  const m = msg.toLowerCase();
  if (/abort|timeout|timed out|fetch failed|econn|enotfound|network/.test(m)) return 'the arbiter or its attestation service did not answer';
  if (/compose/.test(m)) return 'the attested code does not match the expected code';
  if (/rtmr|replay|event log/.test(m)) return 'the attestation event log does not replay';
  if (/quote|intel|verif/.test(m)) return 'the TEE quote did not verify';
  if (/report ?data|signer|seal/.test(m)) return 'the arbiter keys are not bound to the attestation';
  return 'the arbiter attestation did not verify';
}
