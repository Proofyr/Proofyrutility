// `proofyr` CLI against a full local stack.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { foundry } from 'viem/chains';
import { openJson, hiddenTestsContext, type FileMap } from '@proofyr/core';
import { startDevnet, DEV_KEYS, devAddr, ERC20_ABI, type Devnet } from '@proofyr/devnet';
import { run } from '../src/cli.ts';
import { FOUNDRY_IMAGE, initTaskDir, readTaskDir } from '../src/taskdir.ts';
import { judgedByExitCodeOnly } from '@proofyr/sdk';

let d: Devnet;
let tmp: string;

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await run(argv, {
    env: {
      PROOFYR_POSTER_KEY: DEV_KEYS.poster, PROOFYR_API_URL: d.apiUrl, PROOFYR_RPC_URL: d.rpc, PROOFYR_CHAIN_ID: String(foundry.id), PROOFYR_TRUST_DEV_ARBITER: '1',
    },
    io: { out: (s) => { out += `${s}\n`; }, err: (s) => { err += `${s}\n`; } },
    chain: foundry,
    publicClient: d.c.pub as never,
  });
  return { code, out, err };
}

function exampleTask(name: string): string {
  const dir = join(tmp, name);
  initTaskDir(dir);
  return dir;
}

const balanceOf = (a: `0x${string}`) => d.c.pub.readContract({ address: d.usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [a] });

before(async () => {
  d = await startDevnet();
  tmp = mkdtempSync(join(tmpdir(), 'proofyr-cli-'));
});

after(() => {
  d?.stop();
  rmSync(tmp, { recursive: true, force: true });
});

test('init writes a valid task folder; hidden tests stay out of the workspace', () => {
  const dir = join(tmp, 'init');
  initTaskDir(dir);
  const draft = readTaskDir(dir);
  assert.equal(draft.encoding, 'base64');
  assert.deepEqual(draft.editable, ['src/']);
  assert.equal(draft.image, FOUNDRY_IMAGE, 'the example runs in the Foundry sandbox, not a plain node image');
  assert.ok(!judgedByExitCodeOnly(draft.image!));
  assert.ok(draft.hiddenTests?.['Exploit.t.sol']);
  assert.ok(draft.workspace['src/Vault.sol']);
  assert.ok(!Object.keys(draft.workspace).some((k) => k.includes('hidden')));
  assert.throws(() => initTaskDir(dir), /already contains/);
});

test('check runs every pre-flight check and sends nothing', async () => {
  const dir = exampleTask('check');
  const nonce = await d.c.pub.getTransactionCount({ address: devAddr('poster') });
  const r = await cli('check', dir, '--reward', '5', '--hours', '24', '--token', d.usdc);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /terms ok/);
  assert.match(r.out, /nothing was sent/);
  assert.equal(await d.c.pub.getTransactionCount({ address: devAddr('poster') }), nonce);
});

test('post without --yes only shows the plan; with --yes it locks the reward and publishes', async () => {
  const dir = exampleTask('post');
  const before = await balanceOf(devAddr('poster'));
  const dry = await cli('post', dir, '--reward', '5', '--hours', '24', '--token', d.usdc);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /plan only/);
  assert.equal(await balanceOf(devAddr('poster')), before);

  const r = await cli('post', dir, '--reward', '5', '--hours', '24', '--token', d.usdc, '--yes');
  assert.equal(r.code, 0, r.err);
  assert.equal(before - (await balanceOf(devAddr('poster'))), 5_000_000n);
  const rec = JSON.parse(readFileSync(join(dir, '.proofyr-post.json'), 'utf8'));
  assert.equal(rec.status, 'published');
  // the arbiter (and only the arbiter) can open the recorded hidden tests
  const hidden = openJson(d.keys.seal.secretKey, rec.terms.hidden.sealed, hiddenTestsContext(rec.terms.nonce)) as FileMap;
  assert.ok(hidden['Exploit.t.sol']);
  await d.indexer.sync();
  const listed = (await (await fetch(`${d.apiUrl}/tasks/${rec.taskId}`)).json()) as { termsHash: string };
  assert.equal(listed.termsHash, rec.termsHash);

  // re-publish is idempotent
  assert.equal((await cli('publish', dir)).code, 0);
  // the same folder is never posted (and funded) twice by accident
  const again = await cli('post', dir, '--reward', '5', '--hours', '24', '--token', d.usdc, '--yes');
  assert.equal(again.code, 1);
  assert.match(again.err, /already posted from this folder.*--force/);
  // cancel needs --yes, then returns the funds
  assert.match((await cli('cancel', rec.taskId)).out, /Re-run with --yes/);
  const c = await cli('cancel', rec.taskId, '--yes');
  assert.equal(c.code, 0, c.err);
  assert.equal(await balanceOf(devAddr('poster')), before);
});

test('refusals exit non-zero with the reason', async () => {
  const dir = exampleTask('refuse');
  const over = await cli('post', dir, '--reward', '51', '--hours', '24', '--token', d.usdc, '--yes');
  assert.equal(over.code, 2);
  assert.match(over.err, /refused: .*pilot cap/);
  assert.equal(existsSync(join(dir, '.proofyr-post.json')), false, 'nothing recorded when nothing was sent');
  const noKey = await run(['check', dir], { env: { PROOFYR_CHAIN_ID: '31337' }, io: { out: () => {}, err: () => {} } });
  assert.equal(noKey, 1);
  const unknown = await cli('frobnicate');
  assert.equal(unknown.code, 1);
  assert.match(unknown.out, /proofyr init/);
});

test('an interrupted post is finished from its recorded create transaction, not posted again', async () => {
  const dir = exampleTask('resume');
  // run a real post, then rewrite the record as if the process died right after sending createTask
  const r = await cli('post', dir, '--reward', '3', '--hours', '24', '--token', d.usdc, '--yes');
  assert.equal(r.code, 0, r.err);
  const file = join(dir, '.proofyr-post.json');
  const rec = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ status: 'creating', termsHash: rec.termsHash, terms: rec.terms, createTx: rec.createTx }));

  const before = await balanceOf(devAddr('poster'));
  const again = await cli('post', dir, '--reward', '3', '--hours', '24', '--token', d.usdc, '--yes');
  assert.equal(again.code, 1);
  assert.match(again.err, new RegExp(`bounty #${rec.taskId} was already posted`));
  assert.equal(await balanceOf(devAddr('poster')), before, 'nothing locked a second time');

  const pub = await cli('publish', dir);
  assert.equal(pub.code, 0, pub.err);
  assert.match(pub.out, new RegExp(`bounty #${rec.taskId} published`));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).status, 'published');

  // a record that stopped before any transaction: publish says so instead of claiming nothing was locked
  writeFileSync(file, JSON.stringify({ status: 'creating', termsHash: rec.termsHash, terms: rec.terms }));
  const lost = await cli('publish', dir);
  assert.equal(lost.code, 1);
  assert.match(lost.err, /proofyr mine/);
  assert.equal((await cli('cancel', rec.taskId, '--yes')).code, 0);
});

test('amounts, durations and task ids are validated before anything is sent', async () => {
  const dir = exampleTask('validate');
  const dec = await cli('check', dir, '--reward', '1.0000001', '--hours', '24', '--token', d.usdc);
  assert.equal(dec.code, 1);
  assert.match(dec.err, /more than 6 decimals/);
  assert.match((await cli('check', dir, '--reward', '1e3', '--hours', '24', '--token', d.usdc)).err, /plain amount/);
  assert.match((await cli('check', dir, '--reward', '0', '--hours', '24', '--token', d.usdc)).err, /more than 0/);
  assert.match((await cli('check', dir, '--reward', '5', '--hours', 'abc', '--token', d.usdc)).err, /--hours must be a positive number/);
  assert.match((await cli('check', dir, '--reward', '5', '--hours', '0', '--token', d.usdc)).err, /--hours must be a positive number/);
  assert.match((await cli('cancel', '1x', '--yes')).err, /usage: proofyr cancel/);
  assert.match((await cli('status', '-1')).err, /usage: proofyr status/);
});
