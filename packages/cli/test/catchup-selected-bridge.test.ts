import { describe, expect, it, vi } from 'vitest';
import { bridgeAgent, invokeThroughBridge } from './_helpers/catchup-bridge.js';

import { deferred, withWorker } from './_helpers/catchup-worker.js';

vi.mock('node:worker_threads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:worker_threads')>()),
  Worker: (await import('./_helpers/catchup-worker.js')).WorkerMock,
}));

const { createCatchupRunner } = await import('../src/catchup-runner.js');
// The real admission predicate, so bridge doubles select through the agent's
// own filter rather than a test copy of it.
const { DKGAgent: RealDKGAgent } = await import('@origintrail-official/dkg-agent');
// The error the agent's selected-lane recovery lease throws when it is refused.
const { Rfc64SwmRecoveryTargetRevokedErrorV1 } = await import(
  '@origintrail-official/dkg-agent/dist/dkg-agent-rfc64-swm-recovery-runtime.js'
);

describe('WorkerCatchupRunner selected SWM bridge', () => {
  it('routes an RFC-64 complete provider through the typed selected SWM lane', async () => {
    const { agent, calls } = bridgeAgent({
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.selectedShared.push(args);
        const requestedScope = (args[2] as {
          requestedScope: unknown;
        }).requestedScope;
        return {
          kind: 'selected-shared-memory',
          requestedScope,
          shared: { insertedDataTriples: 7 },
          scopeComplete: true,
        };
      },
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-swm', 'cg-x', 2000, 'catchup-foreground', true],
    );

    expect(calls.shared).toEqual([]);
    expect(calls.selectedShared).toHaveLength(1);
    expect(calls.selectedShared[0]!.at(-1)).toMatchObject({
      priority: 2000,
      source: 'catchup-foreground',
      selectedSwmPriority: true,
      requestedScope: {
        kind: 'selected-public',
        targets: [{ contextGraphId: 'cg-x', lane: 'selected-public' }],
      },
    });
    expect(posted.result).toEqual({
      kind: 'selected-shared-memory',
      requestedScope: {
        kind: 'selected-public',
        targets: [{ contextGraphId: 'cg-x', lane: 'selected-public' }],
      },
      shared: { insertedDataTriples: 7 },
      scopeComplete: true,
    });
  });

  it('runs the selected SWM lane only while an accepted public policy is active', async () => {
    // The same rule the agent's recovery lease applies when the lane runs.
    const notAttempted = { kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused', selectedLaneFoundInactive: true };
    const runsSelectedLane = async (authority: unknown): Promise<boolean> => {
      const { agent, calls } = bridgeAgent({
        resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => authority,
      });
      const posted = await invokeThroughBridge(
        agent,
        'syncSharedMemory',
        ['peer-a', 'cg-lane', 2000, 'catchup-foreground', true],
      );
      if (calls.selectedShared.length === 0) expect(posted.result).toEqual(notAttempted);
      return calls.selectedShared.length === 1;
    };

    expect(await runsSelectedLane({ lane: 'selected-public', active: true })).toBe(true);
    expect(await runsSelectedLane({ lane: 'selected-public', active: false })).toBe(false);
    expect(await runsSelectedLane({ lane: 'ordinary-private', active: true })).toBe(false);
    expect(await runsSelectedLane({ lane: null, active: false })).toBe(false);

    // The ordinary lane (private curator recovery) never consults it.
    const { agent: privateAgent, calls: privateCalls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }),
    });
    await invokeThroughBridge(
      privateAgent,
      'syncSharedMemory',
      ['peer-a', 'cg-private', 2000, 'catchup-foreground'],
    );
    expect(privateCalls.shared).toHaveLength(1);

    // An agent without the resolver leaves the decision to the lease.
    const { agent: withoutResolver, calls: withoutResolverCalls } = bridgeAgent();
    await invokeThroughBridge(
      withoutResolver,
      'syncSharedMemory',
      ['peer-a', 'cg-lane', 2000, 'catchup-foreground', true],
    );
    expect(withoutResolverCalls.selectedShared).toHaveLength(1);
  });

  it('falls back to legacy SWM catch-up when the kill switch restores legacy transfer', async () => {
    const rawReceiverAuthority = vi.fn(() => ({ legacySyncAllowed: false }));
    const { agent, calls } = bridgeAgent({
      config: { rfc64CatalogExecutionPlan: { killSwitchActive: true } },
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }),
      resolveRfc64CatalogReceiverAuthorityV1: rawReceiverAuthority,
      rfc64LegacySwmGossipAllowedForContextGraph:
        RealDKGAgent.prototype.rfc64LegacySwmGossipAllowedForContextGraph,
      canUseLegacySharedMemorySyncForContextGraphV1:
        RealDKGAgent.prototype.canUseLegacySharedMemorySyncForContextGraphV1,
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-curator', 'cg-public-legacy', 2000, 'catchup-foreground', true],
    );

    expect(posted.error).toBeUndefined();
    expect(posted.result).toEqual({ kind: 'legacy-shared-memory-fallback', shared: {} });
    expect(calls.selectedShared).toEqual([]);
    expect(rawReceiverAuthority).not.toHaveBeenCalled();
    expect(calls.shared).toHaveLength(1);
    expect(calls.shared[0]).toEqual([
      'peer-curator',
      ['cg-public-legacy'],
      { priority: 2000, source: 'catchup-foreground' },
    ]);
  });

  it('recovers private root SWM only for a locally proven private member', async () => {
    const privateMember = vi.fn(async (id: string) => id === 'cg-private-member');
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }),
      rfc64LegacySwmGossipAllowedForContextGraph: () => false,
      canUseLegacySharedMemorySyncForContextGraphV1:
        RealDKGAgent.prototype.canUseLegacySharedMemorySyncForContextGraphV1,
      rfc64PrivateRootSwmOnLegacyLaneV1: privateMember,
    });
    const member = await invokeThroughBridge(agent, 'syncSharedMemory',
      ['peer-curator', 'cg-private-member', 2000, 'catchup-foreground', true]);
    expect(member.result).toEqual({ kind: 'legacy-shared-memory-fallback', shared: {} });
    expect(calls.shared).toHaveLength(1);
    expect(calls.selectedShared).toEqual([]);

    const outsider = await invokeThroughBridge(agent, 'syncSharedMemory',
      ['peer-curator', 'cg-outsider', 2000, 'catchup-foreground', true]);
    expect(outsider.result).toEqual({ kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused', selectedLaneFoundInactive: true });
    expect(calls.shared).toHaveLength(1);
    expect(privateMember).toHaveBeenCalledWith('cg-private-member');
    expect(privateMember).toHaveBeenCalledWith('cg-outsider');
  });

  it('does not fall back to legacy SWM when catalog authority forbids it', async () => {
    const legacyAdmission = vi.fn((_contextGraphId: string) => false);
    const privateMember = vi.fn().mockResolvedValue(false);
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }),
      rfc64LegacySwmGossipAllowedForContextGraph: legacyAdmission,
      canUseLegacySharedMemorySyncForContextGraphV1:
        RealDKGAgent.prototype.canUseLegacySharedMemorySyncForContextGraphV1,
      rfc64PrivateRootSwmOnLegacyLaneV1: privateMember,
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-curator', 'cg-catalog-only', 2000, 'catchup-foreground', true],
    );

    expect(posted.result).toEqual({
      kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused', selectedLaneFoundInactive: true,
    });
    expect(calls.selectedShared).toEqual([]);
    expect(calls.shared).toEqual([]);
    expect(legacyAdmission).toHaveBeenCalledWith('cg-catalog-only');
    expect(privateMember).toHaveBeenCalledWith('cg-catalog-only');
  });

  it.each([false, true])('waits for activation across the first subscribe (authority briefly active=%s)', async transient => {
    // A first subscribe: the graph's public policy is accepted and its
    // definition is in, the selection that activates the lane is committed in
    // the background a moment later, and the job asks all its peers in
    // between. Every call used to find the lane inactive and answer "not
    // attempted". The pass loop then stopped on a walk that had asked nobody,
    // and nothing ran the job again.
    let authority: { lane: string | null; active: boolean } = {
      lane: 'selected-public',
      active: false,
    };
    const permission = vi.fn(async () => false).mockResolvedValueOnce(true);
    let transientRead = transient;
    const { agent, calls } = bridgeAgent({
      ...(transient ? { canUseLegacySharedMemorySyncForContextGraphV1: permission } : {}),
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => {
        // Block legacy at its final check. The bridge must re-read before deciding to wait.
        if (transientRead && permission.mock.calls.length) {
          transientRead = false;
          return { ...authority, active: true };
        }
        return authority;
      },
      log: { info: vi.fn(), debug: vi.fn() },
    });
    // One runner, as the daemon has: the job's window is opened by its
    // preparation and shared by the calls of its walk.
    const { worker } = withWorker(() => createCatchupRunner(agent));
    const prepare = await worker.invoke(1, 'prepareCatchup', ['cg-first-subscribe', true]);
    expect(prepare.error).toBeUndefined();
    const peers = transient ? ['peer-a'] : ['peer-a', 'peer-b', 'peer-c', 'peer-d'];
    const replies = peers.map((peerId, index) =>
      worker.invoke(10 + index, 'syncSharedMemory', [
        peerId, 'cg-first-subscribe', 2000, 'catchup-foreground', true,
      ]));
    // The whole walk is under way before the authority is there. No call has
    // answered, and no peer has been asked.
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (transient) expect(permission).toHaveBeenCalledWith('cg-first-subscribe');
    expect(calls.shared).toEqual([]);
    expect(worker.posted).toHaveLength(1);
    expect(calls.selectedShared).toHaveLength(0);

    authority = { lane: 'selected-public', active: true };
    const all = await Promise.all(replies);
    expect(calls.selectedShared.map(([peerId]) => peerId).sort()).toEqual(peers);
    for (const index of peers.keys()) {
      expect(all[index]?.invokeId).toBe(10 + index);
      expect(all[index]?.result).toMatchObject({
        kind: 'selected-shared-memory',
        scopeComplete: true,
      });
    }
    // The job says once that it waited.
    const info = (agent as any).log.info as ReturnType<typeof vi.fn>;
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]![1]).toMatch(
      /^Catch-up for "cg-first-subscribe": the selected SWM lane became active after \d+ ms$/,
    );
  });

  it.each([1, 2])('limits the legacy retry after %i brief selected preemptions', async flashes => {
    const permission = vi.fn(async () => true);
    let observed = 0;
    const { agent, calls } = bridgeAgent({
      canUseLegacySharedMemorySyncForContextGraphV1: permission,
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => {
        if (observed < flashes && permission.mock.calls.length > observed) {
          observed++;
          return { lane: 'selected-public', active: true };
        }
        return { lane: null, active: false };
      },
    });
    const reply = await invokeThroughBridge(agent, 'syncSharedMemory', ['peer', 'cg', undefined, undefined, true]);
    expect(reply.result).toMatchObject(flashes === 1 ? { kind: 'legacy-shared-memory-fallback' }
      : { kind: 'catchup-plane-not-attempted', selectedLaneFoundInactive: true });
    expect(permission).toHaveBeenCalledTimes(2);
    expect(calls.shared).toHaveLength(flashes === 1 ? 1 : 0);
    expect(calls.selectedShared).toHaveLength(0);
  });

  it.each([1, 2])('shares the legacy budget when the lease is refused after %i checks', async checks => {
    let active = false;
    let flash = false;
    const permission = vi.fn(async () => {
      active = true;
      flash = permission.mock.calls.length < checks;
      return true;
    });
    const selected = vi.fn(async () => {
      active = false;
      permission.mockResolvedValue(true);
      throw new Rfc64SwmRecoveryTargetRevokedErrorV1('cg');
    });
    const { agent, calls } = bridgeAgent({
      canUseLegacySharedMemorySyncForContextGraphV1: permission,
      syncSelectedSharedMemoryFromPeerDetailed: selected,
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => {
        const state = { lane: 'selected-public', active };
        if (flash) active = flash = false;
        return state;
      },
    });
    const reply = await invokeThroughBridge(agent, 'syncSharedMemory', ['peer', 'cg', undefined, undefined, true]);
    expect(selected).toHaveBeenCalledTimes(1);
    if (checks === 1) expect(reply.result).toMatchObject({ kind: 'legacy-shared-memory-fallback' });
    else expect(reply.result).toEqual({ kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused' });
    expect(permission).toHaveBeenCalledTimes(2);
    expect(calls.shared).toHaveLength(checks === 1 ? 1 : 0);
  });

  it.each([true, false])('rechecks activation after exhausting both grants (stable=%s)', async stable => {
    vi.useFakeTimers();
    try {
      const permission = vi.fn(async () => true);
      let flashes = 0;
      let waking = false;
      const { agent, calls } = bridgeAgent({
        canUseLegacySharedMemorySyncForContextGraphV1: permission,
        resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => {
          if (permission.mock.calls.length > flashes) {
            flashes++;
            return { lane: 'selected-public', active: true };
          }
          const active = waking;
          if (!stable) waking = false;
          return { lane: 'selected-public', active };
        },
      });
      const { worker } = withWorker(() => createCatchupRunner(agent));
      await worker.invoke(1, 'prepareCatchup', ['cg', true]);
      const reply = worker.invoke(2, 'syncSharedMemory', ['peer', 'cg', undefined, undefined, true]);
      await vi.advanceTimersByTimeAsync(10);
      expect(flashes).toBe(2);
      waking = true;
      await vi.advanceTimersByTimeAsync(50);
      expect(waking).toBe(stable);
      expect((await reply).result).toMatchObject(stable
        ? { kind: 'selected-shared-memory', scopeComplete: true }
        : { kind: 'catchup-plane-not-attempted', selectedLaneFoundInactive: true });
      expect(permission).toHaveBeenCalledTimes(2);
      expect(calls.shared).toEqual([]);
      expect(calls.selectedShared).toHaveLength(stable ? 1 : 0);
    } finally { vi.useRealTimers(); }
  });

  it('ends legacy admission on explicit denial without asking again', async () => {
    const permission = vi.fn(async () => true).mockResolvedValueOnce(false);
    const { agent, calls } = bridgeAgent({
      canUseLegacySharedMemorySyncForContextGraphV1: permission,
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }),
    });
    const reply = await invokeThroughBridge(agent, 'syncSharedMemory', ['peer', 'cg', undefined, undefined, true]);
    expect(reply.result).toMatchObject({ kind: 'catchup-plane-not-attempted', selectedLaneFoundInactive: true });
    expect(permission).toHaveBeenCalledOnce();
    expect(calls.shared).toEqual([]);
    expect(calls.selectedShared).toEqual([]);
  });

  it.each(['stable', 'withdrawn', 'renewed', 'legacy', 'grant', 'denial'])('checks current authority after the activation poll (%s)', async mode => {
    vi.useFakeTimers();
    let active = false, observed = false;
    const selected = vi.fn(async () => {
      if (!active) throw new Error('expired activation');
      return { kind: 'selected-shared-memory', shared: {}, scopeComplete: true };
    });
    try {
      const { agent, calls } = bridgeAgent({
        canUseLegacySharedMemorySyncForContextGraphV1: async () => {
          if (observed && (mode === 'grant' || mode === 'denial')) {
            active = true;
            return mode === 'grant';
          }
          return mode === 'legacy' && observed && !active;
        },
        resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => {
          if (active && !observed) {
            observed = true;
            queueMicrotask(() => {
              if (mode !== 'stable') active = false;
              if (mode === 'renewed') active = true;
            });
          }
          return { lane: 'selected-public', active };
        },
        syncSelectedSharedMemoryFromPeerDetailed: selected,
      });
      const { worker } = withWorker(() => createCatchupRunner(agent));
      const prepared = await worker.invoke(1, 'prepareCatchup', ['cg', true]);
      expect(prepared.error).toBeUndefined();
      const result = worker.invoke(2, 'syncSharedMemory', ['peer', 'cg', undefined, undefined, true]);
      await vi.advanceTimersByTimeAsync(10);
      expect(selected).not.toHaveBeenCalled();
      active = true;
      await vi.advanceTimersByTimeAsync(50);
      expect(observed).toBe(true);
      const answer = await result;
      expect(answer.error).toBeUndefined();
      if (mode === 'legacy') {
        expect(calls.shared).toHaveLength(1);
        expect(selected).not.toHaveBeenCalled();
        expect(answer.result).toMatchObject({ kind: 'legacy-shared-memory-fallback' });
        return;
      }
      expect(calls.shared).toHaveLength(0);
      expect(selected).toHaveBeenCalledTimes(mode === 'withdrawn' ? 0 : 1);
      expect(answer.result).toMatchObject(mode === 'withdrawn'
        ? { kind: 'catchup-plane-not-attempted', selectedLaneFoundInactive: true }
        : { kind: 'selected-shared-memory', scopeComplete: true });
    } finally { vi.useRealTimers(); }
  });

  it('decides the selected SWM lane on every call, not once per job', async () => {
    // A first subscribe commits the graph's RFC-64 policy in the background
    // while the job prepares, so one call can find the lane inactive and the
    // next find it active.
    let authority: { lane: string | null; active: boolean } = { lane: null, active: false };
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => authority,
    });
    const args = ['peer-a', 'cg-commits', 2000, 'catchup-foreground', true];

    const first = await invokeThroughBridge(agent, 'syncSharedMemory', args);
    expect(first.result).toEqual({
      kind: 'catchup-plane-not-attempted',
      reason: 'selected-lane-refused',
      selectedLaneFoundInactive: true,
    });
    expect(calls.selectedShared).toHaveLength(0);

    authority = { lane: 'selected-public', active: true };
    const second = await invokeThroughBridge(agent, 'syncSharedMemory', args);
    expect(calls.selectedShared).toHaveLength(1);
    expect(second.result).toMatchObject({ kind: 'selected-shared-memory', scopeComplete: true });
  });

  it('reports a selected SWM lane refused by its recovery lease as not attempted', async () => {
    // Active when the call started, revoked before the lane ran.
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: 'selected-public', active: true }),
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.selectedShared.push(args);
        throw new Rfc64SwmRecoveryTargetRevokedErrorV1('cg-refused');
      },
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-a', 'cg-refused', 2000, 'catchup-foreground', true],
    );

    expect(calls.selectedShared).toHaveLength(1);
    expect(posted.error).toBeUndefined();
    expect(posted.result).toEqual({
      kind: 'catchup-plane-not-attempted',
      reason: 'selected-lane-refused',
    });
  });

  it('enters legacy sync in the same turn as the final authority read', async () => {
    let permitted = false, activated = false;
    const order: string[] = [];
    const { agent, calls } = bridgeAgent({
      canUseLegacySharedMemorySyncForContextGraphV1: async () => { permitted = true; return true; },
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => {
        if (permitted && !activated) queueMicrotask(() => { activated = true; order.push('activated'); });
        return { lane: activated ? 'selected-public' : null, active: activated };
      },
      syncSharedMemoryFromPeerDetailed: async () => {
        order.push('legacy');
        return {};
      },
    });
    const posted = await invokeThroughBridge(
      agent, 'syncSharedMemory', ['peer-a', 'cg-transition', 2000, 'catchup-foreground', true],
    );
    expect(posted.result).toEqual({ kind: 'legacy-shared-memory-fallback', shared: {} });
    expect(order).toEqual(['legacy', 'activated']);
    expect(calls.selectedShared).toHaveLength(0);
  });

  it('keeps the selected lease when authority commits during legacy admission', async () => {
    let active = false;
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: 'selected-public', active }),
      canUseLegacySharedMemorySyncForContextGraphV1: async () => { active = true; return true; },
    });
    const posted = await invokeThroughBridge(
      agent, 'syncSharedMemory', ['peer-a', 'cg-transition', 2000, 'catchup-foreground', true],
    );
    expect(posted.error).toBeUndefined();
    expect(calls.selectedShared).toHaveLength(1);
    expect(calls.shared).toHaveLength(0);
  });

  it.each([false, true])('honors a commit during legacy proof (legacy=%s)', async (allowed) => {
    let active = false, current = false;
    const entered = deferred<void>();
    const proof = deferred<boolean>();
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => {
        if (active) {
          current = true;
          queueMicrotask(() => { current = false; });
        }
        return { lane: active ? 'selected-public' : null, active };
      },
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        if (!current) throw new Error('missed the active authority turn');
        calls.selectedShared.push(args);
        return { kind: 'selected-shared-memory', shared: {}, scopeComplete: true };
      },
      canUseLegacySharedMemorySyncForContextGraphV1: () => {
        entered.resolve();
        return proof.promise;
      },
    });
    const result = invokeThroughBridge(
      agent, 'syncSharedMemory', ['peer-a', 'cg-race', 2000, 'catchup-foreground', true],
    );
    await entered.promise;
    active = true;
    proof.resolve(allowed);
    const posted = await result;
    expect(posted.error).toBeUndefined();
    expect(posted.result).toMatchObject({ kind: 'selected-shared-memory', scopeComplete: true });
    expect(calls.selectedShared).toHaveLength(1);
    expect(calls.shared).toEqual([]);
  });

  it.each([true, false])('does not start a transfer after close during a grant (selected=%s)', async selected => {
    let active = false;
    const entered = deferred<void>();
    const grant = deferred<boolean>();
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: 'selected-public', active }),
      canUseLegacySharedMemorySyncForContextGraphV1: () => { entered.resolve(); return grant.promise; },
    });
    const { worker, runner } = withWorker(() => createCatchupRunner(agent));
    const exit = deferred<void>();
    worker.termination = exit.promise;
    void worker.invoke(1, 'syncSharedMemory', ['peer', 'cg', undefined, undefined, true]);
    await entered.promise;
    const closing = runner.close();
    expect(worker.terminated).toBe(true);
    active = selected;
    grant.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(worker.posted).toEqual([]);
    expect(calls.shared).toEqual([]);
    expect(calls.selectedShared).toEqual([]);
    exit.resolve();
    await closing;
    expect(calls.shared).toEqual([]);
    expect(calls.selectedShared).toEqual([]);
  });

  it.each(['exit', 'error'])('cancels a pending legacy retry on worker %s', async event => {
    let flash = false;
    const entered = deferred<void>();
    const grant = deferred<boolean>();
    const permission = vi.fn(async () => { entered.resolve(); return grant.promise; })
      .mockImplementationOnce(async () => { flash = true; return true; });
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => {
        const active = flash;
        flash = false;
        return { lane: 'selected-public', active };
      },
      canUseLegacySharedMemorySyncForContextGraphV1: permission,
    });
    const { runner, worker } = withWorker(() => createCatchupRunner(agent));
    const request = { contextGraphId: 'cg', includeSharedMemory: true };
    const settled = runner.run(request).catch((error: Error) => error);
    void worker.invoke(1, 'syncSharedMemory', ['peer', 'cg', undefined, undefined, true]);
    await entered.promise;
    expect(permission).toHaveBeenCalledTimes(2);
    const failure = new Error('worker failed');
    worker.emitEvent(event, event === 'exit' ? 42 : failure);
    const cause = await settled;
    if (event === 'exit') expect(cause).toMatchObject({ message: expect.stringContaining('code 42') });
    else expect(cause).toBe(failure);
    grant.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(worker.posted).not.toContainEqual(expect.objectContaining({ type: 'invoke-result' }));
    expect(calls.shared).toEqual([]);
    expect(calls.selectedShared).toEqual([]);
    await runner.close();
    await expect(runner.run(request)).rejects.toBe(cause);
  });

  it('worker termination cancels a pending activation poll before the next tick', async () => {
    vi.useFakeTimers();
    try {
      const { agent, calls } = bridgeAgent({
        resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: 'selected-public', active: false }),
        canUseLegacySharedMemorySyncForContextGraphV1: async () => false,
      });
      const { worker } = withWorker(() => createCatchupRunner(agent));
      await worker.invoke(1, 'prepareCatchup', ['cg', true]);
      const baseline = vi.getTimerCount();
      void worker.invoke(2, 'syncSharedMemory', ['peer', 'cg', 2000, 'catchup-foreground', true]);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(baseline + 1);
      worker.emitEvent('exit', 1);
      expect(vi.getTimerCount()).toBe(baseline);
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.posted).toHaveLength(1);
      expect(calls.shared).toEqual([]);
      expect(calls.selectedShared).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it.each([true, false])('checks fresh permission after activation during a denial and lease loss (grant=%s)', async grant => {
    let active = false;
    const permission = vi.fn(async () => grant).mockImplementationOnce(async () => {
      active = true;
      return false;
    });
    const selected = vi.fn(async () => {
      active = false;
      throw new Rfc64SwmRecoveryTargetRevokedErrorV1('cg');
    });
    const { agent, calls } = bridgeAgent({
      canUseLegacySharedMemorySyncForContextGraphV1: permission,
      syncSelectedSharedMemoryFromPeerDetailed: selected,
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: active ? 'selected-public' : null, active }),
    });
    const reply = await invokeThroughBridge(agent, 'syncSharedMemory', ['peer', 'cg', undefined, undefined, true]);
    if (grant) expect(reply.result).toMatchObject({ kind: 'legacy-shared-memory-fallback' });
    else expect(reply.result).toEqual({ kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused' });
    expect(permission).toHaveBeenCalledTimes(2);
    expect(selected).toHaveBeenCalledOnce();
    expect(calls.shared).toHaveLength(grant ? 1 : 0);
  });

  it.each([true, false])('rechecks permission after preemption of a refused lease (fresh grant=%s)', async grant => {
    let active = true;
    const permission = vi.fn(async () => {
      active = permission.mock.calls.length === 1;
      return active || grant;
    });
    const selected = vi.fn(async () => {
      active = false;
      throw new Rfc64SwmRecoveryTargetRevokedErrorV1('cg');
    });
    const { agent, calls } = bridgeAgent({
      canUseLegacySharedMemorySyncForContextGraphV1: permission,
      syncSelectedSharedMemoryFromPeerDetailed: selected,
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => {
        const state = { lane: active ? 'selected-public' : null, active };
        if (permission.mock.calls.length) active = false;
        return state;
      },
    });
    const reply = await invokeThroughBridge(agent, 'syncSharedMemory', ['peer', 'cg', undefined, undefined, true]);
    if (grant) expect(reply.result).toMatchObject({ kind: 'legacy-shared-memory-fallback' });
    else expect(reply.result).toEqual({ kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused' });
    expect(permission).toHaveBeenCalledTimes(2);
    expect(selected).toHaveBeenCalledOnce();
    expect(calls.shared).toHaveLength(grant ? 1 : 0);
  });

  it('rejects stale fallback after lease refusal and renewed authority', async () => {
    let active = true;
    const entered = deferred<void>();
    const permission = deferred<boolean>();
    const check = vi.fn(() => {
      entered.resolve();
      return permission.promise;
    });
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: active ? 'selected-public' : null, active }),
      canUseLegacySharedMemorySyncForContextGraphV1: check,
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.selectedShared.push(args);
        active = false;
        throw new Rfc64SwmRecoveryTargetRevokedErrorV1('cg-transition');
      },
    });
    const result = invokeThroughBridge(
      agent, 'syncSharedMemory', ['peer-a', 'cg-transition', 2000, 'catchup-foreground', true],
    );
    await entered.promise;
    active = true;
    permission.resolve(true);
    expect((await result).result).toEqual({ kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused' });
    // Counted after the reply: a second question would only be asked once the grant's continuation ran.
    expect(check).toHaveBeenCalledOnce();
    expect(calls.selectedShared).toHaveLength(1);
    expect(calls.shared).toEqual([]);
  });

  it('uses legacy SWM if the kill switch revokes a selected-lane lease mid-call', async () => {
    let selectedActive = true;
    const selectedAuthority = vi.fn(() => ({
      lane: selectedActive ? 'selected-public' : null,
      active: selectedActive,
    }));
    const legacyAdmission = vi.fn((_contextGraphId: string) => true);
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: selectedAuthority,
      rfc64LegacySwmGossipAllowedForContextGraph: legacyAdmission,
      canUseLegacySharedMemorySyncForContextGraphV1:
        RealDKGAgent.prototype.canUseLegacySharedMemorySyncForContextGraphV1,
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.selectedShared.push(args);
        expect(selectedActive).toBe(true);
        await Promise.resolve();
        expect(selectedActive).toBe(false);
        throw new Rfc64SwmRecoveryTargetRevokedErrorV1('cg-transition');
      },
    });

    const request = invokeThroughBridge(
      agent, 'syncSharedMemory', ['peer-a', 'cg-transition', 2000, 'catchup-foreground', true],
    );
    selectedActive = false;
    const posted = await request;
    expect(posted.error).toBeUndefined();
    expect(posted.result).toEqual({ kind: 'legacy-shared-memory-fallback', shared: {} });
    expect(calls.selectedShared).toHaveLength(1);
    expect(calls.shared).toHaveLength(1);
    expect(legacyAdmission).toHaveBeenCalledWith('cg-transition');
  });

  it('keeps a stale selected lease closed while selected authority remains active', async () => {
    const selectedAuthority = vi.fn(() => ({ lane: 'selected-public', active: true }));
    const legacyAdmission = vi.fn((_contextGraphId: string) => true);
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: selectedAuthority,
      rfc64LegacySwmGossipAllowedForContextGraph: legacyAdmission,
      canUseLegacySharedMemorySyncForContextGraphV1:
        RealDKGAgent.prototype.canUseLegacySharedMemorySyncForContextGraphV1,
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.selectedShared.push(args);
        throw new Rfc64SwmRecoveryTargetRevokedErrorV1('cg-refreshed');
      },
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-a', 'cg-refreshed', 2000, 'catchup-foreground', true],
    );

    expect(posted.result).toEqual({
      kind: 'catchup-plane-not-attempted',
      reason: 'selected-lane-refused',
    });
    expect(calls.selectedShared).toHaveLength(1);
    expect(calls.shared).toEqual([]);
    expect(legacyAdmission).not.toHaveBeenCalled();
  });

  it('keeps a selected SWM transport error a failure', async () => {
    const { agent } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: 'selected-public', active: true }),
      syncSelectedSharedMemoryFromPeerDetailed: async () => {
        throw new Error('stream reset by peer');
      },
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-a', 'cg-transport', 2000, 'catchup-foreground', true],
    );

    expect(posted.result).toBeUndefined();
    expect(posted.error).toBe('stream reset by peer');
  });
});
