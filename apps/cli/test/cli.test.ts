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
import { initTaskDir, readTaskDir } from '../src/taskdir.ts';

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
  const spec = JSON.parse(readFileSync(join(dir, 'task.json'), 'utf8'));
  spec.image = `node@sha256:${'0'.repeat(64)}`; // the dev arbiter publishes no allowlist
  writeFileSync(join(dir, 'task.json'), JSON.stringify(spec));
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
  assert.ok(draft.hiddenTests?.['hidden.test.js']);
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
  assert.ok(hidden['hidden.test.js']);
  await d.indexer.sync();
  const listed = (await (await fetch(`${d.apiUrl}/tasks/${rec.taskId}`)).json()) as { termsHash: string };
  assert.equal(listed.termsHash, rec.termsHash);

  // re-publish is idempotent
  assert.equal((await cli('publish', dir)).code, 0);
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
