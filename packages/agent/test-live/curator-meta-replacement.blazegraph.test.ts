// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { contextGraphDataGraphUri, contextGraphMetaGraphUri, DKG_ONTOLOGY, type OperationContext } from '@origintrail-official/dkg-core';
import { BlazegraphStore, BlazegraphNamespaceManager, blazegraphNamespaceApiUrlFromSparqlEndpoint, ChangelogStore, type Quad } from '@origintrail-official/dkg-storage';
import { runCuratorMetaRefreshFromPeer } from '../src/curator-meta-refresh.js';

const owner = '0x' + 'ab'.repeat(20);
const namespace = `curator-replacement-${randomUUID()}`;
const id = `${owner}/${namespace}`;
const root = contextGraphDataGraphUri(id);
const meta = contextGraphMetaGraphUri(id);
const peer = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
const quad = (subject: string, predicate: string, object: string): Quad => ({ subject, predicate, object, graph: meta });
let raw: BlazegraphStore;
let manager: BlazegraphNamespaceManager;
let handles: Awaited<ReturnType<BlazegraphNamespaceManager['acquireMany']>>;

beforeAll(async () => {
  const endpoint = process.env.BLAZEGRAPH_TEST_URL;
  if (!endpoint) throw new Error('BLAZEGRAPH_TEST_URL is required for native curator replacement qualification');
  manager = new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(endpoint) });
  handles = await manager.acquireMany([namespace]);
  raw = new BlazegraphStore(handles[0]!.sparqlUrl, { timeout: 15_000 });
});
afterAll(async () => {
  if (raw) await raw.close();
  if (handles) await manager.disposeAll(handles);
});

it.each([false, true].flatMap(logged => [false, true].map(acceptMemberList => ({ logged, acceptMemberList }))))(
  'atomically replaces native curator metadata with changelog=$logged, memberList=$acceptMemberList', async ({ logged, acceptMemberList }) => {
  const oldMember = '0x' + '11'.repeat(20);
  const newMember = '0x' + '22'.repeat(20);
  const delegation = (member: string) => `did:dkg:agent-delegation:${id}:${member}`;
  const definition = [
    quad(root, DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DKG_CONTEXT_GRAPH),
    quad(root, DKG_ONTOLOGY.DKG_ACCESS_POLICY, '"public"'),
    quad(root, DKG_ONTOLOGY.DKG_CURATOR, `did:dkg:agent:${owner}`),
  ];
  const local = [quad(root, DKG_ONTOLOGY.DKG_REVOKED_AGENT, '"local-revocation"'), quad('urn:local:asset', 'urn:local:version', '"4"')];
  await raw.dropGraph(meta);
  const oldMembers = [
    quad(root, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, JSON.stringify(oldMember)),
    quad(delegation(oldMember), DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER, '"obsolete-peer"'),
    quad(delegation(oldMember), 'urn:delegation:extension', '"obsolete-extension"'),
  ];
  await raw.insert([...definition, ...local, ...oldMembers]);
  const reference = quad(root, 'https://schema.org/relatedLink', 'urn:dkg:changelog');
  const snapshot = [...definition, reference,
    quad(root, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, JSON.stringify(newMember)),
    quad(delegation(newMember), DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER, JSON.stringify(peer)),
    quad(root, 'https://schema.org/description', JSON.stringify('See <urn:dkg:changelog> — 日本語')),
  ];
  const store = logged ? new ChangelogStore(raw) : raw;
  const warnings = vi.fn();
  const agent = {
    metaRefreshTimestamps: new Map<string, number>(),
    runContextGraphSyncWithBackpressure: async <T>(_ctx: OperationContext, _id: string, _lane: 'durable', _label: string, work: () => Promise<T>) => work(),
    peerId: 'local-peer', node: { libp2p: { getConnections: () => [{ remotePeer: { toString: () => peer } }] } }, discovery: {},
    fetchSyncPages: async () => ({ quads: snapshot, checkpointKey: 'curator-native', resumedFromOffset: 0, completed: true }),
    store, oversizeTombstoneLog: { record: () => {} }, invalidateListContextGraphsCache: () => {}, contextGraphMetaProjection: { markDirty: () => {} },
    subscribedContextGraphs: new Map([[id, {}]]), syncCheckpoints: new Map<string, number>(), log: { warn: warnings, info: () => {} },
  };
  const accepted = await runCuratorMetaRefreshFromPeer(agent, id, peer, {
    force: true, requirePublicDefinition: true, ignoreRegistrationBinding: true, expectedCuratorAddress: owner, acceptMemberList,
  });
  expect(accepted, JSON.stringify(warnings.mock.calls)).toBe(true);
  const result = await raw.query(`SELECT ?s ?p ?o WHERE { GRAPH <${meta}> { ?s ?p ?o } }`);
  expect(result.type).toBe('bindings');
  if (result.type !== 'bindings') throw new Error('expected metadata bindings');
  const actual = result.bindings.map(row => JSON.stringify([row.s, row.p, row.o])).sort();
  const expectedRows = acceptMemberList ? snapshot : [...definition, reference, snapshot.at(-1)!, ...oldMembers];
  const expected = [...expectedRows, ...local].map(row => JSON.stringify([row.subject, row.predicate, row.object])).sort();
  expect(actual).toEqual(expected);
  if (store instanceof ChangelogStore) expect(await store.headSeq()).toBeGreaterThan(0);
});
