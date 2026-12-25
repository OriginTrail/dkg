// Trial only: who asks the chain about context graphs, and how often. Never part of the product.
import { Logger, createOperationContext } from '@origintrail-official/dkg-core';

const log = new Logger('QA-COUNT');
const counts = new Map<string, number>();
let timer: ReturnType<typeof setInterval> | undefined;

function frames(skip: number): string {
  const before = Error.stackTraceLimit;
  Error.stackTraceLimit = 60;
  const stack = new Error().stack ?? '';
  Error.stackTraceLimit = before;
  return stack.split('\n').slice(skip)
    .filter((line) => /\/packages\/[^/]+\/dist\//.test(line)
      && !/circuit-breaker|qa-count|coalescing|withRpc|raceVm|with-rpc|request-context|singleflight|single-flight/.test(line))
    .map((line) => line.trim().replace(/^at (async )?/, '')
      .replace(/(?:file:\/\/)?\/\S*\/packages\/([^/]+)\/dist\/(?:\S*\/)?([^/\s]+)\.js:(\d+):\d+/, '$2:$3')
      .replace(/^(?:DKGAgent|Object|Module)\./, ''))
    .slice(0, 7).join(' < ');
}

/** Count one read by the functions that led to it. */
export function qaCount(what: string, more = '', withFrames = true): string {
  const key = `${what} ${more}${withFrames ? ` | ${frames(3)}` : ''}`;
  counts.set(key, (counts.get(key) ?? 0) + 1);
  timer ??= setInterval(() => {
    const rows = [...counts].sort((a, b) => b[1] - a[1]);
    counts.clear();
    for (const [row, count] of rows.slice(0, 60)) log.info(createOperationContext('system'), `QA-COUNT ${count} ${row}`);
  }, 300_000);
  timer.unref?.();
  return key;
}
