import { describe, expect, it, vi } from 'vitest';
import { resolveContextGraphSubscriptionAdmission, resolveContextGraphReadAuthorityDecision, type ContextGraphSubscriptionAdmissionInput } from '../src/context-graph-read-authority.js';
import { projectRegisteredPublicMetadataAuthority, readRegisteredPublicMetadataAuthority } from '../src/registered-public-metadata-authority.js';
import { Rfc64MetaBootstrapMethods } from '../src/dkg-agent-rfc64-meta-bootstrap.js';
import { LifecycleSyncMethods } from '../src/dkg-agent-lifecycle.js';
import { MemorySyncCheckpointStore } from '../src/sync/checkpoint/state.js';
import { createIncompleteDurableSyncResult } from '../src/sync/durable-progress.js';
import type { RegisteredContextGraphAuthority } from '../src/registered-context-graph-authority.js';
import type { DKGAgent } from '../src/dkg-agent.js';

function readInput(authority: RegisteredContextGraphAuthority): ContextGraphSubscriptionAdmissionInput {
  return {
    subscriptionProvenance: 'local-create', contextGraphId: 'catchup-authority', allowSubscriptionFallback: false, isSystemContextGraph: false,
    getPeerId: () => 'self', getAllowedPeers: async () => null, getRegisteredAuthority: vi.fn(async () => authority),
    isAgentAllowed: () => true, hasLocalAgentInRoster: () => true, resolveRfc64PrivateRoster: () => undefined,
    hasAcceptedRfc64PublicPolicy: false, isPendingMetadata: false, isPrivateLocalGraph: async () => false,
    getLocalAgentGate: async () => null, getLegacyParticipants: async () => null,
    hasLegacySubscription: false, getLocalIdentityId: async () => 0n,
  };
}

describe('canonical catch-up metadata evidence', () => {
  it('projects evidence from the same registered-public read, with no diagnostic-string reconstruction', async () => {
    const input = readInput({ kind: 'public', onChainId: 7n });
    const resolution = await resolveContextGraphSubscriptionAdmission(input);
    expect(input.getRegisteredAuthority).toHaveBeenCalledOnce();
    expect(resolution.outcome).toBe('allowed');
    expect(readRegisteredPublicMetadataAuthority(resolution.metadataAuthority))
      .toEqual({ contextGraphId: input.contextGraphId, onChainId: '7' });
    expect(readRegisteredPublicMetadataAuthority({ contextGraphId: input.contextGraphId, onChainId: '7' })).toBeUndefined();
    expect(readRegisteredPublicMetadataAuthority(structuredClone(resolution.metadataAuthority))).toBeUndefined();
    expect(readRegisteredPublicMetadataAuthority({ ...resolution.metadataAuthority })).toBeUndefined();
  });

  it('keeps ordinary read compatibility at the owner and forwards the exact admission evidence', async () => {
    const input = readInput({ kind: 'public', onChainId: 7n });
    const admission = await resolveContextGraphSubscriptionAdmission(input);
    const bootstrap = vi.fn<DKGAgent['bootstrapRfc64CatalogContextGraphMetadataFromPeersV1']>(async () => 'not-found' as const);
    const agent = { bootstrapRfc64CatalogContextGraphMetadataFromPeersV1: bootstrap } as unknown as DKGAgent;
    await Rfc64MetaBootstrapMethods.prototype.prepareContextGraphCatchupMetadata.call(agent, input.contextGraphId, admission);
    expect(bootstrap.mock.calls[0]?.[2]).toBe(admission.metadataAuthority);
    expect(input.getRegisteredAuthority).toHaveBeenCalledOnce();
    expect(await resolveContextGraphReadAuthorityDecision(input)).toEqual({
      outcome: 'allowed', source: 'registered-chain', reason: 'chain-public', onChainId: 7n,
      metadataBootstrap: 'eligible', grantScope: 'public',
    });
  });

  it.each([
    { kind: 'private', onChainId: 7n, participantAgents: ['member'] },
    { kind: 'unavailable', reason: 'chain-name-binding-unavailable' },
    { kind: 'unregistered' },
  ] satisfies RegisteredContextGraphAuthority[])('does not project public evidence from $kind', async authority => {
    const resolution = await resolveContextGraphSubscriptionAdmission(readInput(authority));
    expect(resolution.metadataAuthority).toBeUndefined();
  });

  it('keeps unsigned remote public metadata out of subscription admission while retaining local-create admission', async () => {
    const input = readInput({ kind: 'unregistered' });
    expect((await resolveContextGraphSubscriptionAdmission({ ...input, subscriptionProvenance: 'remote' })))
      .toMatchObject({ outcome: 'unavailable', reason: 'remote-local-authority-unaccepted' });
    expect((await resolveContextGraphSubscriptionAdmission({ ...input, subscriptionProvenance: 'local-create' })))
      .toMatchObject({ outcome: 'allowed', reason: 'local-public' });
    const remoteInput = { ...input, subscriptionProvenance: 'remote' as const };
    const ordinary = await resolveContextGraphReadAuthorityDecision(input);
    expect(ordinary).toMatchObject({ outcome: 'allowed', reason: 'local-public' });
    expect(await resolveContextGraphReadAuthorityDecision(remoteInput)).toEqual(ordinary);
    expect(await resolveContextGraphSubscriptionAdmission(remoteInput))
      .toMatchObject({ outcome: 'unavailable', reason: 'remote-local-authority-unaccepted' });
  });

  it.each([
    { outcome: 'allowed', grantScope: 'caller', source: 'registered-chain', reason: 'member', metadataBootstrap: 'eligible' },
    { outcome: 'unavailable', dependency: 'chain', source: 'registered-chain', reason: 'offline', metadataBootstrap: 'eligible' },
  ] as const)('keeps explicit $outcome private/unavailable preparation closed even if an older public policy exists', async decision => {
    const bootstrap = vi.fn();
    const agent = { bootstrapRfc64CatalogContextGraphMetadataFromPeersV1: bootstrap } as unknown as DKGAgent;
    expect(await Rfc64MetaBootstrapMethods.prototype.prepareContextGraphCatchupMetadata.call(agent, 'cg', decision))
      .toBe('no-accepted-public-policy');
    expect(bootstrap).not.toHaveBeenCalled();
  });

  it.each([true, false].flatMap(verifiedAlias => [true, false].map(authentic => ({ verifiedAlias, authentic }))))(
    'forwards evidence unchanged for bootstrap validation (verified=$verifiedAlias authentic=$authentic)', async ({ verifiedAlias, authentic }) => {
      const issued = projectRegisteredPublicMetadataAuthority('name-hash', { kind: 'public', onChainId: 9n });
      const evidence = authentic ? issued : structuredClone(issued);
      const bootstrap = vi.fn<DKGAgent['bootstrapRfc64CatalogContextGraphMetadataFromPeersV1']>(async () => 'not-found' as const);
      const resolveAlias = vi.fn((id: string) => verifiedAlias && id === 'name-hash' ? 'cleartext' : null);
      const agent = { bootstrapRfc64CatalogContextGraphMetadataFromPeersV1: bootstrap,
        resolveContextGraphIdAlias: resolveAlias } as unknown as DKGAgent;
      await Rfc64MetaBootstrapMethods.prototype.prepareContextGraphCatchupMetadata.call(agent, 'cleartext', {
        outcome: 'allowed', grantScope: 'public', source: 'registered-chain', reason: 'chain-public',
        metadataBootstrap: 'eligible', metadataAuthority: evidence, registration: 'registered', onChainId: 9n,
      });
      const passed = readRegisteredPublicMetadataAuthority(bootstrap.mock.calls[0]?.[2]);
      expect(passed).toEqual(authentic ? { contextGraphId: 'name-hash', onChainId: '9' } : undefined);
      expect(bootstrap.mock.calls[0]?.[2]).toBe(evidence);
      expect(resolveAlias).not.toHaveBeenCalled();
    });

  it('coalesces direct and prepared alias evidence with equivalent cleartext authority', async () => {
    const hash = 'name-hash'; const graph = 'cleartext';
    const evidence = projectRegisteredPublicMetadataAuthority(hash, { kind: 'public', onChainId: 9n });
    const canonical = projectRegisteredPublicMetadataAuthority(graph, { kind: 'public', onChainId: 9n });
    let release!: (value: 'not-found') => void;
    const run = vi.fn(() => new Promise<'not-found'>(resolve => { release = resolve; }));
    const agent = Object.assign(Object.create(Rfc64MetaBootstrapMethods.prototype), {
      resolveContextGraphIdAlias: (id: string) => id === hash ? graph : undefined,
      runRfc64CatalogContextGraphMetadataBootstrapV1: run,
    }) as DKGAgent;
    const direct = agent.bootstrapRfc64CatalogContextGraphMetadataFromPeersV1(graph, undefined, evidence);
    const prepared = agent.prepareContextGraphCatchupMetadata(graph, { outcome: 'allowed', grantScope: 'public',
      source: 'registered-chain', reason: 'chain-public', metadataBootstrap: 'eligible', metadataAuthority: evidence });
    const normalized = agent.bootstrapRfc64CatalogContextGraphMetadataFromPeersV1(graph, undefined, canonical);
    expect(prepared).toBe(direct); expect(normalized).toBe(direct); expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith(graph, undefined, { contextGraphId: graph, onChainId: '9' });
    release('not-found'); await direct;
  });

  it('rejects persisted or forged evidence at the process-local boundary', () => {
    const proof = projectRegisteredPublicMetadataAuthority('graph-a', { kind: 'public', onChainId: 9n });
    expect(readRegisteredPublicMetadataAuthority(JSON.parse(JSON.stringify(proof)))).toBeUndefined();
  });
});

function durableHost(legacy: boolean, privateMember: boolean) {
  const policy = vi.fn(() => ({ legacySyncAllowed: legacy }));
  const membership = vi.fn(async () => privateMember);
  const result = createIncompleteDurableSyncResult();
  const physical = vi.fn(async () => result);
  const round = vi.fn(async () => ({ result, decision: { strategy: 'legacy' }, admission: 'admitted' }));
  const host = Object.assign(Object.create(LifecycleSyncMethods.prototype), {
    config: { rfc64CatalogExecutionPlan: { killSwitchActive: false }, syncContextGraphs: ['cg'] },
    store: {}, started: true, log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    node: { stopSignal: undefined, libp2p: { getConnections: () => [] } },
    syncCheckpoints: new MemorySyncCheckpointStore(),
    networkAdmissionCoordinator: { ensureAdmitted: async () => true, isProbeBackedOff: () => false },
    resolvePreferredSyncPeerId: async () => undefined, ensurePeerConnected: async () => {},
    primeCatchupConnections: async () => {}, ensurePeerAdmittedForRecovery: async () => true,
    isPrivateContextGraph: async () => privateMember, selectCatchupPeers: (peers: unknown[]) => peers,
    waitForSyncProtocol: async () => true,
    resolveRfc64CatalogReceiverAuthorityV1: policy, rfc64PrivateRootSwmOnLegacyLaneV1: membership,
    runLegacyDurableSync: physical, runGraphOwnedDurableRecoveryRound: round,
  }) as DKGAgent;
  return { host, policy, membership, physical, round };
}

function catchup(host: DKGAgent, peer: string, graph: string, mode: 'ordinary' | 'recovery') {
  return mode === 'ordinary'
    ? host.attemptDurableSyncFromPeer(peer, [graph])
    : host.syncDurableRecoveryContextGraph(graph, { candidatePeerIds: [peer], candidatesAreSyncCapable: true });
}

describe('agent-owned durable catch-up admission', () => {
  it('reports catalog refusal before recovery can exit for lack of admitted peers', async () => {
    const f = durableHost(false, false);
    const admission = vi.fn(async () => false);
    Reflect.set(f.host, 'ensurePeerAdmittedForRecovery', admission);
    expect(await catchup(f.host, 'peer', 'cg', 'recovery'))
      .toMatchObject({ kind: 'not-attempted', reason: 'catalog-authoritative', slices: 0 });
    expect(admission).not.toHaveBeenCalled();
    expect(f.policy).toHaveBeenCalledOnce();
    expect(f.physical).not.toHaveBeenCalled(); expect(f.round).not.toHaveBeenCalled();
  });

  it.each(['ordinary', 'recovery'] as const)('%s refuses the catalog lane without physical sync, using one canonical decision', async mode => {
    const f = durableHost(false, false);
    const attempt = await catchup(f.host, 'peer', 'cg', mode);
    expect(attempt).toMatchObject({ kind: 'not-attempted', reason: 'catalog-authoritative' });
    expect(f.policy).toHaveBeenCalledOnce();
    expect(f.membership).toHaveBeenCalledOnce();
    expect(f.physical).not.toHaveBeenCalled(); expect(f.round).not.toHaveBeenCalled();
  });

  it.each(['ordinary', 'recovery'] as const)('%s preserves the approved private member lane and distinguishes an empty attempt', async mode => {
    const f = durableHost(false, true);
    expect(await catchup(f.host, 'peer', 'cg', mode)).toMatchObject({ kind: 'attempted', result: { complete: false } });
    expect(f.policy).toHaveBeenCalledTimes(mode === 'recovery' ? 2 : 1);
    expect(f.membership).toHaveBeenCalledTimes(mode === 'recovery' ? 2 : 1);
    expect(mode === 'ordinary' ? f.physical : f.round).toHaveBeenCalledOnce();
  });

  it.each(['ordinary', 'recovery'] as const)('%s preserves catalog refusal with the legacy global switch disabled', async mode => {
    const f = durableHost(false, false);
    Reflect.get(f.host, 'config').durableSyncEnabled = false;
    expect(await catchup(f.host, 'peer', 'cg', mode)).toMatchObject({ kind: 'not-attempted', reason: 'catalog-authoritative' });
    expect(f.policy).toHaveBeenCalledOnce();
  });

  it.each(['primeCatchupConnections', 'ensurePeerAdmittedForRecovery'] as const)(
    'refuses the first physical recovery action when catalog authority activates during %s', async hook => {
      const f = durableHost(true, false);
      Reflect.set(f.host, hook, async () => {
        await Promise.resolve();
        f.policy.mockReturnValue({ legacySyncAllowed: false });
        return true;
      });
      expect(await catchup(f.host, 'peer', 'cg', 'recovery'))
        .toMatchObject({ kind: 'not-attempted', reason: 'catalog-authoritative', slices: 0 });
      expect(f.policy).toHaveBeenCalledTimes(2);
      expect(f.round).not.toHaveBeenCalled(); expect(f.physical).not.toHaveBeenCalled();
    },
  );

  it('supersedes a queued legacy deferral immediately when catalog authority activates', async () => {
    const f = durableHost(true, false);
    f.round.mockResolvedValueOnce({ result: { ...createIncompleteDurableSyncResult(), deferredBackpressure: 1 },
      decision: { strategy: 'not-started' }, admission: 'local-admission-deferred' });
    expect(await catchup(f.host, 'peer', 'cg', 'recovery')).toMatchObject({ kind: 'attempted', result: { deferredBackpressure: 1 } });
    f.policy.mockReturnValue({ legacySyncAllowed: false });
    const [refused, joined] = await Promise.all([catchup(f.host, 'peer', 'cg', 'recovery'), catchup(f.host, 'peer', 'cg', 'recovery')]);
    expect(joined).toEqual(refused);
    expect(refused).toMatchObject({ kind: 'not-attempted', reason: 'catalog-authoritative' });
    expect(refused.result.deferredBackpressure ?? 0).toBe(0);
    expect(f.policy).toHaveBeenCalledTimes(3); expect(f.round).toHaveBeenCalledOnce();
    // Retirement removed the obsolete turn, so reactivation is not held by it.
    f.policy.mockReturnValue({ legacySyncAllowed: true });
    await catchup(f.host, 'peer', 'cg', 'recovery');
    expect(f.round).toHaveBeenCalledTimes(2);
  });

  it('keeps attempted classification when catalog authority refuses a later action', async () => {
    const f = durableHost(false, false);
    f.policy.mockReturnValueOnce({ legacySyncAllowed: true }).mockReturnValueOnce({ legacySyncAllowed: true });
    Reflect.get(f.host, 'node').libp2p.getConnections = () => [{ remotePeer: { toString: () => 'second-peer' } }];
    const result = await catchup(f.host, 'peer', 'cg', 'recovery');
    expect(result).toMatchObject({ kind: 'attempted', slices: 1 });
    expect(result).not.toHaveProperty('reason');
    expect(f.policy).toHaveBeenCalledTimes(3); expect(f.round).toHaveBeenCalledOnce();
  });

  it('shares the graph owner refusal with concurrent recovery callers', async () => {
    const f = durableHost(false, false);
    const results = await Promise.all([catchup(f.host, 'peer', 'cg', 'recovery'), catchup(f.host, 'peer', 'cg', 'recovery')]);
    expect(results.map(result => result.kind)).toEqual(['not-attempted', 'not-attempted']);
    expect(f.policy).toHaveBeenCalledOnce();
  });
});
