#!/usr/bin/env node
// Entry point: MCP over stdio. stdout carries the protocol, so all logs go to stderr.

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ProofyrClient } from '@proofyr/sdk';
import { loadConfig } from './config.ts';
import { buildServer } from './server.ts';

let cfg;
try {
  cfg = loadConfig();
} catch (e) {
  console.error(`[proofyr-mcp] configuration error: ${(e as Error).message}`);
  process.exit(1);
}

const client = new ProofyrClient({ ...cfg, log: (m) => console.error(`[proofyr-mcp] ${m}`) });
const server = buildServer(client);
await server.connect(new StdioServerTransport());
console.error(`[proofyr-mcp] ready: wallet ${cfg.wallet} on chain ${cfg.chainId}`);

const shutdown = async () => {
  await server.close().catch(() => {});
  client.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
