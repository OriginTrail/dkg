import { expect, it, vi } from 'vitest';
import { createOperationContext } from '@origintrail-official/dkg-core';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGAgent } from '../src/index.js';
import { LifecycleSyncMethods } from '../src/dkg-agent-lifecycle.js';
import { createSyncWorkAdmission, type SyncWorkAdmission } from '../src/sync/work-admission.js';
import type { SyncPageResult } from '../src/sync/requester/page-fetch.js';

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
    const round = vi.spyOn(agent, 'runGraphOwnedDurableRecoveryRound');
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
