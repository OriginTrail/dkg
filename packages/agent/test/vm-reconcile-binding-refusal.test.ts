// SPDX-License-Identifier: Apache-2.0
import { createOperationContext } from '@origintrail-official/dkg-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContextGraphBindingState } from '../src/context-graph-binding-state.js';
import { CORE, RETRY_MS, localCgId, notSent, reverted, scripted, subscribedHost, useFakeClock } from './_helpers/vm-refusal-host.js';

afterEach(() => { vi.useRealTimers(); });

describe('binding checks during VM scan and exact recovery', () => {
  it('honors a caller supplied post-fetch guard before counting a local copy', async () => {
    const host = await subscribedHost({
      count: scripted<[bigint], bigint>(() => 1n), assets: 1, ordinal: async () => 0n,
    });
    const { h } = host;
    h.chainAdapter.getDKGKnowledgeAssetsAddress = async () => '0x0000000000000000000000000000000000000001';
    Object.assign(h.agent, { getOrCreateFinalizationHandler: () => ({
      classifyChainReconcileLocalCandidate: async () => ({ kind: 'confirmed-vm' }),
    }) });
    const revalidateTarget = vi.fn(async () => false);
    try {
      const result = await h.internals.executeVmRecoveryBatch({
        localCgId, onChainCgId: h.contextGraphId, peerId: CORE, revalidateTarget,
        attempts: h.targets.map(target => ({ entry: { target, record: undefined },
          candidatePeerIds: [CORE], installedRecord: undefined })),
        unavailablePeerIds: [], headBlock: 100, isRecoveryCurrent: () => true, ctx: createOperationContext('system'),
      });
      expect(revalidateTarget).toHaveBeenCalledWith();
      expect(result).toMatchObject({ kind: 'completed', outcomes: [{ ordinal: 0, outcome: { status: 'skip' } }] });
    } finally { await host.close(); }
  });

  async function bindingHost({ size = 1, mixed = false, refuseAfterFetch, fetch, visible, replaced }: {
    size?: number;
    mixed?: boolean;
    replaced?: boolean;
    refuseAfterFetch?: number;
    fetch?: (requested: string[]) => import('./_helpers/vm-recovery-host.js').VmRecoveryFetchAnswer;
    visible?: (ual: string, pass: number) => boolean;
  } = {}) {
    let remaining = refuseAfterFetch ? 0 : 1;
    let fetches = 0;
    const host = await subscribedHost({
      count: scripted<[bigint], bigint>(() => BigInt(size)), assets: size,
      ordinal: async (_id, ordinal) => {
        if (mixed && ordinal !== 0n) throw reverted();
        return replaced && fetches > 0 ? ordinal + 1n : ordinal;
      },
      fetch: requested => {
        if (++fetches === refuseAfterFetch) remaining = requested.length;
        return fetch?.(requested) ?? 'found';
      },
    });
    const { h, seams, runtime, logged, visited: visits } = host;
    function confirmed(ual: string) {
      return visible?.(ual, host.count.mock.calls.length) ?? (!refuseAfterFetch || fetches > 0);
    }
    const binding = (h.agent as unknown as { contextGraphBindingState: ContextGraphBindingState }).contextGraphBindingState;
    const sub = seams.subscribedContextGraphs.get(localCgId) as Parameters<typeof binding.bindReverseCandidate>[1];
    const nameHash = `0x${'ab'.repeat(32)}`;
    delete sub.onChainId;
    binding.bindReverseCandidate(localCgId, sub, h.contextGraphId.toString(), nameHash);
    h.chainAdapter.getDKGKnowledgeAssetsAddress = async () => '0x0000000000000000000000000000000000000001';
    Object.assign(h.agent, {
      resolveCurrentNameHashContextGraphBinding: async () => {
        if (visits.length && remaining > 0) {
          remaining--;
          throw notSent('getBinding');
        }
        return { provenance: 'reverse-name-hash', onChainId: h.contextGraphId.toString(), nameHash };
      },
      getOrCreateFinalizationHandler: () => ({
        classifyChainReconcileLocalCandidate: async ({ ual }: { ual: string }) => ({
          kind: confirmed(ual) ? 'confirmed-vm' : 'none',
        }),
      }),
    });
    const execute = vi.spyOn(host.h.agent, 'executeVmReconcileForCg');
    return { host, runtime, visits, logged, remaining: () => remaining, execute };
  }

  it.each([false, true])('retries a binding refused during the scan only for local failures (mixed %s)', async mixed => {
    const size = mixed ? 2 : 1;
    const { host, runtime, logged, visits, remaining, execute } = await bindingHost({ size, mixed });
    useFakeClock();
    try {
      expect(await runtime.dispatch(localCgId, 'live')).toMatchObject({ status: 'pending', unresolvedOrdinals: size });
      expect(remaining()).toBe(0);
      expect(host.h.fetched).toEqual([]);
      await vi.advanceTimersByTimeAsync(RETRY_MS - 1);
      expect(host.count).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await runtime.waitForIdle();
      expect(host.count).toHaveBeenCalledTimes(mixed ? 1 : 2);
      expect(logged.info()).toHaveLength(mixed ? 0 : 1);
      expect(visits.filter(i => i === 0)).toHaveLength(mixed ? 1 : 2);
      expect(host.h.fetched).toEqual([]);
      if (!mixed) expect(await execute.mock.results[1]!.value).toMatchObject({
        status: 'progress', reconciledOrdinals: 1, unresolvedOrdinals: 0,
      });
    } finally {
      execute.mockRestore();
      await host.close();
    }
  });

  it.each(['clean-absent', 'incomplete', 'found'] as const)('combines a post-fetch refusal with the %s verdict', async disposition => {
    let fetched = false;
    const { host, runtime, remaining, execute } = await bindingHost({
      refuseAfterFetch: 1, fetch: () => { fetched = true; return disposition; }, visible: () => disposition === 'found' && fetched,
    });
    useFakeClock();
    try {
      expect(await runtime.dispatch(localCgId, 'live')).toMatchObject({ unresolvedOrdinals: 1, reconciledOrdinals: 0 });
      expect(remaining()).toBe(0);
      await vi.advanceTimersByTimeAsync(RETRY_MS);
      await runtime.waitForIdle();
      expect(host.count).toHaveBeenCalledTimes(disposition === 'found' ? 2 : 1);
      expect(host.h.fetched).toHaveLength(1);
      if (disposition !== 'found') {
        // The ordinary peer cooldown still applies to unresolved work.
        await vi.advanceTimersByTimeAsync(61_000);
        runtime.scheduleSweep([localCgId], [], () => true);
        await runtime.waitForIdle();
        expect(host.h.fetched).toHaveLength(2);
        expect(host.h.fetched[1]!.uals).toEqual(host.h.fetched[0]!.uals);
      }
    } finally {
      execute.mockRestore();
      await host.close();
    }
  });

  it.each(['partial', 'paged'] as const)('keeps the uncommitted asset on peer cadence (%s)', async mode => {
    const stored = new Set<string>();
    const { host, runtime, remaining, execute } = await bindingHost({
      size: 3, refuseAfterFetch: 2, visible: ual => stored.has(ual),
      fetch: requested => {
        const saved = requested.slice(0, 1);
        stored.add(saved[0]!);
        if (requested.length === 1) return 'found';
        return mode === 'paged' ? { disposition: 'found', committedExactAssetUals: saved }
          : { disposition: 'incomplete', interruption: 'transport-failed', committedExactAssetUals: saved };
      },
    });
    useFakeClock();
    try {
      await runtime.dispatch(localCgId, 'live');
      expect(host.h.fetched.map(batch => batch.uals.length)).toEqual([1, 2]);
      const [saved, missing] = host.h.fetched[1]!.uals;
      expect(remaining()).toBe(0);
      await vi.advanceTimersByTimeAsync(RETRY_MS);
      await runtime.waitForIdle();
      expect(host.count).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(61_000);
      runtime.scheduleSweep([localCgId], [], () => true);
      await runtime.waitForIdle();
      expect(host.h.fetched.slice(2).map(batch => batch.uals)).toEqual([[missing]]);
      expect(host.h.fetched.at(-1)!.uals).not.toContain(saved);
    } finally { execute.mockRestore(); await host.close(); }
  });

  it('does not equate a paged hit and an empty commit list with a local asset', async () => {
    const { host, runtime, remaining, execute } = await bindingHost({
      refuseAfterFetch: 1, visible: () => false,
      fetch: () => ({ disposition: 'found', committedExactAssetUals: [] }),
    });
    useFakeClock();
    try {
      await runtime.dispatch(localCgId, 'live');
      expect(remaining()).toBe(0);
      await vi.advanceTimersByTimeAsync(RETRY_MS);
      await runtime.waitForIdle();
      expect(host.count).toHaveBeenCalledOnce();
    } finally { execute.mockRestore(); await host.close(); }
  });

  it('fences promotion until the automatic retry has proved the binding', async () => {
    const { host, runtime, remaining, execute } = await bindingHost();
    const handleChainReconciledKC = vi.fn(async () => 'promoted');
    Object.assign(host.h.agent, { getOrCreateFinalizationHandler: () => ({
      classifyChainReconcileLocalCandidate: async () => ({ kind: 'present' }), handleChainReconciledKC,
    }) });
    Object.assign(host.h.chainAdapter, {
      getLatestMerkleRoot: async () => new Uint8Array(32),
      getLatestMerkleRootPublisher: async () => '0x' + '12'.repeat(20),
    });
    useFakeClock();
    try {
      expect(await runtime.dispatch(localCgId, 'live')).toMatchObject({ status: 'pending', unresolvedOrdinals: 1 });
      expect(remaining()).toBe(0);
      expect(handleChainReconciledKC).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(RETRY_MS);
      await runtime.waitForIdle();
      expect(handleChainReconciledKC).toHaveBeenCalledOnce();
      expect(await execute.mock.results[1]!.value).toMatchObject({ unresolvedOrdinals: 0 });
      expect(host.h.fetched).toEqual([]);
    } finally { execute.mockRestore(); await host.close(); }
  });

  it.each(['delayed', 'missing', 'paged', 'replaced'] as const)('uses matching commit evidence when visibility is %s', async evidence => {
    const retry = evidence === 'delayed' || evidence === 'paged';
    const { host, runtime, execute } = await bindingHost({
      refuseAfterFetch: 1, visible: (_, pass) => retry && pass > 1, replaced: evidence === 'replaced',
      fetch: requested => evidence === 'paged' || evidence === 'replaced'
        ? { disposition: 'found', committedExactAssetUals: requested }
        : { disposition: 'incomplete', interruption: 'transport-failed', committedExactAssetUals: retry ? requested : [] },
    });
    useFakeClock();
    try {
      expect(await runtime.dispatch(localCgId, 'live')).toMatchObject({ unresolvedOrdinals: 1, reconciledOrdinals: 0 });
      await vi.advanceTimersByTimeAsync(RETRY_MS);
      await runtime.waitForIdle();
      expect(host.h.fetched).toHaveLength(1);
      expect(host.count).toHaveBeenCalledTimes(retry ? 2 : 1);
      if (retry) {
        expect(await execute.mock.results[1]!.value).toMatchObject({ unresolvedOrdinals: 0, reconciledOrdinals: 1 });
      }
    } finally { execute.mockRestore(); await host.close(); }
  });

  it('asks for a refused Merkle root again without fetching the committed asset twice', async () => {
    const { host, runtime, execute } = await bindingHost({
      refuseAfterFetch: Infinity, fetch: requested => ({ disposition: 'found', committedExactAssetUals: requested }),
    });
    const handleChainReconciledKC = vi.fn(async () => 'promoted');
    Object.assign(host.h.agent, { getOrCreateFinalizationHandler: () => ({
      classifyChainReconcileLocalCandidate: async () => ({ kind: host.h.fetched.length ? 'present' : 'none' }),
      handleChainReconciledKC,
    }) });
    Object.assign(host.h.chainAdapter, {
      getLatestMerkleRoot: scripted<[], Uint8Array>(
        () => { throw notSent('getLatestMerkleRoot'); }, () => new Uint8Array(32),
      ),
      getLatestMerkleRootPublisher: async () => '0x' + '12'.repeat(20),
    });
    useFakeClock();
    try {
      expect(await runtime.dispatch(localCgId, 'live')).toMatchObject({ unresolvedOrdinals: 1, reconciledOrdinals: 0 });
      expect(handleChainReconciledKC).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(RETRY_MS);
      await runtime.waitForIdle();
      expect(handleChainReconciledKC).toHaveBeenCalledOnce();
      expect(host.h.fetched).toHaveLength(1);
      expect(await execute.mock.results[1]!.value).toMatchObject({ unresolvedOrdinals: 0 });
    } finally { execute.mockRestore(); await host.close(); }
  });

  it('settles both post-fetch binding refusals on the automatic pass without refetching', async () => {
    const { host, runtime, logged, visits, remaining, execute } = await bindingHost({ size: 3, refuseAfterFetch: 2 });
    useFakeClock();
    try {
      expect(await runtime.dispatch(localCgId, 'live')).toMatchObject({ status: 'progress', unresolvedOrdinals: 2 });
      expect(remaining()).toBe(0);
      expect(host.h.fetched.map(batch => batch.uals.length)).toEqual([1, 2]);
      await vi.advanceTimersByTimeAsync(RETRY_MS - 1);
      expect(host.count).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await runtime.waitForIdle();
      expect(host.count).toHaveBeenCalledTimes(2);
      expect(logged.info()).toHaveLength(1);
      expect(host.h.fetched.map(batch => batch.uals.length)).toEqual([1, 2]);
      expect([...visits].sort()).toEqual([0, 0, 1, 1, 1, 2, 2, 2]);
      expect(await execute.mock.results[1]!.value).toMatchObject({
        status: 'progress', reconciledOrdinals: 2, unresolvedOrdinals: 0,
      });
    } finally {
      execute.mockRestore();
      await host.close();
    }
  });
});
