import { afterEach, expect, it, vi } from 'vitest';
import { createOperationContext, syncProgressUsage } from '@origintrail-official/dkg-core';
import { runGraphOwnedDurableRecovery, type GraphOwnedDurableRecoveryRequest } from '../src/durable-recovery-owned-round.js';
import { SyncBackpressureBusyError } from '../src/sync/backpressure.js';
import { createIncompleteDurableSyncResult } from '../src/sync/durable-progress.js';
import type { DurableRecoveryRoundDecision } from '../src/sync/durable-recovery-round.js';
import { DurableSyncAdmissionBoundary } from '../src/sync/requester/admission-boundary.js';
import * as graph from '../src/durable-recovery-graph.js';
import { stubOwnedRounds } from './_helpers/owned-recovery.js';

afterEach(() => vi.restoreAllMocks());
function request() {
  const admission = new DurableSyncAdmissionBoundary();
  return { host: { owner: {}, admission: { run: vi.fn(async input => { input.onWorkStarted(); return input.work(); }) },
    log: { info: vi.fn() } } as unknown as GraphOwnedDurableRecoveryRequest['host'],
    authority: {} as GraphOwnedDurableRecoveryRequest['authority'], ctx: createOperationContext('sync'),
    remotePeerId: 'peer', contextGraphId: 'owned-cg', recovery: { meta: { requesterScope: 'durable-recovery-meta:owned' }, holdings: {} },
    admission } satisfies GraphOwnedDurableRecoveryRequest;
}
it.each<DurableRecoveryRoundDecision>([
  { strategy: 'held' }, { strategy: 'exact-missing', batches: [[{ ual: 'asset', assertionVersion: '1' }]] },
  { strategy: 'full', continuation: 'reconsider-holdings' }, { strategy: 'legacy' },
])('returns an explicit $strategy decision from exactly one admitted graph', async decision => {
  const result = createIncompleteDurableSyncResult();
  const physical = vi.spyOn(graph, 'runAdmittedGraphOwnedDurableGraph').mockResolvedValue({ result, decision });
  const input = request();
  expect(await runGraphOwnedDurableRecovery(input)).toEqual({ result, decision });
  expect(input.admission.snapshot()).toBe('work-started');
  expect(physical).toHaveBeenCalledOnce();
  expect(physical.mock.calls[0]![0]).toMatchObject({ contextGraphId: input.contextGraphId, recovery: input.recovery });
});
it.each([
  ['summary with diagnostics', 'summary', 'queue_full', 'slots=full', 0],
  ['summary without diagnostics', 'summary', 'queue_full', undefined, 0],
  ['logged without diagnostics', 'logged', 'queue_full', undefined, 0],
  ['unreported with diagnostics', 'not-reported', 'queue_full', 'slots=full', 1],
  ['displaced with diagnostics', 'not-reported', 'displaced', 'slots=full', 1],
  ['timed out', 'not-reported', 'queue_timeout', undefined, 1],
] as const)('defers a round %s according to its reporting disposition', async (_case, reported, reason, state, lines) => {
  const input = request();
  const refusal = Object.assign(new SyncBackpressureBusyError('busy', reason, state), { reported });
  vi.mocked(input.host.admission.run).mockRejectedValue(new Error('wrapped refusal', { cause: refusal }));
  syncProgressUsage.reset();
  const outcome = await runGraphOwnedDurableRecovery(input);
  expect(outcome).toMatchObject({ decision: { strategy: 'not-started' }, result: { deferredBackpressure: 1 } });
  expect(input.admission.snapshot()).toBe('local-admission-deferred');
  expect(input.host.log.info).toHaveBeenCalledTimes(lines);
  expect(syncProgressUsage.take()).toMatchObject({ durableDeferrals: 1, deferredGraphs: 1 });
});
it.each(['cancelled', 'deferred'] as const)('reports not-started explicitly for %s admission', async state => {
  const physical = vi.spyOn(graph, 'runAdmittedGraphOwnedDurableGraph');
  const input = request();
  const controller = new AbortController();
  if (state === 'cancelled') controller.abort();
  else vi.mocked(input.host.admission.run).mockRejectedValue(new SyncBackpressureBusyError('busy'));
  const outcome = await runGraphOwnedDurableRecovery({ ...input, options: { signal: controller.signal } });
  expect(outcome.decision).toEqual({ strategy: 'not-started' });
  expect(input.admission.snapshot()).toBe(state === 'deferred' ? 'local-admission-deferred' : 'not-started');
  expect(outcome.result.complete).toBe(false);
  expect(outcome.result.deferredBackpressure).toBe(state === 'deferred' ? 1 : 0);
  expect(physical).not.toHaveBeenCalled();
});
it.each(['restoreAllMocks', 'resetAllMocks'] as const)('has rounds replaced for one agent only, and no longer than until %s', async end => {
  const real = createIncompleteDurableSyncResult();
  const transfer = () => vi.spyOn(graph, 'runAdmittedGraphOwnedDurableGraph').mockResolvedValue({ result: real, decision: { strategy: 'held' } });
  const roundOf = async (input: ReturnType<typeof request>) => (await runGraphOwnedDurableRecovery(input)).decision.strategy;
  const [first, second, untouched] = [request(), request(), request()];
  const replaced = async () => ({ result: real, decision: { strategy: 'legacy' } as const });
  transfer();
  stubOwnedRounds(first.host.owner, replaced);
  stubOwnedRounds(second.host.owner, replaced);
  expect([await roundOf(first), await roundOf(second), await roundOf(untouched)]).toEqual(['legacy', 'legacy', 'held']);

  vi[end]();
  transfer();
  stubOwnedRounds(second.host.owner, replaced);
  expect([await roundOf(first), await roundOf(second), await roundOf(untouched)]).toEqual(['held', 'legacy', 'held']);
});
