// Binding an arbiter's keys to a TEE attestation, and checking that binding from outside.
//
// The arbiter puts sha256("Proofyr/arbiter-attest/v1" || signer || sealPublicKey || nonce)
// into the TDX quote's reportData. A verifier that chose the nonce and sees a valid quote
// with that reportData knows: this signer address and this seal key live inside a genuine
// TEE running the measured code, right now.

import { sha256, sha384 } from '@noble/hashes/sha2.js';
import { decode } from '@msgpack/msgpack';
import { concatBytes, equalBytes, randomBytes, toHex, utf8 } from './bytes.ts';
import { hexToBytes, bytesToHex, type Address, type Hex } from 'viem';

const DOMAIN = new TextEncoder().encode('Proofyr/arbiter-attest/v1');

export function arbiterReportData(signer: Address, sealPublicKey: Uint8Array, nonce: Uint8Array): Uint8Array {
  if (nonce.length !== 32) throw new Error('nonce must be 32 bytes');
  const signerBytes = hexToBytes(signer);
  const buf = new Uint8Array(DOMAIN.length + signerBytes.length + sealPublicKey.length + nonce.length);
  let o = 0;
  for (const part of [DOMAIN, signerBytes, sealPublicKey, nonce]) {
    buf.set(part, o);
    o += part.length;
  }
  return sha256(buf);
}

/** TDX quote v4: 48-byte header, TD report body; reportData is the last 64 bytes of the 584-byte body. */
export function quoteReportData(quote: Uint8Array): Uint8Array {
  if (quote.length < 48 + 584) throw new Error('quote too short');
  return quote.subarray(48 + 520, 48 + 584);
}

/** RTMR3 (runtime measurements) of a TDX quote v4. */
export function quoteRtmr3(quote: Uint8Array): Uint8Array {
  if (quote.length < 48 + 584) throw new Error('quote too short');
  return quote.subarray(48 + 472, 48 + 520);
}

/** dstack runtime event type, hashed little-endian into each event digest */
const DSTACK_RUNTIME_EVENT = 0x08000001;

export function eventPayloadBytes(payload: unknown): Uint8Array {
  if (typeof payload === 'string') return new TextEncoder().encode(payload);
  return Uint8Array.from(payload as ArrayLike<number>);
}

/**
 * Replay dstack runtime events into RTMR3: digest = sha384(type_le32 || ":" || name || ":" || payload),
 * mr = sha384(mr || digest), starting from 48 zero bytes. Equal to the quote's RTMR3 only if the
 * event log is exactly what the TDX module measured.
 */
export function replayRtmr3(events: { event: string; payload: unknown }[]): Uint8Array {
  let mr = new Uint8Array(48);
  const type = new Uint8Array(4);
  new DataView(type.buffer).setUint32(0, DSTACK_RUNTIME_EVENT, true);
  const colon = utf8(':');
  for (const e of events) {
    const digest = sha384(concatBytes(type, colon, utf8(e.event), colon, eventPayloadBytes(e.payload)));
    mr = sha384(concatBytes(mr, digest));
  }
  return mr;
}

/** Settings an arbiter compose pins literally (see apps/arbiter/deploy): read from attested text only. */
export interface ArbiterSettings {
  chainId?: number;
  escrow?: Address;
  allowedImages: string[];
  maxSandboxMemoryMb?: number;
  maxSandboxCpus?: number;
}

export function arbiterSettingsFromCompose(appCompose: string): ArbiterSettings {
  let compose = appCompose;
  try {
    const doc = JSON.parse(appCompose) as { docker_compose_file?: string };
    if (typeof doc.docker_compose_file === 'string') compose = doc.docker_compose_file;
  } catch {
    /* plain compose text */
  }
  const v = (k: string): string | undefined => compose.match(new RegExp(`^\\s*${k}:\\s*"([^"]*)"`, 'm'))?.[1];
  const num = (k: string) => (v(k) !== undefined ? Number(v(k)) : undefined);
  return {
    chainId: num('CHAIN_ID'),
    escrow: v('ESCROW_ADDRESS') as Address | undefined,
    allowedImages: (v('ALLOWED_IMAGES') ?? '').split(',').map((x) => x.trim()).filter(Boolean),
    maxSandboxMemoryMb: num('MAX_SANDBOX_MEMORY_MB'),
    maxSandboxCpus: num('MAX_SANDBOX_CPUS'),
  };
}

export interface DecodedAttestation {
  kind: string;
  quote: Uint8Array;
  reportData: Uint8Array;
  runtimeEvents: { event: string; payload: unknown }[];
}

export function decodeAttestation(attestationHex: string): DecodedAttestation {
  const doc = decode(hexToBytes(`0x${attestationHex.replace(/^0x/, '')}`)) as {
    platform: { kind: string; data: { quote: ArrayLike<number> } };
    stack?: { data?: { report_data?: ArrayLike<number>; runtime_events?: { event: string; payload: unknown }[] } };
  };
  return {
    kind: doc.platform.kind,
    quote: Uint8Array.from(doc.platform.data.quote),
    reportData: Uint8Array.from(doc.stack?.data?.report_data ?? []),
    runtimeEvents: doc.stack?.data?.runtime_events ?? [],
  };
}

export type QuoteVerifier = (quote: Uint8Array) => Promise<boolean>;

/** Hardware check through Phala's public verification API (checks the Intel signature chain). */
export const phalaQuoteVerifier: QuoteVerifier = async (quote) => {
  const r = await fetch('https://cloud-api.phala.com/api/v1/attestations/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hex: toHex(quote) }),
  });
  if (!r.ok) return false;
  const j = (await r.json()) as { quote?: { verified?: boolean } };
  return j?.quote?.verified === true;
};

export interface ArbiterIdentity {
  signer: Address;
  sealPublicKey: Hex;
  composeHash: Hex;
  /** measured identity of the TEE app (from the replayed event log) */
  appId: Hex;
  instanceId: Hex;
  osImageHash: Hex;
  /** the attested app-compose document (its sha256 is composeHash); holds the literal arbiter settings */
  appCompose: string;
}

export interface VerifyOptions {
  verifyQuote?: QuoteVerifier;
  /** if set, the arbiter must run exactly this compose hash */
  expectedComposeHash?: Hex;
  fetchImpl?: typeof fetch;
}

/**
 * Verify a live arbiter end-to-end: fresh nonce, genuine TDX quote, keys bound to the quote,
 * compose hash consistent with the attested runtime events.
 *
 * The runtime event log is replayed into RTMR3 and must equal the quote's RTMR3, so every event
 * (compose hash, app id, OS image) is proven, not just listed. The compose hash used is the one
 * measured at boot, before "boot-mr-done": a running app cannot fake it by emitting a later event.
 */
export async function verifyArbiter(baseUrl: string, opts: VerifyOptions = {}): Promise<ArbiterIdentity> {
  const f = opts.fetchImpl ?? fetch;
  const verifyQuote = opts.verifyQuote ?? phalaQuoteVerifier;
  const nonce = randomBytes(32);

  const r = await f(`${baseUrl}/attestation?nonce=${toHex(nonce)}`);
  if (!r.ok) throw new Error(`attestation request failed: HTTP ${r.status}`);
  const body = (await r.json()) as { attestation: string; signer: Address; sealPublicKey: Hex; appCompose: string; composeHash: Hex };

  const att = decodeAttestation(body.attestation);
  if (att.kind !== 'tdx') throw new Error(`unexpected platform ${att.kind}`);

  const expected = arbiterReportData(body.signer, hexToBytes(body.sealPublicKey), nonce);
  if (!equalBytes(quoteReportData(att.quote).subarray(0, 32), expected)) {
    throw new Error('quote reportData does not bind this signer, seal key and nonce');
  }
  if (!(await verifyQuote(att.quote))) throw new Error('TDX quote failed hardware verification');

  const computed = `0x${toHex(sha256(utf8(body.appCompose)))}` as Hex;
  if (computed !== body.composeHash.toLowerCase()) throw new Error('composeHash != sha256(appCompose)');
  if (!equalBytes(replayRtmr3(att.runtimeEvents), quoteRtmr3(att.quote))) {
    throw new Error('runtime event log does not replay to the quote RTMR3');
  }
  const bootEnd = att.runtimeEvents.findIndex((e) => e.event === 'boot-mr-done');
  if (bootEnd < 0) throw new Error('boot-mr-done missing from the event log');
  const boot = att.runtimeEvents.slice(0, bootEnd);
  const measured = (name: string): Hex => {
    const hits = boot.filter((e) => e.event === name);
    if (hits.length !== 1) throw new Error(`expected exactly one boot-time ${name} event, found ${hits.length}`);
    return bytesToHex(eventPayloadBytes(hits[0]!.payload));
  };
  if (measured('compose-hash').toLowerCase() !== computed) throw new Error('measured compose hash differs from the served app compose');
  if (opts.expectedComposeHash && opts.expectedComposeHash.toLowerCase() !== computed) throw new Error('arbiter runs unexpected code');
  const osEv = att.runtimeEvents.filter((e) => e.event === 'os-image-hash');
  const osImageHash = osEv.length === 1 ? bytesToHex(eventPayloadBytes(osEv[0]!.payload)) : ('0x' as Hex);

  return {
    signer: body.signer, sealPublicKey: body.sealPublicKey, composeHash: computed,
    appId: measured('app-id'), instanceId: measured('instance-id'), osImageHash, appCompose: body.appCompose,
  };
}
