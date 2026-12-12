// Proofyr mainnet pilot status page. Read-only. All text from the API is inserted with textContent
// (never innerHTML): task titles come from strangers.
'use strict';

const $ = (id) => document.getElementById(id);
const usdc = (v) => (v == null ? '-' : `${(Number(v) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 2 })} USDC`);
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '-');
let selected = null;

async function get(path) {
  const r = await fetch(`/api${path}`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
}

function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text != null) e.textContent = String(text);
  if (cls) e.className = cls;
  return e;
}

function setText(id, text, cls) {
  const e = $(id);
  e.textContent = text;
  e.className = `v ${cls ?? ''}`;
}

async function refresh() {
  try {
    const [health, arbiter, list, feed] = await Promise.all([get('/health'), get('/arbiter'), get('/tasks?limit=50'), get('/feed?limit=20')]);

    setText('s-block', health.indexedTo);
    setText('s-arbiter', arbiter.ok ? 'verified' : 'not verified', arbiter.ok ? 'ok' : 'warn');
    const tasks = list.tasks;
    setText('s-open', tasks.filter((t) => t.status === 'open').length);
    setText('s-paid', usdc(tasks.filter((t) => t.status === 'paid').reduce((s, t) => s + Number(t.payout ?? 0), 0)));

    const body = $('tasks');
    body.replaceChildren();
    if (tasks.length === 0) {
      const tr = el('tr');
      const td = el('td', 'No bounties yet.', 'muted');
      td.colSpan = 6;
      tr.append(td);
      body.append(tr);
    }
    for (const t of tasks) {
      const tr = el('tr');
      if (t.id === selected) tr.className = 'sel';
      const chip = el('span', t.status, `chip ${t.status}`);
      const st = el('td');
      st.append(chip);
      tr.append(el('td', t.id), el('td', t.title ?? '(terms not uploaded)'), el('td', usdc(t.reward)), st, el('td', t.commitCount), el('td', short(t.winner), 'mono'));
      tr.addEventListener('click', () => { selected = t.id; showTrust(t.id); refresh(); });
      body.append(tr);
    }

    const fl = $('feed');
    fl.replaceChildren();
    for (const e of feed.events) {
      const when = new Date(e.ts * 1000).toLocaleString();
      const args = Object.entries(e.args).map(([k, v]) => `${k}=${typeof v === 'string' && v.startsWith('0x') && v.length === 42 ? short(v) : v}`).join(' ');
      fl.append(el('li', `${when} · ${e.name} ${args}`));
    }
    if (selected) showTrust(selected);
  } catch (err) {
    setText('s-arbiter', 'API unreachable', 'bad');
    console.error(err);
  }
}

async function showTrust(id) {
  const t = await get(`/tasks/${id}/trust`);
  $('trust-card').hidden = false;
  $('trust-id').textContent = `· bounty #${id}`;
  const now = Date.now() / 1000;
  const rows = [
    [t.funds.locked, t.funds.locked ? `Funds locked in escrow: ${usdc(t.funds.reward)}` : `Funds no longer locked (status: ${t.status})`],
    [t.terms.check === 'match', t.terms.check === 'match' ? 'Published terms match the on-chain hash' : `Terms check: ${t.terms.check}`],
    [t.arbiter.verified, t.arbiter.verified ? `Arbiter verified in a TEE (${short(t.arbiter.signer)})` : `Arbiter not verified: ${t.arbiter.error ?? 'unknown'}`],
    [true, `Refund available to the poster from ${new Date(t.refund.availableAt * 1000).toLocaleString()}${t.refund.availableAt > now ? '' : ' (now)'}; refunds can never be paused`],
    [t.protocol.audited, t.protocol.audited ? 'Contracts externally audited' : `Pilot: not audited yet, max ${usdc(t.protocol.maxRewardPerTask)} per bounty`],
  ];
  const ul = $('trust');
  ul.replaceChildren();
  for (const [ok, text] of rows) {
    const li = el('li');
    li.append(el('span', ok ? '✓' : '!', `mark ${ok ? 'ok' : 'warn'}`), el('span', text));
    ul.append(li);
  }
}

refresh();
setInterval(refresh, 5000);
