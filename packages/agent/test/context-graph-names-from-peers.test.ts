// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, NoChainAdapter } from '@origintrail-official/dkg-chain';
import {
  DKG_ONTOLOGY, GOSSIP_ENVELOPE_VERSION, GOSSIP_TYPE_WORKSPACE_PUBLISH, SYSTEM_CONTEXT_GRAPHS, computeGossipSigningPayload,
  contextGraphDataGraphUri, encodeFinalizationMessage, encodeGossipEnvelope, encodePublishRequest,
  type ContextGraphIdV1, type EvmAddressV1, type NetworkIdV1,
} from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';
import { checkResolvedName, isNameCheckDue, refusesResolvedName } from '../src/context-graph-auto-follow.js';
import { keepsContextGraphId, namesSubGraphHere, resolveForeignSubGraphOwner, resolveGoverningContextGraph } from '../src/context-graph-names.js';
import type { ContextGraphDiscoveryMetadata, ContextGraphSub, ContextGraphSubscriptionRecord } from '../src/dkg-agent-types.js';
import { FinalizationHandler } from '../src/finalization-handler.js';
import {
  RFC64_UNREGISTERED_REPLICA_AUTHORITY_PREDICATE_V1, mintRfc64UnregisteredReplicaAuthorityEvidenceV1,
} from '../src/rfc64/unregistered-replica-authority-v1.js';
import { syncContextGraphIdRefusal } from '../src/sync/auth/sync-context-graph-id.js';
import { encodeRootlessWorkspaceRequest, rootlessSharedMemoryGraphFromWire } from '../../publisher/test/_helpers/rootless-workspace.js';
import { CG, createGraphFinalizationFixture, legacyFinalizationChain } from './_helpers/graph-finalization-fixture.js';
import { openStoreCalls, storeIsQuiet } from './_helpers/open-store-calls.js';

const NETWORK = 'otp:20430' as NetworkIdV1;
const WALLET = new ethers.Wallet(`0x${'71'.repeat(32)}`);
const OWNER = WALLET.address.toLowerCase();
const OTHER_WALLET = new ethers.Wallet(`0x${'72'.repeat(32)}`);
const OTHER = OTHER_WALLET.address.toLowerCase();
const PEER = '12D3KooWSharesByName';

interface Internals {
  getOrCreateSharedMemoryHandler(): { handle(data: Uint8Array, from: string): Promise<{ applied: boolean; reason?: string }> };
  getOrCreateGossipPublishHandler(): { handlePublishMessage(data: Uint8Array, contextGraphId: string): Promise<void> };
  config: { networkIdentity?: { chainId: string } };
  chain: MockChainAdapter;
  log: { warn(ctx: unknown, message: string): void };
  contextGraphNameAdoptionRefusal(target: { nameHash: string; onChainId: string }, id: string): string | null;
  adoptVerifiedContextGraphCleartext(target: { nameHash: string; onChainId: string }, id: string, source: string): Promise<boolean>;
}

let agent: DKGAgent | undefined;
let open = () => 0;
afterEach(async () => {
  vi.restoreAllMocks();
  if (agent) {
    await agent.stop();
    await agent.store.close();
  }
  agent = undefined;
});

async function start(nodeRole: 'core' | 'edge', saved: ContextGraphSubscriptionRecord[] = []): Promise<DKGAgent> {
  const store = new OxigraphStore();
  open = openStoreCalls(store);
  const created = await DKGAgent.create({
    name: 'NamesFromPeers', nodeRole, chainAdapter: new MockChainAdapter(), store,
    contextGraphSubscriptionStore: { loadAll: async () => saved, save: async () => undefined, delete: async () => undefined },
  });
  agent = created;
  vi.spyOn(created, 'peerId', 'get').mockReturnValue('peer-names-from-peers');
  created.gossip = {
    subscribe: vi.fn(), unsubscribe: vi.fn(), onMessage: vi.fn(), offMessage: vi.fn(), publish: vi.fn(async () => undefined),
  } as unknown as DKGAgent['gossip'];
  (created as unknown as Internals).config.networkIdentity = { chainId: NETWORK };
  return created;
}

const keep = (node: DKGAgent, id: string, row: Partial<ContextGraphSub> = {}) =>
  node.setContextGraphSubscription(id, { subscribed: true, synced: true, metaSynced: true, ...row });
const follows = (node: DKGAgent, id: string) => node.getSubscribedContextGraphs().get(id)?.subscribed === true;
/** Stores what a context graph's records say about itself. */
const declare = (node: DKGAgent, id: string) => node.store.insert([{
  subject: contextGraphDataGraphUri(id), predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, object: '"registered"', graph: `${contextGraphDataGraphUri(id)}/_meta`,
}]);
/** Registers an id on a chain of its own, whose next number is `onChainId`, under the wallet that sends the call. */
async function register(node: DKGAgent, id: string, onChainId: bigint, sender?: string): Promise<void> {
  const chain = new MockChainAdapter('mock:31337', sender, { initialContextGraphId: onChainId });
  await chain.createOnChainContextGraph({ accessPolicy: 0, publishPolicy: 1, nameHash: ethers.id(id).toLowerCase() } as never);
  (node as unknown as Internals).chain = chain;
}
const host = (node: DKGAgent, id: string, onChainId: string) => node.recordCoreHostedPublicCg(onChainId, id, { namespaceVerified: true, nudge: false });
/** What the chain says about every registration. */
const authority = (node: DKGAgent, answer: { owner?: string; accessPolicy?: number; participantAgents?: string[] }) => {
  const read = vi.fn(async (_id: bigint) => ({ owner: OTHER, active: true, accessPolicy: 0, participantAgents: [], ...answer }));
  (node as unknown as Internals).chain.getContextGraphLiveAuthority = read;
  return read;
};
/** Why a peer that asks to synchronize this id is refused before anything is read. */
const syncRefusal = (node: DKGAgent, id: string) => syncContextGraphIdRefusal(id, (kept) => node.keepsContextGraphLocally(kept));
/** Lets the check of a discovered id finish: it asks the store several times. */
const settle = () => storeIsQuiet(open);

async function discover(node: DKGAgent, id: string, metadata: ContextGraphDiscoveryMetadata = {}): Promise<boolean> {
  node.recordDiscoveredContextGraph(id, { name: id, ...metadata });
  await settle();
  return follows(node, id);
}

async function announceSigned(node: DKGAgent, id: string, signer: ethers.Wallet): Promise<void> {
  const issuer = signer.address.toLowerCase() as EvmAddressV1;
  const evidence = await mintRfc64UnregisteredReplicaAuthorityEvidenceV1({
    networkId: NETWORK, contextGraphId: id as ContextGraphIdV1, ownerAddress: issuer, accessPolicy: 0, publishPolicy: 1,
    publishAuthorityAccountId: '0', memberAddresses: [], rosterVersion: '0',
    signer: { issuer, signDigest: (digest) => signer.signMessage(digest) },
  });
  await node.store.insert([{
    subject: contextGraphDataGraphUri(id), predicate: RFC64_UNREGISTERED_REPLICA_AUTHORITY_PREDICATE_V1,
    object: `"${evidence}"`, graph: contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY),
  }]);
}

describe('a Core that discovers a context graph', () => {
  it('follows one that shares no names, at once', async () => {
    const node = await start('core');
    for (const id of ['plain', 'plain-2', 'team/plain', `${OWNER}/plain`, `${OWNER}/plain-2`]) {
      node.recordDiscoveredContextGraph(id, { name: id });
      expect(follows(node, id), id).toBe(true);
    }
  });

  it('takes up an id that is only a wallet address when that wallet registered it', async () => {
    const node = await start('core');
    await register(node, OWNER, 1n, OTHER);
    expect(await discover(node, OWNER, { onChainId: '1' })).toBe(false);
    expect(await discover(node, OWNER, { creator: OTHER, onChainId: '1' })).toBe(false);
    expect(await discover(node, OWNER, { creator: WALLET.address, onChainId: '1' })).toBe(true);
    // The wallet's own graphs are free of it.
    expect(await discover(node, `${OWNER}/library`)).toBe(true);
  });

  it('does not take a registration for the wallet it was handed to', async () => {
    const node = await start('core');
    authority(node, { owner: OWNER });
    keep(node, `${OWNER}/library`, { onChainId: '1' });
    expect(await discover(node, OWNER, { creator: OTHER, onChainId: '2' })).toBe(false);
    expect(await discover(node, `${OWNER}/library/drafts`, { creator: OTHER, onChainId: '3' })).toBe(false);
    // Where nobody tells who registered it, the owner counts, but not for a name of another graph.
    expect(await discover(node, `${OWNER}/library/drafts`, { onChainId: '3' })).toBe(false);
    expect(await discover(node, OWNER, { onChainId: '2' })).toBe(true);
    expect(await discover(node, `${OWNER}/other/drafts`, { onChainId: '4' })).toBe(true);
  });

  it('takes a deeper wallet id only from that wallet', async () => {
    const node = await start('core');
    const deeper = `${OWNER}/library/drafts`;
    expect(await discover(node, deeper)).toBe(false);
    expect(await discover(node, deeper, { creator: OTHER, onChainId: '3' })).toBe(false);
    expect(await discover(node, deeper, { creator: WALLET.address, onChainId: '3' })).toBe(true);
  });

  it('takes a deeper wallet id once the wallet has signed the announcement', async () => {
    const node = await start('core');
    const announced = `${OWNER}/library/drafts`;
    keep(node, `${OWNER}/library`);
    expect(await discover(node, announced)).toBe(false);
    await announceSigned(node, announced, OTHER_WALLET);
    expect(await discover(node, announced)).toBe(false);
    await node.store.dropGraph(contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY));
    await announceSigned(node, announced, WALLET);
    expect(await discover(node, announced)).toBe(true);
  });

  it.each([
    ['the outer one first', ['library', 'library/drafts']], ['the inner one first', ['library/drafts', 'library']],
  ])('follows a registered id inside an unregistered one, with %s', async (_label, order) => {
    const node = await start('core');
    for (const id of order) expect(await discover(node, id, id === 'library' ? {} : { onChainId: '9' }), id).toBe(true);
  });

  it.each([
    ['both registered', '4', '9'], ['neither registered', undefined, undefined],
  ])('follows an id inside another once it holds the records of the outer one, with %s', async (_label, outer, inner) => {
    const node = await start('core');
    expect(await discover(node, 'library', { onChainId: outer })).toBe(true);
    expect(await discover(node, 'library/drafts', { onChainId: inner })).toBe(false);
    await declare(node, 'library');
    expect(await discover(node, 'library/drafts', { onChainId: inner })).toBe(true);
  });

  it.each([
    ['private to others', 1, [], true], ['private with a member here', 1, [OWNER], false], ['public', 0, [], false],
  ])('follows an id inside a graph whose records are missing only when that graph is private to others (%s)', async (_label, accessPolicy, participantAgents, followed) => {
    const node = await start('core');
    (node as unknown as { localAgents: Map<string, unknown> }).localAgents.set(OWNER, { agentAddress: OWNER, name: 'member' });
    const read = authority(node, { accessPolicy, participantAgents });
    keep(node, 'library', { onChainId: '4' });
    expect(await discover(node, 'library/drafts', { onChainId: '9' })).toBe(followed);
    expect(await discover(node, 'library/notes', { onChainId: '10' })).toBe(followed);
    // The outer registration is read, once.
    expect(read.mock.calls.map(([id]) => id)).toEqual([4n]);
  });

  it('follows none by itself inside a registration of the same owner', async () => {
    const node = await start('core');
    authority(node, { owner: OWNER });
    keep(node, 'library', { onChainId: '4' });
    expect(await discover(node, 'library/drafts', { creator: OTHER, onChainId: '9' })).toBe(false);
  });

  it('follows inside a private graph whose records are here only what the wallet in the id announced', async () => {
    const node = await start('core');
    const [team, own] = ['team', `${OWNER}/library`];
    for (const [id, onChainId] of [[team, '4'], [own, '5'], ['open', '6']]) {
      keep(node, id, { onChainId });
      await declare(node, id);
    }
    vi.spyOn(node, 'isPrivateContextGraph').mockImplementation(async (id: string) => id !== 'open');
    expect(await discover(node, `${team}/drafts`, { creator: OTHER, onChainId: '9' })).toBe(false);
    expect(await discover(node, `${own}/drafts`, { creator: OTHER, onChainId: '10' })).toBe(false);
    expect(await discover(node, `${own}/drafts`, { creator: OWNER, onChainId: '10' })).toBe(true);
    expect(await discover(node, 'open/drafts', { creator: OTHER, onChainId: '11' })).toBe(true);
    // A person may.
    node.subscribeToContextGraph(`${team}/drafts`);
    expect(follows(node, `${team}/drafts`)).toBe(true);
  });

  it.each([
    ['the outer one first', true], ['the inner one first', false],
  ])('leaves the names of a registered graph to it when an id inside is only announced, with %s', async (_label, outerFirst) => {
    const node = await start('core');
    if (outerFirst) {
      expect(await discover(node, 'org')).toBe(true);
      await declare(node, 'org');
    }
    expect(await discover(node, 'org/data')).toBe(true);
    if (!outerFirst) await discover(node, 'org');
    // While neither is registered, each keeps its own.
    expect([keepsContextGraphId(node, 'org'), keepsContextGraphId(node, 'org/data')]).toEqual([true, true]);
    expect(syncRefusal(node, 'org/data')).toBeUndefined();
    await discover(node, 'org', { onChainId: '60' });
    expect([keepsContextGraphId(node, 'org'), keepsContextGraphId(node, 'org/data')]).toEqual([true, false]);
    await expect(resolveGoverningContextGraph(node, 'org/data')).resolves.toEqual({ contextGraphId: 'org', namesSubGraph: true });
    expect([syncRefusal(node, 'org'), syncRefusal(node, 'org/data')]).toEqual([undefined, 'nested-context-graph-id']);
    // Once it is registered too, and the name is free, it has its own names again.
    await declare(node, 'org');
    await discover(node, 'org/data', { onChainId: '70' });
    expect(keepsContextGraphId(node, 'org/data')).toBe(true);
  });

  it('does not give a name in use to an id inside that is registered later', async () => {
    const node = await start('core');
    await discover(node, 'org');
    await discover(node, 'org/data');
    await declare(node, 'org');
    await discover(node, 'org', { onChainId: '60' });
    await node.createSubGraph('org', 'data');
    await discover(node, 'org/data', { onChainId: '70' });
    expect(keepsContextGraphId(node, 'org/data')).toBe(false);
  });

  it('keeps an unregistered id inside a registered graph that was created here, or on an Edge', async () => {
    const core = await start('core');
    await core.createContextGraph({ id: 'org/data', name: 'Data' });
    keep(core, 'org', { onChainId: '60' });
    expect(keepsContextGraphId(core, 'org/data')).toBe(true);
    await core.stop();
    await core.store.close();
    const edge = await start('edge');
    keep(edge, 'org/data');
    keep(edge, 'org', { onChainId: '60' });
    expect(keepsContextGraphId(edge, 'org/data')).toBe(true);
  });

  it.each([[undefined, false], ['70', true]])('decides the same after a restart (inner registration: %s)', async (inner, kept) => {
    const row = (id: string, onChainId?: string) => ({
      id, subscribed: true, synced: true, metaSynced: true, syncMode: 'always-on', ...(onChainId ? { onChainId } : {}),
    }) as unknown as ContextGraphSubscriptionRecord;
    const node = await start('core', [row('org', '60'), row('org/data', inner), row('plain/data')]);
    await node.rehydrateContextGraphSubscriptions();
    expect(['org', 'org/data', 'plain/data'].map((id) => keepsContextGraphId(node, id))).toEqual([true, kept, true]);
    // Records of the announced id change nothing: what is signed, stored and read for the sub-graph follows this answer.
    await declare(node, 'org/data');
    await expect(resolveForeignSubGraphOwner(node, 'org', 'data')).resolves.toBe(kept ? 'org/data' : undefined);
    expect(syncRefusal(node, 'org/data')).toBe(kept ? undefined : 'nested-context-graph-id');
    await expect(resolveGoverningContextGraph(node, 'org/data')).resolves.toEqual(kept ? undefined : { contextGraphId: 'org', namesSubGraph: true });
  });

  it('does not follow one whose name the records of the outer graph turn out to use', async () => {
    const node = await start('core');
    await discover(node, 'library', { onChainId: '4' });
    expect(await discover(node, 'library/drafts', { onChainId: '9' })).toBe(false);
    await declare(node, 'library');
    await node.createSubGraph('library', 'drafts');
    expect(await discover(node, 'library/drafts', { onChainId: '9' })).toBe(false);
    expect(await discover(node, 'library/other', { onChainId: '10' })).toBe(true);
  });

  it('does not follow an unregistered id inside a registered one', async () => {
    const node = await start('core');
    keep(node, 'library', { onChainId: '4' });
    await declare(node, 'library');
    expect(await discover(node, 'library/drafts')).toBe(false);
  });

  it('follows an id around a kept one, and leaves the kept one its names', async () => {
    const node = await start('core');
    keep(node, 'library/drafts');
    expect(await discover(node, 'library')).toBe(true);
    await declare(node, 'library');
    await expect(node.createSubGraph('library', 'drafts')).rejects.toThrow('Invalid sub-graph name "drafts"');
    expect(follows(node, 'library/drafts')).toBe(true);
  });

  it('follows none inside a graph created here by itself, but a person may', async () => {
    const node = await start('core');
    await node.createContextGraph({ id: 'library', name: 'Library' });
    expect(await discover(node, 'library/drafts', { onChainId: '1' })).toBe(false);
    await expect(node.resolveContextGraphSubscriptionBootstrapAuthority('library/drafts')).resolves.not.toMatchObject({ outcome: 'denied' });
  });

  it('does not follow an id under a name the kept graph uses for a sub-graph, even from its wallet', async () => {
    const node = await start('core');
    const library = `${OWNER}/library`;
    await node.createContextGraph({ id: library, name: 'Library', callerAgentAddress: OWNER });
    await node.createSubGraph(library, 'used');
    await node.store.insert([{ subject: 'urn:a', predicate: 'urn:b', object: '"c"', graph: `${contextGraphDataGraphUri(library)}/stored` }]);
    expect(await discover(node, `${library}/used`, { creator: OWNER, onChainId: '7' })).toBe(false);
    expect(await discover(node, `${library}/stored`, { creator: OWNER, onChainId: '8' })).toBe(false);
    expect(await discover(node, `${library}/free`, { creator: OWNER, onChainId: '9' })).toBe(true);
  });

  it('tells ids with the address in other letters apart, and compares the wallet without case', async () => {
    const node = await start('core');
    keep(node, `${OWNER}/library`);
    // Another string, so another graph: nothing of the kept one is shared.
    expect(await discover(node, `${WALLET.address}/library`)).toBe(true);
    expect(await discover(node, `${WALLET.address}/library/drafts`, { creator: OWNER, onChainId: '5' })).toBe(true);
  });

  it('leaves a graph alone that was followed and left meanwhile', async () => {
    const node = await start('core');
    const id = `${OWNER}/library/drafts`;
    expect(await discover(node, id)).toBe(false);
    node.subscribeToContextGraph(id);
    node.unsubscribeFromContextGraph(id);
    expect(await discover(node, id, { creator: OWNER, onChainId: '5' })).toBe(false);
  });

  it('keeps an Edge from following anything, as before', async () => {
    const node = await start('edge');
    for (const id of ['plain', `${OWNER}/library/drafts`]) expect(await discover(node, id, { creator: OWNER, onChainId: '5' })).toBe(false);
  });

  it.each([
    ['inside a kept graph that uses the name', 'library/used', 'binding-conflict', 'namespace-conflict'],
    ['inside a kept graph that does not', 'library/drafts', null, 'recorded'],
    ['beside it', 'other/drafts', null, 'recorded'],
  ])('hosts, and gives a graph known by its name hash, an id %s only when the name is free', async (_label, id, refusal, hosted) => {
    const node = await start('core');
    keep(node, 'library', { onChainId: '4' });
    await declare(node, 'library');
    await node.createSubGraph('library', 'used');
    const internals = node as unknown as Internals;
    const nameHash = ethers.id(id).toLowerCase();
    node.setContextGraphSubscription(nameHash, { subscribed: true, synced: false, onChainHash: nameHash, onChainId: '9' });
    const target = { nameHash, onChainId: '9' };
    await checkResolvedName(node, id, '9');
    expect(internals.contextGraphNameAdoptionRefusal(target, id)).toBe(refusal);
    if (refusal !== null) {
      const warn = vi.spyOn(internals.log, 'warn');
      await expect(internals.adoptVerifiedContextGraphCleartext(target, id, 'local-store')).resolves.toBe(false);
      expect(warn.mock.calls.map(([, message]) => String(message))).toEqual([expect.stringContaining('its names belong to a context graph kept here')]);
      expect(node.getSubscribedContextGraphs().has(id)).toBe(false);
    }
    await register(node, id, 12n);
    await expect(host(node, id, '12')).resolves.toBe(hosted);
    expect(node.getSubscribedContextGraphs().get(id)?.coreHosted === true).toBe(hosted === 'recorded');
  });

  it('checks an id that it did not take again after a while', async () => {
    const node = await start('core');
    keep(node, 'library', { onChainId: '4' });
    const refused = () => refusesResolvedName(node, 'library/drafts');
    // Nothing is known of the sub-graphs yet, so nothing is decided against the outer graph.
    expect(refused()).toBe(true);
    expect(isNameCheckDue(node, 'library/drafts')).toBe(true);
    await expect(checkResolvedName(node, 'library/drafts', '9')).resolves.toBe('waits');
    expect([refused(), isNameCheckDue(node, 'library/drafts')]).toEqual([true, false]);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
    expect(isNameCheckDue(node, 'library/drafts')).toBe(true);
    await declare(node, 'library');
    await expect(checkResolvedName(node, 'library/drafts', '9')).resolves.toBe('free');
    expect(refused()).toBe(false);
    // An earlier registration needs no records, and ids around or beside a kept one need no check.
    await expect(checkResolvedName(node, 'library/early', '3')).resolves.toBe('free');
    keep(node, 'around/inner');
    expect([refusesResolvedName(node, 'around'), refusesResolvedName(node, 'other'), refusesResolvedName(node, 'library')]).toEqual([false, false, false]);
  });
});

describe('a follow that a person asks for', () => {
  const outcome = async (node: DKGAgent, id: string) => (await node.resolveContextGraphSubscriptionBootstrapAuthority(id)).outcome;

  it('is denied for the id of a sub-graph that a graph here has', async () => {
    const node = await start('edge');
    await node.createContextGraph({ id: 'library/drafts', name: 'Drafts' });
    await node.createSubGraph('library/drafts', 'used');
    for (const id of ['library/drafts/used', 'library/drafts/used/deeper']) {
      await expect(outcome(node, id)).resolves.toBe('denied');
      await expect(node.signJoinRequest(id, OWNER)).rejects.toThrow('already exists');
    }
  });

  it.each([
    ['the outer one first', ['library', 'library/drafts']], ['the inner one first', ['library/drafts', 'library']],
  ])('is possible for both graphs of a pair before any records are here, with %s', async (_label, order) => {
    const node = await start('edge');
    for (const id of order) {
      await expect(outcome(node, id), id).resolves.not.toBe('denied');
      await expect(node.signJoinRequest(id, OWNER)).rejects.toThrow('No private key');
      node.subscribeToContextGraph(id);
      expect(follows(node, id)).toBe(true);
    }
  });

  it('is possible for an id inside a kept one that only its approval has written about', async () => {
    const node = await start('edge');
    keep(node, 'library');
    await node.store.insert([{
      subject: contextGraphDataGraphUri('library/drafts'), predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT, object: `"${OWNER}"`,
      graph: `${contextGraphDataGraphUri('library/drafts')}/_meta`,
    }]);
    await expect(node.signJoinRequest('library/drafts', OWNER)).rejects.toThrow('No private key');
    await expect(namesSubGraphHere(node, 'library/drafts')).resolves.toBe(false);
  });

  it('is answered as before for a kept id and for one beside it', async () => {
    const node = await start('edge');
    await node.createContextGraph({ id: 'library/drafts', name: 'Drafts' });
    await expect(outcome(node, 'library/drafts')).resolves.toBe('allowed');
    await expect(outcome(node, 'library/other')).resolves.not.toBe('denied');
    // The same id in other letters is another graph, in the store and here.
    await expect(outcome(node, 'LIBRARY')).resolves.not.toBe('denied');
    await expect(node.signJoinRequest('LIBRARY', OWNER)).rejects.toThrow('No private key');
    await expect(node.signJoinRequest('library/other', OWNER)).rejects.toThrow('No private key');
  });
});

describe('content that arrives from a peer', () => {
  /** A node that keeps `library` and `library/drafts`, as an earlier version could. */
  async function pair(): Promise<DKGAgent> {
    const node = await start('edge');
    await node.createContextGraph({ id: 'library/drafts', name: 'Drafts' });
    keep(node, 'library');
    return node;
  }
  const quad = (contextGraphId: string) =>
    new TextEncoder().encode(`<urn:names:arrived> <http://schema.org/name> "Arrived" <${contextGraphDataGraphUri(contextGraphId)}> .`);

  let shares = 0;
  async function share(node: DKGAgent, contextGraphId: string, subGraphName?: string) {
    shares += 1;
    const bytes = encodeRootlessWorkspaceRequest({
      contextGraphId, ...(subGraphName === undefined ? {} : { subGraphName }), nquads: quad(contextGraphId),
      agentAddress: OWNER, publisherPeerId: PEER, shareOperationId: `names-from-peers-${shares}`, timestampMs: Date.now(),
    });
    // Signed by its author, so that only the name decides.
    const timestamp = new Date().toISOString();
    const signature = await WALLET.signMessage(computeGossipSigningPayload(GOSSIP_TYPE_WORKSPACE_PUBLISH, contextGraphId, timestamp, bytes));
    const envelope = encodeGossipEnvelope({
      version: GOSSIP_ENVELOPE_VERSION, type: GOSSIP_TYPE_WORKSPACE_PUBLISH, contextGraphId, agentAddress: WALLET.address,
      timestamp, signature: ethers.getBytes(signature), payload: bytes,
    });
    const { applied } = await (node as unknown as Internals).getOrCreateSharedMemoryHandler().handle(envelope, PEER);
    expect(await node.store.hasGraph(rootlessSharedMemoryGraphFromWire(bytes))).toBe(applied);
    return applied;
  }

  it('is not shared into a name of another graph, by sub-graph or by id', async () => {
    const node = await pair();
    await expect(share(node, 'library', 'drafts')).resolves.toBe(false);
    await expect(share(node, 'library/unknown')).resolves.toBe(false);
    await expect(share(node, 'library', 'notes')).resolves.toBe(true);
    await expect(share(node, 'library/drafts')).resolves.toBe(true);
    keep(node, 'LIBRARY');
    await expect(share(node, 'LIBRARY', 'drafts')).resolves.toBe(true);
  });

  it('is shared for a registered graph, not for an id inside that was only announced', async () => {
    const node = await start('core');
    keep(node, 'org/data');
    keep(node, 'org');
    await expect(share(node, 'org', 'data')).resolves.toBe(false);
    keep(node, 'org', { onChainId: '60' });
    await expect(share(node, 'org', 'data')).resolves.toBe(true);
    await expect(share(node, 'org/data')).resolves.toBe(false);
  });

  it('stays out of the inner graph when the outer one declares the sub-graph later', async () => {
    const node = await start('core');
    keep(node, 'library');
    keep(node, 'library/drafts');
    await declare(node, 'library');
    const drafts = contextGraphDataGraphUri('library/drafts');
    await node.store.insert([
      { subject: drafts, predicate: DKG_ONTOLOGY.RDF_TYPE, object: 'http://dkg.io/ontology/SubGraph', graph: `${contextGraphDataGraphUri('library')}/_meta` },
      { subject: drafts, predicate: DKG_ONTOLOGY.SCHEMA_NAME, object: '"drafts"', graph: `${contextGraphDataGraphUri('library')}/_meta` },
      { subject: drafts, predicate: 'http://dkg.io/ontology/createdBy', object: '"someone"', graph: `${contextGraphDataGraphUri('library')}/_meta` },
    ]);
    await expect(share(node, 'library', 'drafts')).resolves.toBe(false);
    await expect(share(node, 'library/drafts')).resolves.toBe(true);
    await expect(node.createSubGraph('library', 'drafts')).rejects.toThrow('Invalid sub-graph name "drafts"');
  });

  it('is not published into a name of another graph', async () => {
    const node = await pair();
    // Without a chain, every node takes publishes in the format that this message has.
    (node as unknown as { chain: unknown }).chain = new NoChainAdapter();
    const publish = (subGraphName: string) => (node as unknown as Internals).getOrCreateGossipPublishHandler().handlePublishMessage(encodePublishRequest({
      ual: '', nquads: quad('library'), contextGraphId: 'library', kas: [], subGraphName,
      publisherIdentity: new Uint8Array(32), publisherAddress: OWNER, startKAId: 0, endKAId: 0, chainId: 'mock:31337',
      publisherSignatureR: new Uint8Array(0), publisherSignatureVs: new Uint8Array(0),
    }), 'library');
    await publish('drafts');
    await publish('notes');
    const registered = await node.store.query(`SELECT ?s WHERE { GRAPH <${contextGraphDataGraphUri('library')}/_meta> { ?s <http://dkg.io/ontology/createdBy> ?by } }`);
    expect(registered.type === 'bindings' ? registered.bindings.map((row) => row.s) : []).toEqual([`${contextGraphDataGraphUri('library')}/notes`]);
    await expect(node.store.countQuads(`${contextGraphDataGraphUri('library')}/drafts`)).resolves.toBe(0);
  });

  it.each([[true, 1], [false, 2]])('is finalized only under its own graph (foreign name: %s)', async (foreign, triples) => {
    const { store, stageGraph } = createGraphFinalizationFixture();
    const { message, vmGraph } = await stageGraph(undefined, 'drafts');
    const asked = vi.fn(async () => foreign);
    const handler = new FinalizationHandler(store, legacyFinalizationChain(), { namesForeignStorage: asked });
    await handler.handleFinalizationMessage(encodeFinalizationMessage({ ...message, subGraphName: 'drafts' }), CG, PEER);
    expect(asked).toHaveBeenCalledWith(CG, 'drafts');
    // The fixture leaves one row in the target; a finalization replaces it with the two of the asset.
    await expect(store.countQuads(vmGraph)).resolves.toBe(triples);
    await store.close();
  });
});
