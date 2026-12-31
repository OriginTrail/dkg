import { afterEach, expect, it, vi } from 'vitest';
import { createOperationContext } from '@origintrail-official/dkg-core';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGAgent } from '../src/index.js';
import { LifecycleSyncMethods } from '../src/dkg-agent-lifecycle.js';
import * as recoveryGraph from '../src/durable-recovery-graph.js';
import { createIncompleteDurableSyncResult } from '../src/sync/durable-progress.js';
import { createSyncWorkAdmission, type SyncWorkAdmission } from '../src/sync/work-admission.js';
import type { SyncPageResult } from '../src/sync/requester/page-fetch.js';

afterEach(() => vi.restoreAllMocks());

it('keeps independently budgeted lifecycle fetches separate and forwards their admission policy', async () => {
  const agent = await DKGAgent.create({
    name: 'BudgetedLifecycleFetch', listenHost: '127.0.0.1',
    chainAdapter: new MockChainAdapter(), rfc64CatalogActivation: { enabled: false },
  });
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const admitted = new Promise<void>(resolve => { started = resolve; });
  const sendToPeer = vi.fn(async () => { started(); await waiting; return new Uint8Array(); });
  Object.defineProperty(agent, 'messenger', { value: { sendToPeer } });
  Object.defineProperty(agent, 'buildSyncRequest', { value: async () => new Uint8Array([1]) });
  const deadline = Date.now() + 60_000;
  const fetch = (workAdmission: SyncWorkAdmission) => LifecycleSyncMethods.prototype.fetchSyncPages.call(
    agent, createOperationContext('sync'), '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M',
    'budget-cg', true, 'snapshot', '', deadline, { workAdmission },
  );
  let first: Promise<SyncPageResult> | undefined;
  let second: Promise<SyncPageResult> | undefined;
  try {
    first = fetch(createSyncWorkAdmission(() => 100));
    await admitted;
    let expired: SyncPageResult | undefined;
    second = fetch(createSyncWorkAdmission(() => 0)).then(result => { expired = result; return result; });
    await vi.waitFor(() => expect(expired).toMatchObject({
      completed: false,
      timedOut: false,
      localYield: true as const,
    }));
    expect(sendToPeer).toHaveBeenCalledTimes(1);
    release();
    expect(await first).toMatchObject({ completed: true });
  } finally {
    release();
    await Promise.allSettled([first, second]);
    await agent.stop();
  }
});

it('keeps numeric snapshot counters on clean public detailed-sync and no-peer catchup results', async () => {
  vi.stubEnv('DKG_DURABLE_SYNC_ENABLED', '0');
  const agent = await DKGAgent.create({
    name: 'CleanSnapshotCounterContract', listenHost: '127.0.0.1',
    chainAdapter: new MockChainAdapter(), rfc64CatalogActivation: { enabled: false },
  });
  try {
    await agent.start();
    const durable = await agent.syncFromPeerDetailed('unused-peer', ['empty-cg']);
    expect(durable).toMatchObject({ notAttempted: 'durable-disabled', insertedTriples: 0, complete: false });
    const candidateProbe = vi.spyOn(agent.networkAdmissionCoordinator, 'ensureAdmitted');
    const admission = vi.spyOn(agent, 'ensurePeerAdmittedForRecovery');
    const connection = vi.spyOn(agent, 'ensurePeerConnected');
    const candidate = '12D3KooWPvHB21rJUKQuPb7sZDCyveJmtsL3PryNN3y99n6hqRNh';
    const recovery = await agent.syncDurableRecoveryContextGraph('empty-cg', {
      candidatePeerIds: [candidate], candidatesAreSyncCapable: true,
    });
    expect(candidateProbe.mock.calls.some(([peer]) => peer === candidate)).toBe(false);
    expect(admission).not.toHaveBeenCalled();
    expect(connection).not.toHaveBeenCalled();
    expect(recovery).toMatchObject({
      outcome: 'no-progress', result: { notAttempted: 'durable-disabled', complete: false }, slices: 0, peerResults: [],
    });
    const detailed = await agent.syncSharedMemoryFromPeerDetailed('unused-peer', ['empty-cg']);
    const catchup = await agent.syncContextGraphFromConnectedPeers('empty-cg', { includeSharedMemory: true });
    expect({
      detailed: detailed.snapshotPlaneIncomplete,
      catchup: catchup.diagnostics?.sharedMemory.snapshotPlaneIncomplete,
    }).toEqual({ detailed: 0, catchup: 0 });
    expect(detailed.notAttempted).toBe('durable-disabled');
    expect(detailed.localYield).toBeUndefined();
    expect(catchup.diagnostics?.sharedMemory.localYield).toBeUndefined();
  } finally {
    await agent.stop();
    vi.unstubAllEnvs();
  }
});

it('skips graph-owned recovery before candidate setup when the catalog refuses legacy sync', async () => {
  vi.stubEnv('DKG_DURABLE_SYNC_ENABLED', '1');
  const agent = await DKGAgent.create({
    name: 'CatalogRecoveryGate', listenHost: '127.0.0.1',
    chainAdapter: new MockChainAdapter(), rfc64CatalogActivation: { enabled: false },
  });
  try {
    await agent.start();
    const catalog = vi.spyOn(agent, 'canUseLegacyDurableSyncForContextGraphV1').mockResolvedValue(false);
    const admit = vi.spyOn(agent, 'ensurePeerAdmittedForRecovery').mockResolvedValue(true);
    const round = vi.spyOn(agent, 'runGraphOwnedRound');
    const candidate = '12D3KooWPvHB21rJUKQuPb7sZDCyveJmtsL3PryNN3y99n6hqRNh';
    const recovery = await agent.syncDurableRecoveryContextGraph('catalog-cg', {
      candidatePeerIds: [candidate], candidatesAreSyncCapable: true, restrictToCandidatePeerIds: true,
    });
    expect(catalog).toHaveBeenCalledWith('catalog-cg');
    expect(recovery).toMatchObject({ outcome: 'no-progress', slices: 0, peerResults: [],
      result: { notAttempted: 'catalog-authoritative', insertedTriples: 0, complete: false } });
    expect(await agent.syncFromPeerDetailed(candidate, ['catalog-cg'])).toMatchObject({
      notAttempted: 'catalog-authoritative', insertedTriples: 0, complete: false,
    });
    expect(await agent.syncFromPeerDetailed(candidate, [])).toMatchObject({ notAttempted: true });
    expect(admit).not.toHaveBeenCalled();
    expect(round).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    await agent.stop();
  }
});

it('lets an approved private member through both durable paths and turns an outsider away before any request', async () => {
  vi.stubEnv('DKG_DURABLE_SYNC_ENABLED', '1');
  const agent = await DKGAgent.create({
    name: 'PrivateMemberDurableGate', listenHost: '127.0.0.1',
    chainAdapter: new MockChainAdapter(), rfc64CatalogActivation: { enabled: false },
  });
  try {
    await agent.start();
    // Only the inputs of the decision are replaced, and the transfers behind it.
    agent.config.rfc64CatalogExecutionPlan = { ...agent.config.rfc64CatalogExecutionPlan, killSwitchActive: false };
    vi.spyOn(agent, 'resolveRfc64CatalogReceiverAuthorityV1').mockReturnValue({ legacySyncAllowed: false } as never);
    vi.spyOn(agent, 'rfc64PrivateRootSwmOnLegacyLaneV1').mockImplementation(async id => id === 'member-cg');
    vi.spyOn(agent, 'ensurePeerAdmittedForRecovery').mockResolvedValue(true);
    vi.spyOn(agent, 'ensurePeerConnected').mockResolvedValue(undefined as never);
    const complete = { ...createIncompleteDurableSyncResult(), complete: true };
    const round = vi.spyOn(agent, 'runGraphOwnedRound').mockResolvedValue({
      result: complete, decision: { strategy: 'legacy' },
    });
    const transfer = vi.spyOn(agent, 'runLegacyDurableSync').mockResolvedValue(complete);
    const candidate = '12D3KooWPvHB21rJUKQuPb7sZDCyveJmtsL3PryNN3y99n6hqRNh';
    const recover = (id: string) => agent.syncDurableRecoveryContextGraph(id, {
      candidatePeerIds: [candidate], candidatesAreSyncCapable: true, restrictToCandidatePeerIds: true,
    });

    expect((await recover('outsider-cg')).result).toMatchObject({ notAttempted: 'catalog-authoritative' });
    expect(await agent.syncFromPeerDetailed(candidate, ['outsider-cg'])).toMatchObject({ notAttempted: 'catalog-authoritative' });
    expect(round).not.toHaveBeenCalled();
    expect(transfer).not.toHaveBeenCalled();

    expect(await recover('member-cg')).toMatchObject({ outcome: 'terminal', slices: 1, peerId: candidate });
    expect((await agent.syncFromPeerDetailed(candidate, ['member-cg'])).notAttempted).toBeUndefined();
    expect(round).toHaveBeenCalledOnce();
    expect(transfer).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllEnvs();
    await agent.stop();
  }
});

it('still runs one graph-owned round for a caller of the agent, and says how far local admission let it go', async () => {
  const agent = await DKGAgent.create({
    name: 'CallersOwnedRound', listenHost: '127.0.0.1', syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 0,
    chainAdapter: new MockChainAdapter(), rfc64CatalogActivation: { enabled: false },
  });
  const ctx = createOperationContext('sync');
  const complete = { ...createIncompleteDurableSyncResult(), complete: true };
  // Only the transfer is replaced: the method, its bindings and the node's admission are the agent's own.
  const transfer = vi.spyOn(recoveryGraph, 'runAdmittedGraphOwnedDurableGraph')
    .mockResolvedValue({ result: complete, decision: { strategy: 'held' } });
  const onWorkStarted = vi.fn();
  const recovery = { meta: { requesterScope: 'durable-recovery-meta:caller' as const }, holdings: {} };
  const round = (signal?: AbortSignal) => agent.runGraphOwnedDurableRecoveryRound({
    ctx, remotePeerId: 'peer', contextGraphId: 'callers-cg', recovery,
    options: { onWorkStarted, signal, source: 'vm-recovery', settlementSliceTimeoutMs: 1_000 },
  });
  let release!: () => void;
  let occupied: Promise<unknown> | undefined;
  try {
    expect(await round()).toEqual({ result: complete, decision: { strategy: 'held' }, admission: 'work-started' });
    expect(onWorkStarted).toHaveBeenCalledOnce();
    expect(transfer).toHaveBeenCalledOnce();
    expect(transfer.mock.calls[0]![0]).toMatchObject({ ctx, remotePeerId: 'peer', contextGraphId: 'callers-cg' });
    expect(transfer.mock.calls[0]![0].host.owner).toBe(agent);
    expect(transfer.mock.calls[0]![0].recovery).toBe(recovery);

    const notStarted = (deferredBackpressure: number) => ({
      result: { complete: false, deferredBackpressure }, decision: { strategy: 'not-started' },
    });
    await new Promise<void>((started) => {
      occupied = agent.runContextGraphSyncWithBackpressure(ctx, 'other-cg', 'durable', 'other transfer',
        () => { started(); return new Promise<void>(resolve => { release = resolve; }); }, { source: 'on-connect' });
    });
    // Each round has a boundary of its own: the first one's start does not hide that this one was put off.
    expect(await round()).toMatchObject({ ...notStarted(1), admission: 'local-admission-deferred' });
    expect(await round(AbortSignal.abort())).toMatchObject({ ...notStarted(0), admission: 'not-started' });
    expect(onWorkStarted).toHaveBeenCalledOnce();
    expect(transfer).toHaveBeenCalledOnce();

    release();
    await occupied;
    transfer.mockRejectedValueOnce(new Error('the transfer broke off'));
    await expect(round()).rejects.toThrow('the transfer broke off');
    expect(onWorkStarted).toHaveBeenCalledTimes(2);
    const [first, last] = transfer.mock.calls.map(([request]) => request);
    expect(last!.host).not.toBe(first!.host);
    expect(last!.authority).not.toBe(first!.authority);
  } finally {
    release?.();
    await Promise.allSettled([occupied]);
    await agent.stop();
  }
});
