// Sealed boxes: encrypt data so only the arbiter enclave can read it.
//
// KEM:  X-Wing style hybrid (ML-KEM-768 + X25519), post-quantum and classical at once.
// KDF:  HKDF-SHA256 over the shared secret, bound to the KEM ciphertext and a context string.
// AEAD: AES-256-GCM with the context as associated data.
//
// The context names what the box is for (e.g. a submission for one task by one worker),
// so a box cannot be cut out of one request and replayed into another.

import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';
import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { fromBase64, toBase64 } from './bytes.ts';

export const SEAL_ALG = 'xwing768-hkdf256-aes256gcm';

export interface SealedBox {
  v: 1;
  alg: typeof SEAL_ALG;
  /** KEM ciphertext, base64 */
  kem: string;
  /** AES-GCM nonce, base64 */
  iv: string;
  /** ciphertext + tag, base64 */
  data: string;
}

export interface SealKeyPair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export class SealError extends Error {}

const enc = new TextEncoder();
const b64 = toBase64;
const unb64 = fromBase64;

/** Deterministic key pair from a 32-byte seed (the arbiter derives the seed inside the TEE). */
export function sealKeyPairFromSeed(seed: Uint8Array): SealKeyPair {
  if (seed.length !== 32) throw new SealError('seed must be 32 bytes');
  return ml_kem768_x25519.keygen(seed);
}

function deriveKey(sharedSecret: Uint8Array, kemCt: Uint8Array, context: string): Uint8Array {
  return hkdf(sha256, sharedSecret, sha256(kemCt), enc.encode(`Proofyr/seal/v1|${context}`), 32);
}

export function seal(recipientPublicKey: Uint8Array, plaintext: Uint8Array, context: string): SealedBox {
  if (recipientPublicKey.length !== ml_kem768_x25519.lengths.publicKey) throw new SealError('bad recipient public key');
  const { cipherText, sharedSecret } = ml_kem768_x25519.encapsulate(recipientPublicKey);
  const key = deriveKey(sharedSecret, cipherText, context);
  const iv = randomBytes(12);
  const data = gcm(key, iv, enc.encode(context)).encrypt(plaintext);
  return { v: 1, alg: SEAL_ALG, kem: b64(cipherText), iv: b64(iv), data: b64(data) };
}

export function open(secretKey: Uint8Array, box: SealedBox, context: string): Uint8Array {
  if (!box || box.v !== 1 || box.alg !== SEAL_ALG) throw new SealError('unsupported sealed box');
  const kem = unb64(box.kem);
  const iv = unb64(box.iv);
  if (kem.length !== ml_kem768_x25519.lengths.cipherText || iv.length !== 12) throw new SealError('malformed sealed box');
  const sharedSecret = ml_kem768_x25519.decapsulate(kem, secretKey);
  const key = deriveKey(sharedSecret, kem, context);
  try {
    return gcm(key, iv, enc.encode(context)).decrypt(unb64(box.data));
  } catch {
    throw new SealError('cannot open sealed box (wrong key, wrong context or tampered data)');
  }
}

/** Exact base64 length of the KEM ciphertext and of the 12-byte AES-GCM nonce. */
const KEM_B64_LENGTH = b64(new Uint8Array(ml_kem768_x25519.lengths.cipherText!)).length;
const IV_B64_LENGTH = b64(new Uint8Array(12)).length;

/**
 * Accept a sealed box only in its exact shape: the five fields and nothing else, the KEM
 * ciphertext and nonce at their exact sizes, and the ciphertext within `maxDataChars`.
 * Extra fields would be stored and hashed for nothing, so they are refused up front.
 */
export function assertSealedBox(x: unknown, maxDataChars: number): asserts x is SealedBox {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) throw new SealError('sealed box must be an object');
  if (Object.keys(x).sort().join(',') !== 'alg,data,iv,kem,v') throw new SealError('sealed box must have exactly v, alg, kem, iv and data');
  const b = x as Record<string, unknown>;
  if (b.v !== 1 || b.alg !== SEAL_ALG) throw new SealError('unsupported sealed box');
  const isB64 = (v: unknown): v is string => typeof v === 'string' && v.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(v);
  if (!isB64(b.kem) || b.kem.length !== KEM_B64_LENGTH) throw new SealError('malformed sealed box (kem)');
  if (!isB64(b.iv) || b.iv.length !== IV_B64_LENGTH) throw new SealError('malformed sealed box (iv)');
  if (!isB64(b.data) || b.data.length === 0 || b.data.length > maxDataChars) throw new SealError('malformed sealed box (data)');
}

// ------------------------------------------------------------- contexts

export function submissionContext(chainId: number, escrow: string, taskId: bigint, worker: string): string {
  return `submission|${chainId}|${escrow.toLowerCase()}|${taskId}|${worker.toLowerCase()}`;
}

export function hiddenTestsContext(termsNonce: string): string {
  return `hidden-tests|${termsNonce.toLowerCase()}`;
}

export const sealJson = (pk: Uint8Array, value: unknown, context: string): SealedBox =>
  seal(pk, enc.encode(JSON.stringify(value)), context);

export const openJson = (sk: Uint8Array, box: SealedBox, context: string): unknown =>
  JSON.parse(new TextDecoder().decode(open(sk, box, context)));
