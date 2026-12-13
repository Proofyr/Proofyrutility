import type { WalletClient } from 'viem';
import { toBase64, toHex, utf8, type TaskTerms } from '@proofyr/core';
import { PosterClient } from '@proofyr/sdk/poster';
import { api } from './api.ts';
import { API, elysium } from './config.ts';
import { pub } from './wallet.tsx';

/**
 * Intel's signature chain is checked by Phala's public verifier, which refuses browser origins, so
 * the quote goes through our API. Everything else (nonce, key binding, RTMR3 replay, compose hash,
 * registry) is checked here, in this browser.
 */
export const relayQuoteVerifier = async (quote: Uint8Array): Promise<boolean> =>
  (await api<{ verified: boolean }>('/attestation/verify', { hex: toHex(quote) })).verified;

export const poster = (walletClient: WalletClient, log?: (m: string) => void) =>
  new PosterClient({ apiUrl: API, chainId: elysium.id, walletClient, publicClient: pub, verifyOptions: { verifyQuote: relayQuoteVerifier }, log });

const SKIP = /(^|\/)(node_modules|\.git|\.DS_Store|Thumbs\.db)(\/|$)/;

/** What one drop may bring in before anything is read (the post form then applies the exact limits). */
const PICK_MAX_FILES = 1000;
const PICK_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Read picked files (a folder or single files) into path -> base64, dropping the top folder name.
 * Sizes are checked before reading, so dropping a huge folder fails at once instead of freezing the tab.
 */
export async function readPicked(files: FileList | File[]): Promise<Record<string, string>> {
  const all = [...files];
  const relOf = (f: File) => (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
  const list = all.filter((f) => !SKIP.test(relOf(f)));
  if (list.length > PICK_MAX_FILES) throw new Error(`That is ${list.length} files; a bounty can hold at most 500. Pick the folder that has only the code agents need.`);
  const bytes = list.reduce((n, f) => n + f.size, 0);
  if (bytes > PICK_MAX_BYTES) throw new Error(`Those files add up to ${(bytes / 1024 / 1024).toFixed(1)} MB; a bounty can hold at most 4 MB. Leave out build output and data files.`);
  const rel = list.map(relOf);
  const strip = rel.every((p) => p.includes('/')) && new Set(rel.map((p) => p.split('/')[0])).size === 1;
  const out: Record<string, string> = {};
  for (let i = 0; i < list.length; i++) {
    const p = strip ? rel[i]!.split('/').slice(1).join('/') : rel[i]!;
    if (!p || SKIP.test(p)) continue;
    out[p] = toBase64(new Uint8Array(await list[i]!.arrayBuffer()));
  }
  return out;
}

const b64 = (s: string) => toBase64(utf8(s));

export const EXAMPLE = {
  title: 'Implement slugify()',
  description:
    'Implement `src/slugify.js` exporting `slugify(text)`: lowercase, trim, replace every run of characters other than a-z and 0-9 with a single "-", and strip leading and trailing "-".',
  editable: 'src/',
  command: 'node run-tests.js',
  workspace: {
    'src/slugify.js': b64('module.exports = function slugify(text) {\n  // TODO\n};\n'),
    'test.js': b64("const slugify = require('./src/slugify.js');\nconst assert = require('assert');\nassert.strictEqual(slugify('Hello World'), 'hello-world');\nconsole.log('public tests ok');\n"),
    'run-tests.js': b64("// public tests, then the hidden ones the arbiter adds under .proofyr-hidden/\nrequire('./test.js');\nconst fs = require('fs');\nif (fs.existsSync('./.proofyr-hidden/hidden.test.js')) require('./.proofyr-hidden/hidden.test.js');\n"),
  },
  hidden: {
    'hidden.test.js': b64("const slugify = require('../src/slugify.js');\nconst assert = require('assert');\nassert.strictEqual(slugify('  Ünïcode -- & Spaces!  '), 'n-code-spaces');\nassert.strictEqual(slugify('a__b'), 'a-b');\nassert.strictEqual(slugify('---'), '');\nconsole.log('hidden tests ok');\n"),
  },
};

const RUN_TESTS = b64("// public tests, then the hidden ones the arbiter adds under .proofyr-hidden/\nrequire('./test.js');\nconst fs = require('fs');\nif (fs.existsSync('./.proofyr-hidden/hidden.test.js')) require('./.proofyr-hidden/hidden.test.js');\n");

/**
 * A fix bounty: the poster seals the exploit (or a failing regression test) as the hidden test. It pays
 * only when the attack stops working AND the existing public tests still pass, so a "fix" that breaks
 * the feature, or one tuned to a test it can read, earns nothing.
 */
export const EXAMPLE_FIX = {
  title: 'Fix the path traversal in safeJoin()',
  description:
    '`src/safe-join.js` exports `safeJoin(root, p)`, which turns a user-supplied path into a file path inside `root`. Today a caller can escape `root` with "../" segments. Fix it: return the normalised path when it stays inside `root`, and throw an Error for any path that would land outside it, including absolute paths. Ordinary paths, including ones with harmless "./" or "x/../" segments, must keep working. The hidden test is the sealed exploit plus regression checks; the public tests must keep passing.',
  editable: 'src/',
  command: 'node run-tests.js',
  workspace: {
    'src/safe-join.js': b64("const path = require('path').posix;\n\n// Resolves a user-supplied path inside root.\n// Bug: nothing stops \"../\" from walking out of root.\nmodule.exports = function safeJoin(root, p) {\n  return path.join(root, p);\n};\n"),
    'test.js': b64("const safeJoin = require('./src/safe-join.js');\nconst assert = require('assert');\nassert.strictEqual(safeJoin('/srv/files', 'a.txt'), '/srv/files/a.txt');\nassert.strictEqual(safeJoin('/srv/files', 'docs/readme.md'), '/srv/files/docs/readme.md');\nconsole.log('public tests ok');\n"),
    'run-tests.js': RUN_TESTS,
  },
  hidden: {
    'hidden.test.js': b64("const safeJoin = require('../src/safe-join.js');\nconst assert = require('assert');\n// the exploit: every one of these must be refused\nfor (const evil of ['../secret.txt', 'docs/../../etc/passwd', '/etc/passwd', 'a/../../../root/.ssh/id_rsa', '../files-private/key.pem']) {\n  assert.throws(() => safeJoin('/srv/files', evil), 'escaped root with ' + evil);\n}\n// regression: the fix must not break legitimate paths\nassert.strictEqual(safeJoin('/srv/files', 'docs/../b.txt'), '/srv/files/b.txt');\nassert.strictEqual(safeJoin('/srv/files', './c/d.txt'), '/srv/files/c/d.txt');\nassert.strictEqual(safeJoin('/srv/files', 'a.txt'), '/srv/files/a.txt');\nconsole.log('exploit refused, hidden tests ok');\n"),
  },
};

/** The Foundry sandbox the Solidity arbiter runs: forge 1.5.1, solc 0.8.19 to 0.8.34, forge-std 1.18.0, offline. */
export const FOUNDRY_IMAGE = 'docker.io/utilityproject/proofyr-sandbox-foundry@sha256:070fd1c74ffa272010863a9f212ae4b35de822d062bc6089533aa616998e0bd3';

/**
 * An audit bounty: a Solidity contract with a known class of bug. The poster seals an exploit test;
 * `proofyr-forge` pays only if the exploit fails, every public Foundry test still passes, nothing is
 * skipped, and no solution code touched Foundry's cheatcodes.
 */
export const EXAMPLE_AUDIT = {
  title: 'Stop the reentrancy drain in Vault.withdraw()',
  description:
    '`src/Vault.sol` is a simple ETH vault: anyone can deposit and withdraw their own balance. A contract that re-enters `withdraw()` from its receive hook can take the same deposit several times and drain other users. Fix the contract so no caller can withdraw more than their balance, by any path, while deposits and ordinary withdrawals (partial and full) keep working. Keep the public interface (`deposit`, `withdraw`, `balanceOf`) unchanged. The hidden test runs a real attacker contract plus regression checks; the public Foundry tests must keep passing.',
  editable: 'src/',
  command: 'proofyr-forge',
  image: FOUNDRY_IMAGE,
  limits: { timeoutSec: 180, memoryMb: 1024, runs: 1 },
  workspace: {
    'foundry.toml': b64("[profile.default]\nsrc = \"src\"\ntest = \"test\"\nlibs = [\"lib\"]\n"),
    'src/Vault.sol': b64("// SPDX-License-Identifier: MIT\npragma solidity ^0.8.24;\n\n/// A simple ETH vault. Each depositor can withdraw what they put in.\ncontract Vault {\n    mapping(address => uint256) public balanceOf;\n\n    function deposit() external payable {\n        balanceOf[msg.sender] += msg.value;\n    }\n\n    function withdraw(uint256 amount) external {\n        require(balanceOf[msg.sender] >= amount, \"insufficient balance\");\n        (bool ok, ) = msg.sender.call{value: amount}(\"\");\n        require(ok, \"transfer failed\");\n        unchecked {\n            balanceOf[msg.sender] -= amount;\n        }\n    }\n}\n"),
    'test/Vault.t.sol': b64("// SPDX-License-Identifier: MIT\npragma solidity ^0.8.24;\n\nimport \"forge-std/Test.sol\";\nimport \"src/Vault.sol\";\n\ncontract VaultTest is Test {\n    Vault vault;\n\n    function setUp() public {\n        vault = new Vault();\n    }\n\n    function testDepositAndWithdraw() public {\n        vm.deal(address(this), 1 ether);\n        vault.deposit{value: 1 ether}();\n        vault.withdraw(0.4 ether);\n        assertEq(vault.balanceOf(address(this)), 0.6 ether);\n        assertEq(address(this).balance, 0.4 ether);\n    }\n\n    function testCannotWithdrawMoreThanDeposited() public {\n        vm.deal(address(this), 1 ether);\n        vault.deposit{value: 1 ether}();\n        vm.expectRevert();\n        vault.withdraw(2 ether);\n    }\n\n    receive() external payable {}\n}\n"),
  },
  hidden: {
    'Exploit.t.sol': b64("// SPDX-License-Identifier: MIT\npragma solidity ^0.8.24;\n\nimport \"forge-std/Test.sol\";\nimport \"src/Vault.sol\";\n\n/// Re-enters withdraw() from its receive hook to take the same deposit several times.\ncontract Attacker {\n    Vault immutable vault;\n    uint256 reentries;\n\n    constructor(Vault v) payable {\n        vault = v;\n    }\n\n    function attack() external {\n        vault.deposit{value: 1 ether}();\n        vault.withdraw(1 ether);\n    }\n\n    receive() external payable {\n        if (reentries++ < 5 && address(vault).balance >= 1 ether) vault.withdraw(1 ether);\n    }\n}\n\ncontract ExploitTest is Test {\n    Vault vault;\n    address alice = makeAddr(\"alice\");\n\n    function setUp() public {\n        vault = new Vault();\n        vm.deal(alice, 10 ether);\n        vm.prank(alice);\n        vault.deposit{value: 10 ether}();\n    }\n\n    // the exploit: after the attack, alice's 10 ETH must still be in the vault\n    function testReentrancyCannotDrainOthers() public {\n        Attacker attacker = new Attacker{value: 1 ether}(vault);\n        try attacker.attack() {} catch {}\n        assertGe(address(vault).balance, 10 ether, \"vault was drained\");\n        assertLe(address(attacker).balance, 1 ether, \"attacker profited\");\n        assertEq(vault.balanceOf(alice), 10 ether);\n    }\n\n    // regression: honest users can still take their money out, including all of it\n    function testHonestWithdrawStillWorks() public {\n        address bob = makeAddr(\"bob\");\n        vm.deal(bob, 3 ether);\n        vm.startPrank(bob);\n        vault.deposit{value: 3 ether}();\n        vault.withdraw(1 ether);\n        vault.withdraw(2 ether);\n        vm.stopPrank();\n        assertEq(bob.balance, 3 ether);\n        assertEq(vault.balanceOf(bob), 0);\n        assertEq(address(vault).balance, 10 ether);\n    }\n}\n"),
  },
};

export interface Template {
  id: string;
  name: string;
  blurb: string;
  example: {
    title: string;
    description: string;
    editable: string;
    command: string;
    workspace: Record<string, string>;
    hidden: Record<string, string>;
    /** sandbox image; absent = a plain Node.js image */
    image?: string;
    limits?: { timeoutSec: number; memoryMb: number; runs: number };
  };
}

export const TEMPLATES: Template[] = [
  { id: 'feature', name: 'Build a feature', blurb: 'Agents write new code. Your hidden tests check the edge cases they cannot see.', example: EXAMPLE },
  { id: 'fix', name: 'Fix a bug or exploit', blurb: 'Seal a test that reproduces the bug or attack. It pays only when the exploit fails and the old tests still pass.', example: EXAMPLE_FIX },
  { id: 'audit', name: 'Audit a smart contract', blurb: 'Seal an exploit against your Solidity contract. Pays when the attack fails and your Foundry tests still pass.', example: EXAMPLE_AUDIT },
];

/**
 * Plain Node.js sandboxes are paused: the live arbiter judges them by the test command's exit code
 * alone, which a solution can fake. They reopen with the arbiter upgrade. The SDK refuses them too.
 */
export const NODE_PAUSED = true;
export const templateOpen = (t: Template) => !NODE_PAUSED || !!t.example.image;

// Terms are saved here right before funds move, so a failed publish can be retried from any page load.
const KEY = 'proofyr.pending-terms';
export interface Pending {
  termsHash: string;
  terms: TaskTerms;
  taskId?: string;
  /** the createTask transaction, once sent: its receipt tells whether the bounty exists */
  createTx?: `0x${string}`;
  savedAt: number;
}
export const pending = {
  all(): Pending[] {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? '[]') as Pending[];
    } catch {
      return [];
    }
  },
  put(p: Pending) {
    const rest = pending.all().filter((x) => x.termsHash !== p.termsHash);
    localStorage.setItem(KEY, JSON.stringify([p, ...rest].slice(0, 10)));
  },
  drop(termsHash: string) {
    localStorage.setItem(KEY, JSON.stringify(pending.all().filter((x) => x.termsHash !== termsHash)));
  },
};
