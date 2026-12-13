import { test } from 'node:test';
import assert from 'node:assert/strict';
import { privateKeyToAccount } from 'viem/accounts';
import {
  curatorKeyClaim, curatorKeyMessage, freeRejectMessage, freeRequestMessage, hiddenTestsDigest, openJson, reviewContext, reviewKeyFromSignature,
  reviewKeyId, sealJson, toBase64, utf8, canonicalJson,
} from '../src/index.ts';
import { sha256 } from '@noble/hashes/sha2.js';

const POOL = '0xb4dd24A2BBf0E2d946820E8bFd42Fee4Ce5918d7';
const TERMS = `0x${'ab'.repeat(32)}` as const;
const curator = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba');

test('the review key is the same for every signature of the same wallet, and different across wallets', async () => {
  const m = curatorKeyMessage(99901, POOL);
  const a = reviewKeyFromSignature(await curator.signMessage({ message: m }));
  const b = reviewKeyFromSignature(await curator.signMessage({ message: m }));
  assert.deepEqual(a.publicKey, b.publicKey);
  const other = privateKeyToAccount(`0x${'11'.repeat(32)}`);
  const c = reviewKeyFromSignature(await other.signMessage({ message: m }));
  assert.notDeepEqual(a.publicKey, c.publicKey);
  // another chain or pool gives another key
  const d = reviewKeyFromSignature(await curator.signMessage({ message: curatorKeyMessage(1, POOL) }));
  assert.notDeepEqual(a.publicKey, d.publicKey);
  assert.throws(() => reviewKeyFromSignature('0x1234'), /65-byte/);
});

test('a review box opens only for its terms, pool and chain', async () => {
  const k = reviewKeyFromSignature(await curator.signMessage({ message: curatorKeyMessage(99901, POOL) }));
  const files = { 'hidden.test.js': toBase64(utf8('assert(true)')) };
  const box = sealJson(k.publicKey, files, reviewContext(99901, POOL, TERMS));
  assert.deepEqual(openJson(k.secretKey, box, reviewContext(99901, POOL, TERMS)), files);
  assert.throws(() => openJson(k.secretKey, box, reviewContext(99901, POOL, `0x${'cd'.repeat(32)}`)));
  assert.throws(() => openJson(k.secretKey, box, reviewContext(1, POOL, TERMS)));
});

test('hiddenTestsDigest matches how terms.hidden.sha256 is computed', () => {
  const files = { 'b.t.sol': 'Yg==', 'a.t.sol': 'YQ==' };
  const expect = `0x${Buffer.from(sha256(utf8(canonicalJson(files)))).toString('hex')}`;
  assert.equal(hiddenTestsDigest(files), expect);
  // key order does not matter
  assert.equal(hiddenTestsDigest({ 'a.t.sol': 'YQ==', 'b.t.sol': 'Yg==' }), expect);
});

test('signed messages name everything they bind', () => {
  const pk = toBase64(new Uint8Array(1216).fill(3));
  const claim = curatorKeyClaim(99901, POOL.toLowerCase() as `0x${string}`, pk);
  assert.match(claim, new RegExp(`Pool: ${POOL}`));
  assert.match(claim, new RegExp(`Key: ${reviewKeyId(new Uint8Array(1216).fill(3))}`));
  const req = freeRequestMessage({ chainId: 99901, pool: POOL, holder: curator.address, termsHash: TERMS, reward: 5_000_000n, durationSec: 86_400, reviewDigest: `0x${'01'.repeat(32)}` });
  for (const s of ['Chain: 99901', `Holder: ${curator.address}`, `Terms: ${TERMS}`, 'Reward: 5000000', 'Duration: 86400', `Review: 0x${'01'.repeat(32)}`]) assert.ok(req.includes(s), s);
  assert.match(freeRejectMessage(99901, POOL, TERMS, 'too easy'), /Reason: too easy$/);
});
