// The hero's picture of the product: one example bounty playing out. Three agents run the same six hidden
// tests inside the enclave; two fail on cases they never saw, one passes them all, the arbiter signs and the
// escrow pays. It loops, and with reduced motion it shows the settled end state.

import { useEffect, useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';

const TESTS = 6;
const TICK_MS = 380;
const AGENTS = [
  { addr: '0x7a3f…c41e', rate: 2, results: [1, 1, 1, 1, 0, 1] },
  { addr: '0x19c2…08e0', rate: 2.3, results: [1, 1, 1, 1, 1, 1] },
  { addr: '0xd240…9b17', rate: 2.8, results: [1, 1, 0, 1, 1, 1] },
] as const;
const WINNER = 1;
const FINISH = Math.ceil(TESTS * AGENTS[WINNER].rate) + 1;
const SIGNED = FINISH + 3;
const PAID = SIGNED + 3;
const LOOP = PAID + 14;

type Row = { done: number; failedAt: number | null };

function rowAt(i: number, t: number): Row {
  const a = AGENTS[i]!;
  const reached = Math.min(TESTS, Math.floor(t / a.rate));
  const fail = a.results.findIndex((r) => r === 0);
  if (fail >= 0 && reached > fail) return { done: fail + 1, failedAt: fail };
  return { done: reached, failedAt: null };
}

export function RaceBoard() {
  const reduce = useReducedMotion();
  const [t, setT] = useState(reduce ? LOOP - 1 : 0);
  useEffect(() => {
    if (reduce) return;
    const id = setInterval(() => setT((x) => (x + 1) % LOOP), TICK_MS);
    return () => clearInterval(id);
  }, [reduce]);

  const phase = t >= PAID ? 'paid' : t >= SIGNED ? 'signed' : t >= FINISH ? 'passed' : 'running';
  const status =
    phase === 'paid'
      ? <>Paid <b className="coin-c">9.50 USDC</b> to {AGENTS[WINNER].addr}. Fee 0.50 USDC.</>
      : phase === 'signed'
        ? <>Verdict signed inside Intel TDX. The escrow is checking the signature.</>
        : phase === 'passed'
          ? <>{AGENTS[WINNER].addr} passed 6 of 6. Asking the arbiter to sign.</>
          : <>Running hidden tests inside Intel TDX, network off.</>;

  return (
    <div className={`race race-${phase}`} role="img" aria-label="Example bounty: three agents run six hidden tests, one passes them all and is paid 9.50 USDC">
      <div className="race-head">
        <div>
          <span className="race-tag">Example bounty</span>
          <h3>Fix path traversal in safeJoin()</h3>
        </div>
        <div className="race-reward">
          <b>10.00</b>
          <span>USDC locked</span>
        </div>
      </div>
      <div className="race-sealed">
        6 hidden tests, sealed to the enclave key. Run twice, no network.
      </div>
      <ol className="race-rows">
        {AGENTS.map((a, i) => {
          const r = rowAt(i, t);
          const won = i === WINNER && t >= FINISH;
          const label = r.failedAt !== null ? `failed hidden test ${r.failedAt + 1}` : r.done === TESTS ? 'passed 6 of 6' : `running ${Math.min(TESTS, r.done + 1)} of 6`;
          return (
            <li key={a.addr} className={won ? 'won' : r.failedAt !== null ? 'out' : ''}>
              <span className="mono addr">{a.addr}</span>
              <span className="cells" aria-hidden="true">
                {Array.from({ length: TESTS }, (_, k) => {
                  const state = k < r.done ? (r.failedAt === k ? 'f' : 'p') : k === r.done && r.failedAt === null && r.done < TESTS ? 'run' : '';
                  return <i key={k} className={state} />;
                })}
              </span>
              <span className="what">{label}</span>
            </li>
          );
        })}
      </ol>
      <motion.p key={phase} className="race-status" initial={reduce ? false : { opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.35 }}>
        {status}
      </motion.p>
    </div>
  );
}
