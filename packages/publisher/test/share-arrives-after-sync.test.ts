// SPDX-License-Identifier: Apache-2.0

/**
 * Several shares of one unpublished version, made one after the other by its author: B, then C, then D. A sync brings
 * one of them, with its author as a claim, and signed ones arrive after it, some of them late. Which one a node shows.
 */
import { ethers } from 'ethers';
import { describe, expect, it } from 'vitest';
import { GRAPH_KA_CONTENT_SCOPE_VERSION, TypedEventBus, contextGraphMetaUri, encodeWorkspacePublishRequest } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { receivedShareAuthorRows } from '../src/index.js';
import { storageAckLedgerEntryQuads } from '../src/storage-ack-ledger.js';
import { SharedMemoryHandler } from '../src/workspace-handler.js';
import { workspaceOperationSubject } from '../src/workspace-metadata-subjects.js';
import { rootlessSharedMemoryGraphFromWire, signedWorkspaceShare } from './_helpers/rootless-workspace.js';

const CG = 'open-graph';
const PEER = '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6';
const HOST = '12D3KooWHostThatReplaysTheShare';
const AUTHOR = new ethers.Wallet(`0x${'11'.repeat(32)}`);
const UAL = `did:dkg:evm:31337/${AUTHOR.address.toLowerCase()}/7`;
const T0 = Date.now() - 60_000;
/** How far ahead of a node's clock the time of a synced share still counts. */
const LEAD_LIMIT = 10 * 60_000;
const SHARED_AT = { B: T0, C: T0 + 20_000, D: T0 + 40_000, Ahead: T0 + 10 * 365 * 86_400_000 };
type Name = keyof typeof SHARED_AT;
const CONFLICT = { applied: false, retryable: false, reason: expect.stringContaining('CONFLICTING_KA_ASSERTION_VERSION') };
const TAKEN = { applied: true };

interface Way { rostered: boolean; replay: boolean }
const WAYS: [string, Way][] = [
  ['sent by the author\'s node', { rostered: false, replay: false }],
  ['sent by the author\'s node in a graph with a roster', { rostered: true, replay: false }],
  ['replayed by a host', { rostered: false, replay: true }],
  ['replayed by a host in a graph with a roster', { rostered: true, replay: true }],
];
const OPEN = WAYS[0]![1];
const PLACES: [string, string][] = [['the root', ''], ['a sub-graph', 'reports']];
const CASES = PLACES.flatMap(([place, sub]) => WAYS.map(([how, way]) => [`${place}, ${how}`, sub, way] as const));

const shareOf = (name: Name, subGraphName: string, timestampMs = SHARED_AT[name]) => encodeWorkspacePublishRequest({
  contextGraphId: CG,
  nquads: new TextEncoder().encode(`<urn:report:1> <http://schema.org/name> "${name}" <did:dkg:context-graph:${CG}> .`),
  manifest: [], publisherPeerId: PEER, shareOperationId: `op-${name}`, timestampMs,
  ...(subGraphName ? { subGraphName } : {}),
  agentAddress: AUTHOR.address.toLowerCase(), kaNumber: '7', contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
  kaUal: UAL, assertionVersion: '1', publicTripleCount: 1, privateTripleCount: 0,
});

function node(sub: string, { rostered, replay }: Way) {
  const store = new OxigraphStore();
  const allowedAgents = [AUTHOR.address];
  const start = () => new SharedMemoryHandler(store, new TypedEventBus(), rostered ? {
    contextGraphMetaOracle: async () => ({ allowedAgents }), localAgentAddresses: () => allowedAgents, publicAccessPolicyOracle: async () => true,
  } : {});
  let handler = start();
  return {
    store,
    metaGraph: `did:dkg:context-graph:${CG}${sub ? `/${sub}` : ''}/_shared_memory_meta`,
    restart: () => { handler = start(); },
    /** The author's signed share arrives, under a fresh signature. */
    arrives: async (name: Name, timestampMs?: number) => handler.handle(
      await signedWorkspaceShare(shareOf(name, sub, timestampMs), AUTHOR), replay ? HOST : PEER, undefined, replay ? { trustedReplay: true } : undefined),
    /** The same share arrives, and nobody signed it. */
    arrivesUnsigned: async (name: Name) => handler.handle(shareOf(name, sub), PEER),
    shown: async () => {
      const result = await store.query(`SELECT ?o WHERE { GRAPH <${rootlessSharedMemoryGraphFromWire(shareOf('B', sub))}> { ?s ?p ?o } }`);
      return result.type === 'bindings' ? result.bindings.map((row) => row['o']).join() : undefined;
    },
  };
}
type Node = ReturnType<typeof node>;

/** A sync from `source`: the rows of the share it holds, with the author as a claim. */
async function sync(member: Node, source: Node): Promise<Node> {
  const rows = await source.store.query('SELECT ?s ?p ?o ?g WHERE { GRAPH ?g { ?s ?p ?o } FILTER(CONTAINS(STR(?g), "_shared_memory")) }');
  await member.store.insert(receivedShareAuthorRows(rows.type === 'bindings'
    ? rows.bindings.map(({ s, p, o, g }) => ({ subject: s!, predicate: p!, object: o!, graph: g! }))
    : []));
  return member;
}

/** A member that got `name` with a sync from a node that has it from its author. */
async function memberWith(name: Name, sub: string, way: Way, sharedAt?: number): Promise<Node> {
  const source = node(sub, OPEN);
  expect(await source.arrives(name, sharedAt)).toMatchObject(TAKEN);
  const member = await sync(node(sub, way), source);
  expect(await member.shown()).toBe(`"${name}"`);
  return member;
}

/** Each share arrives in turn; after each, whether it was taken and what the member shows. */
async function expectSteps(member: Node, steps: readonly (readonly [Name, object, Name])[]) {
  for (const [name, outcome, shown] of steps) {
    expect(await member.arrives(name), `the outcome of ${name}`).toMatchObject(outcome);
    expect(await member.shown(), `after ${name}`).toBe(`"${shown}"`);
  }
}

describe.each(CASES)('signed shares of one version after a sync brought one of them, in %s', (_case, sub, way) => {
  it('the later one that the sync brought stays when an earlier one arrives late, also after a restart', async () => {
    const member = await memberWith('C', sub, way);
    await expectSteps(member, [['B', CONFLICT, 'C']]);
    member.restart();
    await expectSteps(member, [['B', CONFLICT, 'C'], ['C', TAKEN, 'C'], ['B', CONFLICT, 'C']]);
  });

  it('the later one takes the place of an earlier one that the sync brought', async () => {
    await expectSteps(await memberWith('B', sub, way), [['C', TAKEN, 'C'], ['B', CONFLICT, 'C'], ['C', TAKEN, 'C']]);
  });

  it('the last of three stays, whichever of the others arrive after it', async () => {
    await expectSteps(await memberWith('D', sub, way), [['B', CONFLICT, 'D'], ['C', CONFLICT, 'D'], ['D', TAKEN, 'D'], ['C', CONFLICT, 'D']]);
  });

  it('two of them are in conflict when no sync brought one before', async () => {
    await expectSteps(node(sub, way), [['B', TAKEN, 'B'], ['C', CONFLICT, 'B'], ['B', TAKEN, 'B']]);
  });
});

describe.each(PLACES)('the time that a synced share states, in %s', (_place, sub) => {
  it('counts when it is the same as that of the signed share, which is then in conflict', async () => {
    const member = await memberWith('C', sub, OPEN);
    expect(await member.arrives('B', SHARED_AT.C)).toMatchObject(CONFLICT);
    expect(await member.shown()).toBe('"C"');
  });

  it('counts a little ahead of the node\'s clock, and no more when it is far ahead, unless the author\'s clock is', async () => {
    const [near, far] = [Date.now() + LEAD_LIMIT - 60_000, Date.now() + LEAD_LIMIT + 60_000];
    await expectSteps(await memberWith('C', sub, OPEN, near), [['B', CONFLICT, 'C']]);
    await expectSteps(await memberWith('C', sub, OPEN, far), [['B', TAKEN, 'B']]);
    await expectSteps(await memberWith('Ahead', sub, OPEN), [['B', TAKEN, 'B']]);
    const ahead = await memberWith('C', sub, OPEN, far + 20_000);
    expect(await ahead.arrives('B', far)).toMatchObject(CONFLICT);
    expect(await ahead.shown()).toBe('"C"');
  });

  it('does not move a copy that is owed for a StorageACK, or published', async () => {
    const owed = await memberWith('B', sub, OPEN);
    await owed.store.insert(storageAckLedgerEntryQuads({
      operationSubject: workspaceOperationSubject(CG, 'op-B'), namespace: CG, metaGraph: owed.metaGraph, contextGraphId: '1',
      kaUal: UAL, assertionVersion: 1, operation: 'publish', signedAt: new Date(),
    }));
    const published = await memberWith('B', sub, OPEN);
    await published.store.insert([
      { subject: UAL, predicate: 'http://dkg.io/ontology/status', object: '"confirmed"', graph: contextGraphMetaUri(CG) },
      { subject: UAL, predicate: 'http://dkg.io/ontology/assertionVersion', object: '"1"^^<http://www.w3.org/2001/XMLSchema#integer>', graph: contextGraphMetaUri(CG) },
    ]);
    for (const member of [owed, published]) await expectSteps(member, [['C', CONFLICT, 'B']]);
  });
});

describe('a share of one version that came unsigned', () => {
  it.each<[string, Name]>([['before', 'B'], ['after', 'D']])('gives way to a share that its author made %s it', async (_when, own) => {
    const member = node('', OPEN);
    expect(await member.arrivesUnsigned('C')).toMatchObject(TAKEN);
    await expectSteps(member, [[own, TAKEN, own]]);
    expect(await member.arrivesUnsigned('C')).toMatchObject(CONFLICT);
    expect(await member.shown()).toBe(`"${own}"`);
  });

  it('is like any other synced one on a node that got it from there, whatever that node says about its proof', async () => {
    const first = node('', OPEN);
    expect(await first.arrivesUnsigned('C')).toMatchObject(TAKEN);
    await expectSteps(await sync(node('', OPEN), first), [['B', CONFLICT, 'C'], ['D', TAKEN, 'D']]);
  });

  it('keeps its place against an earlier one once it came signed too', async () => {
    const member = node('', OPEN);
    expect(await member.arrivesUnsigned('C')).toMatchObject(TAKEN);
    await expectSteps(member, [['C', TAKEN, 'C'], ['B', CONFLICT, 'C']]);
  });
});
