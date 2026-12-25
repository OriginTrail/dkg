// SPDX-License-Identifier: Apache-2.0

/**
 * A member's first write into a sub-graph finds the graph's owner by the
 * wallet in the graph's id (`peer-sub-graph-registration.ts`).
 *
 * A member that took the graph's definition from the chain holds no curator,
 * so it could not name the owner: it asked three of its connected peers, and
 * refused the write when none of them held the sub-graph, although the owner
 * was online and even connected.
 *
 * Real here: the store, the metadata projection and the curator resolution
 * over it, the agent registry's rows and queries, the node's peer selection,
 * the lookup, and the publisher that writes. Stand-ins: each peer's answer to
 * the metadata fetch, the connections, and the fetch of the agent phonebook.
 */
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  DKG_ONTOLOGY,
  generateEd25519Keypair,
  TypedEventBus,
  type OperationContext,
} from '@origintrail-official/dkg-core';
import { DKGPublisher, generateSubGraphRegistration, hasSubGraphRegistration, SubGraphNotFoundError } from '@origintrail-official/dkg-publisher';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { storeAgentProfileQuads } from '../src/agent-profile-updates.js';
import { ContextGraphMetaProjection } from '../src/context-graph-meta-projection.js';
import { AGENT_PROFILE_STALE_THRESHOLD_MS } from '../src/dkg-agent-constants.js';
import { ContextGraphResolveMethods, resolveCuratorSyncPeer } from '../src/dkg-agent-cg-resolve.js';
import { ContextGraphRegistryMethods } from '../src/dkg-agent-cg-registry.js';
import { Rfc64SeedFetchMethods } from '../src/dkg-agent-rfc64-seed-fetch.js';
import type { DKGAgent } from '../src/dkg-agent.js';
import { DiscoveryClient } from '../src/discovery.js';
import {
  resolveUnregisteredSubGraphFromPeers,
  SUB_GRAPH_RESOLUTION_MAX_OWNER_NODES,
  SUB_GRAPH_RESOLUTION_MAX_PEERS,
  SUB_GRAPH_RESOLUTION_OWNER_RESERVE_MS,
} from '../src/peer-sub-graph-registration.js';
import { buildAgentProfile } from '../src/profile.js';

const OWNER = new ethers.Wallet(`0x${'93'.repeat(32)}`).address;
const MEMBER = new ethers.Wallet(`0x${'94'.repeat(32)}`).address;
const MEMBER_NODE = '12D3KooWMember';
const OWNER_NODE = '12D3KooWOwner';
const EDGE = '12D3KooWEdge';
const core = (index: number) => `12D3KooWCore${String(index).padStart(3, '0')}`;
const CORES = [core(1), core(2), core(3), core(4)];
// As `dkg context-graph create` names it: the wallet as the owner spells it.
const GRAPH = `${OWNER}/one-graph`;
const REPORTS = 'reports';

function definition(policy: 'public' | 'private'): Quad[] {
  const row = (predicate: string, object: string): Quad => ({
    subject: contextGraphDataGraphUri(GRAPH), predicate, object, graph: contextGraphMetaGraphUri(GRAPH),
  });
  // What a node installs from the chain: no curator, no sub-graph.
  return [row(DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DKG_CONTEXT_GRAPH), row(DKG_ONTOLOGY.DKG_ACCESS_POLICY, `"${policy}"`)];
}

const registration = (): Quad[] => generateSubGraphRegistration({
  contextGraphId: GRAPH, subGraphName: REPORTS, createdBy: OWNER_NODE, timestamp: new Date('2026-12-01T08:00:00.000Z'),
});

/** A node's entry in the agent registry under the owner's wallet, `minutesAgo` old. */
function ownerEntry(peerId: string, minutesAgo = 1): Quad[] {
  const lastSeen = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return buildAgentProfile({ peerId, name: peerId, skills: [], agentAddress: OWNER, lastSeen }).quads;
}

/** Stores the entries as the node stores the profiles it receives, one after the other. */
async function listInRegistry(store: OxigraphStore, ...entries: Quad[][]): Promise<void> {
  for (const entry of entries) {
    await storeAgentProfileQuads(store, entry, async (quads) => {
      await store.insert(quads);
      return quads;
    });
  }
}

const stores: OxigraphStore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(stores.splice(0).map((store) => store.close()));
});

interface MemberOptions {
  readonly connected: readonly string[];
  /** The peers that hold the sub-graph; every other peer answers with the definition alone. */
  readonly holders?: readonly string[];
  readonly held?: readonly Quad[];
  readonly registry?: readonly Quad[][];
  /** What the fetch of the agent phonebook does. */
  readonly phonebook?: (store: OxigraphStore, signal: AbortSignal) => Promise<unknown>;
}

async function memberNode(options: MemberOptions) {
  const store = new OxigraphStore();
  stores.push(store);
  await store.insert([...(options.held ?? definition('public'))]);
  await listInRegistry(store, ...(options.registry ?? []));
  const asked: string[] = [];
  const discovery = new DiscoveryClient(new DKGQueryEngine(store));
  const registryLookup = vi.spyOn(discovery, 'findCurrentAgentPeerIds');
  const phonebookFetch = vi.fn(async (_wallets: readonly string[], signal: AbortSignal, _need: string) => options.phonebook?.(store, signal));
  const writeLocks = new Map<string, Promise<void>>();
  const connections = options.connected.map((peerId) => ({ toString: () => peerId }));
  const agent = {
    store, writeLocks, discovery,
    peerId: MEMBER_NODE,
    log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    node: {
      libp2p: {
        peerId: { toString: () => MEMBER_NODE },
        getPeers: () => connections,
        getConnections: () => connections.map((remotePeer) => ({ remotePeer })),
      },
    },
    peerCapabilityRegistry: { supportsCore: (peerId: string) => peerId.startsWith('12D3KooWCore') },
    localContextGraphProvenance: { hasLocalCreate: () => false },
    subscribedContextGraphs: new Map([[GRAPH, { subscribed: true }]]),
    contextGraphMetaProjection: new ContextGraphMetaProjection(store),
    syncCheckpoints: new Map<string, number>(),
    getCgMeta: ContextGraphResolveMethods.prototype.getCgMeta,
    resolveCuratorPeerId: async (contextGraphId: string, lookup: { signal?: AbortSignal }) =>
      (await resolveCuratorSyncPeer(agent as unknown as DKGAgent, new Map(), contextGraphId, lookup)).peerId,
    resolveRfc64UnregisteredAuthoritySeedPeersV1: Rfc64SeedFetchMethods.prototype.resolveRfc64UnregisteredAuthoritySeedPeersV1,
    resolveSubGraphRegistration: ContextGraphRegistryMethods.prototype.resolveSubGraphRegistration,
    ensureAgentsInOnDemandPhonebook: phonebookFetch,
    runContextGraphSyncWithBackpressure: async <T>(_c: OperationContext, _g: string, _lane: string, _label: string, work: () => Promise<T>) => work(),
    fetchSyncPages: async (_ctx: OperationContext, peerId: string) => {
      asked.push(peerId);
      return {
        quads: [...definition('public'), ...(options.holders?.includes(peerId) === true ? registration() : [])],
        checkpointKey: peerId, resumedFromOffset: 0, completed: true,
      };
    },
  };
  return { agent: agent as unknown as DKGAgent, store, writeLocks, asked, registryLookup, phonebookFetch };
}

/** POST /api/knowledge-assets with `subGraphName`, over a publisher wired as `DKGAgent.create` wires it. */
async function firstWrite(member: Awaited<ReturnType<typeof memberNode>>): Promise<void> {
  const publisher = new DKGPublisher({
    store: member.store, chain: new MockChainAdapter(), eventBus: new TypedEventBus(),
    keypair: await generateEd25519Keypair(), writeLocks: member.writeLocks,
    resolveUnregisteredSubGraph: (graphId, subGraphName) => member.agent.resolveSubGraphRegistration(graphId, subGraphName),
  });
  await publisher.assertionCreate(GRAPH, 'report-1', MEMBER, REPORTS);
}

describe('a member\'s first write into a sub-graph of a public graph whose definition names no curator', () => {
  it('asks the connected owner first, although the Cores do not hold the sub-graph yet', async () => {
    const member = await memberNode({ connected: [...CORES, EDGE, OWNER_NODE], holders: [OWNER_NODE], registry: [ownerEntry(OWNER_NODE)] });

    await expect(firstWrite(member)).resolves.toBeUndefined();
    await expect(hasSubGraphRegistration(member.store, GRAPH, REPORTS)).resolves.toBe(true);
    expect(member.asked).toEqual([OWNER_NODE]);
    expect(member.phonebookFetch).not.toHaveBeenCalled();
  });

  it('asks an owner it is not connected to after the connected peers', async () => {
    const member = await memberNode({ connected: [...CORES, EDGE], holders: [OWNER_NODE], registry: [ownerEntry(OWNER_NODE)] });

    await expect(firstWrite(member)).resolves.toBeUndefined();
    expect(member.asked).toEqual([CORES[0], CORES[1], EDGE, OWNER_NODE]);
  });

  it('asks at most two nodes of the owner\'s wallet, a connected one before the others, then the newest', async () => {
    const member = await memberNode({
      connected: [...CORES, '12D3KooWOwnerOld'],
      registry: [
        ownerEntry('12D3KooWOwnerOld', 300), ownerEntry('12D3KooWOwnerMid', 60),
        ownerEntry('12D3KooWOwnerNew', 1), ownerEntry(MEMBER_NODE, 1),
      ],
    });

    await expect(member.agent.resolveSubGraphRegistration(GRAPH, REPORTS)).resolves.toMatchObject({ registered: false });
    expect(member.asked[0]).toBe('12D3KooWOwnerOld');
    expect(member.asked.at(-1)).toBe('12D3KooWOwnerNew');
    expect(member.asked).not.toContain('12D3KooWOwnerMid');
    expect(member.asked).not.toContain(MEMBER_NODE);
    expect(new Set(member.asked).size).toBe(member.asked.length);
    expect(member.asked.length).toBeLessThanOrEqual(SUB_GRAPH_RESOLUTION_MAX_PEERS + SUB_GRAPH_RESOLUTION_MAX_OWNER_NODES);
  });

  it('asks a connected owner whose registry entry is more than a day old', async () => {
    const registry = [ownerEntry(OWNER_NODE, AGENT_PROFILE_STALE_THRESHOLD_MS / 60_000 + 60)];
    const member = await memberNode({ connected: [...CORES, OWNER_NODE], holders: [OWNER_NODE], registry });

    await expect(firstWrite(member)).resolves.toBeUndefined();
    expect(member.asked).toEqual([OWNER_NODE]);
  });

  it('waits for the agent phonebook when its registry does not list the owner yet, then asks the owner', async () => {
    const member = await memberNode({
      connected: [...CORES, EDGE, OWNER_NODE],
      holders: [OWNER_NODE],
      phonebook: (store) => listInRegistry(store, ownerEntry(OWNER_NODE)),
    });

    await expect(firstWrite(member)).resolves.toBeUndefined();
    expect(member.phonebookFetch).toHaveBeenCalledExactlyOnceWith([OWNER.toLowerCase()], expect.any(AbortSignal), 'peer');
    expect(member.asked).toEqual([CORES[0], CORES[1], EDGE, OWNER_NODE]);
  });

  it.each([3, 20, 100])('still asks three of %i connected peers and refuses the write when no owner is found', async (count) => {
    const member = await memberNode({ connected: Array.from({ length: count }, (_, index) => core(index)) });

    const refusal = await firstWrite(member).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(SubGraphNotFoundError);
    expect((refusal as Error).message).toContain('none of the 3 peer(s) of the context graph asked holds it');
    expect(member.asked).toHaveLength(SUB_GRAPH_RESOLUTION_MAX_PEERS);
    // Tried again at once: no peer is asked, nor the phonebook.
    await expect(firstWrite(member)).rejects.toBeInstanceOf(SubGraphNotFoundError);
    expect(member.asked).toHaveLength(SUB_GRAPH_RESOLUTION_MAX_PEERS);
    expect(member.phonebookFetch).toHaveBeenCalledOnce();
  });

  it('stops waiting for the phonebook while there is time left to ask, and answers with what the peers said', async () => {
    let gaveUp = false;
    const member = await memberNode({
      connected: CORES,
      phonebook: (_store, signal) => new Promise((resolve) => {
        signal.addEventListener('abort', () => { gaveUp = true; resolve(undefined); }, { once: true });
      }),
    });
    const startedAt = Date.now();

    await expect(resolveUnregisteredSubGraphFromPeers(member.agent, GRAPH, REPORTS, { timeoutMs: SUB_GRAPH_RESOLUTION_OWNER_RESERVE_MS + 1_000 }))
      .resolves.toEqual({ registered: false, detail: 'none of the 3 peer(s) of the context graph asked holds it' });
    expect(gaveUp).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(SUB_GRAPH_RESOLUTION_OWNER_RESERVE_MS);

    // Too little time for both: the phonebook is not asked.
    const hurried = await memberNode({ connected: CORES });
    await resolveUnregisteredSubGraphFromPeers(hurried.agent, GRAPH, REPORTS, { timeoutMs: SUB_GRAPH_RESOLUTION_OWNER_RESERVE_MS });
    expect(hurried.phonebookFetch).not.toHaveBeenCalled();
  });

  it('asks the connected peers as before when the registry cannot be read', async () => {
    const member = await memberNode({ connected: [CORES[0]!], holders: [CORES[0]!] });
    member.registryLookup.mockRejectedValue(new Error('registry unavailable'));

    await expect(firstWrite(member)).resolves.toBeUndefined();
    expect(member.asked).toEqual([CORES[0]]);
  });
});

describe('a graph this node does not hold as public', () => {
  it.each([
    ['a private definition', definition('private')],
    ['no definition', []],
  ])('with %s, looks for no owner by wallet and asks nobody new', async (_name, held) => {
    const member = await memberNode({ connected: [...CORES, EDGE], held, registry: [ownerEntry(OWNER_NODE)] });

    await expect(member.agent.resolveSubGraphRegistration(GRAPH, REPORTS)).resolves.toMatchObject({ registered: false });
    expect(member.registryLookup).not.toHaveBeenCalled();
    expect(member.phonebookFetch).not.toHaveBeenCalled();
    expect(member.asked).toEqual([CORES[0], CORES[1], EDGE]);
  });
});
