// Prerender the public pages after `vite build`, so search engines, AI crawlers and link previews
// (X, Telegram) read real content and per-page meta without running JavaScript.
//
// It serves dist/ with `vite preview` (the /api proxy reaches the live API), renders each route in
// a headless Edge or Chrome with reduced motion, and writes dist/<route>/index.html. The untouched
// SPA shell moves to dist/app.html: the web server falls back to it for every other route.
// In the browser React renders the page again from scratch, so the snapshot is only a first paint.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preview } from 'vite';
import { chromium } from 'playwright-core';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const SITE = 'https://proofyr.com';
const docs = readdirSync(join(root, 'src/docs')).filter((f) => f.endsWith('.md')).map((f) => `/docs/${f.slice(0, -3)}`);
const ROUTES = ['/', '/bounties', '/leaderboard', '/post', '/free', '/wallet', '/agents', '/verify', '/changes', '/docs', ...docs];

// the fallback shell serves many URLs, so it must not claim to be the home page
const shell = readFileSync(join(dist, 'index.html'), 'utf8')
  .replace(/\s*<link rel="canonical"[^>]*>/, '')
  .replace(/\s*<meta property="og:url"[^>]*>/, '');
writeFileSync(join(dist, 'app.html'), shell);
const server = await preview({ root, preview: { port: 0, strictPort: false, open: false }, logLevel: 'warn' });
const base = server.resolvedUrls.local[0].replace(/\/$/, '');
const browser = await chromium.launch({ channel: process.env.PRERENDER_BROWSER ?? 'msedge', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
let failed = 0;
try {
  for (const route of ROUTES) {
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(base + route, { waitUntil: 'networkidle', timeout: 60_000 });
    await page.waitForFunction(() => document.querySelector('#main')?.textContent?.trim().length > 200, null, { timeout: 30_000 });
    await page.waitForTimeout(400);
    let html = await page.content();
    // the production CSP allows no inline styles: drop style attributes and <style> blocks, React sets them again
    html = html.replace(/\sstyle="[^"]*"/g, '').replace(/<style\b[^>]*>[\s\S]*?<\/style>/g, '');
    // preload links the app added at runtime point at the local preview server: make them site-relative
    html = html.split(base).join('');
    if (/localhost|127\.0\.0\.1/.test(html)) throw new Error(`${route}: snapshot still references the local server`);
    const out = route === '/' ? join(dist, 'index.html') : join(dist, route.slice(1), 'index.html');
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, html);
    if (errors.length) { failed++; console.error(`[prerender] ${route}: ${errors[0]}`); }
    console.log(`[prerender] ${route} ${(html.length / 1024).toFixed(0)} KB`);
    await page.close();
  }
} finally {
  await browser.close();
  await new Promise((r) => server.httpServer.close(r));
}
const urls = ROUTES.filter((r) => r !== '/docs').map((r) => `  <url><loc>${SITE}${r === '/' ? '/' : r}</loc></url>`).join('\n');
writeFileSync(join(dist, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
if (failed) { console.error(`[prerender] ${failed} page(s) threw errors`); process.exit(1); }
