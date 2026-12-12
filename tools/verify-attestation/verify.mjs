// Proofyr: verify a dstack/Phala TDX attestation end-to-end from outside the CVM.
//
// Usage: node verify.mjs <cvm-base-url> [expected-docker-compose.yml]
//
// Checks:
//  1. Freshness: a random nonce we generate is signed into the quote's reportData.
//  2. Hardware:  the TDX quote chains to Intel (via Phala's verify API for now;
//                the production arbiter verifier will do this locally with dcap-qvl).
//  3. Code:      the compose hash reported by the CVM equals sha256(app_compose),
//                is recorded in the attested runtime event log, and the compose
//                content equals the file we deployed.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { decode } from '@msgpack/msgpack';

const [, , baseUrl, composePath] = process.argv;
if (!baseUrl) {
  console.error('usage: node verify.mjs <cvm-base-url> [docker-compose.yml]');
  process.exit(2);
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const hex = (b) => Buffer.from(b).toString('hex');
const getJson = async (url, init) => {
  const r = await fetch(url, init);
  const text = await r.text();
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
};

// 1. Fresh attestation bound to our nonce
const nonce = crypto.randomBytes(32);
const att = await getJson(`${baseUrl}/attestation?reportData=${nonce.toString('hex')}`);
const doc = decode(Buffer.from(att.attestation, 'hex'));
const quote = Buffer.from(doc.platform.data.quote);
check('platform is TDX', doc.platform.kind === 'tdx', `kind=${doc.platform.kind}`);

// TDX quote v4: 48-byte header + TD report body; reportData = last 64 bytes of the 584-byte body.
const quoteReportData = quote.subarray(48 + 520, 48 + 584);
check('nonce signed into quote reportData', quoteReportData.subarray(0, 32).equals(nonce));
const stackReportData = Buffer.from(doc.stack?.data?.report_data ?? []);
check('nonce matches attestation report_data', stackReportData.subarray(0, 32).equals(nonce));

// 2. Hardware signature (Intel root of trust)
const v = await getJson('https://cloud-api.phala.com/api/v1/attestations/verify', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ hex: quote.toString('hex') }),
});
check('TDX quote verified against Intel root', v?.quote?.verified === true);

// 3. Code identity: compose hash
const info = await getJson(`${baseUrl}/info`);
const appCompose = typeof info.app_compose === 'string' ? info.app_compose : JSON.stringify(info.app_compose);
const computed = crypto.createHash('sha256').update(appCompose).digest('hex');
const reported = String(info.compose_hash ?? '').replace(/^0x/, '');
check('compose_hash == sha256(app_compose)', computed === reported, reported.slice(0, 16) + '…');

const events = doc.stack?.data?.runtime_events ?? doc.platform?.data?.event_log ?? [];
const composeEvent = events.find((e) => e.event === 'compose-hash');
const eventHash = composeEvent
  ? (typeof composeEvent.payload === 'string' ? composeEvent.payload : hex(composeEvent.payload))
  : '';
check('compose hash recorded in attested event log', eventHash === reported, composeEvent ? '' : 'event not found');

if (composePath) {
  const local = fs.readFileSync(composePath, 'utf8');
  const deployed = JSON.parse(appCompose).docker_compose_file ?? '';
  check('deployed compose == local file', deployed.trim() === local.trim());
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
console.log(`quote bytes=${quote.length}  compose_hash=${reported}`);
process.exit(failed ? 1 : 0);
