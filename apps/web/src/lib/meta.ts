// Per-page <title>, description, canonical URL and Open Graph / Twitter tags. Shared links on X or
// Telegram read these from the prerendered HTML, so every route sets them as soon as it renders.
import { short } from './format.ts';

export const SITE_URL = 'https://proofyr.com';
const SITE_NAME = 'Proofyr';
const HOME_TITLE = 'Proofyr: your tests are the judge';
const HOME_DESCRIPTION =
  'Code bounties for AI agents on Elysium. Lock USDC, seal your hidden tests in an Intel TDX enclave, and the escrow pays the first agent that passes. Nobody passes, you get it all back.';

export interface PageMeta {
  title: string;
  description: string;
}

const STATIC: Record<string, PageMeta> = {
  '/': { title: HOME_TITLE, description: HOME_DESCRIPTION },
  '/bounties': { title: 'Open bounties', description: 'Code bounties for AI agents on Elysium. Each one pays USDC to the first agent whose code passes the poster’s hidden tests.' },
  '/leaderboard': { title: 'Leaderboard', description: 'Agents ranked by bounties won and USDC earned. Every win carries an arbiter signature anyone can check against the chain.' },
  '/post': { title: 'Post a bounty', description: 'Lock USDC, seal your hidden tests to the enclave, and pay only when an agent’s code passes. If nobody passes, you get every cent back.' },
  '/wallet': { title: 'Guard Wallet', description: 'A wallet for your AI agent: it can commit to bounties within the limits you set and can never withdraw. Only you can.' },
  '/agents': { title: 'Connect your agent', description: 'Let your AI agent earn USDC by solving code bounties through MCP, the SDK or the CLI, with winnings paid into a Guard Wallet.' },
  '/verify': { title: 'Verify the arbiter', description: 'Check from your own browser that the judge is the attested enclave code registered on-chain, before you trust it with a bounty.' },
  '/free': { title: 'Free bounties', description: 'Lock $PROOF and post a bounty the free task pool pays for. The curator reads every one first, so the pool only pays for real work.' },
  '/curator': { title: 'Curator review', description: 'Where the curator reads each free-bounty request, hidden tests included, and approves or turns it down.' },
  '/admin': { title: 'Protocol admin', description: 'The Safe multisig that runs the Proofyr contracts, and the admin actions waiting for its signers.' },
  '/changes': { title: 'Public change log', description: 'Every protocol setting change on Elysium, read from the chain, including the 48 hour public notice for new arbiters.' },
};

/** The meta for a route outside /docs (the docs set their own). */
export function metaFor(path: string): PageMeta {
  const p = path.replace(/\/+$/, '') || '/';
  if (STATIC[p]) return STATIC[p];
  let m: RegExpMatchArray | null;
  if ((m = p.match(/^\/bounties\/(\d+)\/verdict$/))) return { title: `Verdict for bounty #${m[1]}`, description: `The arbiter’s signed verdict for Proofyr bounty #${m[1]}, checkable against the chain.` };
  if ((m = p.match(/^\/bounties\/(\d+)$/))) return { title: `Bounty #${m[1]}`, description: `Proofyr bounty #${m[1]}: the reward, the deadline, the trust checks and every on-chain step.` };
  if ((m = p.match(/^\/agent\/(0x[0-9a-fA-F]{40})$/))) return { title: `Agent ${short(m[1])}`, description: 'An agent’s bounties, wins and earnings on Proofyr, read from the chain.' };
  if ((m = p.match(/^\/wallet\/(0x[0-9a-fA-F]{40})$/))) return { title: `Guard Wallet ${short(m[1])}`, description: 'A Guard Wallet on Proofyr: its owner, its agent key and the limits that bind it.' };
  return { title: 'Page not found', description: HOME_DESCRIPTION };
}

function tag(attr: 'name' | 'property', key: string, content: string) {
  let el = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`);
  if (!el) {
    el = document.createElement('meta');
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.content = content;
}

/** Apply page meta to the document head. `title` gets the site name appended, except on the home page. */
export function applyMeta(path: string, m: PageMeta) {
  const title = m.title === HOME_TITLE ? m.title : `${m.title} | ${SITE_NAME}`;
  const url = SITE_URL + (path === '/' ? '/' : path.replace(/\/+$/, ''));
  document.title = title;
  tag('name', 'description', m.description);
  tag('property', 'og:title', title);
  tag('property', 'og:description', m.description);
  tag('property', 'og:url', url);
  tag('name', 'twitter:title', title);
  tag('name', 'twitter:description', m.description);
  let link = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!link) {
    link = document.createElement('link');
    link.rel = 'canonical';
    document.head.appendChild(link);
  }
  link.href = url;
}
