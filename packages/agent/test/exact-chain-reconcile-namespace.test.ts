// SPDX-License-Identifier: Apache-2.0
/**
 * A confirmed copy in a sub-graph, found again from the chain. The chain gives
 * no sub-graph name, so the node has to know where its own copy lies.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createGraphKnowledgeAssetScope, createOperationContext } from '@origintrail-official/dkg-core';
import { resolveExactChainReconcileInput } from '../src/exact-chain-reconcile-namespace.js';
import {
  CG, UAL, createGraphFinalizationFixture, graphReconcileInput, reconcileGraphScoped,
  type GraphFinalizationFixture,
} from './_helpers/graph-finalization-fixture.js';
import { storeKnowledgeAssetThroughSync } from './_helpers/synced-knowledge-asset.js';

const META = `did:dkg:context-graph:${CG}/_meta`;
const DKG = 'http://dkg.io/ontology/';
const TRIPLES = [
  { subject: 'urn:asset:one', predicate: 'urn:predicate:value', object: '"one"', graph: '' },
  { subject: 'urn:asset:two', predicate: 'urn:predicate:value', object: '"two"', graph: '' },
];

describe('a confirmed copy in a sub-graph, asked for without the sub-graph name', () => {
  let store: GraphFinalizationFixture['store'];
  let handler: ReturnType<GraphFinalizationFixture['makePublicReconcileHandler']>;
  let message: Awaited<ReturnType<GraphFinalizationFixture['stageGraph']>>['message'];
  let merkleRoot: Uint8Array;

  beforeEach(async () => {
    const fixture = createGraphFinalizationFixture();
    store = fixture.store;
    // Only the message is used: the node holds no share of this asset.
    ({ message } = await createGraphFinalizationFixture().stageGraph(undefined, 'news'));
    merkleRoot = await storeKnowledgeAssetThroughSync({
      store, contextGraphId: CG, scope: createGraphKnowledgeAssetScope(UAL, '1'), triples: TRIPLES, subGraphName: 'news',
    });
    handler = fixture.makePublicReconcileHandler(message, { getLatestMerkleRoot: async () => merkleRoot });
  });

  const declare = () => store.insert([{
    subject: `did:dkg:context-graph:${CG}`, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
    object: 'https://dkg.network/ontology#ContextGraph', graph: META,
  }]);
  const setMetadata = async (field: string, ...objects: string[]) => {
    await store.deleteByPattern({ graph: META, subject: UAL, predicate: `${DKG}${field}` });
    await store.insert(objects.map((object) => ({ subject: UAL, predicate: `${DKG}${field}`, object, graph: META })));
  };
  const reconcile = (root = merkleRoot) => reconcileGraphScoped(handler, message, { merkleRoot: root });
  const look = () => handler.classifyChainReconcileLocalCandidate(
    graphReconcileInput(message, { merkleRoot }), createOperationContext('system'),
  );

  it.each([['declared', true], ['not declared', false]])('is held when this node has %s the context graph', async (_name, declared) => {
    if (declared) await declare();
    await expect(look()).resolves.toEqual({ kind: 'confirmed-vm', layout: 'graph-scoped' });
    await expect(reconcile()).resolves.toBe('already-confirmed');
  });

  it.each<[string, () => Promise<unknown>]>([
    ['has no sub-graph name that this node authenticated', () => setMetadata('authenticatedSubGraphName')],
    ['has two of them', () => setMetadata('authenticatedSubGraphName', '"news"', '"sport"')],
    ['has one that is not its own', () => setMetadata('authenticatedSubGraphName', '"sport"')],
    ['has one that is no valid name', () => setMetadata('authenticatedSubGraphName', '"_meta"')],
    ['lies under another graph', () => setMetadata('assertionGraph', `did:dkg:context-graph:${CG}/sport/_verifiable_memory/x/7`)],
    ['was confirmed at another root', () => setMetadata('merkleRoot', `"0x${'5a'.repeat(32)}"`)],
    ['is only tentative', () => setMetadata('status', '"tentative"')],
  ])('is not held when it %s', async (_name, spoil) => {
    await spoil();
    await expect(look()).resolves.toEqual({ kind: 'present' });
    await expect(reconcile()).resolves.toBe('no-swm');
  });

  it('is not held once the chain has another root', async () => {
    await expect(reconcile(new Uint8Array(32).fill(0x5a))).resolves.toBe('no-swm');
  });

  it('costs no more store reads for an asset that is not here', async () => {
    await store.deleteByPattern({ graph: META, subject: UAL });
    const query = vi.spyOn(store, 'query');
    const input = { contextGraphId: CG, ual: UAL };
    await expect(resolveExactChainReconcileInput(store, input, () => {})).resolves.toBe(input);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('gives way to the record of an own share, and refuses one that is ambiguous, invalid or unreadable', async () => {
    const warn = vi.fn();
    const resolve = () => resolveExactChainReconcileInput(store, { contextGraphId: CG, ual: UAL }, warn);
    const own = (subject: string, name?: string) => store.insert([
      { subject, predicate: `${DKG}reservedUal`, object: `"${UAL}"`, graph: META },
      ...(name === undefined ? [] : [{ subject, predicate: `${DKG}subGraphName`, object: `"${name}"`, graph: META }]),
    ]);
    await own('urn:own:one');
    await expect(resolve()).resolves.toEqual({ contextGraphId: CG, ual: UAL });
    await own('urn:own:one', 'drafts');
    await expect(resolve()).resolves.toMatchObject({ subGraphName: 'drafts' });
    await own('urn:own:two');
    await expect(resolve()).resolves.toBeNull();
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('is ambiguous'));
    await store.deleteByPattern({ graph: META, predicate: `${DKG}reservedUal` });
    await own('urn:own:three', '_meta');
    await expect(resolve()).resolves.toBeNull();
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('invalid sub-graph name'));

    vi.spyOn(store, 'query').mockResolvedValueOnce({ type: 'boolean', value: true });
    await expect(resolve()).resolves.toBeNull();
    vi.spyOn(store, 'query').mockRejectedValueOnce(new Error('store unavailable'));
    await expect(resolve()).resolves.toBeNull();
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('store unavailable'));
  });
});
