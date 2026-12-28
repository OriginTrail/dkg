import { afterEach, expect, it, vi } from 'vitest';
import { createOperationContext } from '@origintrail-official/dkg-core';
import { LifecycleSyncMethods } from '../src/dkg-agent-lifecycle.js';
import { runGraphOwnedDurableRecovery } from '../src/durable-recovery-owned-round.js';
import { DurableSyncAdmissionBoundary } from '../src/sync/requester/admission-boundary.js';
import * as recoveryGraph from '../src/durable-recovery-graph.js';
import type { runDurableSync } from '../src/sync/requester/durable-sync.js';
import { ownedRecoveryBinding } from './_helpers/owned-recovery.js';

const ctx = createOperationContext('sync');
const contextGraphId = 'serialized-graph';
afterEach(() => vi.restoreAllMocks());

it.each(['ordinary', 'owned'])('serializes %s operations across separately bound recovery hosts', async kind => {
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  let active = 0;
  let maximumActive = 0;
  const execute = async () => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    entered();
    await held;
    active -= 1;
    return {} as Awaited<ReturnType<typeof runDurableSync>>;
  };
  vi.spyOn(recoveryGraph, 'runAdmittedDurableGraph').mockImplementation(async () => ({ result: await execute() }));
  vi.spyOn(recoveryGraph, 'runAdmittedGraphOwnedDurableGraph').mockImplementation(async () => ({
    result: await execute(), decision: { strategy: 'full', continuation: 'full-graph' },
  }));
  const agentLike = {
    store: {  },
    config: {},
    runContextGraphSyncWithBackpressure: async (
      _ctx: unknown, _graph: string, _lane: string, _label: string,
      work: () => Promise<unknown>,
    ) => work(),
    log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  } as any;
  const run = () => kind === 'owned'
    ? runGraphOwnedDurableRecovery({
      ...ownedRecoveryBinding(agentLike, ctx), ctx, remotePeerId: 'serialized-peer', contextGraphId, recovery: { meta: {}, holdings: {} },
      admission: new DurableSyncAdmissionBoundary(), options: { signal: new AbortController().signal },
    }) : LifecycleSyncMethods.prototype.runLegacyDurableSyncDetailed.call(
    agentLike, ctx, 'serialized-peer', [contextGraphId], undefined, undefined, undefined,
    { signal: new AbortController().signal },
  );
  const first = run();
  await started;
  const second = run();
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(maximumActive).toBe(1);
  } finally {
    release();
    await Promise.all([first, second]);
  }
  expect(maximumActive).toBe(1);
});
