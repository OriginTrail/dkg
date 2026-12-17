// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import type { DKGAgent } from '../src/dkg-agent.js';
import { ContextGraphResolveMethods } from '../src/dkg-agent-cg-resolve.js';
import { ContextGraphRegistryMethods } from '../src/dkg-agent-cg-registry.js';
import { WorkspaceCryptoMethods } from '../src/dkg-agent-crypto.js';
import { QueryMethods } from '../src/dkg-agent-query.js';
import { checkCallerReadAccess, observeCallerReadAccess } from '../src/context-graph-read-observation.js';

const caller = '0x' + '22'.repeat(20);
const id = 'read-observation';

it('bypasses a bounded private roster without changing the default for ordinary reads', async () => {
  const registered = vi.fn(async (_id: string, opts: { freshness: string }) => ({
    kind: 'private', onChainId: 22n, participantAgents: opts.freshness === 'bounded' ? [caller] : [],
  }));
  const agent = {
    config: {}, subscribedContextGraphs: new Map(),
    resolveRegisteredContextGraphAuthority: registered,
    resolveContextGraphReadAuthority: QueryMethods.prototype.resolveContextGraphReadAuthority,
    resolveCallerReadEvidence: QueryMethods.prototype.resolveCallerReadEvidence,
    isAgentAddressAllowed: QueryMethods.prototype.isAgentAddressAllowed,
    getContextGraphAllowedPeers: async () => null,
    keepsContextGraphLocally: () => true,
  } as unknown as DKGAgent;
  expect(await agent.resolveContextGraphReadAuthority(id, { callerAgentAddress: caller }))
    .toMatchObject({ outcome: 'allowed' });
  const signal = new AbortController().signal;
  expect(await observeCallerReadAccess(agent, id, caller, signal)).toEqual({ outcome: 'refused' });
  expect(registered.mock.calls.map(([, opts]) => opts.freshness)).toEqual(['bounded', 'live']);
});

it.each(['missing', 'different', 'stalled'])('attributes %s legacy policy evidence to local state', async mode => {
  const controller = new AbortController();
  const agent = {
    resolveCallerReadEvidence: async () => ({
      decision: { outcome: 'allowed', source: 'legacy-local', grantScope: 'caller', reason: 'local-agent-allowlist' },
      evidence: { authority: 'legacy-local', accessPolicy: 'private', onChainId: null },
    }),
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
    config: {}, subscribedContextGraphs: new Map(),
    chain: { resolveContextGraphIdByNameHash: lookup, getContextGraphLiveAuthority: live },
    resolveContextGraphRegistrationBinding: vi.fn().mockResolvedValue({
      kind: 'unregistered', unregisteredEvidence: 'accepted-rfc64-finalized-absence',
    }),
    resolveRegisteredContextGraphAuthority: ContextGraphResolveMethods.prototype.resolveRegisteredContextGraphAuthority,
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
    getCgMeta: vi.fn().mockResolvedValue({ declared: false }),
    store: { hasGraph: vi.fn().mockResolvedValue(false), listGraphsByPrefix: vi.fn().mockResolvedValue([]) },
  };
  const agent = api as unknown as DKGAgent;
  const check = (graph = id) => checkCallerReadAccess(agent, graph, caller, new AbortController().signal);
  return { api, check, lookup, live };
}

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
  Reflect.deleteProperty(api.chain, 'resolveContextGraphIdByNameHash');
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
});

it('reports exact private and public evidence and ignores declarations outside graph metadata', async () => {
  const { api, check, lookup, live } = replica();
  lookup.mockResolvedValue(9n);
  expect(await check()).toEqual({ outcome: 'ok', authority: 'registered-chain', onChainId: 9n, accessPolicy: 'private' });
  live.mockResolvedValue({ active: true, accessPolicy: 0 });
  api.keepsContextGraphLocally.mockReturnValue(false);
  expect(await check()).toEqual({ outcome: 'refused' });
  expect(api.contextGraphExists).not.toHaveBeenCalled();
  api.getCgMeta.mockResolvedValue({ declared: true });
  expect(await check()).toEqual({ outcome: 'ok', authority: 'registered-chain', onChainId: 9n, accessPolicy: 'public' });
  api.getCgMeta.mockResolvedValue({ declared: false });
  api.store.listGraphsByPrefix.mockResolvedValue(['did:dkg:context-graph:read-observation/_meta']);
  expect(await check()).toMatchObject({ outcome: 'ok' });
});

it('distinguishes a missing or inactive slot from an unanswered authority read', async () => {
  const { api, check, live } = replica();
  api.resolveContextGraphRegistrationBinding.mockResolvedValue({ kind: 'registered', provenance: 'numeric-id', onChainId: 999999n });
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
  api.resolveContextGraphRegistrationBinding.mockResolvedValue({ kind: 'registered', provenance: 'numeric-id', onChainId: 91n });
  Reflect.deleteProperty(api.chain, 'getContextGraphLiveAuthority');
  Object.assign(api.chain, {
    isContextGraphActiveOnChain: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
  });
  expect(await check('91')).toEqual({ outcome: 'refused' });
  expect(await check('91')).toMatchObject({ outcome: 'unavailable' });
});

it('fails closed when the evidence is missing, malformed or interrupted', async () => {
  const { api, check } = replica();
  const decision = { outcome: 'allowed', source: 'registered-chain', grantScope: 'caller' };
  api.resolveCallerReadEvidence = vi.fn().mockResolvedValueOnce({ decision }).mockResolvedValueOnce({
    decision, evidence: { authority: 'registered-chain', onChainId: 0n, accessPolicy: 'private' },
  }).mockRejectedValueOnce(new Error('offline'));
  for (let i = 0; i < 3; i++) expect(await check()).toMatchObject({ outcome: 'unavailable' });
});
