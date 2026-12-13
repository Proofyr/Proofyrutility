// Unit checks for the safety rails that do not need a chain: pinned deployments, the state file,
// and the paused image family.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CANONICAL_DEPLOYMENTS, StateStore, checkedEscrow, judgedByExitCodeOnly } from '../src/index.ts';

const OFFICIAL = CANONICAL_DEPLOYMENTS[99901]!.escrow;
const OTHER = '0x1111111111111111111111111111111111111111';

test('on a chain with an official deployment, only its escrow is accepted', () => {
  assert.equal(checkedEscrow(99901, OFFICIAL.toLowerCase()), OFFICIAL);
  assert.throws(() => checkedEscrow(99901, OTHER), /official escrow/);
  assert.throws(() => checkedEscrow(99901, OFFICIAL, OTHER), /cannot be configured/);
  // devnets keep using what they are given
  assert.equal(checkedEscrow(31337, OTHER), OTHER);
  assert.equal(checkedEscrow(31337, OFFICIAL, OTHER), OTHER);
});

test('a missing state file starts empty; an unreadable one is kept and refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proofyr-state-'));
  const s = StateStore.open(dir);
  s.get('7').attempts.push({ commitment: '0x01', salt: '0x02', state: 'submitted', at: 1 });
  s.save();
  s.release();
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'state.json')).mode & 0o077, 0, 'state is owner-only');

  writeFileSync(join(dir, 'state.json'), '{"7": {"attempts": [');
  assert.throws(() => StateStore.open(dir), /could not be read/);
  const aside = readdirSync(dir).find((f) => f.startsWith('state.json.corrupt-'));
  assert.ok(aside, 'the damaged file is moved aside, not overwritten');
  assert.match(readFileSync(join(dir, aside!), 'utf8'), /attempts/);
  assert.ok(!existsSync(join(dir, 'state.lock')), 'the lock is not left behind');
});

test('clients in one process share one store, so neither overwrites the other', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proofyr-state-'));
  const a = StateStore.open(dir);
  const b = StateStore.open(dir);
  assert.equal(a, b);
  a.get('1').attempts.push({ commitment: '0x0a', salt: '0x0b', state: 'committing', at: 1 });
  a.save();
  b.save();
  assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))['1'].attempts.length, 1);
  a.release();
  assert.ok(existsSync(join(dir, 'state.lock')), 'still held by the second client');
  b.release();
  assert.ok(!existsSync(join(dir, 'state.lock')));
});

test('a lock left by an earlier run with the same pid (a restarted container) is taken over', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proofyr-state-'));
  writeFileSync(join(dir, 'state.lock'), String(process.pid)); // older format, previous run
  const s = StateStore.open(dir);
  const lock = readFileSync(join(dir, 'state.lock'), 'utf8');
  assert.match(lock, new RegExp(`^${process.pid} [0-9a-f]{16}$`), 'now held by this run');
  s.release();
  s.release(); // a second release of the same open is harmless once the store is gone
  assert.ok(!existsSync(join(dir, 'state.lock')));
});

test('plain node images are recognised as judged by exit code alone', () => {
  assert.ok(judgedByExitCodeOnly('node@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070'));
  assert.ok(judgedByExitCodeOnly('docker.io/library/node:22'));
  assert.ok(!judgedByExitCodeOnly('docker.io/utilityproject/proofyr-sandbox-foundry@sha256:070f'));
  assert.ok(!judgedByExitCodeOnly('nodered/node-red@sha256:00'));
});
