// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { DKG_ONTOLOGY, SYSTEM_CONTEXT_GRAPHS, contextGraphDataGraphUri, contextGraphDataUri, contextGraphMetaGraphUri } from '@origintrail-official/dkg-core';
import { generateAssertionCreatedMetadata } from '@origintrail-official/dkg-publisher';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { ContextGraphMetaProjection } from '../src/context-graph-meta-projection.js';
import { ContextGraphMethods } from '../../chain/src/evm-adapter-context-graph.js';
import { EvmContextGraphNameHashResolver } from '../../chain/src/evm-context-graph-name-hash-resolver.js';
import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import { LOCAL_ID, NAME_HASH, selectedFixture } from './context-graph-registration-binding.fixture.js';
import type { DKGAgent } from '../src/dkg-agent.js';
import { ContextGraphResolveMethods } from '../src/dkg-agent-cg-resolve.js';
import { ContextGraphRegistryMethods, resolveRegistryBinding } from '../src/dkg-agent-cg-registry.js';
import { WorkspaceCryptoMethods } from '../src/dkg-agent-crypto.js';
import { JoinRequestMethods } from '../src/dkg-agent-join.js';
import { QueryMethods } from '../src/dkg-agent-query.js';
import { checkCallerReadAccess, observeCallerReadAccess } from '../src/context-graph-read-observation.js';

const caller = '0x' + '22'.repeat(20);
const id = 'read-observation';

it('uses live chain membership on both observations and leaves ordinary reads bounded', async () => {
  const { api, check, live } = replica();
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'numeric-id', onChainId: 22n });
  let observations = 0;
  live.mockImplementation(async (_id: bigint, options: { freshness: string }) => ({
    active: true, accessPolicy: 1,
    participantAgents: options.freshness === 'bounded' || ++observations === 1 ? [caller] : [],
  }));
  const agent = api as unknown as DKGAgent;
  expect(await agent.resolveContextGraphReadAuthority(id, { callerAgentAddress: caller })).toMatchObject({ outcome: 'allowed' });
  expect(await check()).toEqual({ outcome: 'refused' });
  expect(live.mock.calls.map(([, opts]) => opts.freshness)).toEqual(['bounded', 'live', 'live']);
});

it.each(['missing', 'different', 'stalled'])('attributes %s legacy policy evidence to local state', async mode => {
  const controller = new AbortController();
  const agent = {
    resolveCallerReadEvidence: async () => ({
      outcome: 'allowed', source: 'legacy-local', grantScope: 'caller', reason: 'local-agent-allowlist', accessPolicy: 'private',
    }),
    keepsContextGraphLocally: () => true,
    getExplicitAccessPolicy: async () => {
      if (mode === 'stalled') {
        controller.abort();
        return new Promise(() => {});
      }
      return mode === 'missing' ? null : 'public';
    },
  } as unknown as DKGAgent;
  expect(await observeCallerReadAccess(agent, id, caller, controller.signal)).toMatchObject({
    outcome: 'unavailable', source: 'legacy-local', reason: 'local-access-policy-unavailable', dependency: 'local-state',
  });
});

function replica() {
  const lookup = vi.fn<() => Promise<bigint | null>>().mockResolvedValue(null);
  const live = vi.fn().mockResolvedValue({ active: true, accessPolicy: 1, participantAgents: [caller] });
  const api = {
    config: {}, subscribedContextGraphs: new Map(), contextGraphRegistrationsInFlight: new Set<string>(),
    isContextGraphRegistrationInFlight: ContextGraphRegistryMethods.prototype.isContextGraphRegistrationInFlight,
    contextGraphMetaProjection: { peerGateRevision: { read: () => 1 } },
    getCgMeta: async () => ({ allowedAgents: [], participantAgents: [], revokedAgents: [] }),
    chain: {
      resolveContextGraphIdByNameHash: vi.fn().mockResolvedValue(null),
      resolveContextGraphIdsByNameHashes: vi.fn(async ([key]: string[]) => new Map([[key, await lookup()]])),
      getContextGraphLiveAuthority: live,
      getNamedContextGraphLiveAuthority: vi.fn((_slot: bigint, _hash: string, opts: unknown) => live(_slot, opts)),
    },
    resolveContextGraphReadAuthority: QueryMethods.prototype.resolveContextGraphReadAuthority,
    resolveContextGraphRegistrationBinding: vi.fn(),
    discovery: vi.fn().mockResolvedValue({
      kind: 'unregistered', unregisteredEvidence: 'accepted-rfc64-finalized-absence',
    }),
    resolveRegisteredContextGraphAuthority: ContextGraphResolveMethods.prototype.resolveRegisteredContextGraphAuthority,
    resolveCurrentRegisteredAuthority: ContextGraphResolveMethods.prototype.resolveCurrentRegisteredAuthority,
    resolveCallerReadEvidence: QueryMethods.prototype.resolveCallerReadEvidence,
    resolveContextGraphNameHashBindingTarget: () => null,
    contextGraphNameCommitment: ContextGraphResolveMethods.prototype.contextGraphNameCommitment,
    resolveLiveOnChainAccessPolicyState: WorkspaceCryptoMethods.prototype.resolveLiveOnChainAccessPolicyState,
    raceChainPolicyRead: (start: (signal: AbortSignal) => unknown) => start(new AbortController().signal),
    onChainParticipantAgentsCache: new Map(), onChainAccessPolicyCache: new Map(),
    isAgentAddressAllowed: QueryMethods.prototype.isAgentAddressAllowed,
    resolveRfc64PrivateReadRosterV1: vi.fn<() => string[] | undefined>().mockReturnValue([caller]),
    isPrivateContextGraph: async () => false,
    getExplicitAccessPolicy: async () => 'public',
    getContextGraphAllowedPeers: async () => null,
    keepsContextGraphLocally: vi.fn().mockReturnValue(true),
    contextGraphExists: vi.fn().mockResolvedValue(true),
    getOwnCgMetaFacts: vi.fn().mockResolvedValue({ declared: false }),
    store: { hasGraph: vi.fn().mockResolvedValue(false), listGraphsByPrefix: vi.fn().mockResolvedValue([]),
      query: vi.fn().mockResolvedValue({ type: 'bindings', bindings: [] }) },
  };
  const agent = api as unknown as DKGAgent;
  api.resolveContextGraphRegistrationBinding.mockImplementation((graph, options) =>
    resolveRegistryBinding(agent, agent.chain, graph, options, api.discovery));
  const check = (graph = id) => checkCallerReadAccess(agent, graph, caller, new AbortController().signal);
  return { api, check, lookup, live };
}

it('requires same-block authority for named graphs even if separate reads would grant', async () => {
  const { api, check, live, lookup } = replica();
  api.contextGraphNameCommitment = () => NAME_HASH;
  lookup.mockResolvedValue(22n);
  Reflect.deleteProperty(api.chain, 'getNamedContextGraphLiveAuthority');
  expect(await check()).toMatchObject({ outcome: 'unavailable', reason: 'chain-access-policy-unknown' });
  expect(live).not.toHaveBeenCalled();
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'numeric-id', onChainId: 22n });
  expect(await check('22')).toMatchObject({ outcome: 'ok', onChainId: 22n });
});

it.each(['registered', 'rfc64', 'approved-private-replica', 'pending'])('withholds a legacy grant when the second metadata read activates %s', async kind => {
  const { api, check } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  api.discovery.mockResolvedValue({ kind: 'unregistered', unregisteredEvidence: 'local-create' });
  let reads = 0;
  const transport = vi.fn();
  Object.assign(api, {
    isPrivateContextGraph: async () => true, getExplicitAccessPolicy: async () => 'private',
    resolveSwmTransportAuthority: transport,
    getCgMeta: async () => {
      if (++reads === 2) {
        if (kind === 'registered') api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'numeric-id', onChainId: 9n });
        else if (kind === 'rfc64') api.resolveRfc64PrivateReadRosterV1.mockReturnValue([caller]);
        else if (kind === 'pending') api.subscribedContextGraphs.set(id, { pendingMeta: true });
        else api.discovery.mockResolvedValue({ kind: 'unregistered', approvedPrivateReplicaAuthority: { memberAddresses: [caller] } });
      }
      return { allowedAgents: [caller], participantAgents: [], revokedAgents: [] };
    },
  });
  expect(await check()).toMatchObject({ outcome: 'unavailable', reason: 'read-authority-changed' });
  expect(reads).toBe(2);
  expect(transport).not.toHaveBeenCalled();
});

it('never falls back to an unrelated live roster after a named snapshot fails', async () => {
  const { api, check, live, lookup } = replica();
  api.contextGraphNameCommitment = () => NAME_HASH;
  lookup.mockResolvedValue(22n);
  const named = vi.fn().mockRejectedValueOnce(new Error('different fork'))
    .mockResolvedValue({ active: true, accessPolicy: 1, participantAgents: [caller] });
  const roster = vi.fn().mockResolvedValue([caller]);
  Object.assign(api.chain, { getNamedContextGraphLiveAuthority: named, getContextGraphParticipantAgents: roster });
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  expect(named).toHaveBeenCalledWith(22n, NAME_HASH.toLowerCase(), expect.anything());
  named.mockResolvedValueOnce({ active: true, accessPolicy: 1 });
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  expect(roster).not.toHaveBeenCalled();
  named.mockResolvedValueOnce({ active: true, accessPolicy: 0, participantAgents: [] })
    .mockResolvedValueOnce({ active: true, accessPolicy: 0, participantAgents: [] });
  expect(await check()).toMatchObject({ outcome: 'ok', accessPolicy: 'public' });
  expect(await check()).toMatchObject({ outcome: 'ok', authority: 'registered-chain', onChainId: 22n });
  expect(live).not.toHaveBeenCalled();
});

it('does not reuse a cached absence and checks the subscription commitment on each observation', async () => {
  const { api, check, live } = replica();
  const commitment = '0x' + 'ab'.repeat(32);
  api.resolveContextGraphNameHashBindingTarget = vi.fn().mockReturnValue({
    localId: id, subscription: { onChainHash: commitment }, nameHash: commitment,
  });
  const current = api.chain.resolveContextGraphIdsByNameHashes;
  current.mockImplementation(async ([key]) => key === commitment ? new Map([[key, 22n]]) : new Map());
  live.mockResolvedValue({ active: true, accessPolicy: 1, participantAgents: [] });
  expect(await api.chain.resolveContextGraphIdByNameHash(commitment)).toBeNull();
  expect(await check('alias')).toEqual({ outcome: 'refused' });
  expect(api.chain.resolveContextGraphIdByNameHash).toHaveBeenCalledTimes(1);
  expect(current).toHaveBeenCalledWith([commitment], expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(live).toHaveBeenCalledTimes(1);
});

it('uses a fresh registration even when finalized absence alone cannot authorize fallback', async () => {
  const { api, check, lookup } = replica();
  const { agent } = selectedFixture();
  agent.subscribedContextGraphs.clear();
  agent.wireIdToLocalCgId.clear();
  const miss = vi.fn(async () => null);
  Object.assign(agent.chain, {
    contextGraphAuthorityIndexRevisionReader: {
      resolveFinalizedContextGraphIdByNameHash: miss, whenIdle: async () => {},
    },
  });
  api.contextGraphNameCommitment = () => NAME_HASH;
  Object.assign(agent.chain, { resolveContextGraphIdsByNameHashes: api.chain.resolveContextGraphIdsByNameHashes });
  api.resolveContextGraphRegistrationBinding.mockImplementation(agent.resolveContextGraphRegistrationBinding.bind(agent));
  expect(await check(LOCAL_ID)).toMatchObject({ outcome: 'unavailable', reason: 'finalized-name-absence-unaccepted' });
  lookup.mockRejectedValueOnce(new Error('chain offline'));
  expect(await check(LOCAL_ID)).toMatchObject({ outcome: 'unavailable', reason: 'chain-name-binding-unavailable' });
  lookup.mockResolvedValue(37n);
  expect(await check(LOCAL_ID)).toMatchObject({ outcome: 'ok', authority: 'registered-chain', onChainId: 37n });
  expect(miss).toHaveBeenCalled();
});

it('confirms an inactive finalized name at its current slot before classifying liveness', async () => {
  const { api, check, lookup, live } = replica();
  const { agent } = selectedFixture();
  agent.subscribedContextGraphs.clear();
  agent.wireIdToLocalCgId.clear();
  api.contextGraphNameCommitment = () => NAME_HASH;
  const snapshot = { contextGraphId: '37', nameHash: NAME_HASH, active: false };
  Object.assign(agent.chain, {
    contextGraphAuthorityIndexRevisionReader: {
      resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: async () => new Map([[NAME_HASH, snapshot]]),
      whenIdle: async () => {},
    },
    resolveContextGraphIdsByNameHashes: api.chain.resolveContextGraphIdsByNameHashes,
  });
  api.resolveContextGraphRegistrationBinding.mockImplementation(agent.resolveContextGraphRegistrationBinding.bind(agent));
  expect(await agent.resolveContextGraphRegistrationBinding(LOCAL_ID)).toMatchObject({ kind: 'unavailable' });
  lookup.mockResolvedValue(37n);
  live.mockResolvedValueOnce({ active: false, accessPolicy: 1, participantAgents: [] });
  expect(await check(LOCAL_ID)).toEqual({ outcome: 'refused' });
  expect(api.chain.getNamedContextGraphLiveAuthority).toHaveBeenCalledWith(37n, NAME_HASH.toLowerCase(), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  live.mockRejectedValueOnce(new Error('probe unanswered'));
  expect(await check(LOCAL_ID)).toMatchObject({ outcome: 'unavailable' });
  expect(live).toHaveBeenCalledTimes(2);
  snapshot.nameHash = '0x' + 'cd'.repeat(32);
  expect(await check(LOCAL_ID)).toMatchObject({ outcome: 'unavailable' });
  expect(live).toHaveBeenCalledTimes(2);
});

it.each(['authoritative', 'ontology'])('checks the actual live slot for a named %s binding', async provenance => {
  const { api, live, check, lookup } = replica();
  api.discovery.mockResolvedValue({ kind: 'registered', provenance, onChainId: 22n });
  const key = api.contextGraphNameCommitment(id);
  const other = '0x' + 'aa'.repeat(32);
  const names = new Map([[22n, other], [23n, key]]);
  const slot = vi.fn(async (slotId: bigint) => names.get(slotId));
  Object.assign(api.chain, { getContextGraphNameHash: slot });
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  expect(live).not.toHaveBeenCalled();
  names.set(22n, key);
  names.set(23n, other);
  expect(await check()).toMatchObject({ outcome: 'ok', onChainId: 22n });
  expect(slot).toHaveBeenCalledTimes(3);
  live.mockClear();
  slot.mockResolvedValueOnce(api.contextGraphNameCommitment(id)).mockResolvedValueOnce('0x' + 'ab'.repeat(32));
  expect(await check()).toMatchObject({ outcome: 'unavailable', reason: 'chain-name-binding-unavailable' });
  expect(live).toHaveBeenCalledOnce();
  expect(slot.mock.calls.map(([slotId]) => slotId)).toEqual([22n, 22n, 22n, 22n, 22n]);
  expect(lookup).not.toHaveBeenCalled();
});

it('restarts a pending scalar lookup through the strict registry and EVM batch adapter', async () => {
  const { api, check } = replica();
  const key = NAME_HASH.toLowerCase();
  api.contextGraphNameCommitment = () => key;
  let finish!: (value: null) => void;
  const stale = new Promise<null>(resolve => { finish = resolve; });
  const load = vi.fn().mockResolvedValue(22n).mockReturnValueOnce(stale);
  const resolver = new EvmContextGraphNameHashResolver({
    source: { currentSlotRevision: 0, invalidate: vi.fn(), resolve: load, resolveMany: async () => new Map([[key, 22n]]) },
  });
  Object.assign(api.chain, {
    getContextGraphNameHashResolver: () => resolver,
    resolveContextGraphIdsByNameHashes: ContextGraphMethods.prototype.resolveContextGraphIdsByNameHashes,
  });
  const pending = resolver.resolve(key);
  await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
  try {
    expect(await check()).toMatchObject({ outcome: 'ok', onChainId: 22n });
  } finally {
    finish(null);
  }
  await expect(pending).resolves.toBe(22n);
  expect(load).toHaveBeenCalledTimes(2);
});

it('never substitutes a same-name registration for a local draft', async () => {
  const { api, check, lookup, live } = replica();
  api.discovery.mockResolvedValue({ kind: 'unregistered', unregisteredEvidence: 'local-create' });
  Object.assign(api, { isPrivateContextGraph: async () => true, getExplicitAccessPolicy: async () => 'private' });
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  lookup.mockResolvedValue(22n);
  live.mockResolvedValue({ active: true, accessPolicy: 0, participantAgents: [] });
  expect(await check()).toMatchObject({ outcome: 'unavailable', reason: 'chain-name-binding-unavailable' });
  expect(live).not.toHaveBeenCalled();
  api.discovery.mockResolvedValue({ kind: 'registered', onChainId: 33n, provenance: 'authoritative' });
  Object.assign(api.chain, { getContextGraphNameHash: async () => NAME_HASH });
  api.contextGraphNameCommitment = () => NAME_HASH;
  live.mockResolvedValue({ active: true, accessPolicy: 1, participantAgents: [caller] });
  expect(await check()).toMatchObject({ outcome: 'ok', onChainId: 33n, accessPolicy: 'private' });
});

it('refuses to grant registered access from an older or competing second block', async () => {
  const { api, check } = replica();
  api.discovery.mockResolvedValue({ kind: 'registered', onChainId: 22n, provenance: 'numeric-id' });
  const live = vi.fn();
  Object.assign(api.chain, { getNumericContextGraphLiveAuthority: live });
  const at = (number: number, hash: string) => ({ active: true, accessPolicy: 1, participantAgents: [caller],
    authorityBlock: { number, hash } });
  for (const later of [at(5, 'older'), at(6, 'other')]) {
    live.mockResolvedValueOnce(at(6, 'current')).mockResolvedValueOnce(later);
    expect(await check()).toMatchObject({ outcome: 'unavailable' });
  }
  live.mockResolvedValueOnce(at(6, 'current')).mockResolvedValueOnce({ ...at(7, 'next'), participantAgents: [] });
  expect(await check()).toMatchObject({ outcome: 'refused' });
});

it('refuses a revoked numeric caller even if the ordinary primary would grant', async () => {
  const { api, check, live } = replica();
  api.discovery.mockResolvedValue({ kind: 'registered', onChainId: 22n, provenance: 'numeric-id' });
  live.mockResolvedValue({ active: true, accessPolicy: 1, participantAgents: [caller] });
  const strict = vi.fn().mockResolvedValue({ active: true, accessPolicy: 1, participantAgents: [] });
  Object.assign(api.chain, { getNumericContextGraphLiveAuthority: strict });
  expect(await check()).toMatchObject({ outcome: 'refused' });
  expect(strict).toHaveBeenCalledWith(22n, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(live).not.toHaveBeenCalled();
});

it('uses the separate participant read for a numeric binding', async () => {
  const { api, check, live } = replica();
  api.discovery.mockResolvedValue({ kind: 'registered', onChainId: 22n, provenance: 'numeric-id' });
  live.mockResolvedValue({ active: true, accessPolicy: 1 });
  const roster = vi.fn().mockResolvedValue([caller]);
  Object.assign(api.chain, { getContextGraphParticipantAgents: roster });
  expect(await check()).toMatchObject({ outcome: 'ok', accessPolicy: 'private' });
  expect(roster).toHaveBeenCalledWith(22n, expect.anything());
});

it('admits an explicit local graph without a chain, but a configured chain must answer', async () => {
  const { api, check } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  api.discovery.mockResolvedValue({ kind: 'unregistered', unregisteredEvidence: 'local-create' });
  Reflect.deleteProperty(api.chain, 'resolveContextGraphIdsByNameHashes');
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  Object.assign(api, { chain: new NoChainAdapter() });
  expect(await check()).toMatchObject({ outcome: 'ok', authority: 'legacy-local', accessPolicy: 'public' });
  api.keepsContextGraphLocally.mockReturnValue(false);
  expect(await check()).toEqual({ outcome: 'refused' });
});

it('treats an unbound decimal as local only on a chainless node', async () => {
  const { api, check, live } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'numeric-id', onChainId: 22n });
  live.mockRejectedValue(new Error('chain unavailable'));
  expect(await check('22')).toMatchObject({ outcome: 'unavailable' });
  Object.assign(api, { chain: new NoChainAdapter() });
  api.keepsContextGraphLocally.mockReturnValue(false);
  api.contextGraphExists.mockResolvedValue(false);
  expect(await check('22')).toEqual({ outcome: 'refused' });
  api.keepsContextGraphLocally.mockReturnValue(true);
  api.contextGraphExists.mockResolvedValue(true);
  expect(await check('22')).toEqual({ outcome: 'ok', authority: 'legacy-local', accessPolicy: 'public', onChainId: null });
});

it('requires local holdings even when the private RFC-64 roster admits the caller', async () => {
  const { api, check } = replica();
  api.keepsContextGraphLocally.mockReturnValue(false);
  expect(await check()).toEqual({ outcome: 'refused' });
  expect(api.contextGraphExists).not.toHaveBeenCalled();
  api.getOwnCgMetaFacts.mockResolvedValue({ declared: true });
  expect(await check()).toMatchObject({ outcome: 'ok', authority: 'rfc64-private' });
});

it('confirms finalized absence at the head and stops at the first current roster refusal', async () => {
  const { check, lookup, live } = replica();
  expect(await check()).toEqual({ outcome: 'ok', accessPolicy: 'private', authority: 'rfc64-private', onChainId: null });
  expect(lookup).toHaveBeenCalledTimes(2);
  lookup.mockResolvedValue(17n);
  live.mockResolvedValue({ active: true, accessPolicy: 1, participantAgents: [] });
  expect(await check()).toEqual({ outcome: 'refused' });
  expect(live).toHaveBeenCalledTimes(1);
  expect(lookup).toHaveBeenCalledTimes(3);
});

it('preserves a second refusal, and never grants across a registration or policy change', async () => {
  const { check, lookup, live } = replica();
  lookup.mockResolvedValueOnce(null).mockResolvedValue(17n);
  live.mockResolvedValueOnce({ active: true, accessPolicy: 1, participantAgents: [] });
  expect(await check()).toEqual({ outcome: 'refused' });
  lookup.mockResolvedValueOnce(null);
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  live.mockResolvedValueOnce({ active: true, accessPolicy: 0 });
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  lookup.mockResolvedValueOnce(18n);
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
});

it('requires a usable current lookup and propagates chain uncertainty', async () => {
  const { api, check, lookup } = replica();
  lookup.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(0n);
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  api.chain.resolveContextGraphIdsByNameHashes.mockResolvedValueOnce(new Map());
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  Reflect.deleteProperty(api.chain, 'resolveContextGraphIdsByNameHashes');
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
});

it('tests the endpoint holdings on a confirmed miss and preserves unrelated outages', async () => {
  const { api, check } = replica();
  api.keepsContextGraphLocally.mockReturnValue(false);
  api.discovery.mockResolvedValue({ kind: 'absence', fallback: async () => ({
    kind: 'unavailable', reason: 'finalized-name-absence-unaccepted',
  }) });
  const graph = 'wallet/' + caller;
  api.contextGraphExists.mockResolvedValue(true); // ontology only
  expect(await check(graph)).toEqual({ outcome: 'refused' });
  api.contextGraphExists.mockResolvedValue(false);
  api.store.listGraphsByPrefix.mockResolvedValue([`did:dkg:context-graph:${graph}/_working_memory/foo`]);
  expect(await check(graph)).toEqual({ outcome: 'refused' }); // could be the wallet graph's subgraph
  api.store.listGraphsByPrefix.mockResolvedValue([`did:dkg:context-graph:${id}/_working_memory/foo`]);
  expect(await check(id)).toEqual({ outcome: 'refused' });
  const partition = contextGraphDataUri(id) + '/_working_memory/foo';
  api.store.query.mockResolvedValue({ type: 'bindings', bindings: [{ partition }] });
  api.store.hasGraph.mockImplementation(async graph => graph === partition);
  expect(await check(id)).toMatchObject({ outcome: 'unavailable', reason: 'finalized-name-absence-unaccepted' });
  expect(api.contextGraphExists).not.toHaveBeenCalled();
  api.store.listGraphsByPrefix.mockResolvedValue([]);
  api.discovery.mockResolvedValue({ kind: 'unavailable', reason: 'chain-name-binding-unavailable' });
  expect(await check(graph)).toMatchObject({ outcome: 'unavailable', reason: 'chain-name-binding-unavailable' });
});

it('requires the graph’s own declaration when discovery is the only other local evidence', async () => {
  const { api, check, lookup, live } = replica();
  lookup.mockResolvedValue(9n);
  live.mockResolvedValue({ active: true, accessPolicy: 0, participantAgents: [] });
  api.keepsContextGraphLocally.mockReturnValue(false);
  const store = new OxigraphStore();
  const projection = new ContextGraphMetaProjection(store);
  Object.assign(api, { store, contextGraphMetaProjection: projection,
    getOwnCgMetaFacts: ContextGraphResolveMethods.prototype.getOwnCgMetaFacts });
  const declare = (graph: string) => store.insert([{
    graph, subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH,
  }]);
  try {
    await declare(contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY));
    expect((await projection.get(id)).declared).toBe(true);
    expect((await projection.getOwnMetaFacts(id)).declared).toBe(false);
    expect(await check()).toEqual({ outcome: 'refused' });
    await declare(contextGraphMetaGraphUri(id));
    expect((await projection.getOwnMetaFacts(id)).declared).toBe(true);
    expect(await check()).toMatchObject({ outcome: 'ok', onChainId: 9n });
  } finally { await store.close(); }
});

it('admits a matching participant without treating a peer-only grant as caller authority', async () => {
  const { api, check } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  api.discovery.mockResolvedValue({ kind: 'unregistered', unregisteredEvidence: 'local-create' });
  const participants = vi.fn().mockResolvedValue([]);
  Object.assign(api, {
    peerId: 'peer', isPrivateContextGraph: async () => true, getExplicitAccessPolicy: async () => 'private',
    getContextGraphAllowedPeers: async () => ['peer'], getContextGraphAgentGateAddresses: async () => null,
    getPrivateContextGraphParticipants: participants,
  });
  expect(await check()).toEqual({ outcome: 'refused' });
  const agent = api as unknown as DKGAgent;
  expect(await agent.resolveContextGraphReadAuthority(id, { callerAgentAddress: caller }))
    .toMatchObject({ outcome: 'allowed', grantScope: 'node', reason: 'legacy-peer-allowlist' });
  participants.mockResolvedValue([caller]);
  expect(await check()).toMatchObject({ outcome: 'ok', authority: 'legacy-local' });
});

it('skips node-only identity fallback for caller evidence without changing ordinary reads', async () => {
  const { api, check } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  api.discovery.mockResolvedValue({ kind: 'unregistered', unregisteredEvidence: 'local-create' });
  const identity = vi.fn().mockResolvedValue(37n);
  Object.assign(api.chain, { getIdentityId: identity });
  Object.assign(api, {
    isPrivateContextGraph: async () => true, getExplicitAccessPolicy: async () => 'private',
    getContextGraphAgentGateAddresses: async () => null, getPrivateContextGraphParticipants: async () => ['37'],
  });
  expect(await check()).toEqual({ outcome: 'refused' });
  expect(identity).not.toHaveBeenCalled();
  const agent = api as unknown as DKGAgent;
  expect(await agent.resolveContextGraphReadAuthority(id, { callerAgentAddress: caller }))
    .toMatchObject({ outcome: 'allowed', grantScope: 'node' });
  expect(identity).toHaveBeenCalledOnce();
});

it('reports exact private and public evidence and ignores declarations outside graph metadata', async () => {
  const { api, check, lookup, live } = replica();
  lookup.mockResolvedValue(9n);
  expect(await check()).toEqual({ outcome: 'ok', authority: 'registered-chain', onChainId: 9n, accessPolicy: 'private' });
  live.mockResolvedValue({ active: true, accessPolicy: 0, participantAgents: [caller] });
  api.keepsContextGraphLocally.mockReturnValue(false);
  expect(await check()).toEqual({ outcome: 'refused' });
  expect(api.contextGraphExists).not.toHaveBeenCalled();
  api.getOwnCgMetaFacts.mockResolvedValue({ declared: true });
  expect(await check()).toEqual({ outcome: 'ok', authority: 'registered-chain', onChainId: 9n, accessPolicy: 'public' });
  api.getOwnCgMetaFacts.mockResolvedValue({ declared: false });
  api.store.listGraphsByPrefix.mockResolvedValue(['did:dkg:context-graph:read-observation/_archive']);
  expect(await check()).toEqual({ outcome: 'refused' });
  api.store.listGraphsByPrefix.mockResolvedValue(['did:dkg:context-graph:read-observation/_meta']);
  api.getOwnCgMetaFacts.mockImplementation(async graph => ({ declared: graph === id + '/_meta' }));
  expect(await check()).toEqual({ outcome: 'refused' });
  api.getOwnCgMetaFacts.mockResolvedValue({ declared: false });
  expect(await check()).toEqual({ outcome: 'refused' });
  const partition = contextGraphDataUri(id) + '/_meta';
  api.store.query.mockResolvedValue({ type: 'bindings', bindings: [{ partition }] });
  api.store.hasGraph.mockImplementation(async graph => graph === partition);
  expect(await check()).toMatchObject({ outcome: 'ok' });
});

it('rejects a same-commitment rebind during the last roster read', async () => {
  const { api, check, live } = replica();
  const nameHash = api.contextGraphNameCommitment(id);
  const subscription = { onChainId: '22', onChainHash: nameHash, subscribed: true };
  Object.assign(api, { resolveContextGraphNameHashBindingTarget: () => ({ localId: id, subscription, nameHash }) });
  Object.assign(api.chain, { getContextGraphNameHash: async () => nameHash });
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'authoritative', onChainId: 22n });
  const grant = { active: true, accessPolicy: 1, participantAgents: [caller] };
  let finish!: () => void;
  live.mockResolvedValueOnce(grant).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(grant); }));
  const pending = check();
  await vi.waitFor(() => expect(live).toHaveBeenCalledTimes(2));
  subscription.onChainId = '33';
  finish();
  expect(await pending).toMatchObject({ outcome: 'unavailable' });
});

it.each(['_private', '_shared_memory_meta', '_shared_memory/peer/2', '_verifiable_memory/v1/_meta'])(
  'checks all legacy owner prefixes for %s and forwards the request signal', async path => {
    const { api } = replica();
    const signal = new AbortController().signal;
    const graph = contextGraphDataUri(id) + '/' + path;
    const check = () => checkCallerReadAccess(api as never, id, caller, signal);
    api.store.hasGraph.mockImplementation(async uri => uri !== contextGraphDataUri(id));
    api.store.query.mockResolvedValue({ type: 'bindings', bindings: [{ partition: graph }] });
    let child = id;
    for (const segment of path.split('/')) {
      child += '/' + segment;
      api.keepsContextGraphLocally.mockImplementation(owner => owner === child);
      expect(await check()).toEqual({ outcome: 'refused' });
      api.keepsContextGraphLocally.mockReturnValue(false);
      api.getOwnCgMetaFacts.mockImplementation(async owner => ({ declared: owner === child }));
      expect(await check()).toEqual({ outcome: 'refused' });
      api.getOwnCgMetaFacts.mockResolvedValue({ declared: false });
    }
    api.store.query.mockResolvedValue({ type: 'bindings', bindings: [] });
    expect(await check()).toEqual({ outcome: 'refused' });
    api.store.query.mockResolvedValue({ type: 'bindings', bindings: [{ partition: graph }] });
    expect(await check()).toMatchObject({ outcome: 'ok' });
    expect(api.store.listGraphsByPrefix).not.toHaveBeenCalled();
    expect(api.store.hasGraph).toHaveBeenCalledWith(graph, { signal });
    expect(api.store.query).toHaveBeenCalledWith(expect.stringContaining('SELECT DISTINCT ?partition'), { signal });
    expect(api.getOwnCgMetaFacts).toHaveBeenCalledWith(id + '/' + path, { signal });
    api.store.query.mockResolvedValue({ type: 'bindings', bindings: [{ partition: contextGraphDataUri(id) + '/_shared_memory/_meta' }] });
    api.keepsContextGraphLocally.mockImplementation(owner => owner === id + '/_shared_memory');
    expect(await check()).toEqual({ outcome: 'refused' });
  },
);

it.each([null, 12n])('withholds a positive finalized name when the current result becomes %s', async changed => {
  const { api, check, lookup, live } = replica();
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'name-hash', onChainId: 9n });
  lookup.mockResolvedValueOnce(9n).mockResolvedValueOnce(changed);
  expect(await check()).toMatchObject({ outcome: 'unavailable', reason: 'chain-name-binding-unavailable' });
  expect(live).toHaveBeenCalledTimes(1);
});

it('observes revocation on a separate live roster read even after the first grant', async () => {
  const { api, live } = replica();
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'numeric-id', onChainId: 9n });
  live.mockResolvedValue({ active: true, accessPolicy: 1 });
  const roster = vi.fn().mockResolvedValueOnce([caller]).mockResolvedValueOnce([]);
  Object.assign(api.chain, { getContextGraphParticipantAgents: roster });
  expect(await checkCallerReadAccess(api as never, '9', caller, new AbortController().signal)).toEqual({ outcome: 'refused' });
  expect(roster).toHaveBeenCalledTimes(2);
});

it('distinguishes an unavailable legacy gate from a genuinely empty gate', async () => {
  const { api, check } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  api.discovery.mockResolvedValue({ kind: 'unregistered', unregisteredEvidence: 'local-create' });
  const gate = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ allowedAgents: [], participantAgents: [], revokedAgents: [] });
  Object.assign(api, {
    isPrivateContextGraph: async () => true, getExplicitAccessPolicy: async () => 'private',
    getCgMeta: gate, getPrivateContextGraphParticipants: async () => [],
  });
  expect(await check()).toMatchObject({ outcome: 'unavailable', reason: 'local-agent-authority-unavailable' });
  expect(gate).toHaveBeenCalledWith(id, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(await check()).toEqual({ outcome: 'refused' });
});

it('aborts a queued fallback roster read and discards a late grant', async () => {
  const { api, live } = replica();
  const controller = new AbortController();
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'numeric-id', onChainId: 9n });
  live.mockResolvedValue({ active: true, accessPolicy: 1 });
  let finish!: (agents: string[]) => void;
  const roster = vi.fn((_id: bigint, _options: { signal: AbortSignal }) =>
    new Promise<string[]>(resolve => { finish = resolve; }));
  Object.assign(api.chain, { getContextGraphParticipantAgents: roster });
  const pending = checkCallerReadAccess(api as unknown as DKGAgent, '9', caller, controller.signal);
  await vi.waitFor(() => expect(roster).toHaveBeenCalledTimes(1));
  const { signal } = roster.mock.calls[0][1];
  expect(signal.aborted).toBe(false);
  controller.abort();
  expect(signal.aborted).toBe(true);
  finish([caller]);
  expect(await pending).toMatchObject({ outcome: 'unavailable' });
  expect(live).toHaveBeenCalledTimes(1);
});

it('distinguishes a missing or inactive slot from an unanswered authority read', async () => {
  const { api, check, live } = replica();
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'numeric-id', onChainId: 999999n });
  live.mockResolvedValueOnce(null).mockResolvedValueOnce({ active: false }).mockRejectedValueOnce(new Error('timeout'));
  expect(await check('999999')).toEqual({ outcome: 'refused' });
  expect(await check('999999')).toEqual({ outcome: 'refused' });
  expect(await check('999999')).toMatchObject({ outcome: 'unavailable' });
});

it('propagates registration cancellation through the real local-create status lookup', async () => {
  const controller = new AbortController();
  const query = vi.fn((_text: string, { signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const registry = Object.assign(Object.create(ContextGraphRegistryMethods.prototype), {
    resolveContextGraphNameHashBindingTarget: () => null, store: { query },
    localContextGraphProvenance: { hasLocalCreate: () => true }, subscribedContextGraphs: new Map(),
  });
  const pending = registry.resolveContextGraphRegistrationBinding(id, { signal: controller.signal });
  await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(1));
  const signal = query.mock.calls[0][1].signal;
  expect(signal.aborted).toBe(false);
  controller.abort();
  expect(signal.aborted).toBe(true);
  expect(await pending).toMatchObject({ kind: 'unavailable' });
});

it('requires agreement with explicit policy even after the resolver admits a public legacy read', async () => {
  const { api, check } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  expect(await check()).toEqual({ outcome: 'ok', authority: 'legacy-local', accessPolicy: 'public', onChainId: null });
  api.getExplicitAccessPolicy = async () => 'private';
  expect(await check()).toMatchObject({ outcome: 'unavailable', dependency: 'local-state' });
});

it('refuses a negative liveness probe but leaves an unknown policy retryable', async () => {
  const { api, check } = replica();
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'numeric-id', onChainId: 91n });
  Reflect.deleteProperty(api.chain, 'getContextGraphLiveAuthority');
  Object.assign(api.chain, {
    isContextGraphActiveOnChain: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
  });
  expect(await check('91')).toEqual({ outcome: 'refused' });
  expect(await check('91')).toMatchObject({ outcome: 'unavailable' });
});

it.each([
  { field: 'access policy', evidence: { onChainId: 7n } },
  { field: 'chain ID', evidence: { onChainId: 0n, accessPolicy: 'private' } },
])('rejects an invalid registered grant $field even if every observation agrees', async ({ evidence }) => {
  const { api, check } = replica();
  api.resolveCallerReadEvidence = vi.fn().mockResolvedValue({
    outcome: 'allowed', source: 'registered-chain', grantScope: 'caller',
    reason: 'chain-participant', metadataBootstrap: 'eligible', ...evidence,
  });
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  expect(api.resolveCallerReadEvidence).toHaveBeenCalledTimes(1);
});

it('fails closed when the evidence lookup throws', async () => {
  const { api, check } = replica();
  api.resolveCallerReadEvidence = vi.fn().mockRejectedValue(new Error('offline'));
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  expect(api.resolveCallerReadEvidence).toHaveBeenCalledTimes(1);
});

it('withholds legacy access when registration starts in the last explicit policy read', async () => {
  const { api, check } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  let reads = 0;
  api.getExplicitAccessPolicy = async () => { reads++; return 'public'; };
  expect(await check()).toMatchObject({ outcome: 'ok', authority: 'legacy-local' });
  api.getExplicitAccessPolicy = async () => {
    if (--reads === 0) api.contextGraphRegistrationsInFlight.add(id);
    return 'public';
  };
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  expect(reads).toBe(0);
});

it('exempts only system authority from local holdings for public reads', async () => {
  const { api, check } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  Object.assign(api, { hasAcceptedRfc64PublicUnregisteredAuthorityV1: () => true });
  api.keepsContextGraphLocally.mockReturnValue(false);
  expect(await check(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY)).toEqual({
    outcome: 'ok', authority: 'system', accessPolicy: 'public', onChainId: null,
  });
  expect(await check()).toEqual({ outcome: 'refused' });
  api.keepsContextGraphLocally.mockReturnValue(true);
  expect(await check()).toEqual({ outcome: 'ok', authority: 'rfc64-public', accessPolicy: 'public', onChainId: null });
});

it.each(['_meta', '_shared_memory/peer/2'])('requires independent ownership for an exact parent partition %s', async path => {
  const { api, check } = replica();
  const nested = id + '/' + path;
  api.keepsContextGraphLocally.mockReturnValue(false);
  api.store.hasGraph.mockResolvedValue(true);
  expect(await check(nested)).toEqual({ outcome: 'refused' });
  api.getOwnCgMetaFacts.mockImplementation(async graph => ({ declared: graph === nested }));
  expect(await check(nested)).toMatchObject({ outcome: 'ok' });
});

it('requires independent evidence for an exact match that is also a parent subgraph', async () => {
  const { api, check, lookup, live } = replica();
  const nested = id + '/tasks';
  lookup.mockResolvedValue(7n);
  live.mockResolvedValue({ active: true, accessPolicy: 0, participantAgents: [] });
  api.keepsContextGraphLocally.mockImplementation(key => key === id);
  api.store.hasGraph.mockResolvedValue(true);
  expect(await check(nested)).toEqual({ outcome: 'refused' });
  api.keepsContextGraphLocally.mockReturnValue(false);
  expect(await check(nested)).toEqual({ outcome: 'refused' });
  api.getOwnCgMetaFacts.mockImplementation(async key => ({ declared: key === nested }));
  expect(await check(nested)).toMatchObject({ outcome: 'ok', authority: 'registered-chain' });
});

it('rechecks peer exclusion when the agent roster retries on the last observation', async () => {
  const { api, check } = replica();
  let revision = 0;
  let reads = 0;
  api.contextGraphMetaProjection.peerGateRevision.read = () => revision;
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  api.discovery.mockResolvedValue({ kind: 'unregistered', unregisteredEvidence: 'local-create' });
  const peers = vi.fn(async () => [revision === 0 ? 'peer' : 'other']);
  Object.assign(api, {
    peerId: 'peer', isPrivateContextGraph: async () => true, getExplicitAccessPolicy: async () => 'private',
    getContextGraphAllowedPeers: peers,
    getCgMeta: async () => {
      if (++reads === 2) revision++;
      return { allowedAgents: [caller], participantAgents: [], revokedAgents: [] };
    },
  });
  expect(await check()).toEqual({ outcome: 'refused' });
  expect(peers).toHaveBeenCalledTimes(3);
});

it('passes cancellation to requester-state storage and refuses to cache a late result', async () => {
  const controller = new AbortController();
  const cache = new Map();
  const query = vi.fn(async (_text: string, { signal }: { signal: AbortSignal }) => {
    expect(signal).toBe(controller.signal);
    controller.abort(new Error('disconnected'));
    return { type: 'bindings', bindings: [{ status: '"approved"', generation: '0x' + '11'.repeat(32) }] };
  });
  const agent = { store: { query }, requesterJoinStateCache: () => cache } as unknown as DKGAgent;
  await expect(JoinRequestMethods.prototype.readRequesterJoinRequestState.call(agent, id, caller, controller.signal))
    .rejects.toThrow('disconnected');
  expect(query).toHaveBeenCalledOnce();
  expect(cache.size).toBe(0);
});

it.each(['public', 'private'] as const)('uses the stored %s policy on a chainless node', async policy => {
  const { api, check } = replica();
  const store = new OxigraphStore();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  api.keepsContextGraphLocally.mockReturnValue(false);
  Object.assign(api, {
    chain: new NoChainAdapter(), store, contextGraphMetaProjection: new ContextGraphMetaProjection(store),
    getOwnCgMetaFacts: ContextGraphResolveMethods.prototype.getOwnCgMetaFacts,
    getCgMeta: ContextGraphResolveMethods.prototype.getCgMeta,
    getExplicitAccessPolicy: ContextGraphResolveMethods.prototype.getExplicitAccessPolicy,
    isPrivateContextGraph: ContextGraphResolveMethods.prototype.isPrivateContextGraph,
    getContextGraphAllowedPeers: ContextGraphRegistryMethods.prototype.getContextGraphAllowedPeers,
    getPrivateContextGraphParticipants: async () => [],
  });
  try {
    await store.insert([
      { graph: contextGraphMetaGraphUri(id), subject: contextGraphDataUri(id),
        predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH },
      { graph: contextGraphMetaGraphUri(id), subject: contextGraphDataUri(id),
        predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: JSON.stringify(policy) },
      { graph: contextGraphMetaGraphUri(id), subject: contextGraphDataUri(id),
        predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT, object: JSON.stringify(caller) },
    ]);
    expect(await (api as unknown as DKGAgent).getExplicitAccessPolicy(id)).toBe(policy);
    expect(await check()).toMatchObject({ outcome: 'ok', authority: 'legacy-local', accessPolicy: policy });
    const other = '0x' + '33'.repeat(20);
    expect(await checkCallerReadAccess(api as unknown as DKGAgent, id, other, new AbortController().signal))
      .toMatchObject({ outcome: policy === 'public' ? 'ok' : 'refused' });
  } finally { await store.close(); }
});

it.each(['holdings', 'policy', 'roster'])('withholds a legacy grant revoked during the last %s read', async phase => {
  const { api, check } = replica();
  let revision = 0, checks = 0;
  api.contextGraphMetaProjection.peerGateRevision.read = () => revision;
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  api.discovery.mockResolvedValue({ kind: 'unregistered', unregisteredEvidence: 'local-create' });
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  const pause = async () => { if (++checks === 2) { started(); await barrier; } };
  api.keepsContextGraphLocally.mockReturnValue(false);
  api.store.hasGraph.mockImplementation(async () => {
    if (phase === 'holdings') await pause();
    return true;
  });
  Object.assign(api, {
    isPrivateContextGraph: async () => true,
    getExplicitAccessPolicy: async () => { if (phase !== 'holdings') await pause(); return 'private'; },
    getCgMeta: async () => ({ allowedAgents: [caller], participantAgents: [], revokedAgents: revision ? [caller] : [] }),
  });
  const decision = check();
  await pending;
  if (phase === 'roster') api.resolveRfc64PrivateReadRosterV1.mockReturnValue(['0x' + '34'.repeat(20)]);
  else revision++;
  release();
  expect(await decision).toMatchObject({ outcome: 'unavailable', source: 'legacy-local' });
});

it('does not credit a parent subgraph partition to a separately registered child', async () => {
  const { api, check, live, lookup } = replica();
  const store = new OxigraphStore();
  const nested = id + '/tasks';
  lookup.mockResolvedValue(7n);
  live.mockResolvedValue({ active: true, accessPolicy: 0, participantAgents: [] });
  api.keepsContextGraphLocally.mockReturnValue(false);
  Object.assign(api, { store });
  try {
    await store.insert([{ graph: contextGraphDataUri(nested) + '/_working_memory/' + caller + '/1',
      subject: 'urn:task', predicate: 'urn:title', object: '"one"' }]);
    expect(await check(nested)).toEqual({ outcome: 'refused' });
    api.getOwnCgMetaFacts.mockImplementation(async key => ({ declared: key === nested }));
    expect(await check(nested)).toMatchObject({ outcome: 'ok', authority: 'registered-chain' });
  } finally { await store.close(); }
});

it('requires positive ownership for a data-only legacy child at a reserved URI', async () => {
  const { api, check } = replica();
  const store = new OxigraphStore();
  const graph = contextGraphDataUri(id) + '/_working_memory';
  api.keepsContextGraphLocally.mockReturnValue(false);
  Object.assign(api, { store });
  try {
    await store.insert([{ graph, subject: 'urn:s', predicate: 'urn:p', object: '"child"' }]);
    expect(await check()).toEqual({ outcome: 'refused' });
    await store.insert([{ graph: contextGraphDataUri(id) + '/_meta', subject: graph,
      predicate: 'http://dkg.io/ontology/memoryLayer', object: '"WorkingMemory"' }]);
    expect(await check()).toMatchObject({ outcome: 'ok' });
  } finally { await store.close(); }
});

it('retains the classified chain outage from the post-roster registration read', async () => {
  const { api, check } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  api.discovery.mockResolvedValueOnce({ kind: 'unregistered', unregisteredEvidence: 'local-create' })
    .mockResolvedValue({ kind: 'unavailable', reason: 'chain-name-binding-unavailable', dependency: 'chain' });
  Object.assign(api, { isPrivateContextGraph: async () => true });
  expect(await check()).toMatchObject({ outcome: 'unavailable', source: 'registered-chain',
    reason: 'chain-name-binding-unavailable', dependency: 'chain' });
});

it.each(['peer', 'approval', 'metadata'])('rejects a private grant invalidated during the final holdings read (%s)', async kind => {
  const { api, check, live } = replica();
  let revision = 0, reads = 0;
  const approvals = new Map([[id, caller]]);
  Object.assign(api, { localApprovedAgentByCG: approvals, peerId: 'peer', getContextGraphAllowedPeers: async () => [revision ? 'other' : 'peer'] });
  api.contextGraphMetaProjection.peerGateRevision.read = () => revision;
  Object.assign(api.contextGraphMetaProjection, { readContextGraphAuthorityFactsRevision: () => String(revision) });
  api.keepsContextGraphLocally.mockReturnValue(false);
  if (kind === 'peer') {
    api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'numeric-id', onChainId: 9n });
    live.mockResolvedValue({ active: true, accessPolicy: 1, participantAgents: [caller] });
  } else {
    api.discovery.mockResolvedValue({ kind: 'unregistered', approvedPrivateReplicaAuthority: {
      memberAddresses: [caller], delegationExpiresAtMs: null,
    } });
  }
  let resume!: () => void, entered!: () => void;
  const barrier = new Promise<void>(resolve => { resume = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  api.getOwnCgMetaFacts.mockImplementation(async () => {
    if (++reads === 2) { entered(); await barrier; }
    return { declared: true };
  });
  const pending = check();
  await Promise.race([started, pending.then(result => { throw new Error('No second read ' + JSON.stringify(result)); })]);
  if (kind === 'approval') approvals.delete(id);
  else revision++;
  resume();
  expect(await pending).toMatchObject({ outcome: 'unavailable', reason: 'private-read-authority-changed', dependency: 'local-state' });
});

it('withholds an RFC-64 grant revoked while the final holdings lookup runs', async () => {
  const { api, check, lookup } = replica();
  api.keepsContextGraphLocally.mockReturnValue(false);
  let changed = false;
  api.getOwnCgMetaFacts.mockImplementation(async () => {
    if (lookup.mock.calls.length === 2) {
      api.resolveRfc64PrivateReadRosterV1.mockReturnValue([]);
      changed = true;
    }
    return { declared: true };
  });
  const result = await check();
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(changed).toBe(true);
  expect(result).toMatchObject({ outcome: 'unavailable', reason: 'private-read-authority-changed' });
});

it.each(['_shared_memory', '_shared_memory/legacy', '_shared_memory/staging'])(
  'checks ownership before crediting a named legacy bucket (%s)', async bucket => {
    const { api, check } = replica();
    const store = new OxigraphStore();
    api.keepsContextGraphLocally.mockReturnValue(false);
    Object.assign(api, { store });
    try {
      const pointer = generateAssertionCreatedMetadata({
        contextGraphId: id, assertionName: 'notes', agentAddress: caller, subGraphName: 'tasks',
        kaNumber: 1n, timestamp: new Date(0),
      }).find(row => row.predicate === 'http://dkg.io/ontology/assertionGraph')!;
      const graph = contextGraphDataUri(id) + '/tasks/' + bucket;
      await store.insert([{ graph, subject: 'urn:note', predicate: 'urn:label', object: '"test"' }]);
      expect(await check()).toEqual({ outcome: 'refused' });
      await store.insert([{ ...pointer, object: graph }]);
      expect(await check()).toMatchObject({ outcome: bucket.endsWith('/staging') ? 'refused' : 'ok' });
      api.getOwnCgMetaFacts.mockImplementation(async key => ({ declared: key === id + '/tasks' }));
      expect(await check()).toEqual({ outcome: 'refused' });
    } finally { await store.close(); }
  },
);

it.each([undefined, 'tasks'])('credits a publisher lifecycle pointer only in the parent metadata (%s)', async subGraphName => {
  const { api, check } = replica();
  const store = new OxigraphStore();
  api.keepsContextGraphLocally.mockReturnValue(false);
  Object.assign(api, { store });
  try {
    const pointer = generateAssertionCreatedMetadata({
      contextGraphId: id, assertionName: 'notes', agentAddress: caller, subGraphName,
      kaNumber: 1n, timestamp: new Date(0),
    }).find(row => row.predicate === 'http://dkg.io/ontology/assertionGraph')!;
    expect(pointer.object).toContain('/_working_memory/');
    await store.insert([{ graph: pointer.object, subject: 'urn:note', predicate: 'urn:label', object: '"test"' },
      { ...pointer, graph: contextGraphDataUri('other') + '/_meta' }]);
    expect(await check()).toEqual({ outcome: 'refused' });
    await store.insert([pointer]);
    expect(await check()).toMatchObject({ outcome: 'ok', authority: 'rfc64-private' });
    if (subGraphName) {
      api.getOwnCgMetaFacts.mockImplementation(async key => ({ declared: key === id + '/' + subGraphName }));
      expect(await check()).toEqual({ outcome: 'refused' });
    }
  } finally { await store.close(); }
});

it.each(['stable', 'roster', 'policy'])('checks accepted RFC-64 generations with equal members (%s)', async change => {
  const { api, check, lookup } = replica();
  let policy = { accessPolicy: 1 };
  let roster = { members: [{ agentAddress: caller }] };
  Object.assign(api, {
    config: { networkIdentity: { chainId: 'otp:20430' } },
    resolveRfc64PrivateReadRosterV1: QueryMethods.prototype.resolveRfc64PrivateReadRosterV1,
    rfc64PublicCatalogServiceV1: { acceptedPolicySnapshot: () => ({ policy, roster, policyDigest: 'same-policy' }) },
  });
  api.keepsContextGraphLocally.mockReturnValue(false);
  api.getOwnCgMetaFacts.mockImplementation(async () => {
    if (lookup.mock.calls.length === 2) {
      if (change === 'roster') roster = { members: [...roster.members] };
      if (change === 'policy') policy = { ...policy };
    }
    return { declared: true };
  });
  const outcome = await check();
  expect(lookup.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(outcome).toMatchObject(change === 'stable'
    ? { outcome: 'ok', authority: 'rfc64-private' }
    : { outcome: 'unavailable', reason: 'private-read-authority-changed' });
});

it.each([42n, 73n])('distinguishes decimal custody keys from literal numeric names bound to slot %s', async slot => {
  const { api, check, live } = replica();
  const subscription = { coreHosted: true, onChainId: String(slot) };
  api.subscribedContextGraphs.set('42', subscription);
  const name = vi.fn().mockResolvedValue(NAME_HASH);
  Object.assign(api.chain, { getContextGraphNameHash: name });
  Object.assign(api, { resolveContextGraphNameHashBindingTarget: () => ({ localId: '42', subscription }) });
  api.discovery.mockResolvedValue({ kind: 'registered', provenance: 'authoritative', onChainId: slot });
  if (slot === 42n) {
    expect(await check('42')).toMatchObject({ outcome: 'ok', authority: 'registered-chain' });
    expect(name).not.toHaveBeenCalled();
    expect(live).toHaveBeenCalledTimes(2);
  } else {
    expect(await check('42')).toMatchObject({ outcome: 'unavailable' });
    expect(live).not.toHaveBeenCalled();
    name.mockResolvedValue(api.contextGraphNameCommitment.call(api as unknown as DKGAgent, '42'));
    expect(await check('42')).toMatchObject({ outcome: 'ok', authority: 'registered-chain' });
  }
});

it('requires a wallet graph to own its partition independently of its parent', async () => {
  const { api, check } = replica();
  const store = new OxigraphStore();
  const wallet = 'wallet/' + caller;
  api.keepsContextGraphLocally.mockReturnValue(false);
  Object.assign(api, { store });
  try {
    const pointer = generateAssertionCreatedMetadata({
      contextGraphId: wallet, assertionName: 'notes', agentAddress: caller, kaNumber: 1n, timestamp: new Date(0),
    }).find(row => row.predicate === 'http://dkg.io/ontology/assertionGraph')!;
    await store.insert([{ graph: pointer.object, subject: 'urn:note', predicate: 'urn:label', object: '"test"' },
      { ...pointer, graph: contextGraphDataUri('wallet') + '/_meta' }]);
    expect(await check(wallet)).toEqual({ outcome: 'refused' });
    await store.insert([pointer]);
    expect(await check(wallet)).toMatchObject({ outcome: 'ok', authority: 'rfc64-private' });
  } finally { await store.close(); }
});

it.each(['staging', caller])('requires committed shared memory even with ownership evidence (%s)', async owner => {
  const { api, check } = replica();
  const store = new OxigraphStore();
  api.keepsContextGraphLocally.mockReturnValue(false);
  Object.assign(api, { store });
  try {
    const graph = contextGraphDataUri(id) + '/_shared_memory/' + owner + '/1';
    await store.insert([
      { graph, subject: 'urn:note', predicate: 'urn:label', object: '"test"' },
      { graph: contextGraphDataUri(id) + '/_meta', subject: 'urn:lifecycle',
        predicate: 'http://dkg.io/ontology/assertionGraph', object: graph },
    ]);
    expect(await check()).toMatchObject(owner === 'staging' ? { outcome: 'refused' } : { outcome: 'ok' });
  } finally { await store.close(); }
});
