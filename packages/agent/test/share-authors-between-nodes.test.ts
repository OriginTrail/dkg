// SPDX-License-Identifier: Apache-2.0
/**
 * A share into a named sub-graph is stored under the author that its signatures
 * prove, between real nodes: a public graph of one node, a node that follows it,
 * and a third node that sends shares as bytes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  contextGraphSharedMemoryMetaUri, contextGraphSharedMemoryTopic, decodeGossipEnvelope, encodeGossipEnvelope, toAgentDid,
} from '@origintrail-official/dkg-core';
import { FANOUT_RESPONSE_REJECTED } from '../src/swm/substrate-fanout.js';
import { followPublicGraph, graphsHolding, publicGraph, sendShare, shareText, type RuleNode } from './_helpers/graph-rule-nodes.js';
import { connect, eventually, sharedChain, startNode, stopNodes } from './_helpers/listed-member-nodes.js';
import {
  AUTHOR, SECOND_AUTHOR, relayedShareRequest, signedEnvelope, subjectOf, unsignedEnvelope, type RelayedShareOptions,
} from './_helpers/relayed-share-fixtures.js';

const REPORTS = 'reports';
const ATTRIBUTED = 'http://www.w3.org/ns/prov#wasAttributedTo';

/** What the record of the share with this text says its author is, on this node. */
async function recordedAuthors(node: RuleNode, id: string, text: string): Promise<string[]> {
  const [graph] = await graphsHolding(node.agent, id, text);
  if (graph === undefined) return [];
  const asset = graph.split('/').slice(-2).join('/');
  const result = await node.agent.store.query(`SELECT DISTINCT ?author ?ual WHERE { GRAPH <${contextGraphSharedMemoryMetaUri(id, REPORTS)}> {
    ?share <http://dkg.io/ontology/kaUal> ?ual ; <${ATTRIBUTED}> ?author } }`);
  if (result.type !== 'bindings') throw new Error('the store answered another kind of query');
  return result.bindings.filter((row) => String(row['ual']).toLowerCase().endsWith(`/${asset.toLowerCase()}`))
    .map((row) => String(row['author']).toLowerCase());
}

/** The same for a share that comes over the topic: its content is stored a moment before its record. */
const recordedInTheEnd = (node: RuleNode, id: string, text: string) => eventually(
  () => recordedAuthors(node, id, text), (authors) => authors.length > 0, 30_000,
);

const didOf = (address: string) => toAgentDid(address).toLowerCase();
const holds = (node: RuleNode, id: string, text: string, count = 1) => eventually(
  () => graphsHolding(node.agent, id, text), (graphs) => graphs.length >= count, 30_000,
);

describe('a share into a sub-graph of a public graph that a node follows', () => {
  let owner: RuleNode;
  let follower: RuleNode;
  let sender: RuleNode;
  let id: string;
  let kaNumber = 100n;

  beforeAll(async () => {
    const chain = sharedChain();
    [owner, follower, sender] = [
      await startNode('owner', chain), await startNode('follower', chain), await startNode('sender', chain),
    ];
    await connect(follower.agent, owner.agent);
    await connect(sender.agent, owner.agent);
    await connect(sender.agent, follower.agent);
    id = `${owner.address.toLowerCase()}/journal`;
    const onChainId = await publicGraph(owner, id, [REPORTS]);
    await followPublicGraph(follower, owner, id, onChainId);
    await followPublicGraph(sender, owner, id, onChainId);
    await shareText(owner.agent, id, 'opening', 'the opening report', REPORTS);
    for (const node of [follower, sender]) expect(await holds(node, id, 'the opening report')).toHaveLength(1);
  }, 90_000);
  afterAll(stopNodes, 60_000);

  /** The message of one share of AUTHOR's asset with this text, from the sender's peer. */
  const request = (value: string, options: RelayedShareOptions = {}) => relayedShareRequest({
    value, contextGraphId: id, publisherPeerId: sender.agent.peerId, kaNumber: (kaNumber += 1n), assertionName: `report-${kaNumber}`, ...options,
  });
  const withoutSeal = { request: { authorSeal: undefined, assertionName: undefined } };

  /** Messages that name AUTHOR as their author, and carry no proof of it. */
  const UNPROVEN: [string, (value: string) => Promise<Uint8Array>][] = [
    ['no envelope', async (value) => request(value, withoutSeal)],
    ['an envelope without a signature', async (value) => unsignedEnvelope(await request(value, withoutSeal), id)],
    ['an envelope that names the author, without a signature', async (value) => encodeGossipEnvelope({
      ...decodeGossipEnvelope(unsignedEnvelope(await request(value, withoutSeal), id))!, agentAddress: AUTHOR.address,
    })],
    ['an envelope that names the author, signed with another key', async (value) => encodeGossipEnvelope({
      ...decodeGossipEnvelope(await signedEnvelope(await request(value, withoutSeal), SECOND_AUTHOR, { contextGraphId: id }))!,
      agentAddress: AUTHOR.address,
    })],
    ['an envelope that another author signed', async (value) => (
      signedEnvelope(await request(value, withoutSeal), SECOND_AUTHOR, { contextGraphId: id }))],
    ['the seal of another content', async (value) => (
      signedEnvelope(await request(value, {
        request: { nquads: new TextEncoder().encode(`<${subjectOf(value)}> <http://schema.org/name> "${value}, changed" <did:dkg:context-graph:${id}> .`) },
      }), SECOND_AUTHOR, { contextGraphId: id }))],
  ];

  it.each(UNPROVEN)('is not stored when it comes directly with %s', async (what, build) => {
    const text = `direct, ${what}`;
    const reply = await sendShare(sender.agent, follower.agent, await build(text));
    expect([...reply]).toEqual([...FANOUT_RESPONSE_REJECTED]);
    expect(await graphsHolding(follower.agent, id, text)).toEqual([]);
    expect(await graphsHolding(follower.agent, id, `${text}, changed`)).toEqual([]);
  });

  it('is not stored when it comes over the topic without a proof of its author, and the next one is', async () => {
    const topic = contextGraphSharedMemoryTopic(sender.agent.gossipWireIdFor(id));
    const texts: string[] = [];
    for (const [what, build] of UNPROVEN) {
      texts.push(`topic, ${what}`);
      await sender.agent.gossip.publish(topic, await build(texts.at(-1)!));
    }
    const last = 'topic, signed by its author';
    await sender.agent.gossip.publish(topic, await signedEnvelope(await request(last), AUTHOR, { contextGraphId: id }));
    expect(await holds(follower, id, last)).toHaveLength(1);
    expect(await recordedInTheEnd(follower, id, last)).toEqual([didOf(AUTHOR.address)]);
    for (const text of texts) {
      expect(await graphsHolding(follower.agent, id, text)).toEqual([]);
      expect(await graphsHolding(follower.agent, id, `${text}, changed`)).toEqual([]);
    }
  });

  it.each<[string, (value: string) => Promise<Uint8Array>]>([
    ['the author signed it', async (value) => signedEnvelope(await request(value), AUTHOR, { contextGraphId: id })],
    ['the author signed it, and it carries no seal', async (value) => (
      signedEnvelope(await request(value, withoutSeal), AUTHOR, { contextGraphId: id }))],
  ])('is stored under its author when %s', async (what, build) => {
    const text = `stored, ${what}`;
    expect([...await sendShare(sender.agent, follower.agent, await build(text))]).toEqual([]);
    expect(await graphsHolding(follower.agent, id, text)).toHaveLength(1);
    expect(await recordedAuthors(follower, id, text)).toEqual([didOf(AUTHOR.address)]);
  });

  it('is stored when it carries the seal of its author and another agent signed the message', async () => {
    const text = 'stored, with the seal of its author';
    const bytes = await signedEnvelope(await request(text), SECOND_AUTHOR, { contextGraphId: id });
    expect([...await sendShare(sender.agent, follower.agent, bytes)]).toEqual([]);
    expect(await graphsHolding(follower.agent, id, text)).toHaveLength(1);
    // Both of them signed, so the record may name either.
    const recorded = await recordedAuthors(follower, id, text);
    expect(recorded).toHaveLength(1);
    expect([didOf(AUTHOR.address), didOf(SECOND_AUTHOR.address)]).toContain(recorded[0]);
  });

  it('is not taken a second time from another node', async () => {
    const text = 'sent once';
    const bytes = await signedEnvelope(await request(text), AUTHOR, { contextGraphId: id });
    expect([...await sendShare(sender.agent, follower.agent, bytes)]).toEqual([]);
    const before = await recordedAuthors(follower, id, text);
    expect([...await sendShare(owner.agent, follower.agent, bytes)]).toEqual([...FANOUT_RESPONSE_REJECTED]);
    expect(await graphsHolding(follower.agent, id, text)).toHaveLength(1);
    expect(await recordedAuthors(follower, id, text)).toEqual(before);
  });

  it('is not stored when its author signed it for another graph', async () => {
    const elsewhere = 'signed for another graph';
    const other = await signedEnvelope(await request(elsewhere, withoutSeal), AUTHOR, { contextGraphId: `${id}-two` });
    expect([...await sendShare(sender.agent, follower.agent, other)]).toEqual([...FANOUT_RESPONSE_REJECTED]);
    expect(await graphsHolding(follower.agent, id, elsewhere)).toEqual([]);
  });

  it('reaches the other nodes from every agent of a node, with the ordinary calls', async () => {
    await shareText(follower.agent, id, 'from-the-follower', 'a report of the follower', REPORTS);
    for (const node of [owner, sender]) {
      expect(await holds(node, id, 'a report of the follower')).toHaveLength(1);
      expect(await recordedInTheEnd(node, id, 'a report of the follower')).toEqual([didOf(follower.address)]);
    }
    const second = (await follower.agent.registerAgent('second')).agentAddress;
    const scope = { subGraphName: REPORTS, agentAddress: second };
    await follower.agent.assertion.create(id, 'from-the-second', scope);
    await follower.agent.assertion.write(id, 'from-the-second', [
      { subject: 'urn:test:rule:second', predicate: 'http://schema.org/name', object: '"a report of the second agent"' },
    ], scope);
    await follower.agent.assertion.finalize(id, 'from-the-second', { ...scope, authorAgentAddress: second });
    await follower.agent.assertion.promote(id, 'from-the-second', scope);
    for (const node of [owner, sender]) expect(await holds(node, id, 'a report of the second agent')).toHaveLength(1);
  });

  it('comes with a sync as content, and the author that the record names stays unproven', async () => {
    const text = 'a report with another name';
    await shareText(owner.agent, id, 'renamed', text, REPORTS);
    const metadata = contextGraphSharedMemoryMetaUri(id, REPORTS);
    const [graph] = await holds(owner, id, text);
    const number = graph!.split('/').at(-1)!;
    const rows = await owner.agent.store.query(`SELECT DISTINCT ?share ?author WHERE { GRAPH <${metadata}> {
      ?share <http://dkg.io/ontology/kaUal> ?ual ; <${ATTRIBUTED}> ?author
      FILTER(STRENDS(LCASE(STR(?ual)), "${owner.address.toLowerCase()}/${number}")) } }`);
    if (rows.type !== 'bindings') throw new Error('the store answered another kind of query');
    expect(rows.bindings.length).toBeGreaterThan(0);
    for (const row of rows.bindings) {
      await owner.agent.store.deleteByPattern({ graph: metadata, subject: String(row['share']), predicate: ATTRIBUTED });
      await owner.agent.store.insert([{ graph: metadata, subject: String(row['share']), predicate: ATTRIBUTED, object: toAgentDid(AUTHOR.address) }]);
    }

    const chain = Reflect.get(owner.agent, 'chain') as { contextGraphs: Map<unknown, unknown> };
    const shared = sharedChain();
    Reflect.set(shared.first, 'contextGraphs', chain.contextGraphs);
    const late = await startNode('late', shared);
    await connect(late.agent, owner.agent);
    const onChainId = (await owner.agent.getContextGraphOnChainId(id))!;
    await followPublicGraph(late, owner, id, onChainId);
    await late.agent.syncSharedMemoryFromPeer(owner.agent.peerId, [id]);
    expect(await holds(late, id, text)).toHaveLength(1);
    expect(await recordedAuthors(late, id, text)).not.toContain(didOf(AUTHOR.address));
  }, 60_000);
});
