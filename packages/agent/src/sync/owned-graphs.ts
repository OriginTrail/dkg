// SPDX-License-Identifier: Apache-2.0
import {
  contextGraphDataGraphUri, contextGraphMetaGraphUri, foreignSubGraphOwner, type KeepsContextGraphId,
} from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import { keepsContextGraphId, relatedContextGraphIds } from '../context-graph-names.js';
import type { SubGraphNameMemo } from './responder/graph-plan.js';

const ASSERTION_GRAPH = 'http://dkg.io/ontology/assertionGraph';

/**
 * Whether a stored graph under a context graph's name is that context graph's own: a graph with a
 * longer kept id owns the graphs under its name and answers for them itself
 * (`context-graph-name-owner.ts` in core). Decided from memory. Without `keeps` every graph counts.
 */
export function ownsStoredGraph(contextGraphId: string, graph: string, keeps: KeepsContextGraphId | undefined): boolean {
  if (keeps === undefined) return true;
  const prefix = `${contextGraphDataGraphUri(contextGraphId)}/`;
  return !graph.startsWith(prefix) || foreignSubGraphOwner(contextGraphId, graph.slice(prefix.length), keeps) === undefined;
}

/** A memo of a context graph's sub-graph names, without the names that another kept context graph owns by now. */
export function ownSubGraphNameMemo(memo: SubGraphNameMemo, keeps: KeepsContextGraphId | undefined): SubGraphNameMemo {
  if (keeps === undefined) return memo;
  return {
    get: async (contextGraphId, options) => (await memo.get(contextGraphId, options))
      .filter(name => foreignSubGraphOwner(contextGraphId, name, keeps) === undefined),
  };
}

/** The kept ids that lie inside a context graph's id and own the names under them. From memory. */
export function keptContextGraphIdsInside(agent: object, contextGraphId: string): readonly string[] {
  const inside = `${contextGraphId}/`;
  const keeps: KeepsContextGraphId = id => keepsContextGraphId(agent, id);
  return [...relatedContextGraphIds(agent, contextGraphId)]
    .filter(id => id.startsWith(inside) && foreignSubGraphOwner(contextGraphId, id.slice(inside.length), keeps) !== undefined);
}

/** {@link ownsStoredGraph} for the kept ids {@link keptContextGraphIdsInside} returned. */
export function graphsOutsideOf(keptIdsInside: readonly string[]): (graph: string) => boolean {
  const uris = keptIdsInside.map(id => contextGraphDataGraphUri(id));
  return graph => !uris.some(uri => graph.startsWith(uri) && (graph.length === uri.length || graph[uri.length] === '/'));
}

/**
 * The subjects of a context graph's metadata that another kept context graph answers for: the
 * records of an asset whose assertion graph that graph owns, and its names themselves.
 */
export function foreignRecordSubjects<Row>(
  rows: Iterable<Row>, read: (row: Row) => readonly [subject: string, predicate: string, object: string],
  owns: (graph: string) => boolean,
): ReadonlySet<string> {
  const foreign = new Set<string>();
  let previous: string | undefined;
  for (const row of rows) {
    const [subject, predicate, object] = read(row);
    if (subject !== previous && !owns(subject)) foreign.add(subject);
    if (predicate === ASSERTION_GRAPH && !owns(object)) foreign.add(subject);
    previous = subject;
  }
  return foreign;
}

/**
 * The verified rows of a sync round that are stored for its context graph: rows in a graph that
 * another kept context graph owns are left out, and so are the metadata records of such a graph's
 * assets. `records` is the round's whole metadata, which names each asset's graph.
 */
export function ownSyncedRows(
  contextGraphId: string, rows: Quad[], records: readonly Quad[], keeps: KeepsContextGraphId | undefined,
): Quad[] {
  if (keeps === undefined || rows.length === 0) return rows;
  const decided = new Map<string, boolean>();
  const owns = (graph: string): boolean => {
    let own = decided.get(graph);
    if (own === undefined) decided.set(graph, own = ownsStoredGraph(contextGraphId, graph, keeps));
    return own;
  };
  const metaGraph = contextGraphMetaGraphUri(contextGraphId);
  const foreign = foreignRecordSubjects(records, row => [row.subject, row.predicate, row.object],
    graph => ownsStoredGraph(contextGraphId, graph, keeps));
  const own = rows.filter(row => owns(row.graph) && !(row.graph === metaGraph && foreign.has(row.subject)));
  return own.length === rows.length ? rows : own;
}
