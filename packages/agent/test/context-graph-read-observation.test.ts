// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { DKG_ONTOLOGY, contextGraphDataUri, contextGraphMetaGraphUri } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { ContextGraphMetaProjection } from '../src/context-graph-meta-projection.js';
import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import { NAME_HASH } from './context-graph-registration-binding.fixture.js';
import type { DKGAgent } from '../src/dkg-agent.js';
import { ContextGraphResolveMethods } from '../src/dkg-agent-cg-resolve.js';
import { ContextGraphRegistryMethods } from '../src/dkg-agent-cg-registry.js';
import { QueryMethods } from '../src/dkg-agent-query.js';
import { checkCallerReadAccess, observeCallerReadAccess } from '../src/context-graph-read-observation.js';
import { caller, id, replica } from './context-graph-read.fixture.js';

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
