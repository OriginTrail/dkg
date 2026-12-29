// SPDX-License-Identifier: Apache-2.0
/**
 * Real agents over libp2p on 127.0.0.1 and one in-memory chain: a direct
 * publish to a context graph without a registration reaches the other nodes,
 * and a node that knows the graph to be registered takes the graph-scoped
 * format only.
 */
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  contextGraphPublishTopic, contextGraphUpdateTopic, decodePublishRequest, encodePublishRequest,
  SYSTEM_CONTEXT_GRAPHS,
} from '@origintrail-official/dkg-core';
import type { ContextGraphSubscriptionRecord, DKGAgent } from '../src/index.js';
import { connect, eventually, savedRows, sharedChain, sleep, startNode, stopNodesAfterEach } from './_helpers/listed-member-nodes.js';

stopNodesAfterEach();

const NAME = 'http://schema.org/name';
const quad = (name: string) => ({ subject: `urn:test:${name}`, predicate: NAME, object: `"${name}"`, graph: '' });

const namesIn = async (agent: DKGAgent, contextGraphId: string): Promise<string[]> => {
  const result = await agent.store.query(
    `SELECT ?name WHERE { GRAPH <did:dkg:context-graph:${contextGraphId}> { ?s <${NAME}> ?name FILTER(STRSTARTS(STR(?s), "urn:test:")) } }`,
  );
  return result.type === 'bindings' ? result.bindings.map((row) => row['name']!).sort() : [];
};
const holds = (agent: DKGAgent, contextGraphId: string, names: string[]) => (
  eventually(() => namesIn(agent, contextGraphId), (found) => found.length >= names.length)
);

/** What the node sends over gossip from now on, by topic. */
function sentBy(agent: DKGAgent): () => Array<[string, Uint8Array]> {
  const { mock } = vi.spyOn(agent.gossip, 'publish');
  return () => mock.calls.map(([topic, data]) => [topic, data] as [string, Uint8Array]);
}

/** The nodes see each other on the graph's publish topic. */
async function meet(publisher: DKGAgent, reader: DKGAgent, contextGraphId: string): Promise<void> {
  const topic = contextGraphPublishTopic(contextGraphId);
  const peers = () => publisher.gossip.getSubscribers(topic);
  expect(await eventually(peers, (found) => found.includes(reader.peerId))).toContain(reader.peerId);
  await sleep(1_500);
}

/** Connected nodes that follow the publish topics, and hear each other's announcements of new graphs. */
async function nodes(readerOptions: Parameters<typeof startNode>[2] = {}) {
  const chain = sharedChain();
  const publisher = await startNode('Publisher', chain, { catalog: false });
  const reader = await startNode('Reader', chain, { catalog: false, ...readerOptions });
  await connect(reader.agent, publisher.agent);
  await meet(publisher.agent, reader.agent, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);
  return { chain, publisher, reader };
}

/** The reader takes the graph's own metadata over, as a sync with its curator does. */
async function takeMetadata(publisher: DKGAgent, reader: DKGAgent, contextGraphId: string): Promise<void> {
  const graph = `did:dkg:context-graph:${contextGraphId}/_meta`;
  const own = await publisher.store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
  if (own.type !== 'bindings') throw new Error('the graph has no metadata');
  await reader.store.insert(own.bindings.map((row) => ({ subject: row['s']!, predicate: row['p']!, object: row['o']!, graph })));
}

/** Both nodes follow the graph, and the reader has the graph's own metadata, as it does once it has joined. */
async function follow(publisher: DKGAgent, reader: DKGAgent, contextGraphId: string): Promise<void> {
  await takeMetadata(publisher, reader, contextGraphId);
  publisher.subscribeToContextGraph(contextGraphId);
  reader.subscribeToContextGraph(contextGraphId);
  expect(await eventually(() => reader.hasConfirmedMetaState(contextGraphId), Boolean)).toBe(true);
  await meet(publisher, reader, contextGraphId);
}

/** What the node's chain poller tells it of a registration of the graph's name. */
function seeRegistration(node: DKGAgent, contextGraphId: string, onChainId: string, owner: string, accessPolicy = 0): void {
  node.applyOnChainContextGraphObservation({
    contextGraphId: onChainId, owner, accessPolicy, nameHash: ethers.id(contextGraphId), observedAtBlock: 1,
  }, { source: 'event' });
  expect(node.getSubscribedContextGraphs().get(contextGraphId)?.onChainId).toBe(onChainId);
}

describe('a direct publish to a graph without a registration', () => {
  it('reaches another node, and sends no update', async () => {
    const { publisher: { agent: publisher }, reader: { agent: reader } } = await nodes();
    const graph = 'free-public';
    await publisher.createContextGraph({ id: graph, name: 'Free public', description: '' });
    await follow(publisher, reader, graph);

    const sent = sentBy(publisher);
    const result = await publisher.publish(graph, [quad('first')]);
    expect(await holds(reader, graph, ['first'])).toEqual(['"first"']);
    // Another wallet's registration of the same name is not this graph's.
    seeRegistration(reader, graph, '77', ethers.Wallet.createRandom().address);
    await publisher.publish(graph, [quad('second')]);
    expect(await holds(reader, graph, ['first', 'second'])).toEqual(['"first"', '"second"']);

    // The format of 10.2.6 and 10.2.7: a manifest, and no graph scope.
    const messages = sent().filter(([topic]) => topic === contextGraphPublishTopic(graph)).map(([, data]) => decodePublishRequest(data));
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ contextGraphId: graph, ual: result.ual, kas: [{ rootEntity: 'urn:test:first' }] });
    expect(messages[0]!.contentScopeVersion ?? 0).toBe(0);
    // Nothing there is on chain, so there is no asset whose update another node would check.
    expect(result.onChainResult).toBeUndefined();
    expect(sent().filter(([topic]) => topic === contextGraphUpdateTopic(graph))).toEqual([]);
  }, 90_000);

  it('reaches the members of a private graph', async () => {
    const { publisher, reader: member } = await nodes();
    const graph = `${publisher.address.toLowerCase()}/free-private`;
    await publisher.agent.createContextGraph({
      id: graph, name: 'Free private', accessPolicy: 1, callerAgentAddress: publisher.address,
      allowedPeers: [publisher.agent.peerId, member.agent.peerId],
    });
    await follow(publisher.agent, member.agent, graph);

    await publisher.agent.publish(graph, [quad('first')]);
    expect(await holds(member.agent, graph, ['first'])).toEqual(['"first"']);

    // Another wallet's registration of the same name is not this graph's.
    seeRegistration(member.agent, graph, '77', ethers.Wallet.createRandom().address);
    await publisher.agent.publish(graph, [quad('second')]);
    expect(await holds(member.agent, graph, ['first', 'second'])).toEqual(['"first"', '"second"']);
  }, 90_000);
});

describe('a direct publish to a graph that gets registered', () => {
  it('is ignored in the old format from then on, and what was stored stays', async () => {
    const { subscriptions } = savedRows();
    const wallet = ethers.Wallet.createRandom();
    const { chain, publisher, reader: { agent: reader, dataDir } } = await nodes({ wallet, subscriptions });
    const graph = `${publisher.address.toLowerCase()}/registered-later`;
    await publisher.agent.createContextGraph({ id: graph, name: 'Later', description: '', callerAgentAddress: publisher.address });
    await follow(publisher.agent, reader, graph);
    expect(await reader.isKnownRegisteredContextGraph(graph)).toBe(false);

    const sent = sentBy(publisher.agent);
    await publisher.agent.publish(graph, [quad('before')]);
    expect(await holds(reader, graph, ['before'])).toEqual(['"before"']);
    const message = sent().find(([topic]) => topic === contextGraphPublishTopic(graph))![1];
    const text = decodePublishRequest(message);

    const { onChainId } = await publisher.agent.registerContextGraph(graph, { callerAgentAddress: publisher.address });
    seeRegistration(reader, graph, String(onChainId), publisher.address);
    expect(await reader.isKnownRegisteredContextGraph(graph)).toBe(true);

    const later = encodePublishRequest({
      ...text,
      ual: `${text.ual}9`,
      nquads: new TextEncoder().encode(`<urn:test:after> <${NAME}> "after" .`),
      kas: text.kas.map((ka) => ({ ...ka, rootEntity: 'urn:test:after' })),
    });
    const handled = async (node: DKGAgent) => {
      await node.getOrCreateGossipPublishHandler().handlePublishMessage(later, graph, undefined, publisher.agent.peerId);
      return namesIn(node, graph);
    };
    expect(await handled(reader)).toEqual(['"before"']);

    // With the number on the saved row and in the graph's metadata, the node knows it again right at its next start.
    await takeMetadata(publisher.agent, reader, graph);
    expect(await eventually(() => subscriptions.get(graph)?.onChainId, Boolean)).toBe(String(onChainId));
    await reader.stop();
    const again = (await startNode('Reader', chain, {
      catalog: false, wallet, dataDir, subscriptions: new Map<string, ContextGraphSubscriptionRecord>(subscriptions),
    })).agent;
    expect(await again.isKnownRegisteredContextGraph(graph)).toBe(true);
    expect(await handled(again)).not.toContain('"after"');
  }, 120_000);
});
