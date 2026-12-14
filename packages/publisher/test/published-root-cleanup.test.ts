// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import {
  createOperationContext, DKG_ENTITY, DKG_ROOT_ENTITY_LEGACY, generateEd25519Keypair, TypedEventBus,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, UnsupportedTripleStoreCapabilityError } from '@origintrail-official/dkg-storage';
import { DKGPublisher } from '../src/index.js';
import {
  CONTEXT_GRAPH, SWM_GRAPH, SWM_META_GRAPH, WORKSPACE_OWNER_PREDICATE,
  makeRealPublisher, q, recorder,
} from './_helpers/shared-memory-publish.js';

describe('confirmed SWM cleanup (#1572)', () => {
  it.each([51, 1000])('bounds store writes for %i roots across a shared operation', async count => {
    const { publisher, store } = await makeRealPublisher();
    const roots = Array.from({ length: count }, (_, i) => `urn:batch:${i}`);
    const sibling = 'urn:batch:0-extra';
    const op = 'urn:batch:shared-operation';
    await store.insert([
      ...roots.flatMap((root, i) => [
        q(root), q(`${root}/.well-known/genid/1`),
        q(root, WORKSPACE_OWNER_PREDICATE, '"me"', SWM_META_GRAPH),
        q(op, i % 2 ? DKG_ENTITY : DKG_ROOT_ENTITY_LEGACY, root, SWM_META_GRAPH),
      ]),
      q(op, undefined, undefined, SWM_META_GRAPH),
      q(sibling), q(`${sibling}/.well-known/genid/keep`),
      q(sibling, WORKSPACE_OWNER_PREDICATE, '"you"', SWM_META_GRAPH),
      q('urn:keep', DKG_ENTITY, roots[0], SWM_META_GRAPH),
      q('urn:keep', DKG_ROOT_ENTITY_LEGACY, sibling, SWM_META_GRAPH),
      q('urn:keep', undefined, undefined, SWM_META_GRAPH),
    ]);
    const update = recorder(store.update.bind(store));
    store.update = update;
    const remove = recorder(store.deleteByPattern.bind(store));
    store.deleteByPattern = remove;
    await publisher.clearPublishedSwmRoots(CONTEXT_GRAPH, roots, undefined, createOperationContext('test'));
    expect(update.calls.length).toBe(2 * Math.ceil(count / 64));
    expect(remove.calls).toHaveLength(0);
    expect(await store.deleteByPattern({ graph: SWM_GRAPH, subject: sibling })).toBe(1);
    expect(await store.deleteByPattern({ graph: SWM_GRAPH, subject: `${sibling}/.well-known/genid/keep` })).toBe(1);
    expect(await store.deleteByPattern({ graph: SWM_GRAPH })).toBe(0);
    expect(await store.deleteByPattern({ graph: SWM_META_GRAPH, subject: sibling })).toBe(1);
    expect(await store.deleteByPattern({ graph: SWM_META_GRAPH, subject: 'urn:keep', predicate: DKG_ROOT_ENTITY_LEGACY })).toBe(1);
    expect(await store.deleteByPattern({ graph: SWM_META_GRAPH, subject: 'urn:keep' })).toBe(1);
    expect(await store.deleteByPattern({ graph: SWM_META_GRAPH })).toBe(0);
  });

  it('clears nested skolem roots and descendants without deleting siblings on an update-capable store', async () => {
    const { publisher, store } = await makeRealPublisher();
    const root = 'urn:a/.well-known/genid/x';
    const descendant = root + '/.well-known/genid/y';
    const sibling = 'urn:a/.well-known/genid/xx';
    await store.insert([q(root), q(descendant), q(sibling), q('urn:a')]);
    const update = recorder(store.update.bind(store));
    store.update = update;
    await publisher.clearPublishedSwmRoots(CONTEXT_GRAPH, [root], undefined, createOperationContext('test'));
    expect(update.calls).toHaveLength(1);
    expect(update.calls[0][0]).toContain(SWM_META_GRAPH);
    expect(await store.deleteByPattern({ graph: SWM_GRAPH, subject: root })).toBe(0);
    expect(await store.deleteByPattern({ graph: SWM_GRAPH, subject: descendant })).toBe(0);
    expect(await store.deleteByPattern({ graph: SWM_GRAPH, subject: sibling })).toBe(1);
    expect(await store.deleteByPattern({ graph: SWM_GRAPH, subject: 'urn:a' })).toBe(1);
  });

  it('awaits per-root cleanup when a wrapper rejects the update capability', async () => {
    const { publisher, store } = await makeRealPublisher();
    const root = 'urn:root';
    await store.insert([q(root), q(`${root}/.well-known/genid/x`),
      q('urn:op', DKG_ENTITY, root, SWM_META_GRAPH),
      q('urn:op', 'urn:status', '"completed"', SWM_META_GRAPH),
      q(root, WORKSPACE_OWNER_PREDICATE, '"me"', SWM_META_GRAPH)]);
    store.update = async () => { throw new UnsupportedTripleStoreCapabilityError('update', 'wrapped'); };
    await publisher.clearPublishedSwmRoots(CONTEXT_GRAPH, [root], undefined, createOperationContext('test'));
    expect(await store.deleteByPattern({ graph: SWM_GRAPH })).toBe(0);
    expect(await store.deleteByPattern({ graph: SWM_META_GRAPH })).toBe(0);
  });

  it('retains the last member and its ownership on batch failure, then removes both on retry', async () => {
    const roots = Array.from({ length: 65 }, (_, i) => 'urn:r:' + i);
    const owners = new Map(roots.map(root => [root, 'me']));
    const store = new OxigraphStore();
    const publisher = new DKGPublisher({
      store, chain: new NoChainAdapter(), keypair: await generateEd25519Keypair(),
      eventBus: new TypedEventBus(), sharedMemoryOwnedEntities: new Map([[CONTEXT_GRAPH, owners]]),
    });
    await store.insert([
      ...roots.map(root => q(root, WORKSPACE_OWNER_PREDICATE, '"me"', SWM_META_GRAPH)),
      ...roots.map(root => q('urn:op', DKG_ENTITY, root, SWM_META_GRAPH)),
      q('urn:op', 'urn:status', '"completed"', SWM_META_GRAPH),
    ]);
    const update = store.update.bind(store);
    let changes = 0;
    store.update = async (sparql, options) => {
      if (sparql.includes(SWM_META_GRAPH) && ++changes === 2) throw new Error('metadata offline');
      return update(sparql, options);
    };
    await expect(publisher.clearPublishedSwmRoots(CONTEXT_GRAPH, roots, undefined, createOperationContext('test')))
      .rejects.toThrow('metadata offline');
    expect([...owners.keys()]).toEqual([roots[64]]);
    const retained = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${SWM_META_GRAPH}> { ?s ?p ?o } }`);
    expect(retained).toMatchObject({
      type: 'bindings',
      bindings: expect.arrayContaining([
        { s: roots[64], p: WORKSPACE_OWNER_PREDICATE, o: '"me"' },
        { s: 'urn:op', p: DKG_ENTITY, o: roots[64] },
        { s: 'urn:op', p: 'urn:status', o: '"completed"' },
      ]),
    });
    expect(retained.type === 'bindings' && retained.bindings).toHaveLength(3);

    await publisher.clearPublishedSwmRoots(CONTEXT_GRAPH, roots, undefined, createOperationContext('retry'));
    expect(owners.size).toBe(0);
    expect(await store.deleteByPattern({ graph: SWM_META_GRAPH })).toBe(0);
  });

  it('validates the last batch before any write and propagates real update errors', async () => {
    const { publisher, store } = await makeRealPublisher();
    const roots = Array.from({ length: 65 }, (_, i) => `urn:r:${i}`);
    await store.insert([q(roots[0])]);
    const clear = (list: string[]) =>
      publisher.clearPublishedSwmRoots(CONTEXT_GRAPH, list, undefined, createOperationContext('test'));
    const update = recorder(async (): Promise<void> => { throw new Error('store offline'); });
    store.update = update;
    await expect(clear([...roots, 'urn:bad>'])).rejects.toThrow(/Invalid/);
    expect(update.calls).toHaveLength(0);
    await expect(clear(roots)).rejects.toThrow('store offline');
    expect(update.calls).toHaveLength(1);
    expect(await store.deleteByPattern({ graph: SWM_GRAPH })).toBe(1);
  });
});
