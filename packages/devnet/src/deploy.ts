// Contract deployment helpers, shared by tests, the staging stack and (later) the Elysium deploy.
// Reads Foundry artifacts from contracts/out (run `forge build` first).

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  createPublicClient, createWalletClient, http, toFunctionSelector, getAddress,
  type Abi, type Address, type Hex, type Chain, type PublicClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export const DEFAULT_ARTIFACTS = resolve(import.meta.dirname, '../../../contracts/out');

export type ArtifactName = 'TaskEscrow' | 'ArbiterRegistry' | 'GuardWallet' | 'GuardWalletFactory' | 'MockUSDC' | 'FreeTaskPool' | 'MockProof';

export function artifact(name: ArtifactName, dir = DEFAULT_ARTIFACTS): { abi: Abi; bytecode: Hex } {
  const file = {
    TaskEscrow: 'TaskEscrow.sol', ArbiterRegistry: 'ArbiterRegistry.sol', GuardWallet: 'GuardWallet.sol', GuardWalletFactory: 'GuardWallet.sol',
    MockUSDC: 'MockTokens.sol', FreeTaskPool: 'FreeTaskPool.sol', MockProof: 'MockProof.sol',
  }[name];
  const j = JSON.parse(readFileSync(join(dir, file, `${name}.json`), 'utf8'));
  return { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex };
}

export class Chainer {
  readonly pub: PublicClient;
  readonly rpc: string;
  readonly chain: Chain | undefined;
  readonly artifacts: string;

  constructor(rpc: string, chain?: Chain, artifacts = DEFAULT_ARTIFACTS) {
    this.rpc = rpc;
    this.chain = chain;
    this.artifacts = artifacts;
    this.pub = createPublicClient({ chain, transport: http(rpc) });
  }

  wallet(key: Hex) {
    return createWalletClient({ account: privateKeyToAccount(key), chain: this.chain, transport: http(this.rpc) });
  }

  async deploy(key: Hex, name: Parameters<typeof artifact>[0], args: unknown[] = []): Promise<{ address: Address; block: bigint }> {
    const { abi, bytecode } = artifact(name, this.artifacts);
    const hash = await this.wallet(key).deployContract({ abi, bytecode, args, account: privateKeyToAccount(key), chain: this.chain ?? null } as never);
    const r = await this.pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success' || !r.contractAddress) throw new Error(`deploy ${name} failed`);
    return { address: getAddress(r.contractAddress), block: r.blockNumber };
  }

  async write(key: Hex, address: Address, name: Parameters<typeof artifact>[0] | Abi, functionName: string, args: unknown[]) {
    const abi = typeof name === 'string' ? artifact(name, this.artifacts).abi : name;
    const hash = await this.wallet(key).writeContract({ address, abi, functionName, args, account: privateKeyToAccount(key), chain: this.chain ?? null } as never);
    const r = await this.pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`${functionName} reverted`);
    return r;
  }
}

export interface ProtocolAddresses {
  registry: Address;
  escrow: Address;
  factory: Address;
  deployBlock: bigint;
}

export interface DeployProtocolOptions {
  deployerKey: Hex;
  owner: Address;
  guardian: Address;
  feeRecipient: Address;
  feeBps: number;
  /** tokens accepted for bounties, with the per-task cap (pilot: 50 USDC) */
  tokens: Array<{ address: Address; maxReward: bigint }>;
}

/** Deploys registry, escrow and wallet factory. The deployer must be `owner` to set token caps. */
export async function deployProtocol(c: Chainer, o: DeployProtocolOptions): Promise<ProtocolAddresses> {
  const reg = await c.deploy(o.deployerKey, 'ArbiterRegistry', [o.owner, o.guardian]);
  const esc = await c.deploy(o.deployerKey, 'TaskEscrow', [o.owner, o.guardian, reg.address, o.feeRecipient, o.feeBps]);
  const fac = await c.deploy(o.deployerKey, 'GuardWalletFactory');
  for (const t of o.tokens) await c.write(o.deployerKey, esc.address, 'TaskEscrow', 'setTokenCap', [t.address, t.maxReward]);
  return { registry: reg.address, escrow: esc.address, factory: fac.address, deployBlock: reg.block };
}

export interface AgentWalletOptions {
  ownerKey: Hex;
  agent: Address;
  validForSec: number;
  guardian: Address;
  escrow: Address;
  token: Address;
  perTx: bigint;
  daily: bigint;
  recipients?: Address[];
}

/** Creates a GuardWallet that may commit to the escrow; returns its address. */
export async function createAgentWallet(c: Chainer, factory: Address, o: AgentWalletOptions): Promise<Address> {
  const now = (await c.pub.getBlock({ blockTag: 'latest' })).timestamp;
  const policy = {
    tokens: [o.token], caps: [{ perTx: o.perTx, daily: o.daily }], recipients: o.recipients ?? [],
    calls: [{ target: o.escrow, selector: toFunctionSelector('commit(uint256,bytes32)') }],
  };
  const salt = `0x${Buffer.from(o.agent.slice(2), 'hex').toString('hex').padEnd(64, '0')}` as Hex;
  const r = await c.write(o.ownerKey, factory, 'GuardWalletFactory', 'create', [o.agent, now + BigInt(o.validForSec), o.guardian, policy, salt]);
  const log = r.logs.find((l) => l.address.toLowerCase() === factory.toLowerCase());
  if (!log?.topics[1]) throw new Error('WalletCreated not found');
  return getAddress(`0x${log.topics[1].slice(26)}`);
}
