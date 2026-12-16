// SPDX-License-Identifier: Apache-2.0
import { createBoundedKeyedLimiter, type Logger, type OperationContext } from '@origintrail-official/dkg-core';

// QueryMethods is mixed into the agent. Associate the sample with its
// lifetime without keeping query text or a client-controlled graph key.
const querySamples = new WeakMap<object, ReturnType<typeof createBoundedKeyedLimiter>>();
function sampleCompletedQuery(agent: object): number | undefined {
  let limit = querySamples.get(agent);
  if (!limit) {
    limit = createBoundedKeyedLimiter({ now: () => Date.now(), intervalMs: 60_000, cacheMax: 1 });
    querySamples.set(agent, limit);
  }
  return limit('completed');
}

/** Only an explicit opt-in includes a bounded, single-line preview. */
export function queryPreview(sparql: string, redactQuery?: boolean): string {
  return redactQuery === false ? JSON.stringify(sparql.slice(0, 80)) : '[redacted]';
}

export function logCompletedQuery(
  agent: object, log: Pick<Logger, 'info'>, ctx: OperationContext, started: number, bindings: number,
  sparql: string, redactQuery?: boolean,
): void {
  const suppressed = sampleCompletedQuery(agent);
  if (suppressed === undefined) return;
  const duration = Math.round(performance.now() - started);
  log.info(ctx, `Query returned ${bindings} bindings in ${duration}ms (suppressed=${suppressed}) sparql=${queryPreview(sparql, redactQuery)}`);
}
