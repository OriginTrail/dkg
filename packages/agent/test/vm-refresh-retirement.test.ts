import { DKGAgentBase } from '../src/dkg-agent-base.js';
import { VmReconcileShutdownTimeoutError } from '../src/vm-reconcile-service.js';
/// <reference lib="es2024.promise" />
// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { adapterOver } from '../../chain/test/fixtures/version-snapshot-adapter.js';
import { countingReads } from './support/counting-vm-reads.js';
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { DKGAgent } from '../src/index.js';
import type { VmRefreshWork } from '../src/vm-refresh-work.js';
import { OxigraphWorkerStore } from '@origintrail-official/dkg-storage';
import { type MessageStreamPool, PhysicalWork, resolveOwnedWithinAbort, trackPhysical } from '@origintrail-official/dkg-core';
import { MockChainAdapter, activeRpcRequestAbortSignal, withRpcRequestTimeout } from '@origintrail-official/dkg-chain';

import {
  CG,
  localRootHex, localVersion,
  materialize,
  refreshFixture,
  logLines,
  nudgeOptions,
  ctx,
} from './support/vm-refresh-member.js';

describe('VM refresh physical retirement', () => {
  it.each(['graph', 'snapshot'])('keeps a pending %s lookup charged when its proof sibling fails', async pending => {
    const { stall, bootMember, overrideRefreshBound } = refreshFixture();
    vi.useFakeTimers({ toFake: ['Date'] });
    overrideRefreshBound('VM_REFRESH_ATTEMPT_TIMEOUT_MS', 200);
    const { internals, kas, chain, updateOnChain } = await bootMember();
    const root = updateOnChain(7n, { label: 'B', assertionVersion: 2n });
    await internals.handleKAUpdatedNudge(kas[0]!.kaId, root, ctx);
    const sibling = stall<never>();
    const snapshot = vi.spyOn(chain, 'readKnowledgeAssetVersionSnapshot');
    const graph = vi.spyOn(chain, 'getKAContextGraphId');
    const warn = vi.spyOn(internals.log, 'warn');
    const blocked = pending === 'graph' ? graph : snapshot;
    const failing = pending === 'graph' ? snapshot : graph;
    blocked.mockImplementationOnce(() => sibling.promise);
    failing.mockRejectedValueOnce(new Error('slot lookup failed'));
    await internals.startVmRefreshWorker(CG, CG, () => true);
    expect(internals.vmRefreshQueue.pressure().graphs[0]?.nextRetry).toMatchObject({ reason: 'failed', failures: 1 });
    expect(logLines(warn).join(' ')).toContain('slot lookup failed');
    vi.setSystemTime(internals.vmRefreshQueue.snapshot()[0]!.nextAttemptAt);
    await internals.startVmRefreshWorker(CG, CG, () => true);
    expect(blocked).toHaveBeenCalledOnce();
    expect(internals.vmRefreshQueue.pressure().graphs[0]?.nextRetry).toMatchObject({ reason: 'capacity', failures: 1 });
    sibling.reject(new Error('retired'));
    await new Promise(resolve => setImmediate(resolve));
    vi.setSystemTime(internals.vmRefreshQueue.snapshot()[0]!.nextAttemptAt);
    await internals.startVmRefreshWorker(CG, CG, () => true);
    expect(internals.vmRefreshQueue.size).toBe(0);
  });

  it('retains a cancelled requester wire send without monopolizing another asset', async () => {
    const { stall, bootMember, overrideRefreshBound } = refreshFixture();
    vi.useFakeTimers({ toFake: ['Date'] });
    overrideRefreshBound('VM_REFRESH_ATTEMPT_TIMEOUT_MS', 200);
    const { internals, kas, updateOnChain, fetches } = await bootMember({ kaNumbers: [7n, 8n] });
    const wire = stall<Uint8Array>();
    const send = vi.fn(() => wire.promise);
    Reflect.deleteProperty(internals, 'syncExactKnowledgeAssetsFromPeerDetailed');
    Object.assign(internals, { messenger: { sendToPeer: send }, buildSyncRequest: async () => new Uint8Array([1]) });
    const root = updateOnChain(7n, { label: 'B', assertionVersion: 2n });
    await internals.handleKAUpdatedNudge(kas[0]!.kaId, root, ctx);
    await internals.startVmRefreshWorker(CG, CG, () => true);
    expect(send).toHaveBeenCalledOnce();
    vi.setSystemTime(internals.vmRefreshQueue.snapshot()[0]!.nextAttemptAt);
    Object.assign(internals, { syncExactKnowledgeAssetsFromPeerDetailed: fetches });
    const root2 = updateOnChain(8n, { label: 'C', assertionVersion: 2n });
    await internals.handleKAUpdatedNudge(kas[1]!.kaId, root2, ctx);
    await internals.startVmRefreshWorker(CG, CG, () => true);
    expect(await localRootHex(internals.store, kas[1]!.ual)).toBe(ethers.hexlify(root2));
    expect(internals.vmRefreshQueue.pressure().graphs[0]?.nextRetry).toMatchObject({ reason: 'capacity', failures: 1 });
    expect(fetches.calls).toHaveLength(1);
    wire.reject(new Error('wire retired'));
    await new Promise(resolve => setImmediate(resolve));
    vi.setSystemTime(internals.vmRefreshQueue.snapshot()[0]!.nextAttemptAt);
    await internals.startVmRefreshWorker(CG, CG, () => true);
    expect(internals.vmRefreshQueue.size).toBe(0);
  });

  it('retains capacity across graphs and returns just one slot when one read retires', async () => {
    const { stall, bootMember, overrideRefreshBound } = refreshFixture();
    vi.useFakeTimers({ toFake: ['Date'] });
    overrideRefreshBound('VM_REFRESH_CHAIN_READ_TIMEOUT_MS', 100);
    const { internals, chain } = await bootMember();
    const gates = Array.from({ length: 4 }, () => stall<never>());
    const read = vi.spyOn(chain, 'getLatestMerkleRoot').mockImplementation(id => gates[Number(id)]!.promise);
    Object.assign(internals, {
      readVmRefreshLocalState: async () => ({ kind: 'confirmed', merkleRoot: '0x02', staged: false }),
      isVmReconcileTargetSelected: () => false,
    });
    for (const [i, id] of ['g1', 'g2', 'g3'].entries()) {
      internals.vmRefreshQueue.offer({ localCgId: id, ual: `urn:asset:${id}`, eventKind: 'legacy-unpositioned', kaId: BigInt(i), merkleRoot: '0x01' });
      await internals.startVmRefreshWorker(id, id, () => true);
    }
    expect(read).toHaveBeenCalledTimes(2);
    const pending = internals.vmRefreshQueue.snapshot().find(x => x.localCgId === 'g3')!;
    expect(pending.failures).toBe(0);
    gates[0]!.reject(new Error('retired'));
    await new Promise(resolve => setImmediate(resolve));
    vi.setSystemTime(pending.nextAttemptAt);
    await internals.startVmRefreshWorker('g3', 'g3', () => true);
    expect(read).toHaveBeenCalledTimes(3);
    internals.vmRefreshQueue.offer({ localCgId: 'g4', ual: 'urn:asset:g4', eventKind: 'legacy-unpositioned', kaId: 3n, merkleRoot: '0x01' });
    await internals.startVmRefreshWorker('g4', 'g4', () => true);
    expect(read).toHaveBeenCalledTimes(3);
    const hash = createHash('sha256').update('g4').digest('hex').slice(0, 16);
    expect(internals.vmRefreshQueue.pressure().graphs.find(g => g.graphHash === hash)?.nextRetry)
      .toMatchObject({ reason: 'capacity', failures: 0 });
    gates[1]!.reject(new Error('retired'));
    await new Promise(resolve => setImmediate(resolve));
    vi.setSystemTime(internals.vmRefreshQueue.snapshot().find(x => x.localCgId === 'g4')!.nextAttemptAt);
    await internals.startVmRefreshWorker('g4', 'g4', () => true);
    expect(read.mock.calls.map(([id]) => id)).toEqual([0n, 1n, 2n, 3n]);
    for (const gate of gates.slice(2)) gate.reject(new Error('retired'));
  });

  it('retains timed-out transfers and retries the same peer window after capacity returns', async () => {
    const { stall, bootMember, overrideRefreshBound } = refreshFixture();
    vi.useFakeTimers({ toFake: ['Date'] });
    overrideRefreshBound('VM_REFRESH_ATTEMPT_TIMEOUT_MS', 200);
    const { promise: stalled, resolve: release } = stall<void>();
    let holding = true;
    const peers = ['A', 'B', 'C', 'D'].map(id => `12D3KooWRefreshPeer${id}`);
    const { internals, kas, updateOnChain, fetches } = await bootMember({
      peers,
      beforeFetch: async () => {
        if (!holding) return;
        await stalled;
        throw new Error('old transfer retired');
      },
    });
    const ual = kas[0]!.ual;
    const oldRoot = await localRootHex(internals.store, ual);
    const root = updateOnChain(7n, { label: 'B', assertionVersion: 2n });
    await internals.handleKAUpdatedNudge(kas[0]!.kaId, root, ctx);
    for (const failures of [1, 1, 1]) {
      await internals.startVmRefreshWorker(CG, CG, () => true);
      const [pending] = internals.vmRefreshQueue.snapshot();
      expect(pending!.failures).toBe(failures);
      expect(pending!.nextAttemptAt).toBeGreaterThan(Date.now());
      vi.setSystemTime(pending!.nextAttemptAt);
    }
    expect(fetches.calls.map(([peer]) => peer)).toEqual([peers[0]]);
    expect(await localRootHex(internals.store, ual)).toBe(oldRoot);
    holding = false;
    release();
    await new Promise<void>(resolve => setImmediate(resolve));
    await internals.startVmRefreshWorker(CG, CG, () => true);
    expect(fetches.calls.map(([peer]) => peer)).toEqual([peers[0], peers[3]]);
    expect(await localRootHex(internals.store, ual)).toBe(ethers.hexlify(root));
    expect(internals.vmRefreshQueue.size).toBe(0);
  });

  it('charges both timed-out transfers across assets until one retires', async () => {
    const { stall, bootMember, overrideRefreshBound } = refreshFixture();
    vi.useFakeTimers({ toFake: ['Date'] });
    overrideRefreshBound('VM_REFRESH_ATTEMPT_TIMEOUT_MS', 150);
    const gates = [stall<void>(), stall<void>()];
    let starts = 0;
    const { internals, kas, updateOnChain } = await bootMember({
      kaNumbers: [7n, 8n, 9n], beforeFetch: async () => { await gates[starts++]?.promise; },
    });
    const publish = async (index: number, version = 2n) => {
      const ka = kas[index]!;
      await internals.handleKAUpdatedNudge(ka.kaId,
        updateOnChain(ka.kaNumber, { label: 'B' + version, assertionVersion: version }), ctx);
      await internals.startVmRefreshWorker(CG, CG, () => true);
    };
    try {
      await publish(0);
      await publish(1);
      expect(starts).toBe(2);
      await publish(2);
      expect(starts).toBe(2);
      gates[0]!.resolve();
      await new Promise(resolve => setImmediate(resolve));
      await publish(2, 3n);
      expect(starts).toBe(3);
    } finally {
      for (const gate of gates) gate.resolve();
      await internals.workLifetime.drain();
    }
  });

  it('shares both read slots across different roots and snapshots until retirement', async () => {
    const { stall, bootMember, overrideRefreshBound } = refreshFixture();
    vi.useFakeTimers({ toFake: ['Date'] });
    overrideRefreshBound('VM_REFRESH_CHAIN_READ_TIMEOUT_MS', 100);
    const { internals, kas, chain, view, updateOnChain } = await bootMember({ kaNumbers: [7n, 8n, 9n] });
    const snapshot = stall<never>();
    const root = stall<Uint8Array>();
    const settled: string[] = [];
    const read = async <T>(label: string, provider: Promise<T>): Promise<T> => {
      const signal = activeRpcRequestAbortSignal()!;
      try {
        const value = await resolveOwnedWithinAbort(() => provider, signal);
        signal.throwIfAborted();
        return value!;
      } finally { settled.push(label); }
    };
    const proof = vi.spyOn(chain, 'readKnowledgeAssetVersionSnapshot').mockImplementationOnce(() => read('snapshot', snapshot.promise));
    const publish = async (index: number, version = 2n) => {
      const ka = kas[index]!;
      const next = updateOnChain(ka.kaNumber, { label: 'B' + version, assertionVersion: version });
      await internals.handleKAUpdatedNudge(ka.kaId, next, ctx);
      await internals.startVmRefreshWorker(CG, CG, () => true);
    };
    try {
      view.laggingRoot = true;
      await publish(0);
      expect(proof).toHaveBeenCalledOnce();
      view.laggingRoot = false;
      const latest = vi.spyOn(chain, 'getLatestMerkleRoot').mockImplementationOnce(() => read('root', root.promise));
      await publish(1);
      expect(latest).toHaveBeenCalledOnce();
      await new Promise(resolve => setImmediate(resolve));
      expect(settled).toEqual(['snapshot', 'root']);
      const settle = vi.spyOn(internals.vmRefreshQueue, 'settle');
      await publish(2);
      expect(latest).toHaveBeenCalledOnce();
      expect(settle).toHaveBeenCalledWith(expect.objectContaining({ ual: kas[2]!.ual }),
        expect.objectContaining({ outcome: 'retry', retryReason: 'capacity' }));
      snapshot.reject(new Error('retired'));
      await new Promise(resolve => setImmediate(resolve));
      await publish(2, 3n);
      expect(latest.mock.calls.map(([id]) => id)).toContain(kas[2]!.kaId);
    } finally {
      snapshot.reject(new Error('retired'));
      root.resolve(new Uint8Array(32));
    }
  });

  it.each(['operator', 'nested operator', 'shared'])('rejects an %s exact fetch on abort and drains the physical proof at shutdown', async path => {
    const { stall, bootMember } = refreshFixture();
    const { agent, internals, kas, chain } = await bootMember();
    const { adapter, providers } = adapterOver([{ blockNumber: 500, latestRoot: `0x${'aa'.repeat(32)}`, rootCount: 2n }]);
    const gate = stall<void>(), started = stall<void>();
    const provider = providers[0]!;
    const getBlock = provider.getBlock.bind(provider);
    provider.getBlock = async tag => {
      started.resolve();
      await gate.promise;
      return getBlock(tag);
    };
    const snapshot = vi.spyOn(chain, 'readKnowledgeAssetVersionSnapshot')
      .mockImplementationOnce((id, options?: Parameters<typeof adapter.readKnowledgeAssetVersionSnapshot>[1]) =>
        adapter.readKnowledgeAssetVersionSnapshot(id, options));
    const controller = new AbortController();
    const outer = new PhysicalWork();
    const fetch = () => agent.fetchContextGraphAssets(CG, [kas[0]!.ual]);
    const result = path !== 'shared'
      ? (path === 'nested operator' ? outer.run(fetch) : fetch())
      : agent.runExactAssetFetchForContextGraph(CG, [kas[0]!.ual], {
        signal: controller.signal, isCurrent: () => true,
      });
    try {
      await started.promise;
      if (path !== 'shared') internals.workLifetime.close();
      else controller.abort();
      await expect(result).rejects.toMatchObject({ name: 'VmReconcileQueueClosedError' });
      await expect(snapshot.mock.results[0]!.value).resolves.toBeNull();
      let drained = false;
      const done = internals.workLifetime.drain().then(() => { drained = true; });
      await new Promise(resolve => setImmediate(resolve));
      expect(drained).toBe(false);
      if (path === 'nested operator') expect(outer.runs.size).toBeGreaterThan(0);
      gate.resolve();
      await done;
      expect(outer.runs.size).toBe(0);
    } finally { gate.resolve(); }
  });

  it('retains an aborted Multicall3 request from the real refresh worker', async () => {
    const { stall, bootMember, overrideRefreshBound } = refreshFixture();
    vi.useFakeTimers({ toFake: ['Date'] });
    overrideRefreshBound('VM_REFRESH_CHAIN_READ_TIMEOUT_MS', 250);
    const gate = stall<void>();
    const { read, requests } = await countingReads(() => gate.promise);
    const { internals, kas, chain, updateOnChain } = await bootMember();
    const root = updateOnChain(7n, { label: 'B', assertionVersion: 2n });
    await internals.handleKAUpdatedNudge(kas[0]!.kaId, root, ctx);
    const latest = vi.spyOn(chain, 'getLatestMerkleRoot').mockImplementationOnce((id: bigint, options?: { signal?: AbortSignal }) => read(id, options?.signal));
    try {
      await internals.startVmRefreshWorker(CG, CG, () => true);
      expect(requests).toHaveLength(1);
      vi.setSystemTime(internals.vmRefreshQueue.snapshot()[0]!.nextAttemptAt);
      await internals.startVmRefreshWorker(CG, CG, () => true);
      expect(internals.vmRefreshQueue.pressure().graphs[0]?.nextRetry?.reason).toBe('capacity');
      expect(latest).toHaveBeenCalledOnce();
      expect(requests).toHaveLength(1);
    } finally { gate.resolve(); }
    await new Promise(resolve => setImmediate(resolve));
    vi.setSystemTime(internals.vmRefreshQueue.snapshot()[0]!.nextAttemptAt);
    await internals.startVmRefreshWorker(CG, CG, () => true);
    expect(latest).toHaveBeenCalledTimes(2);
    expect(internals.vmRefreshQueue.size).toBe(0);
  });

  it('keeps detached reads charged across retries until a physical slot drains', async () => {
    const { stall, bootMember, overrideRefreshBound } = refreshFixture();
    vi.useFakeTimers({ toFake: ['Date'] });
    overrideRefreshBound('VM_REFRESH_CHAIN_READ_TIMEOUT_MS', 100);
    const { internals, kas, chain, updateOnChain } = await bootMember();
    const root = updateOnChain(7n, { label: 'B', assertionVersion: 2n });
    await internals.handleKAUpdatedNudge(kas[0]!.kaId, root, ctx);
    const { promise: stalled, resolve } = stall<typeof root>();
    const release = () => resolve(root);
    const read = vi.spyOn(chain, 'getLatestMerkleRoot').mockImplementationOnce(() => stalled);
    for (let run = 1; run <= 3; run++) {
      await internals.startVmRefreshWorker(CG, CG, () => true);
      const [pending] = internals.vmRefreshQueue.snapshot();
      expect(pending!.failures).toBe(1);
      if (run === 3) expect(pending!.nextAttemptAt).toBe(Date.now() + 60_000);
      vi.setSystemTime(pending!.nextAttemptAt);
    }
    expect(read).toHaveBeenCalledTimes(1);
    const lifetime = internals.workLifetime;
    lifetime.close();
    let drained = false;
    const closing = lifetime.drain().then(() => { drained = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(drained).toBe(false);
    release();
    await closing;
    lifetime.open();
    await internals.startVmRefreshWorker(CG, CG, () => true, lifetime.signal);
    expect(read).toHaveBeenCalledTimes(2);
    expect(internals.vmRefreshQueue.size).toBe(0);
  });

  it('aborts a proof sibling and returns capacity after prompt lookup failure without closing the agent', async () => {
    const { stall, bootMember } = refreshFixture();
    const { internals, kas, chain, updateOnChain } = await bootMember();
    const root = updateOnChain(7n, { label: 'B', assertionVersion: 2n });
    await internals.handleKAUpdatedNudge(kas[0]!.kaId, root, ctx);
    const sibling = stall<never>();
    const aborted = vi.fn(() => sibling.reject(new Error('shutdown')));
    vi.spyOn(chain, 'readKnowledgeAssetVersionSnapshot').mockImplementationOnce(() => {
      activeRpcRequestAbortSignal()!.addEventListener('abort', aborted, { once: true });
      return sibling.promise;
    });
    vi.spyOn(chain, 'getKAContextGraphId').mockRejectedValueOnce(new Error('slot lookup failed'));
    try {
      await internals.startVmRefreshWorker(CG, CG, () => true);
      expect(internals.vmRefreshQueue.pressure().graphs[0]?.nextRetry?.reason).toBe('failed');
      expect(aborted).toHaveBeenCalledOnce();
      await internals.workLifetime.drain();
      vi.setSystemTime(internals.vmRefreshQueue.snapshot()[0]!.nextAttemptAt);
      await internals.startVmRefreshWorker(CG, CG, () => true);
      expect(internals.vmRefreshQueue.size).toBe(0);
    } finally { sibling.reject(new Error('retired')); }
  });

  it('retires unfinished physical work when the fixture closes before explicit release', async () => {
    const { registerAgent, close, stall } = refreshFixture();
    const agent = registerAgent(await DKGAgent.create({
      name: 'EarlyClose', listenHost: '127.0.0.1', chainAdapter: new MockChainAdapter(),
    }));
    await agent.start();
    const lifetime = Reflect.get(agent, 'workLifetime');
    const waiting = stall<never>();
    const operation = lifetime.start(() => waiting.promise).catch(() => {});
    expect(lifetime.physicalRuns.size).toBeGreaterThan(0);
    await close();
    await operation;
    expect(lifetime.physicalRuns.size).toBe(0);
  });

  it('cancels real peer preparation but keeps a directory query charged through agent shutdown', async () => {
    const { registerAgent, stall } = refreshFixture();
    const agent = registerAgent(await DKGAgent.create({
      name: 'DirectoryRetirement', listenHost: '127.0.0.1', chainAdapter: new MockChainAdapter(),
    }));
    await agent.start();
    const peer = 'directory-retirement-probe';
    const entered = stall<void>();
    const store = new OxigraphWorkerStore();
    const worker = Reflect.get(store, 'worker') as import('node:worker_threads').Worker;
    const send = worker.postMessage.bind(worker);
    let release!: () => void;
    const post = vi.spyOn(worker, 'postMessage').mockImplementationOnce(message => {
      release = () => send(message);
      entered.resolve();
    });
    const engine = Reflect.get(agent.discovery, 'engine') as import('@origintrail-official/dkg-query').QueryEngine;
    const original = engine.query.bind(engine);
    let directorySignal: AbortSignal | undefined;
    const query = vi.spyOn(engine, 'query').mockImplementation((text, options) => {
      if (!text.includes(peer)) return original(text, options);
      directorySignal = options?.signal;
      return store.query(text, { signal: directorySignal }).then(() => ({ bindings: [] }));
    });
    const attempts = Reflect.get(agent, 'vmRefreshAttempts') as import('../src/vm-refresh-work.js').VmRefreshWork;
    const controller = new AbortController();
    const prepare = attempts.run('asset', 'directory preparation', controller.signal, signal =>
      agent.peerResolver.resolve(peer, { skipDht: true, signal }));
    const closeStore = vi.spyOn(Reflect.get(agent, 'store'), 'close');
    const stopNode = vi.spyOn(Reflect.get(agent, 'node'), 'stop');
    const originalTimeout = DKGAgentBase.VM_RECONCILE_SHUTDOWN_TIMEOUT_MS;
    Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_SHUTDOWN_TIMEOUT_MS', { configurable: true, value: 30 });
    try {
      await entered.promise;
      expect(directorySignal?.aborted).toBe(false);
      controller.abort(new Error('stop preparing'));
      await expect(prepare).rejects.toThrow();
      expect(directorySignal?.aborted).toBe(true);
      await new Promise(resolve => setImmediate(resolve));
      await expect(attempts.run('asset', 'next refresh', undefined, async () => 1)).rejects.toThrow(/capacity/);
      await expect(agent.stop()).rejects.toBeInstanceOf(VmReconcileShutdownTimeoutError);
      expect(closeStore).not.toHaveBeenCalled();
      expect(stopNode).not.toHaveBeenCalled();
      release();
      Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_SHUTDOWN_TIMEOUT_MS', { configurable: true, value: originalTimeout });
      await agent.stop();
      expect(closeStore).toHaveBeenCalledOnce();
      expect(stopNode).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_SHUTDOWN_TIMEOUT_MS', { configurable: true, value: originalTimeout });
      post.mockRestore(); query.mockRestore(); await store.close();
    }
  }, 10_000);

  it('cancels a pending fallback negotiation before the agent drains pooled sends', async () => {
    const { registerAgent, stall } = refreshFixture();
    const agent = registerAgent(await DKGAgent.create({
      name: 'PendingFallback', listenHost: '127.0.0.1', chainAdapter: new MockChainAdapter(),
    }));
    await agent.start();
    const lifetime = Reflect.get(agent, 'workLifetime');
    const pending = stall<never>(), entered = stall<AbortSignal>();
    const router = Reflect.get(agent, 'router');
    const transport = Reflect.get(router, 'node').libp2p;
    const dial = vi.spyOn(transport, 'dialProtocol').mockRejectedValue(new Error('no addresses'));
    const live = vi.spyOn(transport, 'getConnections').mockReturnValue([{
      status: 'open', remotePeer: { toString: () => 'peer' },
      newStream: async (_id: string, options: { signal: AbortSignal }) => {
        const { signal } = options;
        entered.resolve(signal);
        signal.addEventListener('abort', () => pending.reject(signal.reason), { once: true });
        return pending.promise;
      },
    }]);
    router.enablePooling('test', {
      protocolId: '/dkg/retirement-test/1', primePeer: async () => {}, openTimeoutMs: 60_000,
      peerIdFromString: (id: string) => id, idleTimeoutMs: 0, keepaliveIntervalMs: 0,
    });
    const openingSignal = Reflect.get(router, 'openingSignal');
    const pool: MessageStreamPool = Reflect.get(router, 'pooledByLogical').get('test').pool;
    const send = lifetime.start(() => pool.send('peer', Uint8Array.of(1)));
    const failed = expect(send).rejects.toThrow();
    const signal = await entered.promise;
    expect(signal.aborted).toBe(false);
    expect(dial).toHaveBeenCalled();
    live.mockRestore();
    dial.mockRestore();
    await agent.stop();
    expect(signal.aborted).toBe(true);
    await failed;
    expect(lifetime.physicalRuns.size).toBe(0);
    await agent.start();
    const restarted = Reflect.get(Reflect.get(agent, 'router'), 'openingSignal');
    expect(restarted).not.toBe(openingSignal);
    expect(restarted.aborted).toBe(false);
  });

  it('immediately uses the only free read slot for a same-root version snapshot', async () => {
    const { stall, bootMember, overrideRefreshBound } = refreshFixture();
    vi.useFakeTimers({ toFake: ['Date'] });
    overrideRefreshBound('VM_REFRESH_CHAIN_READ_TIMEOUT_MS', 150);
    const { internals, kas, chain, updateOnChain, view, snapshotReads } = await bootMember({ kaNumbers: [7n, 8n] });
    const pending = stall<Uint8Array>();
    vi.spyOn(chain, 'getLatestMerkleRoot').mockImplementationOnce(() => pending.promise);
    const publish = async (index: number) => {
      const ka = kas[index]!;
      const root = updateOnChain(ka.kaNumber, { label: 'B', assertionVersion: 2n });
      await internals.handleKAUpdatedNudge(ka.kaId, root, ctx);
      await internals.startVmRefreshWorker(CG, CG, () => true);
    };
    try {
      await publish(0);
      view.laggingRoot = true;
      await publish(1);
      expect(snapshotReads.calls[0]?.[0]).toBe(kas[1]!.kaId);
      expect(await localVersion(internals.store, kas[1]!.ual)).toBe('2');
      expect(internals.vmRefreshQueue.snapshot().map(row => row.ual)).toEqual([kas[0]!.ual]);
      await new Promise(resolve => setImmediate(resolve));
      expect(internals.workLifetime.physicalRuns.size).toBeGreaterThan(0);
    } finally { pending.resolve(new Uint8Array(32)); }
    await internals.workLifetime.drain();
  });

  it('resumes the pinned check once a fallback aggregate frees the only available slot', async () => {
    const { stall, bootMember, overrideRefreshBound } = refreshFixture();
    vi.useFakeTimers({ toFake: ['Date'] });
    overrideRefreshBound('VM_REFRESH_CHAIN_READ_TIMEOUT_MS', 300);
    const pending = stall<Uint8Array>();
    const aggregate = stall<void>();
    const { read } = await countingReads(() => withRpcRequestTimeout(100, 'late aggregate', () => aggregate.promise));
    const { internals, kas, chain, updateOnChain, snapshotReads } = await bootMember({ kaNumbers: [7n, 8n] });
    const first = kas[0]!;
    const second = kas[1]!;
    const old = await chain.getLatestMerkleRoot(second.kaId);
    const latest = vi.spyOn(chain, 'getLatestMerkleRoot').mockImplementationOnce(() => pending.promise)
      .mockImplementationOnce(async (id, options?: { signal?: AbortSignal }) => {
        await read(id, options?.signal);
        return old;
      });
    try {
      for (const ka of [first, second]) {
        await internals.handleKAUpdatedNudge(ka.kaId, updateOnChain(ka.kaNumber, { label: 'B', assertionVersion: 2n }), ctx);
        await internals.startVmRefreshWorker(CG, CG, () => true);
      }
      expect(snapshotReads.calls).toHaveLength(0);
      expect(internals.vmRefreshQueue.size).toBe(2);
      aggregate.resolve();
      await new Promise(resolve => setImmediate(resolve));
      vi.setSystemTime(internals.vmRefreshQueue.snapshot().find(row => row.ual === second.ual)!.nextAttemptAt);
      await internals.startVmRefreshWorker(CG, CG, () => true);
      expect(snapshotReads.calls[0]?.[0]).toBe(second.kaId);
      expect(latest.mock.calls.filter(([id]) => id === second.kaId)).toHaveLength(1);
      expect(await localVersion(internals.store, second.ual)).toBe('2');
      expect(internals.vmRefreshQueue.snapshot().map(row => row.ual)).toEqual([first.ual]);
    } finally { aggregate.resolve(); pending.resolve(new Uint8Array(32)); }
    await internals.workLifetime.drain();
  });

  it.each(['the local copy changed', 'a newer update came'])('reads the live root again after a deferral when %s', async change => {
    const { stall, bootMember } = refreshFixture();
    vi.useFakeTimers({ toFake: ['Date'] });
    const { internals, kas, chain, updateOnChain, view, rootReads, snapshotReads } = await bootMember();
    const ka = kas[0]!;
    const versionB = { label: 'B', assertionVersion: 2n };
    const busy = stall<void>();
    const reads: VmRefreshWork = Reflect.get(internals, 'vmRefreshReads');
    // One slot is taken, and the live read keeps the other: none is left for the pinned check.
    const other = reads.run('other', 'other read', undefined, () => busy.promise);
    const latest = vi.spyOn(chain, 'getLatestMerkleRoot').mockImplementationOnce(async (id) => {
      trackPhysical(busy.promise);
      return rootReads(id);
    });
    view.laggingRoot = true;
    await internals.handleKAUpdatedNudge(ka.kaId, updateOnChain(7n, versionB), ctx, nudgeOptions({ blockNumber: 100, logIndex: 0 }));
    await internals.startVmRefreshWorker(CG, CG, () => true);
    expect(internals.vmRefreshQueue.pressure().graphs[0]?.nextRetry).toMatchObject({ reason: 'capacity', failures: 0 });
    expect(latest).toHaveBeenCalledTimes(1);
    expect(snapshotReads.calls).toHaveLength(0);
    busy.resolve();
    await other;
    await new Promise(resolve => setImmediate(resolve));
    view.laggingRoot = false;
    view.blockNumber = 101;

    const rootC = updateOnChain(7n, { label: 'C', assertionVersion: 3n });
    if (change === 'the local copy changed') await materialize(internals.store, ka.ual, ka.kaId, versionB);
    else await internals.handleKAUpdatedNudge(ka.kaId, rootC, ctx, nudgeOptions({ blockNumber: 101, logIndex: 0 }));
    vi.setSystemTime(Math.max(Date.now(), internals.vmRefreshQueue.snapshot()[0]!.nextAttemptAt));
    await internals.startVmRefreshWorker(CG, CG, () => true);

    expect(latest).toHaveBeenCalledTimes(2);
    expect(await localRootHex(internals.store, ka.ual)).toBe(ethers.hexlify(rootC));
    expect(internals.vmRefreshQueue.size).toBe(0);
  });

  it('checks the same root version after direct fallback while its aggregate still drains', async () => {
    const { stall, bootMember } = refreshFixture();
    const gate = stall<void>();
    const { read, requests } = await countingReads(() =>
      withRpcRequestTimeout(100, 'late aggregate', () => gate.promise));
    const { internals, kas, chain, updateOnChain, snapshotReads } = await bootMember();
    const local = await chain.getLatestMerkleRoot(kas[0]!.kaId);
    const root = updateOnChain(7n, { label: 'B', assertionVersion: 2n });
    await internals.handleKAUpdatedNudge(kas[0]!.kaId, root, ctx);
    vi.spyOn(chain, 'getLatestMerkleRoot').mockImplementationOnce(async (id, options?: { signal?: AbortSignal }) => {
      await read(id, options?.signal);
      return local;
    });
    try {
      await internals.startVmRefreshWorker(CG, CG, () => true);
      expect(requests).toHaveLength(2);
      expect(snapshotReads.calls[0]?.[0]).toBe(kas[0]!.kaId);
      expect(await localVersion(internals.store, kas[0]!.ual)).toBe('2');
      expect(await localRootHex(internals.store, kas[0]!.ual)).toBe(ethers.hexlify(root));
      expect(internals.vmRefreshQueue.size).toBe(0);
      expect(internals.workLifetime.physicalRuns.size).toBeGreaterThan(0);
    } finally { gate.resolve(); }
    await internals.workLifetime.drain();
  });
});
