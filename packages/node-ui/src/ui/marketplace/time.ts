// Times as the marketplace pages say them: relative (`in 3 h`, `5 min ago`),
// in UTC for an epoch's boundary, and a clock that moves on its own.
import { useEffect, useState } from 'react';
import { copy } from './copy.generated.js';
import { spanOf } from './amounts.js';

/** `in 3 h` / `5 min ago` from chain seconds. */
export function relAt(at: number | null | undefined, nowMs = Date.now()): string {
  if (at == null) return '—';
  if (Math.abs(at * 1000 - nowMs) < 45_000) return copy('time.justnow');
  const s = spanOf(at, nowMs);
  return copy(`time.${s.past ? 'ago' : 'in'}.${s.unit}`, { n: s.n });
}

/** `Dec 1, 00:00 UTC` from chain seconds: an epoch's boundary is the same for every node. */
export function fmtUtc(seconds: number): string {
  const d = new Date(seconds * 1000);
  const day = d.toLocaleString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
  const time = d.toLocaleString('en-US', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return `${day}, ${time} UTC`;
}

/** The time now, moving on every `everyMs`, so a countdown on show stays true. */
export function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}
