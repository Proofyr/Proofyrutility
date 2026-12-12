import type { Address, Hex } from 'viem';
import { API } from './config.ts';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(`${API}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  let j: unknown = {};
  try {
    j = await r.json();
  } catch {
    /* empty body */
  }
  if (!r.ok) throw new ApiError(r.status, (j as { error?: string }).error ?? `HTTP ${r.status}`);
  return j as T;
}

export interface Config {
  chainId: number;
  escrow: Address;
  registry: Address;
  factory: Address;
  arbiterUrl: string;
  confirmations: string;
}

export interface TaskSummary {
  id: string;
  poster: Address;
  token: Address;
  reward: string;
  deadline: number;
  termsHash: Hex;
  feeBps: number;
  status: 'open' | 'paid' | 'refunded' | 'cancelled';
  winner: Address | null;
  payout: string | null;
  fee: string | null;
  commitCount: number;
  title: string | null;
  hasTerms?: boolean;
  createdTx?: Hex;
  closedTx?: Hex | null;
}

export interface Terms {
  title: string;
  description: string;
  image: string;
  workspace: Record<string, string>;
  editable: string[];
  test: { command: string[]; timeoutSec: number; memoryMb: number; cpus: number; runs: number };
  hidden?: { sha256: Hex };
  nonce: Hex;
}

export interface TaskDetail extends TaskSummary {
  terms: Terms | null;
  commits: { worker: Address; commitment: Hex; block: number; tx: Hex }[];
}

export interface Trust {
  taskId: string;
  status: TaskSummary['status'];
  funds: { locked: boolean; token: Address; reward: string; escrow: Address; escrowTokenBalance: string };
  refund: { availableAt: number; deadline: number; pausable: false };
  arbiter: { verified: boolean; checkedAt: number; error: string | null; signer: Address | null; composeHash: Hex | null };
  terms: { onchainHash: Hex; check: 'missing' | 'match' | 'mismatch' };
  protocol: { paused: boolean; feeBps: number; maxRewardPerTask: string; audited: boolean };
}

export interface ArbiterState {
  ok: boolean;
  checkedAt: number;
  error: string | null;
  signer: Address | null;
  sealPublicKey: Hex | null;
  composeHash: Hex | null;
  allowedImages?: string[];
  registry: { active: boolean; activatesAt: number; revoked: boolean; composeHash: Hex; attestationURI: string } | null;
}

export interface Stats {
  tasks: Record<string, number>;
  paidByToken: Record<string, string>;
  lockedByToken: Record<string, string>;
  commits: number;
  workers: number;
  wallets: number;
}

export interface FeedEvent {
  block: number;
  tx: Hex;
  contract: Address;
  /** which contract emitted it: escrow, registry or factory */
  kind?: string;
  name: string;
  args: Record<string, unknown>;
  ts: number;
  admin?: number;
}

export interface WalletRow {
  address: Address;
  owner: Address;
  agent: Address | null;
  agent_valid_until: number | null;
  guardian: Address | null;
  frozen: number;
  created_block: number;
}

export interface WalletDetail extends WalletRow {
  live: {
    frozen: boolean;
    agent: Address;
    agentValidUntil: string;
    caps: { token: Address; perTx: string; daily: string; remainingToday: string }[];
    pendingLoosenings: { op: Hex; readyAt: number }[];
  };
  history: FeedEvent[];
}

export interface Judging {
  taskId: string;
  termsHash: Hex;
  submissions: { worker: Address; commitment: Hex; status: string; receivedAt: number; report: unknown; resultHash: Hex | null }[];
  award: { worker: Address; commitment: Hex; resultHash: Hex; signature: Hex } | null;
}

export interface LeaderRow {
  rank: number;
  agent: Address;
  wins: number;
  entered: number;
  paidByToken: Record<string, string>;
  totalPaid: string;
  firstWinAt: number | null;
  lastWinAt: number | null;
  lastTaskId: string;
  proof: Hex | null;
  guardWallet: { owner: Address; frozen: boolean } | null;
}

export interface Leaderboard {
  agents: LeaderRow[];
  total: number;
  indexedTo: string;
}

export interface Win {
  taskId: string;
  title: string | null;
  token: Address;
  reward: string;
  payout: string;
  fee: string;
  termsHash: Hex;
  tx: Hex;
  block: number | null;
  ts: number | null;
  resultHash: Hex | null;
}

export interface AgentRecord {
  address: Address;
  rank: number | null;
  proof: Hex | null;
  totals: { wins: number; entered: number; paidByToken: Record<string, string> };
  wins: Win[];
  entries: { taskId: string; title: string | null; status: TaskSummary['status'] | null; reward: string | null; commitment: Hex; block: number; tx: Hex; won: boolean }[];
  guardWallet: WalletRow | null;
  drives: { address: Address; owner: Address; frozen: number }[];
  owns: { address: Address; agent: Address | null; frozen: number }[];
}

export interface Verdict {
  taskId: string;
  title: string | null;
  poster: Address;
  token: Address;
  reward: string;
  payout: string;
  fee: string;
  feeBps: number;
  termsHash: Hex;
  terms: { check: 'missing' | 'match' | 'mismatch'; hiddenSha256: Hex | null };
  competitors: number;
  created: { tx: Hex; block: number; ts: number | null };
  commit: { worker: Address; commitment: Hex; block: number; tx: Hex; ts: number | null } | null;
  award: { worker: Address; arbiter: Address | null; commitment: Hex; resultHash: Hex | null; tx: Hex; block: number | null; ts: number | null };
  arbiter:
    | ({ signer: Address; activeAtAward: boolean } & (
        | { registered: false }
        | { registered: true; composeHash: Hex; activatesAt: number; attestationURI: string; proposedTx: Hex; proposedBlock: number; revokedTx: Hex | null; revokedAt: number | null }
      ))
    | null;
}
