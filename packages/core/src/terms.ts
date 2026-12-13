// Task terms: everything the arbiter needs to judge a task. The keccak256 of the
// canonical terms is stored on-chain as `termsHash` when the bounty is created,
// so the poster cannot change the rules after workers start.

import { keccak256, toBytes, isAddress, type Hex, type Address } from 'viem';
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalJson } from './canonical.ts';
import { toHex, utf8 } from './bytes.ts';
import type { SealedBox } from './seal.ts';

/** path -> file content, base64 */
export type FileMap = Record<string, string>;

export interface TestSpec {
  /** argv, run without a shell inside the sandbox, working dir = workspace root */
  command: string[];
  timeoutSec: number;
  memoryMb: number;
  cpus: number;
  /** how many times the tests run; every run must pass (catches flaky / random tests) */
  runs: number;
}

export interface HiddenTests {
  /** FileMap JSON, sealed to the arbiter (context: hiddenTestsContext(termsNonce)) */
  sealed: SealedBox;
  /** sha256 of the canonical JSON of the plaintext FileMap */
  sha256: Hex;
}

export interface TaskTermsV1 {
  v: 1;
  kind: 'tests-pass';
  title: string;
  description: string;
  /** binds the terms to one deployment so they cannot be replayed elsewhere */
  chainId: number;
  escrow: Address;
  /** container image, must be pinned by digest */
  image: string;
  /** base repository */
  workspace: FileMap;
  /** path prefixes a solution may write, e.g. ["src/"] */
  editable: string[];
  test: TestSpec;
  hidden?: HiddenTests;
  /** random 32 bytes so identical tasks still get distinct hashes */
  nonce: Hex;
}

export type TaskTerms = TaskTermsV1;

export interface SolutionV1 {
  v: 1;
  /** files to create or overwrite, limited to `editable` prefixes */
  files: FileMap;
}

// ------------------------------------------------------------------- limits

export const LIMITS = {
  maxFiles: 500,
  maxFileBytes: 512 * 1024,
  maxTotalBytes: 4 * 1024 * 1024,
  maxPathLength: 200,
  maxTitle: 200,
  maxDescription: 20_000,
  maxTimeoutSec: 600,
  maxMemoryMb: 4096,
  maxCpus: 4,
  maxRuns: 5,
  maxCommandArgs: 32,
} as const;

/** Directory reserved for hidden tests; solutions can never write under it. */
export const HIDDEN_DIR = '.proofyr-hidden/';

export class TermsError extends Error {}

const SAFE_PATH = /^[A-Za-z0-9._\-/]+$/;
const PINNED_IMAGE = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[a-f0-9]{64}$/;

/** Reject anything that could escape the workspace: absolute paths, `..`, backslashes, drive letters. */
export function assertSafePath(p: string): void {
  if (typeof p !== 'string' || p.length === 0 || p.length > LIMITS.maxPathLength) throw new TermsError(`bad path length: ${p}`);
  if (!SAFE_PATH.test(p)) throw new TermsError(`illegal characters in path: ${p}`);
  if (p.startsWith('/')) throw new TermsError(`absolute path: ${p}`);
  const segs = p.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..')) throw new TermsError(`illegal path segment: ${p}`);
}

export function decodedSize(b64: string): number {
  // same as a lenient base64 decoder: 3 bytes per 4 characters, padding ignored
  return Math.floor((b64.replace(/=+$/, '').length * 3) / 4);
}

export function assertFileMap(files: unknown, what: string): asserts files is FileMap {
  if (typeof files !== 'object' || files === null || Array.isArray(files)) throw new TermsError(`${what}: not an object`);
  const entries = Object.entries(files as Record<string, unknown>);
  if (entries.length > LIMITS.maxFiles) throw new TermsError(`${what}: too many files`);
  let total = 0;
  for (const [p, content] of entries) {
    assertSafePath(p);
    if (typeof content !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(content)) throw new TermsError(`${what}: ${p} is not base64`);
    const n = decodedSize(content);
    if (n > LIMITS.maxFileBytes) throw new TermsError(`${what}: ${p} too large`);
    total += n;
  }
  if (total > LIMITS.maxTotalBytes) throw new TermsError(`${what}: total size too large`);
}

function int(v: unknown, min: number, max: number, what: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw new TermsError(`${what} must be an integer in [${min}, ${max}]`);
  return v;
}

export function validateTerms(t: unknown): TaskTerms {
  if (typeof t !== 'object' || t === null) throw new TermsError('terms: not an object');
  const x = t as Record<string, unknown>;
  const allowed = new Set(['v', 'kind', 'title', 'description', 'chainId', 'escrow', 'image', 'workspace', 'editable', 'test', 'hidden', 'nonce']);
  for (const k of Object.keys(x)) if (!allowed.has(k)) throw new TermsError(`terms: unknown field ${k}`);

  if (x.v !== 1) throw new TermsError('terms.v must be 1');
  if (x.kind !== 'tests-pass') throw new TermsError('terms.kind must be "tests-pass"');
  if (typeof x.title !== 'string' || x.title.length === 0 || x.title.length > LIMITS.maxTitle) throw new TermsError('terms.title invalid');
  if (typeof x.description !== 'string' || x.description.length > LIMITS.maxDescription) throw new TermsError('terms.description invalid');
  int(x.chainId, 1, Number.MAX_SAFE_INTEGER, 'terms.chainId');
  if (typeof x.escrow !== 'string' || !isAddress(x.escrow, { strict: false })) throw new TermsError('terms.escrow invalid');
  if (typeof x.image !== 'string' || !PINNED_IMAGE.test(x.image)) throw new TermsError('terms.image must be pinned by digest (name@sha256:...)');
  assertFileMap(x.workspace, 'terms.workspace');
  for (const p of Object.keys(x.workspace)) {
    if (p === HIDDEN_DIR.slice(0, -1) || p.startsWith(HIDDEN_DIR)) throw new TermsError(`terms.workspace may not use the hidden tests directory: ${p}`);
  }
  assertNoPathConflicts(Object.keys(x.workspace), 'terms.workspace');

  if (!Array.isArray(x.editable) || x.editable.length === 0 || x.editable.length > 50) throw new TermsError('terms.editable must be a non-empty list');
  for (const p of x.editable) {
    if (typeof p !== 'string') throw new TermsError('terms.editable entries must be strings');
    assertSafePath(p.replace(/\/$/, ''));
    if (p.startsWith(HIDDEN_DIR) || HIDDEN_DIR.startsWith(p)) throw new TermsError('terms.editable may not cover the hidden tests directory');
  }

  const test = x.test as Record<string, unknown> | undefined;
  if (typeof test !== 'object' || test === null) throw new TermsError('terms.test missing');
  if (!Array.isArray(test.command) || test.command.length === 0 || test.command.length > LIMITS.maxCommandArgs ||
      !test.command.every((a) => typeof a === 'string' && a.length > 0 && a.length < 1000)) {
    throw new TermsError('terms.test.command must be a non-empty argv list');
  }
  int(test.timeoutSec, 1, LIMITS.maxTimeoutSec, 'terms.test.timeoutSec');
  int(test.memoryMb, 64, LIMITS.maxMemoryMb, 'terms.test.memoryMb');
  int(test.cpus, 1, LIMITS.maxCpus, 'terms.test.cpus');
  int(test.runs, 1, LIMITS.maxRuns, 'terms.test.runs');

  if (x.hidden !== undefined) {
    const h = x.hidden as Record<string, unknown>;
    if (typeof h !== 'object' || h === null || typeof h.sealed !== 'object' || typeof h.sha256 !== 'string' || !/^0x[0-9a-f]{64}$/.test(h.sha256)) {
      throw new TermsError('terms.hidden invalid');
    }
  }
  if (typeof x.nonce !== 'string' || !/^0x[0-9a-f]{64}$/.test(x.nonce)) throw new TermsError('terms.nonce must be 32 bytes hex');

  return x as unknown as TaskTerms;
}

export function termsHash(terms: TaskTerms): Hex {
  return keccak256(toBytes(canonicalJson(terms)));
}

export function validateSolution(s: unknown, terms: TaskTerms): SolutionV1 {
  if (typeof s !== 'object' || s === null) throw new TermsError('solution: not an object');
  const x = s as Record<string, unknown>;
  if (x.v !== 1 || Object.keys(x).some((k) => k !== 'v' && k !== 'files')) throw new TermsError('solution: bad shape');
  assertFileMap(x.files, 'solution.files');
  for (const p of Object.keys(x.files)) {
    if (p.startsWith(HIDDEN_DIR)) throw new TermsError(`solution may not write hidden tests: ${p}`);
    if (!terms.editable.some((prefix) => p === prefix || p.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`))) {
      throw new TermsError(`solution writes outside editable paths: ${p}`);
    }
  }
  // a path that is a file on one side and a directory on the other could never be written
  assertNoPathConflicts([...Object.keys(terms.workspace), ...Object.keys(x.files)], 'solution');
  return x as unknown as SolutionV1;
}

/** Refuse a set of paths where one is a file and also a directory of another (`a` and `a/b`). */
export function assertNoPathConflicts(paths: Iterable<string>, what: string): void {
  const files = new Set(paths);
  for (const p of files) {
    const segs = p.split('/');
    for (let i = 1; i < segs.length; i++) {
      const dir = segs.slice(0, i).join('/');
      if (files.has(dir)) throw new TermsError(`${what}: ${dir} is both a file and a directory`);
    }
  }
}

// ------------------------------------------------------- sealed payloads

/**
 * Hidden tests, version 2: salted, so the public `hidden.sha256` cannot confirm guesses of the
 * tests, and bound to the poster, so a copy of the terms on another task does not open them.
 * Version 1 is the bare FileMap; arbiters accept both.
 */
export interface HiddenPayloadV2 {
  v: 2;
  /** random 32 bytes, hex */
  salt: Hex;
  /** the address that creates the task on-chain */
  poster: Address;
  files: FileMap;
}

/** sha256 of the canonical JSON: what `terms.hidden.sha256` declares for either version. */
export function hiddenDigest(payload: FileMap | HiddenPayloadV2): Hex {
  return `0x${toHex(sha256(utf8(canonicalJson(payload))))}`;
}

/** Read what `terms.hidden.sealed` opened to: the files, and the poster they are bound to (v2). */
export function parseHiddenPayload(raw: unknown): { files: FileMap; poster: Address | null; digest: Hex } {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw) && (raw as Record<string, unknown>).v === 2) {
    const x = raw as Record<string, unknown>;
    if (Object.keys(x).sort().join(',') !== 'files,poster,salt,v') throw new TermsError('hidden tests: bad shape');
    if (typeof x.salt !== 'string' || !/^0x[0-9a-f]{64}$/.test(x.salt)) throw new TermsError('hidden tests: salt must be 32 bytes hex');
    if (typeof x.poster !== 'string' || !isAddress(x.poster, { strict: false })) throw new TermsError('hidden tests: poster must be an address');
    assertFileMap(x.files, 'hidden tests');
    assertNoPathConflicts(Object.keys(x.files), 'hidden tests');
    return { files: x.files, poster: x.poster as Address, digest: hiddenDigest(x as unknown as HiddenPayloadV2) };
  }
  assertFileMap(raw, 'hidden tests');
  assertNoPathConflicts(Object.keys(raw), 'hidden tests');
  return { files: raw, poster: null, digest: hiddenDigest(raw) };
}

/**
 * A submission, version 2: the salt travels inside the sealed box instead of next to it.
 * Version 1 is the bare SolutionV1 with the salt sent alongside; arbiters accept both.
 */
export interface SubmissionPayloadV2 {
  v: 2;
  solution: SolutionV1;
  /** the 32-byte salt of the on-chain commitment, hex */
  salt: Hex;
}

/** Read what a sealed submission opened to: the solution, and its salt when it was sealed in (v2). */
export function parseSubmissionPayload(raw: unknown, terms: TaskTerms): { solution: SolutionV1; salt: Hex | null } {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw) && (raw as Record<string, unknown>).v === 2) {
    const x = raw as Record<string, unknown>;
    if (Object.keys(x).sort().join(',') !== 'salt,solution,v') throw new TermsError('submission: bad shape');
    if (typeof x.salt !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(x.salt)) throw new TermsError('submission: salt must be 32 bytes hex');
    return { solution: validateSolution(x.solution, terms), salt: x.salt.toLowerCase() as Hex };
  }
  return { solution: validateSolution(raw, terms), salt: null };
}
