// `proofyr` command line for bounty posters.

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, createWalletClient, defineChain, formatUnits, http, parseAbi, parseUnits, type Address, type Chain, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { TaskTerms } from '@proofyr/core';
import { CANONICAL_USDC, PosterClient, PostRefusedError } from '@proofyr/sdk';
import { initTaskDir, readTaskDir } from './taskdir.ts';

export const USAGE = `proofyr - post and manage Proofyr bounties

  proofyr init <dir>                              write an example bounty folder
  proofyr check <dir> [--reward N] [--hours H]    build the terms, ask the arbiter, run every pre-flight check (no funds move)
  proofyr post <dir> --reward N --hours H [--yes] post the bounty (without --yes: show the plan only)
  proofyr publish <dir>                           finish a post: find the task it created and publish its terms
  proofyr status <taskId>                         live trust facts of a bounty
  proofyr cancel <taskId> [--yes]                 get the reward back while nobody has committed
  proofyr refund <taskId> [--yes]                 return the reward after the payout window closed without a winner
  proofyr mine                                    bounties posted by your address

  N is in token units (e.g. 5 = 5 USDC). H is the duration in hours.
  post refuses a folder that already posted a bounty; --force posts another one from it.

Environment
  PROOFYR_POSTER_KEY_FILE   file holding your wallet private key, readable only by you (or PROOFYR_POSTER_KEY)
  PROOFYR_API_URL           default https://proofyr.com/api
  PROOFYR_RPC_URL           default https://rpc.elysium.kinetiq.xyz
  PROOFYR_CHAIN_ID          default 99901 (Elysium)
`;

interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
}

export interface CliDeps {
  env: NodeJS.ProcessEnv;
  io: Io;
  /** tests inject a local chain definition and public client */
  chain?: Chain;
  publicClient?: PublicClient;
}

const BOOLEAN_FLAGS = new Set(['yes', 'force']);

function parseArgs(argv: string[]): { pos: string[]; flags: Record<string, string | true> } {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--') && !BOOLEAN_FLAGS.has(k)) {
        flags[k] = next;
        i++;
      } else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2);
const save = (file: string, v: unknown) => writeFileSync(file, json(v), { mode: 0o600 });

/** `.proofyr-post.json`: what a post sent, so it can be finished, and is never sent twice by accident. */
interface PostRecord {
  status: 'creating' | 'created' | 'published' | 'failed';
  termsHash: Hex;
  terms: TaskTerms;
  createTx?: Hex;
  taskId?: string;
  failure?: string;
  [k: string]: unknown;
}

function readKeyFile(file: string): string {
  if (process.platform !== 'win32' && (statSync(file).mode & 0o077) !== 0) {
    throw new Error(`${file} can be read by other users of this machine. Run: chmod 600 ${file}`);
  }
  return readFileSync(file, 'utf8').trim();
}

function chainIdOf(env: NodeJS.ProcessEnv): number {
  const id = Number(env.PROOFYR_CHAIN_ID ?? 99901);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('PROOFYR_CHAIN_ID must be a positive integer');
  return id;
}

function apiUrlOf(env: NodeJS.ProcessEnv, chainId: number): string {
  const apiUrl = (env.PROOFYR_API_URL || 'https://proofyr.com/api').replace(/\/+$/, '');
  if (!apiUrl.startsWith('https://') && chainId !== 31337) throw new Error('PROOFYR_API_URL must use https');
  return apiUrl;
}

function taskIdArg(arg: string | undefined, usage: string): string {
  if (!arg || !/^\d{1,78}$/.test(arg) || BigInt(arg) >= 2n ** 256n) throw new Error(usage);
  return BigInt(arg).toString();
}

function poster(d: CliDeps): PosterClient {
  const env = d.env;
  let key = env.PROOFYR_POSTER_KEY?.trim();
  if (!key && env.PROOFYR_POSTER_KEY_FILE) key = readKeyFile(env.PROOFYR_POSTER_KEY_FILE);
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('set PROOFYR_POSTER_KEY_FILE to a file holding your 0x-prefixed private key');
  const chainId = chainIdOf(env);
  const rpcUrl = env.PROOFYR_RPC_URL || 'https://rpc.elysium.kinetiq.xyz';
  const apiUrl = apiUrlOf(env, chainId);
  const trustDev = env.PROOFYR_TRUST_DEV_ARBITER === '1';
  if (trustDev && chainId !== 31337) throw new Error('PROOFYR_TRUST_DEV_ARBITER is only allowed on a local devnet');
  if (!rpcUrl.startsWith('https://') && chainId !== 31337) throw new Error('PROOFYR_RPC_URL must use https');
  const chain = d.chain ?? defineChain({ id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
  const transport = http(rpcUrl, { retryCount: 3, timeout: 30_000 });
  const walletClient = createWalletClient({ account: privateKeyToAccount(key as Hex), chain, transport });
  const publicClient = d.publicClient ?? createPublicClient({ chain, transport });
  return new PosterClient({ apiUrl, chainId, walletClient, publicClient, trustDevArbiter: trustDev, log: (m) => d.io.err(`  ${m}`) });
}

async function tokenUnits(p: PosterClient, d: CliDeps, amount: string, token?: Address): Promise<{ token: Address; units: bigint; decimals: number }> {
  const t = token ?? CANONICAL_USDC[p.chainId];
  if (!t) throw new Error('give --token for this chain');
  const pub = d.publicClient ?? createPublicClient({ transport: http(d.env.PROOFYR_RPC_URL || 'https://rpc.elysium.kinetiq.xyz') });
  const decimals = await pub.readContract({ address: t, abi: parseAbi(['function decimals() view returns (uint8)']), functionName: 'decimals' });
  const m = /^(\d{1,30})(?:\.(\d+))?$/.exec(amount);
  if (!m) throw new Error(`--reward must be a plain amount such as 5 or 2.5, got "${amount}"`);
  if ((m[2]?.length ?? 0) > decimals) throw new Error(`--reward has more than ${decimals} decimals, the most this token supports`);
  const units = parseUnits(amount, decimals);
  if (units <= 0n) throw new Error('--reward must be more than 0');
  return { token: t, units, decimals };
}

function hoursArg(v: string | true): number {
  if (typeof v !== 'string' || !/^\d{1,6}(\.\d+)?$/.test(v) || !(Number(v) > 0)) throw new Error(`--hours must be a positive number, got "${String(v)}"`);
  return Math.round(Number(v) * 3600);
}

/** Settle a record whose create transaction was sent but whose outcome was never seen. */
async function resolveRecord(p: PosterClient, record: string, rec: PostRecord): Promise<PostRecord> {
  if (rec.taskId || !rec.createTx || rec.status === 'failed') return rec;
  const found = await p.findCreatedTask(rec.createTx, rec.termsHash);
  if (found.state === 'pending') throw new Error(`create transaction ${rec.createTx} is not mined yet. Wait a minute, then run this again (do not post again)`);
  const next: PostRecord = found.state === 'created'
    ? { ...rec, status: 'created', taskId: found.taskId }
    : { ...rec, status: 'failed', failure: found.reason };
  save(record, next);
  return next;
}

export async function run(argv: string[], d: CliDeps): Promise<number> {
  const { pos, flags } = parseArgs(argv);
  const [cmd, arg] = pos;
  const { out, err } = d.io;
  try {
    switch (cmd) {
      case 'init': {
        if (!arg) throw new Error('usage: proofyr init <dir>');
        initTaskDir(arg);
        out(`example bounty written to ${arg}. Edit it, then: proofyr check ${arg}`);
        return 0;
      }
      case 'check':
      case 'post': {
        if (!arg) throw new Error(`usage: proofyr ${cmd} <dir>`);
        const p = poster(d);
        const draft = readTaskDir(arg);
        const { terms, termsHash } = await p.buildTerms(draft);
        await p.checkTerms(terms);
        out(`terms ok (arbiter accepts them): ${termsHash}`);
        out(`  files: ${Object.keys(terms.workspace).length} workspace, ${draft.hiddenTests ? Object.keys(draft.hiddenTests).length : 0} hidden (sealed to the arbiter)`);
        if (!flags.reward || !flags.hours) {
          if (cmd === 'post') throw new Error('post needs --reward and --hours');
          return 0;
        }
        const token = typeof flags.token === 'string' ? (flags.token as Address) : undefined;
        const { token: t, units, decimals } = await tokenUnits(p, d, String(flags.reward), token);
        const durationSec = hoursArg(flags.hours);
        const plan = await p.plan(terms, { reward: units, durationSec, token: t });
        out(json({
          reward: formatUnits(plan.reward, decimals), fee: formatUnits(plan.fee, decimals), token: plan.token,
          deadline: new Date(plan.deadline * 1000).toISOString(), payoutWindowEnds: new Date(plan.payoutWindowEnds * 1000).toISOString(),
          arbiter: { ...plan.arbiter, activatesAt: new Date(plan.arbiter.activatesAt * 1000).toISOString() },
          approval: plan.needsApproval ? `exactly ${formatUnits(plan.reward, decimals)} (never unlimited)` : 'not needed',
        }));
        if (cmd === 'check' || flags.yes !== true) {
          out(cmd === 'check' ? 'all pre-flight checks passed; nothing was sent' : 'plan only. Re-run with --yes to lock the reward and post.');
          return 0;
        }
        const record = join(arg, '.proofyr-post.json');
        if (existsSync(record) && flags.force !== true) {
          const rec = await resolveRecord(p, record, JSON.parse(readFileSync(record, 'utf8')) as PostRecord);
          if (rec.status !== 'failed') {
            const what = rec.taskId ? `bounty #${rec.taskId} was already posted from this folder` : 'a post from this folder stopped before its create transaction was recorded';
            const next = rec.taskId
              ? (rec.status === 'published' ? '' : ` Finish it with: proofyr publish ${arg}.`)
              : ' Check "proofyr mine" first.';
            throw new Error(`${what} (${record}).${next} To post another bounty from this folder anyway, re-run with --force`);
          }
        }
        let createTx: Hex | undefined;
        const r = await p.postTask(terms, {
          reward: units, durationSec, token: t,
          onBeforeCreate: (tm, h) => save(record, { status: 'creating', termsHash: h, terms: tm } satisfies PostRecord),
          onCreateSent: (tx) => {
            createTx = tx;
            save(record, { status: 'creating', termsHash, terms, createTx: tx } satisfies PostRecord);
          },
        }).catch((e: unknown) => {
          if (createTx) throw new Error(`${(e as Error).message}. The create transaction ${createTx} was sent: run "proofyr publish ${arg}" to finish (do not post again)`);
          throw e;
        });
        save(record, { status: r.published ? 'published' : 'created', ...r, terms } satisfies PostRecord);
        out(json({ taskId: r.taskId, createTx: r.createTx, approveTx: r.approveTx, published: r.published }));
        if (!r.published) {
          err(`terms not published yet (${r.publishError}). Retry: proofyr publish ${arg}   or get the funds back: proofyr cancel ${r.taskId} --yes`);
          return 3;
        }
        out(`bounty #${r.taskId} is live. Record saved to ${record}`);
        return 0;
      }
      case 'publish': {
        if (!arg) throw new Error('usage: proofyr publish <dir>');
        const record = join(arg, '.proofyr-post.json');
        if (!existsSync(record)) throw new Error(`${record} not found`);
        const p = poster(d);
        const rec = await resolveRecord(p, record, JSON.parse(readFileSync(record, 'utf8')) as PostRecord);
        if (rec.status === 'failed') throw new Error(`the bounty was never created (${rec.failure ?? 'create failed'}): nothing was locked, you can post again`);
        if (!rec.taskId) throw new Error('no create transaction was recorded: the post stopped before or while sending it. Check "proofyr mine"; if the bounty is not there, nothing was locked and you can post again with --force');
        await p.publishTerms(rec.taskId, rec.terms);
        save(record, { ...rec, status: 'published', published: true });
        out(`terms of bounty #${rec.taskId} published`);
        return 0;
      }
      case 'status': {
        const id = taskIdArg(arg, 'usage: proofyr status <taskId>');
        const apiUrl = apiUrlOf(d.env, chainIdOf(d.env));
        const r = await fetch(`${apiUrl}/tasks/${id}/trust`, { signal: AbortSignal.timeout(30_000) });
        out(json(await r.json()));
        return r.ok ? 0 : 1;
      }
      case 'cancel':
      case 'refund': {
        const id = taskIdArg(arg, `usage: proofyr ${cmd} <taskId> --yes`);
        if (flags.yes !== true) {
          out(`this sends a ${cmd} transaction for bounty #${id}. Re-run with --yes to do it.`);
          return 0;
        }
        const p = poster(d);
        const tx = cmd === 'cancel' ? await p.cancel(id) : await p.refund(id);
        out(`${cmd} done: ${tx}`);
        return 0;
      }
      case 'mine': {
        out(json(await poster(d).myTasks()));
        return 0;
      }
      default:
        out(USAGE);
        return cmd ? 1 : 0;
    }
  } catch (e) {
    err(`${e instanceof PostRefusedError ? 'refused' : 'error'}: ${(e as Error).message}`);
    return e instanceof PostRefusedError ? 2 : 1;
  }
}
