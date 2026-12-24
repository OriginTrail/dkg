// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { contextGraphAssertionUri, assertionScopedGraphUri, DKG_ONTOLOGY, SYSTEM_CONTEXT_GRAPHS, contextGraphDataGraphUri, contextGraphDataUri, contextGraphMetaGraphUri } from '@origintrail-official/dkg-core';
import { generateAssertionCreatedMetadata } from '@origintrail-official/dkg-publisher';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { ContextGraphMetaProjection } from '../src/context-graph-meta-projection.js';
import { ContextGraphResolveMethods } from '../src/dkg-agent-cg-resolve.js';
import { checkCallerReadAccess } from '../src/context-graph-read-observation.js';
import { caller, id, replica } from './context-graph-read.fixture.js';

it('distinguishes unavailable linked holdings from a verified absence', async () => {
  const { api, check } = replica();
  api.keepsContextGraphLocally.mockReturnValue(false);
  api.store.query.mockRejectedValueOnce(new Error('metadata unavailable'));
  expect(await check()).toMatchObject({ outcome: 'unavailable' });
  api.store.query.mockResolvedValue({ type: 'bindings', bindings: [] });
  expect(await check()).toEqual({ outcome: 'refused' });
});

it('requires local holdings even when the private RFC-64 roster admits the caller', async () => {
  const { api, check } = replica();
  api.keepsContextGraphLocally.mockReturnValue(false);
  expect(await check()).toEqual({ outcome: 'refused' });
  expect(api.contextGraphExists).not.toHaveBeenCalled();
  api.getOwnCgMetaFacts.mockResolvedValue({ declared: true });
  expect(await check()).toMatchObject({ outcome: 'ok', authority: 'rfc64-private' });
});

it('tests the endpoint holdings on a confirmed miss and preserves unrelated outages', async () => {
  const { api, check } = replica();
  api.keepsContextGraphLocally.mockReturnValue(false);
  api.discovery.mockResolvedValue({ kind: 'absence', fallback: async () => ({
    kind: 'unavailable', reason: 'finalized-name-absence-unaccepted',
  }) });
  const graph = 'wallet/' + caller;
  api.contextGraphExists.mockResolvedValue(true); // ontology only
  expect(await check(graph)).toEqual({ outcome: 'refused' });
  api.contextGraphExists.mockResolvedValue(false);
  api.store.listGraphsByPrefix.mockResolvedValue([`did:dkg:context-graph:${graph}/_working_memory/foo`]);
  expect(await check(graph)).toEqual({ outcome: 'refused' }); // could be the wallet graph's subgraph
  api.store.listGraphsByPrefix.mockResolvedValue([`did:dkg:context-graph:${id}/_working_memory/foo`]);
  expect(await check(id)).toEqual({ outcome: 'refused' });
  const partition = contextGraphDataUri(id) + '/_working_memory/foo';
  api.store.query.mockResolvedValue({ type: 'bindings', bindings: [{ partition }] });
  api.store.hasGraph.mockImplementation(async graph => graph === partition);
  expect(await check(id)).toMatchObject({ outcome: 'unavailable', reason: 'finalized-name-absence-unaccepted' });
  expect(api.contextGraphExists).not.toHaveBeenCalled();
  api.store.listGraphsByPrefix.mockResolvedValue([]);
  api.discovery.mockResolvedValue({ kind: 'unavailable', reason: 'chain-name-binding-unavailable' });
  expect(await check(graph)).toMatchObject({ outcome: 'unavailable', reason: 'chain-name-binding-unavailable' });
});

it('requires the graph’s own declaration when discovery is the only other local evidence', async () => {
  const { api, check, lookup, live } = replica();
  lookup.mockResolvedValue(9n);
  live.mockResolvedValue({ active: true, accessPolicy: 0, participantAgents: [] });
  api.keepsContextGraphLocally.mockReturnValue(false);
  const store = new OxigraphStore();
  const projection = new ContextGraphMetaProjection(store);
  Object.assign(api, { store, contextGraphMetaProjection: projection,
    getOwnCgMetaFacts: ContextGraphResolveMethods.prototype.getOwnCgMetaFacts });
  const declare = (graph: string) => store.insert([{
    graph, subject: contextGraphDataUri(id), predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH,
  }]);
  try {
    await declare(contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY));
    expect((await projection.get(id)).declared).toBe(true);
    expect((await projection.getOwnMetaFacts(id)).declared).toBe(false);
    expect(await check()).toEqual({ outcome: 'refused' });
    await declare(contextGraphMetaGraphUri(id));
    expect((await projection.getOwnMetaFacts(id)).declared).toBe(true);
    expect(await check()).toMatchObject({ outcome: 'ok', onChainId: 9n });
  } finally { await store.close(); }
});

it('reports exact private and public evidence and ignores declarations outside graph metadata', async () => {
  const { api, check, lookup, live } = replica();
  lookup.mockResolvedValue(9n);
  expect(await check()).toEqual({ outcome: 'ok', authority: 'registered-chain', onChainId: 9n, accessPolicy: 'private' });
  live.mockResolvedValue({ active: true, accessPolicy: 0, participantAgents: [caller] });
  api.keepsContextGraphLocally.mockReturnValue(false);
  expect(await check()).toEqual({ outcome: 'refused' });
  expect(api.contextGraphExists).not.toHaveBeenCalled();
  api.getOwnCgMetaFacts.mockResolvedValue({ declared: true });
  expect(await check()).toEqual({ outcome: 'ok', authority: 'registered-chain', onChainId: 9n, accessPolicy: 'public' });
  api.getOwnCgMetaFacts.mockResolvedValue({ declared: false });
  api.store.listGraphsByPrefix.mockResolvedValue(['did:dkg:context-graph:read-observation/_archive']);
  expect(await check()).toEqual({ outcome: 'refused' });
  api.store.listGraphsByPrefix.mockResolvedValue(['did:dkg:context-graph:read-observation/_meta']);
  api.getOwnCgMetaFacts.mockImplementation(async graph => ({ declared: graph === id + '/_meta' }));
  expect(await check()).toEqual({ outcome: 'refused' });
  api.getOwnCgMetaFacts.mockResolvedValue({ declared: false });
  expect(await check()).toEqual({ outcome: 'refused' });
  const partition = contextGraphDataUri(id) + '/_meta';
  api.store.query.mockResolvedValue({ type: 'bindings', bindings: [{ partition }] });
  api.store.hasGraph.mockImplementation(async graph => graph === partition);
  expect(await check()).toMatchObject({ outcome: 'ok' });
});

it.each(['_private', '_shared_memory_meta', '_shared_memory/peer/2', '_verifiable_memory/v1/_meta'])(
  'checks all legacy owner prefixes for %s and forwards the request signal', async path => {
    const { api } = replica();
    const signal = new AbortController().signal;
    const graph = contextGraphDataUri(id) + '/' + path;
    const check = () => checkCallerReadAccess(api as never, id, caller, signal);
    api.store.hasGraph.mockImplementation(async uri => uri !== contextGraphDataUri(id));
    api.store.query.mockResolvedValue({ type: 'bindings', bindings: [{ partition: graph }] });
    let child = id;
    for (const segment of path.split('/')) {
      child += '/' + segment;
      api.keepsContextGraphLocally.mockImplementation(owner => owner === child);
      expect(await check()).toEqual({ outcome: 'refused' });
      api.keepsContextGraphLocally.mockReturnValue(false);
      api.getOwnCgMetaFacts.mockImplementation(async owner => ({ declared: owner === child }));
      expect(await check()).toEqual({ outcome: 'refused' });
      api.getOwnCgMetaFacts.mockResolvedValue({ declared: false });
    }
    api.store.query.mockResolvedValue({ type: 'bindings', bindings: [] });
    expect(await check()).toEqual({ outcome: 'refused' });
    api.store.query.mockResolvedValue({ type: 'bindings', bindings: [{ partition: graph }] });
    expect(await check()).toMatchObject({ outcome: 'ok' });
    expect(api.store.listGraphsByPrefix).not.toHaveBeenCalled();
    expect(api.store.hasGraph).toHaveBeenCalledWith(graph, { signal });
    expect(api.store.query).toHaveBeenCalledWith(expect.stringContaining('SELECT DISTINCT ?partition'), { signal });
    expect(api.getOwnCgMetaFacts).toHaveBeenCalledWith(id + '/' + path, { signal });
    api.store.query.mockResolvedValue({ type: 'bindings', bindings: [{ partition: contextGraphDataUri(id) + '/_shared_memory/_meta' }] });
    api.keepsContextGraphLocally.mockImplementation(owner => owner === id + '/_shared_memory');
    expect(await check()).toEqual({ outcome: 'refused' });
  },
);

it('exempts only system authority from local holdings for public reads', async () => {
  const { api, check } = replica();
  api.resolveRfc64PrivateReadRosterV1.mockReturnValue(undefined);
  Object.assign(api, { hasAcceptedRfc64PublicUnregisteredAuthorityV1: () => true });
  api.keepsContextGraphLocally.mockReturnValue(false);
  expect(await check(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY)).toEqual({
    outcome: 'ok', authority: 'system', accessPolicy: 'public', onChainId: null,
  });
  expect(await check()).toEqual({ outcome: 'refused' });
  api.keepsContextGraphLocally.mockReturnValue(true);
  expect(await check()).toEqual({ outcome: 'ok', authority: 'rfc64-public', accessPolicy: 'public', onChainId: null });
});

it.each(['_meta', '_shared_memory/peer/2'])('requires independent ownership for an exact parent partition %s', async path => {
  const { api, check } = replica();
  const nested = id + '/' + path;
  api.keepsContextGraphLocally.mockReturnValue(false);
  api.store.hasGraph.mockResolvedValue(true);
  expect(await check(nested)).toEqual({ outcome: 'refused' });
  api.getOwnCgMetaFacts.mockImplementation(async graph => ({ declared: graph === nested }));
  expect(await check(nested)).toMatchObject({ outcome: 'ok' });
});

it('requires independent evidence for an exact match that is also a parent subgraph', async () => {
  const { api, check, lookup, live } = replica();
  const nested = id + '/tasks';
  lookup.mockResolvedValue(7n);
  live.mockResolvedValue({ active: true, accessPolicy: 0, participantAgents: [] });
  api.keepsContextGraphLocally.mockImplementation(key => key === id);
  api.store.hasGraph.mockResolvedValue(true);
  expect(await check(nested)).toEqual({ outcome: 'refused' });
  api.keepsContextGraphLocally.mockReturnValue(false);
  expect(await check(nested)).toEqual({ outcome: 'refused' });
  api.getOwnCgMetaFacts.mockImplementation(async key => ({ declared: key === nested }));
  expect(await check(nested)).toMatchObject({ outcome: 'ok', authority: 'registered-chain' });
});

it('does not credit a parent subgraph partition to a separately registered child', async () => {
  const { api, check, live, lookup } = replica();
  const store = new OxigraphStore();
  const nested = id + '/tasks';
  lookup.mockResolvedValue(7n);
  live.mockResolvedValue({ active: true, accessPolicy: 0, participantAgents: [] });
  api.keepsContextGraphLocally.mockReturnValue(false);
  Object.assign(api, { store });
  try {
    await store.insert([{ graph: contextGraphDataUri(nested) + '/_working_memory/' + caller + '/1',
      subject: 'urn:task', predicate: 'urn:title', object: '"one"' }]);
    expect(await check(nested)).toEqual({ outcome: 'refused' });
    api.getOwnCgMetaFacts.mockImplementation(async key => ({ declared: key === nested }));
    expect(await check(nested)).toMatchObject({ outcome: 'ok', authority: 'registered-chain' });
  } finally { await store.close(); }
});

it('requires positive ownership for a data-only legacy child at a reserved URI', async () => {
  const { api, check } = replica();
  const store = new OxigraphStore();
  const graph = contextGraphDataUri(id) + '/_working_memory';
  api.keepsContextGraphLocally.mockReturnValue(false);
  Object.assign(api, { store });
  try {
    await store.insert([{ graph, subject: 'urn:s', predicate: 'urn:p', object: '"child"' }]);
    expect(await check()).toEqual({ outcome: 'refused' });
    await store.insert([{ graph: contextGraphDataUri(id) + '/_meta', subject: graph,
      predicate: 'http://dkg.io/ontology/memoryLayer', object: '"WorkingMemory"' }]);
    expect(await check()).toMatchObject({ outcome: 'ok' });
  } finally { await store.close(); }
});

it.each(['_shared_memory', '_shared_memory/legacy', '_shared_memory/staging'])(
  'checks ownership before crediting a named legacy bucket (%s)', async bucket => {
    const { api, check } = replica();
    const store = new OxigraphStore();
    api.keepsContextGraphLocally.mockReturnValue(false);
    Object.assign(api, { store });
    try {
      const pointer = generateAssertionCreatedMetadata({
        contextGraphId: id, assertionName: 'notes', agentAddress: caller, subGraphName: 'tasks',
        kaNumber: 1n, timestamp: new Date(0),
      }).find(row => row.predicate === 'http://dkg.io/ontology/assertionGraph')!;
      const graph = contextGraphDataUri(id) + '/tasks/' + bucket;
      await store.insert([{ graph, subject: 'urn:note', predicate: 'urn:label', object: '"test"' }]);
      expect(await check()).toEqual({ outcome: 'refused' });
      await store.insert([{ ...pointer, object: graph }]);
      expect(await check()).toMatchObject({ outcome: bucket.endsWith('/staging') ? 'refused' : 'ok' });
      api.getOwnCgMetaFacts.mockImplementation(async key => ({ declared: key === id + '/tasks' }));
      expect(await check()).toEqual({ outcome: 'refused' });
    } finally { await store.close(); }
  },
);

it.each([undefined, 'tasks'])('credits a publisher lifecycle pointer only in the parent metadata (%s)', async subGraphName => {
  const { api, check } = replica();
  const store = new OxigraphStore();
  api.keepsContextGraphLocally.mockReturnValue(false);
  Object.assign(api, { store });
  try {
    const pointer = generateAssertionCreatedMetadata({
      contextGraphId: id, assertionName: 'notes', agentAddress: caller, subGraphName,
      kaNumber: 1n, timestamp: new Date(0),
    }).find(row => row.predicate === 'http://dkg.io/ontology/assertionGraph')!;
    expect(pointer.object).toContain('/_working_memory/');
    await store.insert([{ ...pointer, graph: contextGraphDataUri('other') + '/_meta' }]);
    const note = { graph: pointer.object, subject: 'urn:note', predicate: 'urn:label', object: '"test"' };
    await store.insert([note]);
    expect(await check()).toEqual({ outcome: 'refused' });
    await store.dropGraph(pointer.object);
    await store.insert([pointer]);
    expect(await check()).toEqual({ outcome: 'refused' });
    await store.insert([note]);
    expect(await check()).toMatchObject({ outcome: 'ok', authority: 'rfc64-private' });
    if (subGraphName) {
      api.getOwnCgMetaFacts.mockImplementation(async key => ({ declared: key === id + '/' + subGraphName }));
      expect(await check()).toEqual({ outcome: 'refused' });
    }
  } finally { await store.close(); }
});

it('allows an explicitly linked partition of a reserved legacy ID but never its ambiguous bare URI', async () => {
  const { api, check } = replica();
  const store = new OxigraphStore();
  const legacy = 'team/_archive';
  api.keepsContextGraphLocally.mockReturnValue(false);
  Object.assign(api, { store });
  try {
    const pointer = generateAssertionCreatedMetadata({
      contextGraphId: legacy, assertionName: 'notes', agentAddress: caller, kaNumber: 1n, timestamp: new Date(0),
    }).find(row => row.predicate === 'http://dkg.io/ontology/assertionGraph')!;
    const note = { subject: 'urn:note', predicate: 'urn:label', object: '"test"' };
    await store.insert([{ ...note, graph: contextGraphDataUri(legacy) }]);
    expect(await check(legacy)).toEqual({ outcome: 'refused' });
    await store.dropGraph(contextGraphDataUri(legacy));
    await store.insert([{ ...note, graph: pointer.object }, { ...pointer, graph: contextGraphDataUri('team') + '/_meta' }]);
    expect(await check(legacy)).toEqual({ outcome: 'refused' });
    await store.insert([pointer]);
    expect(await check(legacy)).toMatchObject({ outcome: 'ok', authority: 'rfc64-private' });
    api.getOwnCgMetaFacts.mockImplementation(async key => ({ declared: contextGraphDataUri(key) === pointer.object }));
    expect(await check(legacy)).toEqual({ outcome: 'refused' });
  } finally { await store.close(); }
});

it('requires a wallet graph to own its partition independently of its parent', async () => {
  const { api, check } = replica();
  const store = new OxigraphStore();
  const wallet = 'wallet/' + caller;
  api.keepsContextGraphLocally.mockReturnValue(false);
  Object.assign(api, { store });
  try {
    const pointer = generateAssertionCreatedMetadata({
      contextGraphId: wallet, assertionName: 'notes', agentAddress: caller, kaNumber: 1n, timestamp: new Date(0),
    }).find(row => row.predicate === 'http://dkg.io/ontology/assertionGraph')!;
    await store.insert([{ graph: pointer.object, subject: 'urn:note', predicate: 'urn:label', object: '"test"' },
      { ...pointer, graph: contextGraphDataUri('wallet') + '/_meta' }]);
    expect(await check(wallet)).toEqual({ outcome: 'refused' });
    await store.insert([pointer]);
    expect(await check(wallet)).toMatchObject({ outcome: 'ok', authority: 'rfc64-private' });
  } finally { await store.close(); }
});

it.each([undefined, 'tasks'])('requires exact ownership of linked legacy assertions and named children (%s)', async sub => {
  const { api, check } = replica();
  const store = new OxigraphStore();
  api.keepsContextGraphLocally.mockReturnValue(false);
  Object.assign(api, { store });
  const base = contextGraphAssertionUri(id, caller, 'notes', sub);
  try {
    for (const graph of [base, assertionScopedGraphUri(base, 'urn:child')]) {
      const rows = [
        { graph, subject: 'urn:note', predicate: 'urn:label', object: '"legacy"' },
        { graph: contextGraphDataUri(id) + '/_meta', subject: 'urn:lifecycle',
          predicate: 'http://dkg.io/ontology/assertionGraph', object: graph },
      ];
      api.getOwnCgMetaFacts.mockResolvedValue({ declared: false });
      await store.insert(rows);
      expect(await check()).toMatchObject({ outcome: 'ok', authority: 'rfc64-private' });
      api.getOwnCgMetaFacts.mockImplementation(async key => ({ declared: contextGraphDataUri(key) === graph }));
      expect(await check()).toEqual({ outcome: 'refused' });
      await store.delete(rows);
    }
  } finally { await store.close(); }
});

it.each(['staging', caller])('requires committed shared memory even with ownership evidence (%s)', async owner => {
  const { api, check } = replica();
  const store = new OxigraphStore();
  api.keepsContextGraphLocally.mockReturnValue(false);
  Object.assign(api, { store });
  try {
    const graph = contextGraphDataUri(id) + '/_shared_memory/' + owner + '/1';
    await store.insert([
      { graph, subject: 'urn:note', predicate: 'urn:label', object: '"test"' },
      { graph: contextGraphDataUri(id) + '/_meta', subject: 'urn:lifecycle',
        predicate: 'http://dkg.io/ontology/assertionGraph', object: graph },
    ]);
    expect(await check()).toMatchObject(owner === 'staging' ? { outcome: 'refused' } : { outcome: 'ok' });
  } finally { await store.close(); }
});
