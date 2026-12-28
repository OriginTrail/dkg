// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  SYSTEM_CONTEXT_GRAPHS, contextGraphDataGraphUri, encodeFinalizationMessage, encodePublishRequest,
  type ContextGraphIdV1, type EvmAddressV1, type NetworkIdV1,
} from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';
import { refusesResolvedName } from '../src/context-graph-auto-follow.js';
import type { ContextGraphDiscoveryMetadata, ContextGraphSub } from '../src/dkg-agent-types.js';
import { FinalizationHandler } from '../src/finalization-handler.js';
import {
  RFC64_UNREGISTERED_REPLICA_AUTHORITY_PREDICATE_V1, mintRfc64UnregisteredReplicaAuthorityEvidenceV1,
} from '../src/rfc64/unregistered-replica-authority-v1.js';
import { encodeRootlessWorkspaceRequest, rootlessSharedMemoryGraphFromWire } from '../../publisher/test/_helpers/rootless-workspace.js';
import { CG, createGraphFinalizationFixture, legacyFinalizationChain } from './_helpers/graph-finalization-fixture.js';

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
afterEach(async () => {
  vi.restoreAllMocks();
  if (agent) {
    await agent.stop();
    await agent.store.close();
  }
  agent = undefined;
});

async function start(nodeRole: 'core' | 'edge'): Promise<DKGAgent> {
  const created = await DKGAgent.create({ name: 'NamesFromPeers', nodeRole, chainAdapter: new MockChainAdapter(), store: new OxigraphStore() });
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
/** Lets the check of a discovered id finish; it reads only the in-memory store. */
const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 50); });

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

  it('does not take up an id that is only a wallet address, whoever registered it', async () => {
    const node = await start('core');
    expect(await discover(node, OWNER, { creator: OWNER, onChainId: '1' })).toBe(false);
    expect(node.getSubscribedContextGraphs().get(OWNER)?.subscribed).toBe(false);
    // The wallet's own graphs are free of it.
    expect(await discover(node, `${OWNER}/library`)).toBe(true);
  });

  it('takes a deeper wallet id only from that wallet', async () => {
    const node = await start('core');
    const deeper = `${OWNER}/library/drafts`;
    expect(await discover(node, deeper)).toBe(false);
    expect(await discover(node, deeper, { creator: OTHER, onChainId: '3' })).toBe(false);
    expect(await discover(node, deeper, { creator: WALLET.address, onChainId: '3' })).toBe(true);
  });

  it('takes a wallet id into its names once the wallet has signed the announcement', async () => {
    const node = await start('core');
    const kept = `${OWNER}/library/drafts`;
    const announced = `${OWNER}/library`;
    keep(node, kept);
    expect(await discover(node, announced)).toBe(false);
    await announceSigned(node, announced, OTHER_WALLET);
    expect(await discover(node, announced)).toBe(false);
    await node.store.dropGraph(contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY));
    await announceSigned(node, announced, WALLET);
    expect(await discover(node, announced)).toBe(true);
    expect(follows(node, kept)).toBe(true);
  });

  it.each([
    ['the earlier one first', ['4', '9']],
    ['the later one first', ['9', '4']],
  ])('lets the earlier registration count for other ids, with %s', async (_label, order) => {
    const node = await start('core');
    const idOf = (onChainId: string) => (onChainId === '4' ? 'library' : 'library/drafts');
    for (const onChainId of order) await discover(node, idOf(onChainId), { onChainId });
    expect(follows(node, 'library')).toBe(true);
    expect(follows(node, 'library/drafts')).toBe(order[0] === '9');
  });

  it('does not follow an unregistered id around or inside a kept one', async () => {
    const node = await start('core');
    keep(node, 'library/drafts');
    expect(await discover(node, 'library')).toBe(false);
    expect(await discover(node, 'library/drafts/deeper')).toBe(false);
    expect(await discover(node, 'library/other')).toBe(true);
  });

  it('never follows one around or inside a graph created here', async () => {
    const node = await start('core');
    await node.createContextGraph({ id: 'library', name: 'Library' });
    expect(await discover(node, 'library/drafts', { onChainId: '1' })).toBe(false);
  });

  it('does not follow an id under a name the kept graph uses for a sub-graph, even from its wallet', async () => {
    const node = await start('core');
    const library = `${OWNER}/library`;
    await node.createContextGraph({ id: library, name: 'Library' });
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
    ['inside a kept graph', 'library/drafts', 'binding-conflict', 'namespace-conflict'],
    ['beside it', 'other/drafts', null, 'recorded'],
  ])('hosts, and gives a graph known by its name hash, an id %s only when the name is free', async (_label, id, refusal, hosted) => {
    const node = await start('core');
    keep(node, 'library', { onChainId: '4' });
    const internals = node as unknown as Internals;
    const nameHash = ethers.id(id).toLowerCase();
    node.setContextGraphSubscription(nameHash, { subscribed: true, synced: false, onChainHash: nameHash, onChainId: '9' });
    const target = { nameHash, onChainId: '9' };
    expect(internals.contextGraphNameAdoptionRefusal(target, id)).toBe(refusal);
    const chain = new MockChainAdapter('mock:31337', undefined, { initialContextGraphId: 12n });
    await chain.createOnChainContextGraph({ accessPolicy: 0, publishPolicy: 1, nameHash } as never);
    internals.chain = chain;
    await expect(node.recordCoreHostedPublicCg('12', id, { namespaceVerified: true, nudge: false })).resolves.toBe(hosted);
    expect(node.getSubscribedContextGraphs().get(id)?.coreHosted === true).toBe(hosted === 'recorded');
    if (refusal !== null) {
      const warn = vi.spyOn(internals.log, 'warn');
      await expect(internals.adoptVerifiedContextGraphCleartext(target, id, 'local-store')).resolves.toBe(false);
      expect(warn.mock.calls.map(([, message]) => String(message))).toEqual([expect.stringContaining('its names belong to a context graph kept here')]);
      expect(node.getSubscribedContextGraphs().has(id)).toBe(false);
    }
  });

  it('does not let a name-hash row become an id in the names of a kept graph', () => {
    const node = { subscribedContextGraphs: new Map([
      ['library', { subscribed: true, onChainId: '4' }], [`${OWNER}/library`, { subscribed: true }], ['around/inner', { coreHosted: true, onChainId: '8' }],
    ]), localContextGraphProvenance: { hasLocalCreate: () => false } };
    const refused = (id: string, onChainId: string, hostedOnly = true) => refusesResolvedName(node, id, onChainId, hostedOnly);
    expect(refused('library/drafts', '9')).toBe(true);
    expect(refused(`${OWNER}/library/drafts`, '9')).toBe(true);
    expect(refused('around', '9')).toBe(true);
    expect(refused(OWNER, '9')).toBe(true);
    expect(refused('around', '3')).toBe(false);
    expect(refused('library', '9')).toBe(false);
    expect(refused('other', '9')).toBe(false);
    expect(refused(OTHER, '9', false)).toBe(false);
  });
});

describe('a follow that a person asks for', () => {
  const outcome = async (node: DKGAgent, id: string) => (await node.resolveContextGraphSubscriptionBootstrapAuthority(id)).outcome;

  it.each([['around', 'library'], ['inside', 'library/drafts/deeper']])('is denied for an id %s a kept one', async (_relation, id) => {
    const node = await start('edge');
    await node.createContextGraph({ id: 'library/drafts', name: 'Drafts' });
    await expect(outcome(node, id)).resolves.toBe('denied');
    await expect(node.signJoinRequest(id, OWNER)).rejects.toThrow('already exists');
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
      publisherPeerId: PEER, shareOperationId: `names-from-peers-${shares}`, timestampMs: Date.now(),
    });
    const { applied } = await (node as unknown as Internals).getOrCreateSharedMemoryHandler().handle(bytes, PEER);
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

  it('is not published into a name of another graph', async () => {
    const node = await pair();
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
