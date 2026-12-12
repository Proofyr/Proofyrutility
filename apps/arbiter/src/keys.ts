// Arbiter key material.
//
// tee: both keys are derived inside the enclave from the app root key (dstack KMS).
//      They never leave the TEE and are bound to the app identity.
// dev: derived from DEV_SEED, for local testing only. Never accepted on mainnet because
//      dev signers are never registered in ArbiterRegistry.

import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { bytesToHex, type Hex } from 'viem';
import { sha256 } from '@noble/hashes/sha2.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sealKeyPairFromSeed, type SealKeyPair } from '@proofyr/core';
import type { Config } from './config.ts';

export const SIGNER_DOMAIN = 'proofyr/arbiter/award-signer/v1';
export const SEAL_DOMAIN = 'proofyr/arbiter/seal/v1';

export interface ArbiterKeys {
  signer: PrivateKeyAccount;
  seal: SealKeyPair;
  sealPublicKeyHex: Hex;
}

function toSigner(key: Uint8Array): PrivateKeyAccount {
  if (key.length !== 32 || !secp256k1.utils.isValidSecretKey(key)) throw new Error('derived key is not a valid secp256k1 secret');
  return privateKeyToAccount(bytesToHex(key));
}

function build(signerKey: Uint8Array, sealSeed: Uint8Array): ArbiterKeys {
  const seal = sealKeyPairFromSeed(sealSeed);
  return { signer: toSigner(signerKey), seal, sealPublicKeyHex: bytesToHex(seal.publicKey) };
}

export async function loadKeys(cfg: Config): Promise<ArbiterKeys> {
  if (cfg.mode === 'dev') {
    const seed = Buffer.from(cfg.devSeed!.slice(2), 'hex');
    const derive = (label: string) => sha256(new Uint8Array([...seed, ...new TextEncoder().encode(label)]));
    return build(derive(SIGNER_DOMAIN), derive(SEAL_DOMAIN));
  }
  const { DstackClient } = await import('@phala/dstack-sdk');
  const client = new DstackClient();
  const signerKey = await client.getKey(SIGNER_DOMAIN, 'secp256k1');
  const sealKey = await client.getKey(SEAL_DOMAIN, 'ed25519'); // used only as a 32-byte seed
  return build(signerKey.key, sealKey.key);
}
