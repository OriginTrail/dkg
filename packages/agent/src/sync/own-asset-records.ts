// SPDX-License-Identifier: Apache-2.0
import { MemoryLayer, assertionLifecycleUri, isSafeIri, parseContextGraphAssertionStorageUri, sparqlIri } from '@origintrail-official/dkg-core';
import type { Quad, QueryOptions, TripleStore } from '@origintrail-official/dkg-storage';

const DKG = 'http://dkg.io/ontology/';
const META_GRAPH = /^did:dkg:context-graph:(.+)\/_meta$/;
const NAMES_PER_REQUEST = 128;

interface OwnRows { readonly lifecycle: string; readonly seal: boolean }

/**
 * What a member hands back of this node's own assets, left out of a synced
 * page. Members keep the lifecycle record and the seal of a shared asset and
 * serve them as metadata. An insert only adds rows, so an asset that its author
 * has reopened, discarded or shared again would get a second state and layer,
 * and refuse every change from then on. The author's own record decides. A node
 * that has no record of the name, for example after its store was lost, takes
 * what the member has.
 */
export async function withoutOwnAssetRecords(
  store: TripleStore, quads: Quad[], ownAuthors: () => Iterable<string | undefined>, options: QueryOptions = {},
): Promise<Quad[]> {
  // Other pages need no more than this.
  const records = quads.filter(({ graph, subject }) => META_GRAPH.test(graph)
    && (subject.startsWith('urn:dkg:assertion:') || subject.includes('/assertion/')));
  if (records.length === 0) return quads;
  const authors = new Set([...ownAuthors()].flatMap(author => author ? [author.toLowerCase()] : []));
  const own = new Map<Quad, OwnRows>();
  const subjects = new Map<string, Set<string>>();
  for (const quad of records) {
    const rows = ownRows(quad, authors);
    if (!rows) continue;
    own.set(quad, rows);
    const inGraph = subjects.get(quad.graph) ?? new Set<string>();
    subjects.set(quad.graph, inGraph.add(rows.lifecycle));
    if (rows.seal) inGraph.add(quad.subject);
  }
  if (own.size === 0) return quads;

  /** The subjects this node has rows of, with the memory layers they name. */
  const held = new Map<string, Set<string>>();
  for (const [graph, wanted] of subjects) {
    const all = [...wanted];
    for (let at = 0; at < all.length; at += NAMES_PER_REQUEST) {
      // sparql-scan-allow: R4 -- one metadata graph; ?s is VALUES-bound to at most 128 exact subjects
      const result = await store.query(
        `SELECT DISTINCT ?s ?layer WHERE {
          VALUES ?s { ${all.slice(at, at + NAMES_PER_REQUEST).map(sparqlIri).join(' ')} }
          GRAPH ${sparqlIri(graph)} { ?s ?p ?o . OPTIONAL { ?s <${DKG}memoryLayer> ?layer } }
        }`,
        { ...options, source: 'agent.sync.ownAssetRecords' },
      );
      if (result.type !== 'bindings') throw new Error('Cannot read the records of the own assets in a synced page');
      for (const { s, layer } of result.bindings) {
        if (!s) continue;
        const layers = held.get(s) ?? new Set<string>();
        held.set(s, layers);
        if (layer) layers.add(layer.replace(/^"|"$/g, ''));
      }
    }
  }
  return quads.filter(quad => {
    const rows = own.get(quad);
    const layers = rows && held.get(rows.lifecycle);
    if (!layers) return true;
    // A page can end between the record and the seal of an asset that this node is getting back.
    return rows.seal && !held.has(quad.subject)
      && (layers.has(MemoryLayer.SharedWorkingMemory) || layers.has(MemoryLayer.VerifiableMemory));
  });
}

function ownRows({ graph, subject }: Quad, authors: ReadonlySet<string>): OwnRows | undefined {
  const contextGraphId = META_GRAPH.exec(graph)?.[1];
  if (contextGraphId === undefined || !isSafeIri(subject)) return undefined;
  const records = `urn:dkg:assertion:${contextGraphId}:`;
  if (subject.startsWith(records)) {
    // `[<sub-graph>:]<author>:<name>`, then `/event/<id>` for an event of the record.
    const [first, second] = subject.slice(records.length).split(':', 2);
    if (!authors.has(first?.toLowerCase() ?? '') && !authors.has(second?.toLowerCase() ?? '')) return undefined;
    const event = subject.indexOf('/event/', records.length);
    return { lifecycle: event < 0 ? subject : subject.slice(0, event), seal: false };
  }
  // The seal is on `<context graph>/[<sub-graph>/]assertion/<author>/<name>`.
  const sealed = parseContextGraphAssertionStorageUri(subject);
  if (!sealed || !authors.has(sealed.agentAddress.toLowerCase())) return undefined;
  const { scope, agentAddress, name } = sealed;
  const subGraphName = scope.startsWith(`${contextGraphId}/`) ? scope.slice(contextGraphId.length + 1) : undefined;
  if (subGraphName === undefined && scope !== contextGraphId) return undefined;
  return { lifecycle: assertionLifecycleUri(contextGraphId, agentAddress, name, subGraphName), seal: true };
}
