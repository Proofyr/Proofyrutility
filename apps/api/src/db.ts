// SQLite storage (node:sqlite, no native addon to build on the host).
// Everything except sessions/nonces/terms and the free-bounty review queue is derived from chain
// events and can be rebuilt by deleting the file and re-indexing.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,               -- uint256 as decimal string
  id_num INTEGER NOT NULL,           -- for ordering (task ids are sequential)
  poster TEXT NOT NULL,
  token TEXT NOT NULL,
  reward TEXT NOT NULL,
  deadline INTEGER NOT NULL,
  terms_hash TEXT NOT NULL,
  fee_bps INTEGER NOT NULL,
  status TEXT NOT NULL,              -- open | paid | refunded | cancelled
  winner TEXT,
  payout TEXT,
  fee TEXT,
  commit_count INTEGER NOT NULL DEFAULT 0,
  created_block INTEGER NOT NULL,
  created_tx TEXT NOT NULL,
  closed_tx TEXT
);

-- public terms, verified against the on-chain termsHash before storing; they may arrive before
-- the task is indexed, so they live in their own table
CREATE TABLE IF NOT EXISTS task_terms (task_id TEXT PRIMARY KEY, terms_json TEXT NOT NULL, title TEXT);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status, id_num);
CREATE INDEX IF NOT EXISTS tasks_poster ON tasks(poster, id_num);

CREATE TABLE IF NOT EXISTS commits (
  task_id TEXT NOT NULL,
  worker TEXT NOT NULL,
  commitment TEXT NOT NULL,
  block INTEGER NOT NULL,
  log_index INTEGER NOT NULL,
  tx TEXT NOT NULL,
  PRIMARY KEY (task_id, worker, commitment)
);
CREATE INDEX IF NOT EXISTS commits_worker ON commits(worker);

CREATE TABLE IF NOT EXISTS wallets (
  address TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  agent TEXT,
  agent_valid_until INTEGER,
  guardian TEXT,
  frozen INTEGER NOT NULL DEFAULT 0,
  created_block INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS wallets_owner ON wallets(owner);
CREATE INDEX IF NOT EXISTS wallets_agent ON wallets(agent);
CREATE INDEX IF NOT EXISTS wallets_guardian ON wallets(guardian);

-- every indexed event, for the public change feed and wallet history
CREATE TABLE IF NOT EXISTS events (
  block INTEGER NOT NULL,
  log_index INTEGER NOT NULL,
  tx TEXT NOT NULL,
  contract TEXT NOT NULL,
  kind TEXT NOT NULL,                -- escrow | registry | factory | wallet
  name TEXT NOT NULL,
  args TEXT NOT NULL,                -- JSON, bigint as string
  ts INTEGER NOT NULL,
  admin INTEGER NOT NULL DEFAULT 0,  -- 1 = protocol/config change shown in the public feed
  PRIMARY KEY (block, log_index)
);
CREATE INDEX IF NOT EXISTS events_contract ON events(contract, block);
CREATE INDEX IF NOT EXISTS events_admin ON events(admin, block);
CREATE INDEX IF NOT EXISTS events_tx ON events(tx);
CREATE INDEX IF NOT EXISTS events_contract_name ON events(contract, name);

-- free bounties waiting for, or past, the curator's review (id = termsHash); see free.ts
CREATE TABLE IF NOT EXISTS free_requests (
  id TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  title TEXT NOT NULL,
  reward TEXT NOT NULL,
  duration_sec INTEGER NOT NULL,
  request_json TEXT NOT NULL,        -- {terms, review, signature}
  status TEXT NOT NULL,              -- pending | approved | rejected
  created INTEGER NOT NULL,
  decision_json TEXT,                -- approval {deadline, expiry, signature, curator} or rejection {reason, signature, curator}
  decided INTEGER
);
CREATE INDEX IF NOT EXISTS free_requests_holder ON free_requests(holder, created);
CREATE INDEX IF NOT EXISTS free_requests_status ON free_requests(status, created);
-- the review key each curator published (public half only)
CREATE TABLE IF NOT EXISTS curator_keys (curator TEXT PRIMARY KEY, public_key TEXT NOT NULL, signature TEXT NOT NULL, created INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS auth_nonces (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  expires INTEGER NOT NULL,
  created INTEGER NOT NULL
);
`;

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return db;
}

export function getMeta(db: Db, key: string): string | null {
  const r = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  return r?.value ?? null;
}

export function setMeta(db: Db, key: string, value: string): void {
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

export function tx<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
