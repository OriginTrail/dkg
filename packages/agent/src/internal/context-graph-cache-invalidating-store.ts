// SPDX-License-Identifier: Apache-2.0
import { readGraphInventory, readGraphInventoryByPrefix } from '@origintrail-official/dkg-storage';

import { isSparqlUpdateOperation } from '@origintrail-official/dkg-core';
import {
  deleteByPatternWithoutCount,
  describeRfc64AuthorCommitCasV1,
  type Rfc64AuthorCommitCasInputV1,
  type SortedGraphSetSource,
  type TripleStore,
} from '@origintrail-official/dkg-storage';
import type { StoreMutation, StoreMutationObserver } from './store-mutation.js';
import { createObservedStoreMutation, type ObservedStoreMutation, type ProjectionDirtyCallback } from './observed-store-mutation.js';
export type { ProjectionDirtyCallback } from './observed-store-mutation.js';

type MutationObservedStore = TripleStore & Partial<SortedGraphSetSource>;

// A commit the canonical plan refuses is refused by the store before dispatch too; until it is,
// it may change anything.
function describeCommit(input: Rfc64AuthorCommitCasInputV1): StoreMutation {
  try {
    return describeRfc64AuthorCommitCasV1(input);
  } catch {
    return { everything: true };
  }
}

export function createListContextGraphsCacheInvalidatingStore(
  innerStore: TripleStore,
  invalidate: () => void,
  // Every write is described once (#1863: a single-graph destructive mutation
  // names its target graph so deleted facts are fenced, not only inserted
  // ones) and the observer sees it before dispatch and again when it settles.
  observerOrCallback?: StoreMutationObserver | ProjectionDirtyCallback,
): MutationObservedStore {
  return createMutationObservedStore(innerStore, createObservedStoreMutation(invalidate, observerOrCallback));
}

/** Compose a store with the same observation owner used by typed agent writers. */
export function createMutationObservedStore(
  innerStore: TripleStore,
  invalidateAfterMutation: ObservedStoreMutation,
): MutationObservedStore {
  const sortedSource = typeof (innerStore as Partial<SortedGraphSetSource>).listGraphsSorted
    === 'function'
    ? innerStore as TripleStore & SortedGraphSetSource
    : null;
  const wrapper: MutationObservedStore
    & { readonly innerStore: TripleStore } = {
    innerStore,
    get queryCancellation() {
      return innerStore.queryCancellation;
    },
    getPressureSnapshot() {
      return innerStore.getPressureSnapshot?.();
    },
    insert(quads, options) {
      return invalidateAfterMutation(
        () => innerStore.insert(quads, options),
        () => quads.length > 0,
        { quads },
        'insert',
      );
    },
    delete(quads, options) {
      return invalidateAfterMutation(
        () => innerStore.delete(quads, options),
        () => quads.length > 0,
        { quads },
        'delete',
      );
    },
    deleteByPattern(pattern, options) {
      return invalidateAfterMutation(
        () => innerStore.deleteByPattern(pattern, options),
        removed => removed > 0,
        { removals: [pattern] },
        'deleteByPattern',
      );
    },
    deleteByPatternWithoutCount(pattern, options) {
      return invalidateAfterMutation(
        () => deleteByPatternWithoutCount(innerStore, pattern, options),
        () => true,
        { removals: [pattern] },
        'deleteByPattern',
      );
    },
    query(sparql, options) {
      const update = isSparqlUpdateOperation(sparql);
      return invalidateAfterMutation(
        () => innerStore.query(sparql, options),
        () => update,
        update ? { everything: true } : undefined,
        update ? 'query' : undefined,
      );
    },
    hasGraph(graphUri, options) {
      return innerStore.hasGraph(graphUri, options);
    },
    createGraph(graphUri) {
      return innerStore.createGraph(graphUri);
    },
    dropGraph(graphUri, options) {
      return invalidateAfterMutation(
        () => innerStore.dropGraph(graphUri, options),
        () => true,
        { removals: [{ graph: graphUri }] },
        'dropGraph',
      );
    },
    replaceGraph: innerStore.replaceGraph
      ? (graphUri, quads, options) => invalidateAfterMutation(
          () => innerStore.replaceGraph!(graphUri, quads, options),
          () => true,
          { removals: [{ graph: graphUri }], quads },
          'replaceGraph',
        )
      : undefined,
    // Rootless KA materialization replaces the assertion graph and its UAL
    // metadata subject in one backend transaction. Preserve that optional
    // capability through the agent decorator just like replaceGraph/update;
    // omitting it makes every capable production backend appear unsupported.
    replaceGraphAndSubject: innerStore.replaceGraphAndSubject
      ? (graphUri, graphQuads, metaGraphUri, metadataSubject, metadataQuads, options) =>
          invalidateAfterMutation(
            () => innerStore.replaceGraphAndSubject!(
              graphUri,
              graphQuads,
              metaGraphUri,
              metadataSubject,
              metadataQuads,
              options,
            ),
            () => true,
            // Both deletion targets are named, the metadata one with its subject.
            {
              removals: [{ graph: graphUri }, { graph: metaGraphUri, subject: metadataSubject }],
              quads: [...graphQuads, ...metadataQuads],
            },
            'replaceGraphAndSubject',
          )
      : undefined,
    replaceAssetGroup: innerStore.replaceAssetGroup
      ? (assets, options) => invalidateAfterMutation(
          () => innerStore.replaceAssetGroup!(assets, options),
          () => true,
          {
            removals: assets.flatMap(asset => [
              { graph: asset.graphUri },
              { graph: asset.metaGraphUri, subject: asset.metadataSubject },
            ]),
            quads: assets.flatMap(asset => [...asset.graphQuads, ...asset.metadataQuads]),
          },
          'replaceAssetGroup',
        )
      : undefined,
    // #1863 — the async-lift publisher persists a job transition via this atomic
    // single-subject replace. Preserve the optional capability through the agent
    // decorator just like replaceGraph/replaceGraphAndSubject/update; omitting it
    // makes every capable production backend appear unsupported, so the publisher
    // silently falls back to non-atomic delete-then-insert and the fix is a no-op.
    replaceSubject: innerStore.replaceSubject
      ? (graphUri, subject, quads, options) =>
          invalidateAfterMutation(
            () => innerStore.replaceSubject!(graphUri, subject, quads, options),
            () => true,
            // The target graph and subject cover deleted facts; the
            // replacement quads cover inserted recipient facts.
            { removals: [{ graph: graphUri, subject }], quads },
            'replaceSubject',
          )
      : undefined,
    // Async publication reasserts the request and replaces its job in one commit.
    // Describe both inserts, but fence deletions only for the mutable job subject.
    replaceSubjectAndInsert: innerStore.replaceSubjectAndInsert
      ? (graphUri, subject, replacement, inserts, options) => invalidateAfterMutation(
          () => innerStore.replaceSubjectAndInsert!(graphUri, subject, replacement, inserts, options),
          () => true,
          { removals: [{ graph: graphUri, subject }], quads: [...replacement, ...inserts] },
          'replaceSubjectAndInsert',
        )
      : undefined,
    // RFC-64 author publication moves a complete public-SWM projection and
    // its bounded semantic control state through one backend CAS. Preserve the
    // capability through this cache-invalidation decorator and invalidate only
    // after a proven commit; a clean guard conflict changes nothing. The commit
    // names every graph and subject it replaces, so only those are fenced, not
    // every cache of an unrelated private graph.
    rfc64AuthorCommitCasV1: innerStore.rfc64AuthorCommitCasV1
      ? (input, options) => invalidateAfterMutation(
          () => innerStore.rfc64AuthorCommitCasV1!(input, options),
          result => result === 'committed',
          describeCommit(input),
          'rfc64AuthorCommitCasV1',
        )
      : undefined,
    // Preserve the source inventory's measured cost through the outer agent boundary.
    readGraphInventory(prefix, options) {
      return prefix === undefined ? readGraphInventory(innerStore, options)
        : readGraphInventoryByPrefix(innerStore, prefix, options);
    },
    listGraphs(options) {
      return innerStore.listGraphs(options);
    },
    // This wrapper changes mutation-side cache state but not graph visibility,
    // so forwarding the direct inner capability preserves the same public
    // boundary while keeping the responder's identity-stable catalog path live.
    acquireSortedGraphInventory: sortedSource?.acquireSortedGraphInventory
      ? (options) => sortedSource.acquireSortedGraphInventory!(options)
      : undefined,
    listGraphsSorted: sortedSource
      ? (options) => sortedSource.listGraphsSorted(options)
      : undefined,
    listGraphsByPrefix(prefix, options) {
      return readGraphInventoryByPrefix(innerStore, prefix, options).then(inventory => [...inventory.graphs]);
    },
    deleteBySubjectPrefix(graphUri, prefix, options) {
      return invalidateAfterMutation(
        () => innerStore.deleteBySubjectPrefix(graphUri, prefix, options),
        removed => removed > 0,
        { everything: true, writtenGraphs: [graphUri] },
        'deleteBySubjectPrefix',
      );
    },
    countQuads(graphUri, options) {
      return innerStore.countQuads(graphUri, options);
    },
    // Defined iff the inner store supports it, so the capability propagates
    // truthfully up the decorator chain (callers gate on `typeof store.update
    // === 'function'`). A server-side UPDATE can create/drop named graphs and
    // mutate projected content, so it invalidates the listGraphs cache and
    // marks the projection dirty just like insert/delete. A caller that declares
    // the update's whole change is observed like the same insert and delete.
    update: innerStore.update
      ? (sparql, options) => invalidateAfterMutation(
        () => innerStore.update!(sparql, options),
        () => true,
        options?.change ?? { everything: true, writtenGraphs: options?.writtenGraphs },
        'update',
      )
      : undefined,
    flush: innerStore.flush ? (options) => innerStore.flush!(options) : undefined,
    close() {
      return innerStore.close();
    },
  };
  return wrapper;
}
