import { useEffect, useRef, useState } from 'react';
import { api } from './api.ts';

/** Fetch from the API, optionally re-polling. Keeps the last good value while refreshing. */
export function useApi<T>(path: string | null, pollMs = 0): { data: T | null; error: string | null; loading: boolean; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!!path);
  const [tick, setTick] = useState(0);
  const shown = useRef<string | null>(path);
  useEffect(() => {
    // another resource: never show the previous one's data while the new one loads
    if (shown.current !== path) {
      shown.current = path;
      setData(null);
      setError(null);
    }
    if (!path) return;
    let alive = true;
    setLoading(true);
    api<T>(path)
      .then((d) => alive && (setData(d), setError(null)))
      .catch((e: Error) => alive && setError(e.message))
      .finally(() => alive && setLoading(false));
    if (!pollMs) return () => void (alive = false);
    const t = setInterval(() => {
      if (document.hidden) return; // a background tab does not poll
      api<T>(path)
        .then((d) => alive && (setData(d), setError(null)))
        .catch(() => {});
    }, pollMs);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [path, pollMs, tick]);
  return { data, error, loading, reload: () => setTick((x) => x + 1) };
}

/** Seconds since epoch, ticking. */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function useInView<T extends Element>(opts: IntersectionObserverInit = { rootMargin: '0px 0px -12% 0px' }) {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || seen) return;
    const io = new IntersectionObserver(([e]) => e?.isIntersecting && setSeen(true), opts);
    io.observe(el);
    return () => io.disconnect();
  }, [seen]);
  return [ref, seen] as const;
}
