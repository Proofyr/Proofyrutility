// verifyArbiter against synthetic attestations: the RTMR3 replay must reject a tampered or
// padded event log, and a compose hash emitted after boot must not be accepted.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { encode } from '@msgpack/msgpack';
import { bytesToHex, type Hex } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { arbiterReportData, replayRtmr3, verifyArbiter } from '../src/attestation.ts';

const signer = privateKeyToAccount(generatePrivateKey()).address;
const sealPublicKey = new Uint8Array(1216).fill(7);
const appCompose = '{"services":{"arbiter":{}}}';
const composeHash = createHash('sha256').update(appCompose).digest();

type Ev = { event: string; payload: Uint8Array };
const ev = (event: string, payload: Uint8Array | string = new Uint8Array()): Ev => ({
  event, payload: typeof payload === 'string' ? Buffer.from(payload, 'hex') : payload,
});
const goodEvents = (): Ev[] => [
  ev('system-preparing'), ev('app-id', 'aa'.repeat(20)), ev('compose-hash', composeHash), ev('instance-id', 'bb'.repeat(20)),
  ev('boot-mr-done'), ev('os-image-hash', 'cc'.repeat(32)), ev('system-ready'),
];

/**
 * A fake arbiter endpoint. `quoteEvents` are measured into the quote's RTMR3; `servedEvents`
 * (default: the same) are what the arbiter claims in its event log.
 */
function fakeArbiter(quoteEvents: Ev[], servedEvents: Ev[] = quoteEvents): typeof fetch {
  return (async (input: string | URL | Request) => {
    const nonce = Buffer.from(new URL(String(input)).searchParams.get('nonce')!, 'hex');
    const quote = new Uint8Array(48 + 584);
    quote.set(replayRtmr3(quoteEvents), 48 + 472);
    quote.set(arbiterReportData(signer, sealPublicKey, nonce), 48 + 520);
    const doc = { platform: { kind: 'tdx', data: { quote } }, stack: { data: { report_data: quote.subarray(48 + 520), runtime_events: servedEvents } } };
    return new Response(JSON.stringify({
      attestation: Buffer.from(encode(doc)).toString('hex'), signer, sealPublicKey: bytesToHex(sealPublicKey),
      appCompose, composeHash: `0x${composeHash.toString('hex')}`,
    }));
  }) as typeof fetch;
}

const opts = (fetchImpl: typeof fetch) => ({ fetchImpl, verifyQuote: async () => true });

test('a consistent event log verifies and yields the measured identity', async () => {
  const id = await verifyArbiter('https://arbiter', opts(fakeArbiter(goodEvents())));
  assert.equal(id.composeHash, `0x${composeHash.toString('hex')}`);
  assert.equal(id.appId, `0x${'aa'.repeat(20)}`);
  assert.equal(id.instanceId, `0x${'bb'.repeat(20)}`);
  assert.equal(id.osImageHash, `0x${'cc'.repeat(32)}`);
});

test('an event log that does not replay to the quote RTMR3 is refused', async () => {
  const served = goodEvents();
  served[1] = ev('app-id', 'dd'.repeat(20)); // claims a different app than was measured
  await assert.rejects(verifyArbiter('https://arbiter', opts(fakeArbiter(goodEvents(), served))), /does not replay/);
});

test('a compose hash emitted after boot cannot replace the measured one', async () => {
  const otherHash = createHash('sha256').update('evil compose').digest();
  const events = [
    ev('system-preparing'), ev('app-id', 'aa'.repeat(20)), ev('compose-hash', otherHash), ev('instance-id', 'bb'.repeat(20)),
    ev('boot-mr-done'), ev('compose-hash', composeHash), // a running app extends RTMR3 with the "right" hash
  ];
  await assert.rejects(verifyArbiter('https://arbiter', opts(fakeArbiter(events))), /measured compose hash differs/);
});

test('a log without boot-mr-done, or with duplicated boot events, is refused', async () => {
  const noBoot = goodEvents().filter((e) => e.event !== 'boot-mr-done');
  await assert.rejects(verifyArbiter('https://arbiter', opts(fakeArbiter(noBoot))), /boot-mr-done missing/);
  const dup = goodEvents();
  dup.splice(3, 0, ev('compose-hash', composeHash));
  await assert.rejects(verifyArbiter('https://arbiter', opts(fakeArbiter(dup))), /exactly one boot-time compose-hash/);
});

test('an expected compose hash pins the exact code', async () => {
  await assert.rejects(
    verifyArbiter('https://arbiter', { ...opts(fakeArbiter(goodEvents())), expectedComposeHash: `0x${'00'.repeat(32)}` as Hex }),
    /unexpected code/,
  );
});
