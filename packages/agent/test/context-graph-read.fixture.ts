// SPDX-License-Identifier: Apache-2.0
import { vi } from 'vitest';
import type { DKGAgent } from '../src/dkg-agent.js';
import { ContextGraphResolveMethods } from '../src/dkg-agent-cg-resolve.js';
import { ContextGraphRegistryMethods, resolveRegistryBinding } from '../src/dkg-agent-cg-registry.js';
import { WorkspaceCryptoMethods } from '../src/dkg-agent-crypto.js';
import { QueryMethods } from '../src/dkg-agent-query.js';
import { checkCallerReadAccess } from '../src/context-graph-read-observation.js';

export const caller = '0x' + '22'.repeat(20);
export const id = 'read-observation';

export function replica() {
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
