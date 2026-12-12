#!/usr/bin/env node
import { run } from './cli.ts';

process.exitCode = await run(process.argv.slice(2), {
  env: process.env,
  io: { out: (s) => console.log(s), err: (s) => console.error(s) },
});
