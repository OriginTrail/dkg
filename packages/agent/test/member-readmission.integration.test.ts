// SPDX-License-Identifier: Apache-2.0

/**
 * A member who is removed from a private context graph and invited again, with
 * real agents over libp2p on 127.0.0.1 and one in-memory chain. Every node of
 * the graph counts the member again, and keeps doing so.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { contextGraphDataGraphUri, contextGraphMetaGraphUri, DKG_ONTOLOGY } from '@origintrail-official/dkg-core';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { DKGAgent, type ContextGraphMembershipStore, type ContextGraphSubscriptionRecord } from '../src/index.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';

interface Internals {
  readonly store: TripleStore;
  insertSyncedQuadsAndInvalidateListCache(quads: Quad[], options?: { fromPeerId?: string }): Promise<void>;
}

const agents = new Set<DKGAgent>();
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled([...agents].map((agent) => agent.stop()));
  agents.clear();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}, 60_000);

/** One chain, seen by each node through an adapter that signs with that node's own wallet. */
function sharedChain() {
  const first = new MockChainAdapter('mock:31337', ethers.Wallet.createRandom().address);
  return (signer: string): MockChainAdapter => Object.assign(
    new MockChainAdapter('mock:31337', signer), { contextGraphs: Reflect.get(first, 'contextGraphs') },
  );
}

type MembershipRow = Parameters<ContextGraphMembershipStore['upsert']>[0];
/** What outlives a node's process: its wallet, its data directory and the two tables the daemon keeps for it. */
interface Kept {
  readonly wallet: ethers.HDNodeWallet;
  readonly dataDir: string;
  readonly members: Map<string, MembershipRow>;
  readonly subscriptions: Map<string, ContextGraphSubscriptionRecord>;
}

async function startNode(name: string, chain: ReturnType<typeof sharedChain>, before?: { readonly kept: Kept }) {
  let kept = before?.kept;
  if (kept === undefined) {
    kept = {
      wallet: ethers.Wallet.createRandom(), dataDir: await mkdtemp(join(tmpdir(), 'dkg-readmission-')), members: new Map(), subscriptions: new Map(),
    };
    dirs.push(kept.dataDir);
  }
  const { wallet, dataDir, members, subscriptions } = kept;
  const memberKey = (...parts: readonly string[]) => parts.join('\n').toLowerCase();
  const agent = await DKGAgent.create({
    name, dataDir, chainAdapter: chain(wallet.address), bootstrapPeers: [], listenHost: '127.0.0.1', listenPort: 0, skills: [],
    kaNumberAllocator: makeTestKaNumberAllocator(),
    chainConfig: { rpcUrl: 'http://127.0.0.1:0', hubAddress: ethers.ZeroAddress, operationalKeys: [wallet.privateKey] },
    contextGraphMembershipStore: {
      loadAll: async () => [...members.values()],
      upsert: async (row) => { members.set(memberKey(row.contextGraphId, row.principalType, row.principalId), { ...row }); },
      delete: async (...key) => { members.delete(memberKey(...key)); },
    },
    contextGraphSubscriptionStore: {
      loadAll: async () => [...subscriptions.values()],
      save: async (row) => { subscriptions.set(row.id, { ...row }); },
      delete: async (id) => { subscriptions.delete(id); },
    },
  });
  agents.add(agent);
  await agent.start();
  return { agent, kept, address: agent.getDefaultAgentAddress()!, internals: agent as unknown as Internals };
}
type Node = Awaited<ReturnType<typeof startNode>>;

async function stopNode(node: Node): Promise<void> {
  await node.agent.stop();
  agents.delete(node.agent);
}

async function connect(from: Node, to: Node): Promise<void> {
  await from.agent.connectTo(to.agent.multiaddrs.find((address) => address.includes('/tcp/') && !address.includes('/p2p-circuit'))!);
  await vi.waitFor(async () => {
    expect((await from.agent.node.libp2p.peerStore.get(to.agent.node.libp2p.peerId)).protocols.length).toBeGreaterThan(0);
  }, { timeout: 20_000, interval: 100 });
}

/** The member asks to join by hand, and the curator approves. */
async function joinGraph(member: Node, curator: Node, contextGraphId: string): Promise<void> {
  const request = await member.agent.signJoinRequest(contextGraphId);
  await member.agent.forwardJoinRequest(contextGraphId, request, 'member', curator.agent.peerId);
  await curator.agent.approveJoinRequest(contextGraphId, member.address, curator.address);
  await vi.waitFor(async () => expect(await member.agent.hasConfirmedMetaState(contextGraphId)).toBe(true), { timeout: 30_000, interval: 200 });
}

/** The rows of the graph's root that say something about removed members. */
async function removalRowsOf(node: Node, contextGraphId: string): Promise<Quad[]> {
  const [subject, graph] = [contextGraphDataGraphUri(contextGraphId), contextGraphMetaGraphUri(contextGraphId)];
  const result = await node.internals.store.query(`SELECT ?p ?o WHERE { GRAPH <${graph}> { <${subject}> ?p ?o } }`);
  return (result.type === 'bindings' ? result.bindings : [])
    .filter((row) => /#revokedAgent(At)?>?$/u.test(row['p']!))
    .map((row) => ({ subject, predicate: row['p']!, object: row['o']!, graph }));
}

/** A new activity record: a row that every node passes on to the graph's members, and that says nothing about them. */
const newRow = (contextGraphId: string): Quad => ({
  subject: `did:dkg:activity:${randomUUID()}`, predicate: 'https://schema.org/comment', object: '"new"', graph: contextGraphMetaGraphUri(contextGraphId),
});

async function holds(node: Node, { subject, graph }: Quad): Promise<boolean> {
  const result = await node.internals.store.query(`ASK { GRAPH <${graph}> { <${subject}> ?p ?o } }`);
  return result.type === 'boolean' && result.value;
}

/**
 * Whether `by` counts the member: on its own list, and when the member's node asks it for the graph. The answer is
 * a row that only `by` holds until then, or a refusal. A sync that was under way already may bring neither.
 */
async function counts(by: Node, member: Node, contextGraphId: string): Promise<{ listed: boolean; served: boolean; denied: boolean }> {
  const listed = (await by.agent.getContextGraphAllowedAgents(contextGraphId))
    .some((address) => address.toLowerCase() === member.address.toLowerCase());
  const row = newRow(contextGraphId);
  await by.internals.store.insert([row]);
  let [served, denied] = [false, false];
  for (let round = 0; round < 3 && !served && !denied; round += 1) {
    await member.agent.syncFromPeer(by.agent.peerId, [contextGraphId], undefined, () => { denied = true; });
    served = await holds(member, row);
  }
  return { listed, served, denied };
}

const MEMBER = { listed: true, served: true, denied: false };
const REMOVED = { listed: false, served: false, denied: true };

describe('a member who is removed from a private graph and invited again', () => {
  it.each<[string, boolean, 'page' | 'refresh']>([
    ['a registered graph', true, 'page'], ['an unregistered graph', false, 'page'],
    ['an unregistered graph, where one hears of the invitation only with a refresh', false, 'refresh'],
  ])('counts again on every node of %s', async (_name, registered, way) => {
    const chain = sharedChain();
    let curator = await startNode('Curator', chain);
    const [reader, older, returning] = [await startNode('Reader', chain), await startNode('Older', chain), await startNode('Returning', chain)];
    const id = `${curator.address.toLowerCase()}/readmission`;
    await curator.agent.createContextGraph({ id, name: 'Readmission', accessPolicy: 1, callerAgentAddress: curator.address });
    if (registered) await curator.agent.registerContextGraph(id, { callerAgentAddress: curator.address });
    for (const node of [reader, older, returning]) {
      await connect(node, curator);
      await joinGraph(node, curator, id);
    }
    await connect(reader, older);
    await connect(returning, reader);
    const fetch = (to: Node, from: Node) => to.agent.syncFromPeer(from.agent.peerId, [id]);
    await fetch(reader, curator);
    expect(await counts(reader, returning, id)).toEqual(MEMBER);

    await curator.agent.removeAgentFromContextGraph(id, returning.address, curator.address);
    for (const node of [reader, older]) await fetch(node, curator);
    expect(await counts(reader, returning, id)).toEqual(REMOVED);
    const removal = await removalRowsOf(older, id);
    expect(removal.map(({ predicate }) => predicate)).toContain(DKG_ONTOLOGY.DKG_REVOKED_AGENT);

    const received = vi.spyOn(reader.internals, 'insertSyncedQuadsAndInvalidateListCache');
    const [curatorPeer, olderPeer] = [curator.agent.peerId, older.agent.peerId];
    const receivedFrom = (peerId: string) => received.mock.calls.filter(([, options]) => options?.fromPeerId === peerId);
    await curator.agent.inviteAgentToContextGraph(id, returning.address, curator.address);
    if (way === 'page') {
      await fetch(reader, curator);
      expect(await counts(reader, returning, id), 'with the curator\'s next page').toEqual(MEMBER);
    }
    expect(await counts(curator, returning, id)).toEqual(MEMBER);
    expect(await reader.agent.refreshMetaFromCurator(id, { force: true })).toBe(true);
    expect(await counts(reader, returning, id), 'after a new list from the curator').toEqual(MEMBER);

    // An earlier version keeps the removal and passes it on with every page.
    await older.internals.store.insert(removal);
    for (const node of [reader, curator]) await fetch(node, older);
    expect(receivedFrom(olderPeer).some(([quads]) => quads.some(({ predicate }) => predicate === DKG_ONTOLOGY.DKG_REVOKED_AGENT))).toBe(true);
    expect(await counts(reader, returning, id), 'after another member\'s page').toEqual(MEMBER);
    expect(await counts(curator, returning, id), 'on the curator\'s node').toEqual(MEMBER);

    // The reader starts again while the curator's node is off, and gets the removal once more: as an earlier version
    // states it, without a time, and then as it was.
    for (const node of [reader, curator]) await stopNode(node);
    expect(receivedFrom(curatorPeer).length > 0, 'whether the reader got a page of the curator since the invitation').toBe(way === 'page');
    const restarted = await startNode('Reader', chain, reader);
    await connect(returning, restarted);
    const untimed = removal.filter(({ predicate }) => predicate === DKG_ONTOLOGY.DKG_REVOKED_AGENT);
    expect([untimed.length, removal.length]).toEqual([1, 2]);
    for (const rows of [untimed, removal]) {
      const marker = newRow(id);
      await restarted.internals.insertSyncedQuadsAndInvalidateListCache([...rows, marker], { fromPeerId: older.agent.peerId });
      expect(await holds(restarted, marker), 'the page is stored').toBe(true);
      expect(await removalRowsOf(restarted, id)).toEqual([]);
      expect(await counts(restarted, returning, id), 'after a restart, without the curator').toEqual(MEMBER);
    }
    await connect(older, restarted);
    await fetch(restarted, older);
    expect(await counts(restarted, returning, id), 'with another member\'s page after the restart').toEqual(MEMBER);

    curator = await startNode('Curator', chain, curator);
    for (const node of [restarted, older, returning]) await connect(node, curator);
    await fetch(curator, older);
    expect(await counts(curator, returning, id), 'on the curator\'s node after a restart').toEqual(MEMBER);
    await fetch(restarted, curator);
    expect(await counts(restarted, returning, id), 'with the curator again').toEqual(MEMBER);
    expect(await returning.agent.refreshMetaFromCurator(id, { force: true }), 'the member\'s own node reads the graph again').toBe(true);

    await curator.agent.removeAgentFromContextGraph(id, returning.address, curator.address);
    await fetch(older, curator);
    await fetch(restarted, older);
    expect(await counts(restarted, returning, id), 'after a second removal').toEqual(REMOVED);

    await stopNode(restarted);
    await curator.agent.inviteAgentToContextGraph(id, returning.address, curator.address);
    const late = await startNode('Reader', chain, reader);
    await connect(late, curator);
    await connect(returning, late);
    await fetch(late, curator);
    expect(await counts(late, returning, id), 'invited while the node was off').toEqual(MEMBER);
  }, 180_000);

  it('counts again at once when an invitation that broke off halfway is repeated', async () => {
    const chain = sharedChain();
    const [curator, returning] = [await startNode('Curator', chain), await startNode('Returning', chain)];
    const [id, member] = [`${curator.address.toLowerCase()}/repeated`, returning.address];
    await curator.agent.createContextGraph({ id, name: 'Repeated', accessPolicy: 1, callerAgentAddress: curator.address });
    await curator.agent.registerContextGraph(id, { callerAgentAddress: curator.address });
    await connect(returning, curator);
    await joinGraph(returning, curator, id);
    await curator.agent.removeAgentFromContextGraph(id, member, curator.address);
    // The contract has the member again, but the node stopped before it stored that.
    const onChainId = (Reflect.get(curator.agent, 'subscribedContextGraphs') as Map<string, { onChainId?: string }>).get(id)!.onChainId!;
    await (Reflect.get(curator.agent, 'chain') as MockChainAdapter).addContextGraphParticipantAgent(BigInt(onChainId), member);
    expect(await counts(curator, returning, id), 'before the invitation is repeated').toEqual(REMOVED);
    const events: string[] = [];
    const projection = Reflect.get(curator.agent, 'contextGraphMetaProjection') as { onFactsWritten: (written: string) => void };
    const tell = projection.onFactsWritten;
    projection.onFactsWritten = (written) => { events.push(`told of ${written}`); tell(written); };
    const { store } = curator.internals;
    const update = store.update!.bind(store);
    vi.spyOn(store, 'update').mockImplementation(async (...args) => {
      await update(...args);
      if (args[1]?.source === 'agent.contextGraph.readmitMember') events.push('the removal has ended');
    });
    await curator.agent.inviteAgentToContextGraph(id, member, curator.address);
    expect(events).toContain('the removal has ended');
    expect(events.slice(events.indexOf('the removal has ended') + 1)).toContain(`told of ${id}`);
    expect(await counts(curator, returning, id)).toEqual(MEMBER);
  }, 60_000);
});
