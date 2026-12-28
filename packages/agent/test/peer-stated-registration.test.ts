// SPDX-License-Identifier: Apache-2.0
/** Whose word counts for whether a graph is registered: this node's and the curator's. */
import { DKG_ONTOLOGY, contextGraphMetaGraphUri } from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { LocalContextGraphRegistrationStatusStore } from '../src/local-context-graph-registration-status.js';
import { countStatedRegistration, countedRegistrationFacts } from '../src/peer-stated-registration.js';
import { signedPeerWalletsOf } from '../src/private-graph-member-proof.js';
import { sharedChain, startNode, stopNodesAfterEach } from './_helpers/listed-member-nodes.js';

stopNodesAfterEach();

const GRAPH_ID = 'some-graph';
const SUBJECT = `did:dkg:context-graph:${GRAPH_ID}`;
const META = contextGraphMetaGraphUri(GRAPH_ID);
const CURATOR = ethers.Wallet.createRandom().address;
const OTHER = ethers.Wallet.createRandom().address;

const row = (predicate: string, object: string): Quad => ({ subject: SUBJECT, predicate, object, graph: META });
const curator = (wallet: string) => row(DKG_ONTOLOGY.DKG_CURATOR, `did:dkg:agent:${wallet}`);
const publicPolicy = row(DKG_ONTOLOGY.DKG_ACCESS_POLICY, '"public"');
const status = (value: string) => row(DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, `"${value}"`);
const number = (id: string) => row(`${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`, `"${id}"`);

/** A node that holds `held`, and whose row has the number under which another wallet registered the name. */
async function reader(held: Quad[] | undefined, seen: readonly string[] = ['77'], owner = OTHER) {
  const { agent } = await startNode('Reader', sharedChain(), { catalog: false });
  if (held !== undefined) await agent.store.insert([publicPolicy, ...held]);
  agent.subscribeToContextGraph(GRAPH_ID);
  for (const id of seen) {
    agent.applyOnChainContextGraphObservation(
      { contextGraphId: id, owner, accessPolicy: 0, nameHash: ethers.id(GRAPH_ID), observedAtBlock: Number(id) }, { source: 'event' },
    );
  }
  expect(agent.getSubscribedContextGraphs().get(GRAPH_ID)?.onChainId).toBeDefined();
  const page = (quads: Quad[], fromPeerId = 'some-peer'): Promise<void> => (
    Reflect.get(agent, 'insertSyncedQuadsAndInvalidateListCache').call(agent, quads, { fromPeerId }));
  const registered = (): Promise<boolean> => agent.isKnownRegisteredContextGraph(GRAPH_ID);
  return { agent, page, registered };
}

describe('the registration in the metadata that this node holds', () => {
  it.each([
    ['yes for status and id, and the row has that id', [status('registered'), number('5')], ['5'], true],
    ['yes for the status alone', [status('registered')], ['5'], true],
    ['yes for status and id, and another wallet registers the name later', [status('registered'), number('5')], ['5', '77'], true],
    ['yes for status and id, and the row has the id of another wallet', [status('registered'), number('5')], ['77'], true],
    ['yes for the status beside the earlier one', [status('unregistered'), status('registered')], ['77'], true],
    ['no for a graph without a registration', [status('unregistered')], ['77'], false],
  ] as const)('%s', async (_label, own, seen, expected) => {
    const { registered } = await reader([curator(CURATOR), ...own], seen);
    expect(await registered()).toBe(expected);
  }, 60_000);
});

describe('the registration that a page from another node states', () => {
  it.each([
    ['the status', [status('registered')]],
    ['the id in the row', [number('77')]],
    ['another curator', [curator(OTHER)]],
  ])('does not count: %s', async (_label, stated) => {
    const { agent, page, registered } = await reader([curator(CURATOR), status('unregistered')]);
    await page([...stated]);
    const found = await agent.store.query(`SELECT ?o WHERE { GRAPH <${META}> { <${SUBJECT}> <${stated[0]!.predicate}> ?o } }`);
    expect(found.type === 'bindings' && found.bindings.map((binding) => binding['o'])).toContain(stated[0]!.object);
    expect(await registered()).toBe(false);
  }, 60_000);

  it('leaves a registration and a curator that this node holds as they are', async () => {
    const { page, registered } = await reader([curator(CURATOR), status('registered')]);
    await page([status('registered'), number('77'), curator(OTHER)]);
    expect(await registered()).toBe(true);
  }, 60_000);

  it('leaves a registration that the curator owns as it is', async () => {
    const { page, registered } = await reader([curator(CURATOR)], ['5'], CURATOR);
    await page([curator(OTHER), status('registered')]);
    expect(await registered()).toBe(true);
  }, 60_000);

  it('counts from the node of the curator, also after another node stated it', async () => {
    const { agent, page, registered } = await reader([curator(CURATOR), status('unregistered')]);
    await page([status('registered')]);
    expect(await registered()).toBe(false);
    vi.spyOn(signedPeerWalletsOf(agent), 'walletOf').mockImplementation(
      (_graph, peerId) => peerId === 'peer-of-the-curator' ? CURATOR.toLowerCase() : undefined,
    );
    await page([status('registered'), number('5')], 'peer-of-the-curator');
    expect(await registered()).toBe(true);
  }, 60_000);

  it('counts once this node has registered the graph', async () => {
    const { agent, page, registered } = await reader([curator(CURATOR), status('unregistered')]);
    await page([status('registered')]);
    expect(await registered()).toBe(false);
    const statuses = new LocalContextGraphRegistrationStatusStore({ store: agent.store, markProjectionDirty: () => {} });
    await statuses.set(GRAPH_ID, 'registered');
    expect(await registered()).toBe(true);
  }, 60_000);
});

describe('the first definition that this node gets', () => {
  const registeredGraph = [publicPolicy, curator(CURATOR), status('registered'), number('5')];

  it('counts with its registration, from any node', async () => {
    const { page, registered } = await reader(undefined, ['5']);
    await page(registeredGraph, 'first-peer');
    expect(await registered()).toBe(true);
    await page(registeredGraph, 'another-peer');
    expect(await registered()).toBe(true);
  }, 60_000);

  it('counts again after this node has dropped the metadata', async () => {
    const { agent, page, registered } = await reader(registeredGraph.slice(1), ['5']);
    await agent.store.dropGraph(META);
    await page(registeredGraph);
    expect(await registered()).toBe(true);
  }, 60_000);

  it('leaves a graph without a registration as it is', async () => {
    const { page, registered } = await reader(undefined);
    await page([publicPolicy, curator(CURATOR), status('unregistered')], 'first-peer');
    expect(await registered()).toBe(false);
    await page([status('registered')], 'another-peer');
    expect(await registered()).toBe(false);
  }, 60_000);
});

describe('the record of what other nodes stated', () => {
  const own = { onChainId: '77', curators: [] } as never;
  const kept: Quad = {
    subject: SUBJECT, predicate: 'urn:dkg:local:peer-stated-registrations:row', object: '"registration"',
    graph: 'urn:dkg:local:peer-stated-registrations',
  };

  it('is read again after a restart', async () => {
    const store = new OxigraphStore();
    expect(await countedRegistrationFacts(store, GRAPH_ID, own)).toMatchObject({ registered: true });
    const restarted = new OxigraphStore();
    await restarted.insert([kept]);
    expect(await countedRegistrationFacts(restarted, GRAPH_ID, own)).toMatchObject({ registered: false });
    await countStatedRegistration(restarted, GRAPH_ID);
    expect(await restarted.countQuads(kept.graph)).toBe(0);
  });

  it('is asked for again after a store error, which does not end the write of a registration', async () => {
    const store = new OxigraphStore();
    await store.insert([kept]);
    const query = vi.spyOn(store as TripleStore, 'query').mockRejectedValueOnce(new Error('store busy'));
    await countStatedRegistration(store, GRAPH_ID);
    expect(await countedRegistrationFacts(store, GRAPH_ID, own)).toMatchObject({ registered: false });
    expect(query).toHaveBeenCalledTimes(2);
  });
});
