// Free bounties: a $PROOF holder drafts a bounty, the curator reviews it, the FreeTaskPool pays it.
//
// The curator has to read the hidden tests to review them, and nobody else may: not the API, not
// other holders. So the holder seals a second copy of the hidden tests to the curator's review key.
// That key is derived from a signature of the curator's wallet (`curatorKeyMessage`), so it never
// has to be stored anywhere, and its public half is published with a second signature
// (`curatorKeyClaim`) that anyone can check against `FreeTaskPool.curator()` on-chain.
//
// The arbiter refuses to judge a task whose hidden tests do not hash to `terms.hidden.sha256`, so the
// copy the curator reviews is bound to the copy the arbiter runs: the curator checks that the opened
// files hash to that same value before approving.

import { sha256 } from '@noble/hashes/sha2.js';
import { getAddress, type Address, type Hex } from 'viem';
import { canonicalJson } from './canonical.ts';
import { concatBytes, fromBase64, toHex, utf8 } from './bytes.ts';
import { sealKeyPairFromSeed, type SealKeyPair } from './seal.ts';
import type { FileMap } from './terms.ts';

/** The EIP-712 domain of a FreeTaskPool (it is constructed with these name and version strings). */
export const freeBountyDomain = (chainId: number, pool: Address) =>
  ({ name: 'Proofyr FreeTaskPool', version: '1', chainId, verifyingContract: getAddress(pool) }) as const;

/** The curator's approval, exactly as FreeTaskPool.APPROVAL_TYPEHASH defines it. */
export const FREE_BOUNTY_TYPES = {
  FreeBounty: [
    { name: 'holder', type: 'address' },
    { name: 'reward', type: 'uint256' },
    { name: 'deadline', type: 'uint64' },
    { name: 'termsHash', type: 'bytes32' },
    { name: 'expiry', type: 'uint64' },
  ],
} as const;

export interface FreeBountyApproval {
  holder: Address;
  reward: bigint;
  deadline: number;
  termsHash: Hex;
  expiry: number;
}

/** Everything a wallet's signTypedData needs for one approval. */
export function freeBountyTypedData(chainId: number, pool: Address, a: FreeBountyApproval) {
  return {
    domain: freeBountyDomain(chainId, pool),
    types: FREE_BOUNTY_TYPES,
    primaryType: 'FreeBounty' as const,
    message: { holder: getAddress(a.holder), reward: a.reward, deadline: BigInt(a.deadline), termsHash: a.termsHash, expiry: BigInt(a.expiry) },
  };
}

/** Durations a holder may ask for; the curator fixes the deadline when approving. */
export const FREE_MIN_DURATION_SEC = 86_400;
export const FREE_MAX_DURATION_SEC = 14 * 86_400;
/** How long an approval stays usable at most. */
export const FREE_APPROVAL_TTL_SEC = 48 * 3600;
export const FREE_REASON_MAX = 500;

const line = (k: string, v: string | number | bigint) => `${k}: ${v}`;

/**
 * Signed by the curator to unlock the review key. The signature is the key's seed, so it must only
 * ever be given to the Proofyr site or SDK, which say so in the message.
 */
export function curatorKeyMessage(chainId: number, pool: Address): string {
  return [
    'Proofyr curator review key',
    '',
    'Signing this unlocks the key that opens the hidden tests holders send you for review. Sign it only on proofyr.com or in the Proofyr SDK, never for another site.',
    '',
    line('Chain', chainId),
    line('Pool', getAddress(pool)),
  ].join('\n');
}

/** The review key pair from the curator's signature of curatorKeyMessage. */
export function reviewKeyFromSignature(signature: Hex): SealKeyPair {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new Error('the review key needs a 65-byte ECDSA signature');
  const sig = Uint8Array.from(signature.slice(2).match(/../g)!.map((b) => parseInt(b, 16)));
  return sealKeyPairFromSeed(sha256(concatBytes(utf8('proofyr/curator-review-key/v1|'), sig)));
}

/** Fingerprint of a review public key, as it appears in the claim message. */
export const reviewKeyId = (publicKey: Uint8Array): Hex => `0x${toHex(sha256(publicKey))}`;

/** Signed by the curator to publish the public half of the review key. */
export function curatorKeyClaim(chainId: number, pool: Address, publicKeyB64: string): string {
  return ['Proofyr curator review key claim', '', line('Chain', chainId), line('Pool', getAddress(pool)), line('Key', reviewKeyId(fromBase64(publicKeyB64)))].join('\n');
}

/** The seal context of the curator's copy of the hidden tests. */
export const reviewContext = (chainId: number, pool: Address, termsHash: Hex): string =>
  `free-review|${chainId}|${pool.toLowerCase()}|${termsHash.toLowerCase()}`;

/** Hash of the hidden tests exactly as terms.hidden.sha256 records it. */
export const hiddenTestsDigest = (files: FileMap): Hex => `0x${toHex(sha256(utf8(canonicalJson(files))))}`;

/** Hash of any JSON value in canonical form (binds the sealed review box into the holder's signature). */
export const jsonDigest = (v: unknown): Hex => `0x${toHex(sha256(utf8(canonicalJson(v))))}`;

export interface FreeRequestFields {
  chainId: number;
  pool: Address;
  holder: Address;
  termsHash: Hex;
  reward: bigint;
  durationSec: number;
  /** jsonDigest of the sealed review box */
  reviewDigest: Hex;
}

/** Signed by the holder to send a draft for review. */
export function freeRequestMessage(f: FreeRequestFields): string {
  return [
    'Proofyr free bounty request',
    '',
    'Send this bounty to the curator for review. Nothing is posted and no funds move until you post it after approval.',
    '',
    line('Chain', f.chainId),
    line('Pool', getAddress(f.pool)),
    line('Holder', getAddress(f.holder)),
    line('Terms', f.termsHash.toLowerCase()),
    line('Reward', f.reward),
    line('Duration', f.durationSec),
    line('Review', f.reviewDigest.toLowerCase()),
  ].join('\n');
}

/** Signed by the curator to turn a request down. */
export function freeRejectMessage(chainId: number, pool: Address, termsHash: Hex, reason: string): string {
  return ['Proofyr free bounty rejection', '', line('Chain', chainId), line('Pool', getAddress(pool)), line('Terms', termsHash.toLowerCase()), line('Reason', reason)].join('\n');
}
