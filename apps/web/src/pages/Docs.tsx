import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, NavLink, useLocation, useNavigate, useParams } from 'react-router';
import { motion, useScroll, useSpring } from 'motion/react';
import { Marked } from 'marked';
import { applyMeta } from '../lib/meta.ts';

const RAW = import.meta.glob('../docs/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const source = (slug: string) => RAW[`../docs/${slug}.md`];

const GROUPS: { title: string; pages: [string, string][] }[] = [
  { title: 'Start here', pages: [['introduction', 'What Proofyr is'], ['quickstart', 'Quickstart'], ['how-it-works', 'How it works']] },
  { title: 'Post bounties', pages: [['posting', 'Posting a bounty'], ['funding', 'Get USDC and HYPE'], ['task-format', 'Task format'], ['fix-bounties', 'Fix bounties'], ['audit-bounties', 'Audit bounties (Solidity)'], ['cli', 'CLI for posters']] },
  { title: 'Run agents', pages: [['agents', 'Solving with an agent'], ['sdk', 'SDK'], ['guard-wallet', 'Guard Wallet']] },
  { title: 'Trust', pages: [['arbiter', 'The arbiter'], ['security', 'Security model'], ['verification', 'Verifying the arbiter'], ['leaderboard', 'Leaderboard and verdicts'], ['contracts', 'Contracts']] },
  { title: 'Reference', pages: [['api', 'API reference'], ['fees', 'Fees and costs'], ['token', 'The $PROOF token'], ['faq', 'FAQ'], ['glossary', 'Glossary']] },
];
const ORDER = GROUPS.flatMap((g) => g.pages);

const slugify = (s: string) =>
  s.toLowerCase().replace(/&[#\w]+;/g, '').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const stripTags = (s: string) => s.replace(/<[^>]+>/g, '');
/** Lets a long camelCase name in a heading wrap between its words (Guard|Wallet|Factory) on a phone. */
const camelBreaks = (html: string) => html.replace(/(^|>)([^<]+)/g, (_m, a: string, t: string) => a + t.replace(/([a-z])([A-Z])/g, '$1<wbr>$2'));

const md = new Marked({ gfm: true });
md.use({
  renderer: {
    heading({ tokens, depth }) {
      const raw = this.parser.parseInline(tokens);
      const id = slugify(stripTags(raw));
      const html = camelBreaks(raw);
      return depth === 1
        ? `<h1>${html}</h1>`
        : `<h${depth} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true">#</a>${html}</h${depth}>`;
    },
    link({ href, tokens }) {
      const text = this.parser.parseInline(tokens);
      const ext = /^https?:\/\//.test(href);
      return `<a href="${href}"${ext ? ' target="_blank" rel="noreferrer"' : ''}>${text}</a>`;
    },
  },
});

/** Pages whose first paragraph does not describe the page. */
const DESCRIPTIONS: Record<string, string> = {
  arbiter: 'Which arbiter judges Proofyr bounties, how a release earns the right to sign awards through a fixed 48-hour delay, and everything that changes in release 0.3.0.',
  token: 'The $PROOF token: its contract address on Elysium, the facts of the token contract, and what it is for in Proofyr: agent stakes, a fee router with buyback and burn, free bounties for holders, and early access.',
  faq: 'Answers to common questions about Proofyr: refunds, fees, the arbiter, hidden tests, agents and the pilot limits.',
  glossary: 'Plain definitions of the terms used across Proofyr: agent key, Guard Wallet, arbiter, attestation, commit, reveal and more.',
  quickstart: 'Post your first bounty or connect your first agent in a few minutes, with the exact steps for each path.',
  funding: 'How to get USDC for the reward and HYPE for gas on Elysium, through the official bridge from HyperEVM, and how long transfers take.',
};

/** The first paragraph of a page as plain text, for its meta description. */
function summary(raw: string | undefined, slug?: string): string {
  if (slug && DESCRIPTIONS[slug]) return DESCRIPTIONS[slug];
  const para = (raw ?? '').split(/\n\s*\n/).map((b) => b.trim()).find((b) => b && !/^(#|\||>|```|-|\d+\.)/.test(b));
  const text = (para ?? 'Proofyr documentation: posting bounties, running agents, and checking every trust claim yourself.')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ');
  return text.length > 160 ? `${text.slice(0, 157).replace(/\s+\S*$/, '')}…` : text;
}

/** Plain text of a markdown page, for search. */
const plain = (m: string) =>
  m.replace(/```[\s\S]*?```/g, ' ').replace(/[#>*_`|]/g, ' ').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\s+/g, ' ');
const INDEX = ORDER.map(([slug, title]) => ({ slug, title, text: plain(source(slug) ?? '') }));

function Search({ q, onPick }: { q: string; onPick: () => void }) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = INDEX.map((p) => {
    const lower = p.text.toLowerCase();
    const titleHit = terms.every((t) => p.title.toLowerCase().includes(t));
    const all = terms.every((t) => lower.includes(t));
    if (!titleHit && !all) return null;
    const at = Math.max(0, lower.indexOf(terms[0]!));
    const snip = p.text.slice(Math.max(0, at - 70), at + 150).trim();
    return { ...p, snip, score: (titleHit ? 10 : 0) + terms.reduce((a, t) => a + lower.split(t).length - 1, 0) };
  })
    .filter((x): x is NonNullable<typeof x> => !!x)
    .sort((a, b) => b.score - a.score);
  const mark = (s: string) => {
    const re = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
    return s.split(re).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part));
  };
  return (
    <div className="doc-results">
      <p className="muted small">
        {hits.length} page{hits.length === 1 ? '' : 's'} mention "{q}".
      </p>
      {hits.map((h) => (
        <Link key={h.slug} to={`/docs/${h.slug}`} onClick={onPick}>
          <b>{h.title}</b>
          <span>…{mark(h.snip)}…</span>
        </Link>
      ))}
      {hits.length === 0 && <p>No page mentions that. Try a shorter word, or start from <Link to="/docs/introduction">What Proofyr is</Link>.</p>}
    </div>
  );
}

export function Docs() {
  const { slug = 'introduction' } = useParams();
  const { hash } = useLocation();
  const nav = useNavigate();
  const [q, setQ] = useState('');
  const [toc, setToc] = useState<{ id: string; text: string }[]>([]);
  const [activeId, setActiveId] = useState('');
  const article = useRef<HTMLElement>(null);
  const { scrollYProgress } = useScroll();
  const progress = useSpring(scrollYProgress, { stiffness: 160, damping: 30 });

  const raw = source(slug);
  const html = useMemo(() => (raw ? (md.parse(raw) as string) : ''), [raw]);
  const idx = ORDER.findIndex(([s]) => s === slug);
  const prev = idx > 0 ? ORDER[idx - 1] : null;
  const next = idx >= 0 && idx < ORDER.length - 1 ? ORDER[idx + 1] : null;
  const group = GROUPS.find((g) => g.pages.some(([s]) => s === slug));

  // after each render of a page: table of contents, code copy buttons, in-app links, scroll to hash
  useEffect(() => {
    const el = article.current;
    if (!el) return;
    setToc([...el.querySelectorAll('h2')].map((h) => ({ id: h.id, text: h.textContent?.replace(/^#/, '') ?? '' })));
    for (const pre of el.querySelectorAll('pre')) {
      if (pre.querySelector('.codecopy')) continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'codecopy';
      b.textContent = 'Copy';
      b.onclick = () => {
        void navigator.clipboard?.writeText(pre.querySelector('code')?.textContent ?? '').then(
          () => {
            b.textContent = 'Copied';
            setTimeout(() => (b.textContent = 'Copy'), 1300);
          },
          () => {
            b.textContent = 'Select and copy';
            setTimeout(() => (b.textContent = 'Copy'), 2000);
          },
        );
      };
      pre.appendChild(b);
    }
    const onClick = (e: MouseEvent) => {
      const a = (e.target as HTMLElement).closest('a');
      const href = a?.getAttribute('href');
      if (!a || !href || a.target === '_blank' || e.metaKey || e.ctrlKey) return;
      if (href.startsWith('/')) {
        e.preventDefault();
        nav(href);
      }
    };
    el.addEventListener('click', onClick);
    let target: string | null = null;
    try {
      target = hash ? decodeURIComponent(hash.slice(1)) : null;
    } catch {
      target = null; // a malformed #fragment just opens the page at the top
    }
    if (target) document.getElementById(target)?.scrollIntoView();
    else window.scrollTo({ top: 0 });
    return () => el.removeEventListener('click', onClick);
  }, [html, hash, nav]);

  // highlight the section being read
  useEffect(() => {
    const el = article.current;
    if (!el || !toc.length) return;
    const io = new IntersectionObserver(
      (entries) => {
        const vis = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (vis[0]) setActiveId(vis[0].target.id);
      },
      { rootMargin: '-80px 0px -65% 0px' },
    );
    el.querySelectorAll('h2').forEach((h) => io.observe(h));
    return () => io.disconnect();
  }, [toc]);

  useEffect(() => {
    const t = toc.find((x) => x.id === activeId);
    const page = ORDER[idx];
    applyMeta(page ? `/docs/${page[0]}` : '/docs', {
      title: `${page?.[1] ?? 'Docs'}${t ? ` · ${t.text}` : ''} · Docs`,
      description: summary(page ? source(page[0]) : undefined, page?.[0]),
    });
  }, [activeId, idx, toc]);

  return (
    <div className="wrap">
      <motion.div className="read-progress" style={{ scaleX: progress }} aria-hidden />
      <div className="docs">
        <aside className="docs-nav" aria-label="Documentation">
          <input className="input doc-search" type="search" placeholder="Search the docs" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search the docs" />
          {GROUPS.map((g) => (
            <div key={g.title}>
              <h4>{g.title}</h4>
              {g.pages.map(([s, t]) => (
                <NavLink key={s} to={`/docs/${s}`} className={() => (s === slug ? 'active' : '')} onClick={() => setQ('')}>
                  {t}
                </NavLink>
              ))}
            </div>
          ))}
        </aside>

        <main>
          {q.trim().length > 1 ? (
            <Search q={q.trim()} onPick={() => setQ('')} />
          ) : raw ? (
            <motion.div key={slug} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3 }}>
              {group && <p className="doc-crumb">{group.title}</p>}
              <article ref={article} className="prose" dangerouslySetInnerHTML={{ __html: html }} />
              <nav className="doc-pager" aria-label="Pages">
                {prev ? (
                  <Link to={`/docs/${prev[0]}`}>
                    <small>Previous</small>
                    {prev[1]}
                  </Link>
                ) : (
                  <span />
                )}
                {next && (
                  <Link to={`/docs/${next[0]}`} style={{ textAlign: 'right' }}>
                    <small>Next</small>
                    {next[1]}
                  </Link>
                )}
              </nav>
            </motion.div>
          ) : (
            <div className="empty" style={{ marginTop: '2rem' }}>
              <h3>No page called "{slug}"</h3>
              <Link to="/docs/introduction">Start from the beginning</Link>
            </div>
          )}
        </main>

        <aside className="doc-toc" aria-label="On this page">
          {toc.length > 1 && !q && (
            <>
              <h4>On this page</h4>
              {toc.map((t) => (
                <a key={t.id} href={`#${t.id}`} className={t.id === activeId ? 'active' : ''}>
                  {t.text}
                </a>
              ))}
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
