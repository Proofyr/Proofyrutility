// Render the measured Phala compose file with literal, pinned values.
//
// usage: node deploy/render.mjs deploy/arbiter-3.release.json > deploy/docker-compose.phala-3.yml
//
// release.json: {
//   "arbiterImage": "registry/proofyr-arbiter@sha256:<64 hex>",
//   "chainId": 99901,
//   "rpcUrl": "https://...",
//   "escrowAddress": "0x...",
//   "escrowDeployBlock": 123,
//   "allowedImages": ["node:22-slim@sha256:<64 hex>"]
// }
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const rel = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const pinned = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[a-f0-9]{64}$/;
const fail = (m) => { console.error(`render: ${m}`); process.exit(1); };

if (!pinned.test(rel.arbiterImage ?? '')) fail('arbiterImage must be pinned by digest');
if (!Number.isInteger(rel.chainId) || rel.chainId <= 0) fail('chainId invalid');
if (!/^https:\/\/[^\s"]+$/.test(rel.rpcUrl ?? '')) fail('rpcUrl must be https');
if (!/^0x[0-9a-fA-F]{40}$/.test(rel.escrowAddress ?? '')) fail('escrowAddress invalid');
if (!Number.isInteger(rel.escrowDeployBlock) || rel.escrowDeployBlock < 0) fail('escrowDeployBlock invalid');
if (!Array.isArray(rel.allowedImages) || rel.allowedImages.length === 0 || !rel.allowedImages.every((i) => pinned.test(i))) {
  fail('allowedImages must be a non-empty list of digest-pinned images');
}

const out = readFileSync(join(here, 'docker-compose.phala.template.yml'), 'utf8')
  .replace('__ARBITER_IMAGE__', rel.arbiterImage)
  .replace('__CHAIN_ID__', String(rel.chainId))
  .replace('__RPC_URL__', rel.rpcUrl)
  .replace('__ESCROW_ADDRESS__', rel.escrowAddress)
  .replace('__ESCROW_DEPLOY_BLOCK__', String(rel.escrowDeployBlock))
  .replace('__ALLOWED_IMAGES__', rel.allowedImages.join(','));
if (/__[A-Z_]+__/.test(out)) fail('unfilled placeholder left in compose');

process.stdout.write(out);
console.error(`render: ok, compose sha256 (file) = ${createHash('sha256').update(out).digest('hex')}`);
