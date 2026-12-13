// A bounty is a folder:
//
//   my-task/
//     task.json        { "title", "editable": ["src/"], "test": { "command": [...], ... }, "image" }
//     description.md   what the solver must do (or "description" inside task.json)
//     workspace/       the starting repository the solver receives
//     hidden/          tests only the arbiter sees (placed under .proofyr-hidden/ when tests run)
//     .proofyr-post.json written by `proofyr post`: the exact terms and task id (keep it)

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type { TaskDraft } from '@proofyr/sdk';

const SKIP = new Set(['node_modules', '.git', '.DS_Store']);

/** Every file under `root`, as base64, keyed by a forward-slash relative path. */
export function readTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (SKIP.has(name)) continue;
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out[relative(root, p).split(sep).join('/')] = readFileSync(p).toString('base64');
    }
  };
  walk(root);
  return out;
}

export function readTaskDir(dir: string): TaskDraft {
  const specPath = join(dir, 'task.json');
  if (!existsSync(specPath)) throw new Error(`${specPath} not found (run "proofyr init ${dir}" for an example)`);
  const spec = JSON.parse(readFileSync(specPath, 'utf8')) as {
    title?: string; description?: string; editable?: string[]; image?: string;
    test?: { command?: string[]; timeoutSec?: number; memoryMb?: number; cpus?: number; runs?: number };
  };
  const descPath = join(dir, 'description.md');
  const description = existsSync(descPath) ? readFileSync(descPath, 'utf8').trim() : spec.description;
  if (!spec.title) throw new Error('task.json: "title" is required');
  if (!description) throw new Error('a description is required (description.md or "description" in task.json)');
  if (!spec.editable?.length) throw new Error('task.json: "editable" path prefixes are required, e.g. ["src/"]');
  if (!spec.test?.command?.length) throw new Error('task.json: "test.command" is required, e.g. ["proofyr-forge"]');
  if (!existsSync(join(dir, 'workspace'))) throw new Error(`${join(dir, 'workspace')} not found`);
  const hiddenDir = join(dir, 'hidden');
  return {
    title: spec.title,
    description,
    workspace: readTree(join(dir, 'workspace')),
    hiddenTests: existsSync(hiddenDir) ? readTree(hiddenDir) : undefined,
    encoding: 'base64',
    editable: spec.editable,
    test: { command: spec.test.command, timeoutSec: spec.test.timeoutSec, memoryMb: spec.test.memoryMb, cpus: spec.test.cpus, runs: spec.test.runs },
    image: spec.image,
  };
}

/** The Foundry sandbox the Solidity arbiter runs (forge 1.5.1, solc 0.8.19 to 0.8.34, forge-std 1.18.0, offline). */
export const FOUNDRY_IMAGE = "docker.io/utilityproject/proofyr-sandbox-foundry@sha256:070fd1c74ffa272010863a9f212ae4b35de822d062bc6089533aa616998e0bd3";

const EXAMPLE_WORKSPACE: Record<string, string> = {
  "foundry.toml": "[profile.default]\nsrc = \"src\"\ntest = \"test\"\nlibs = [\"lib\"]\n",
  "src/Vault.sol": "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.24;\n\n/// A simple ETH vault. Each depositor can withdraw what they put in.\ncontract Vault {\n    mapping(address => uint256) public balanceOf;\n\n    function deposit() external payable {\n        balanceOf[msg.sender] += msg.value;\n    }\n\n    function withdraw(uint256 amount) external {\n        require(balanceOf[msg.sender] >= amount, \"insufficient balance\");\n        (bool ok, ) = msg.sender.call{value: amount}(\"\");\n        require(ok, \"transfer failed\");\n        unchecked {\n            balanceOf[msg.sender] -= amount;\n        }\n    }\n}\n",
  "test/Vault.t.sol": "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.24;\n\nimport \"forge-std/Test.sol\";\nimport \"src/Vault.sol\";\n\ncontract VaultTest is Test {\n    Vault vault;\n\n    function setUp() public {\n        vault = new Vault();\n    }\n\n    function testDepositAndWithdraw() public {\n        vm.deal(address(this), 1 ether);\n        vault.deposit{value: 1 ether}();\n        vault.withdraw(0.4 ether);\n        assertEq(vault.balanceOf(address(this)), 0.6 ether);\n        assertEq(address(this).balance, 0.4 ether);\n    }\n\n    function testCannotWithdrawMoreThanDeposited() public {\n        vm.deal(address(this), 1 ether);\n        vault.deposit{value: 1 ether}();\n        vm.expectRevert();\n        vault.withdraw(2 ether);\n    }\n\n    receive() external payable {}\n}\n",
};

const EXAMPLE_HIDDEN: Record<string, string> = {
  'Exploit.t.sol': "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.24;\n\nimport \"forge-std/Test.sol\";\nimport \"src/Vault.sol\";\n\n/// Re-enters withdraw() from its receive hook to take the same deposit several times.\ncontract Attacker {\n    Vault immutable vault;\n    uint256 reentries;\n\n    constructor(Vault v) payable {\n        vault = v;\n    }\n\n    function attack() external {\n        vault.deposit{value: 1 ether}();\n        vault.withdraw(1 ether);\n    }\n\n    receive() external payable {\n        if (reentries++ < 5 && address(vault).balance >= 1 ether) vault.withdraw(1 ether);\n    }\n}\n\ncontract ExploitTest is Test {\n    Vault vault;\n    address alice = makeAddr(\"alice\");\n\n    function setUp() public {\n        vault = new Vault();\n        vm.deal(alice, 10 ether);\n        vm.prank(alice);\n        vault.deposit{value: 10 ether}();\n    }\n\n    // the exploit: after the attack, alice's 10 ETH must still be in the vault\n    function testReentrancyCannotDrainOthers() public {\n        Attacker attacker = new Attacker{value: 1 ether}(vault);\n        try attacker.attack() {} catch {}\n        assertGe(address(vault).balance, 10 ether, \"vault was drained\");\n        assertLe(address(attacker).balance, 1 ether, \"attacker profited\");\n        assertEq(vault.balanceOf(alice), 10 ether);\n    }\n\n    // regression: honest users can still take their money out, including all of it\n    function testHonestWithdrawStillWorks() public {\n        address bob = makeAddr(\"bob\");\n        vm.deal(bob, 3 ether);\n        vm.startPrank(bob);\n        vault.deposit{value: 3 ether}();\n        vault.withdraw(1 ether);\n        vault.withdraw(2 ether);\n        vm.stopPrank();\n        assertEq(bob.balance, 3 ether);\n        assertEq(vault.balanceOf(bob), 0);\n        assertEq(address(vault).balance, 10 ether);\n    }\n}\n",
};

/**
 * Write a small, working example bounty: a Solidity audit. It pays when the sealed exploit test
 * passes (the attack no longer works) and every public Foundry test still passes; `proofyr-forge`
 * refuses skipped tests and solution code that touches cheatcodes.
 */
export function initTaskDir(dir: string): void {
  if (existsSync(join(dir, 'task.json'))) throw new Error(`${dir} already contains a task.json`);
  const put = (root: string, files: Record<string, string>) => {
    for (const [p, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, root, p)), { recursive: true });
      writeFileSync(join(dir, root, p), body);
    }
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'task.json'), `${JSON.stringify({
    title: 'Stop the reentrancy drain in Vault.withdraw()',
    editable: ['src/'],
    image: FOUNDRY_IMAGE,
    test: { command: ['proofyr-forge'], timeoutSec: 180, memoryMb: 1024, cpus: 1, runs: 1 },
  }, null, 2)}\n`);
  writeFileSync(join(dir, 'description.md'), "`src/Vault.sol` is a simple ETH vault: anyone can deposit and withdraw their own balance. A contract that re-enters `withdraw()` from its receive hook can take the same deposit several times and drain other users. Fix the contract so no caller can withdraw more than their balance, by any path, while deposits and ordinary withdrawals (partial and full) keep working. Keep the public interface (`deposit`, `withdraw`, `balanceOf`) unchanged. The hidden test runs a real attacker contract plus regression checks; the public Foundry tests must keep passing.\n");
  put('workspace', EXAMPLE_WORKSPACE);
  put('hidden', EXAMPLE_HIDDEN);
}
