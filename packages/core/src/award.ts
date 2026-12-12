// Commitments and the EIP-712 Award, byte-for-byte compatible with TaskEscrow.sol.

import { encodeAbiParameters, hashTypedData, keccak256, toBytes, type Address, type Hex } from 'viem';
import { canonicalJson } from './canonical.ts';
import type { SolutionV1 } from './terms.ts';

export function solutionHash(solution: SolutionV1): Hex {
  return keccak256(toBytes(canonicalJson(solution)));
}

/** keccak256(abi.encode(taskId, worker, solutionHash, salt)): what a worker commits on-chain. */
export function commitmentOf(taskId: bigint, worker: Address, solHash: Hex, salt: Hex): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'address' }, { type: 'bytes32' }, { type: 'bytes32' }],
      [taskId, worker, solHash, salt],
    ),
  );
}

export const AWARD_TYPES = {
  Award: [
    { name: 'taskId', type: 'uint256' },
    { name: 'termsHash', type: 'bytes32' },
    { name: 'worker', type: 'address' },
    { name: 'commitment', type: 'bytes32' },
    { name: 'resultHash', type: 'bytes32' },
  ],
} as const;

export interface Award {
  taskId: bigint;
  termsHash: Hex;
  worker: Address;
  commitment: Hex;
  resultHash: Hex;
}

export function awardDomain(chainId: number, escrow: Address) {
  return { name: 'Proofyr TaskEscrow', version: '1', chainId, verifyingContract: escrow } as const;
}

export function awardTypedData(chainId: number, escrow: Address, award: Award) {
  return { domain: awardDomain(chainId, escrow), types: AWARD_TYPES, primaryType: 'Award' as const, message: award };
}

export function hashAward(chainId: number, escrow: Address, award: Award): Hex {
  return hashTypedData(awardTypedData(chainId, escrow, award));
}

/** The public evaluation report; its hash is the `resultHash` signed into the Award. */
export interface ResultReport {
  v: 1;
  chainId: number;
  escrow: Address;
  taskId: string;
  termsHash: Hex;
  worker: Address;
  commitment: Hex;
  passed: boolean;
  runs: { exitCode: number; timedOut: boolean }[];
  arbiter: { signer: Address; version: string; composeHash: Hex | null };
}

export function resultHash(report: ResultReport): Hex {
  return keccak256(toBytes(canonicalJson(report)));
}
