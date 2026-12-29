// SPDX-License-Identifier: Apache-2.0
import { assertSafeIri } from '@origintrail-official/dkg-core';
import {
  PUBLISHED_VERSION_VARIABLES, publishedVersionFromRows, publishedVersionPattern, type PublishedVersionHere,
} from '@origintrail-official/dkg-publisher';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import type { GraphScopedSwmRecoveryDescriptor } from '../graph-scoped-swm-recovery.js';
import { literalValue } from './finalized-swm-twin-literals.js';
import { canonicalQuadKey } from './quad-key.js';

const DKG = 'http://dkg.io/ontology/';

/** What the local store currently records on one KA's SWM head subject. */
export interface StoredWorkspaceHeadState {
  /**
   * The NEWEST assertionVersion on the head subject (the highest, not an
   * arbitrary binding), or null when no version/operation row pair exists. The
   * highest matters because the append-style meta insert can leave several
   * version rows on one subject; reading an arbitrary one would let an older
   * row veto — or worse, authorize — a replace decision. One that is no number
   * comes first: its order is unknown, so the callers keep what is stored.
   */
  version: string | null;
  /**
   * True when the head subject carries rows from more than one assertion
   * version or share operation — the residue a union-style meta insert leaves
   * behind. Such a head is ambiguous for LIMIT-1 readers
   * (`resolveKnowledgeAssetWorkspaceHead`) and must be collapsed back to
   * exactly one version's rows via `replaceHeadMetadata`.
   */
  needsRepair: boolean;
  /**
   * GH#2273 — the head's single shareOperationId, or null when the head is
   * absent OR carries more than one distinct id. Non-null ONLY in the
   * unambiguous case, because its consumer is the prefer-local decision: a
   * queued VM-publish job froze this id at admission, and catch-up must not
   * replace it with a peer's equivalent id. One of several would be an
   * arbitrary pick — exactly the failure this field exists to prevent — so
   * ambiguity reads as null and routes through repair instead.
   */
  shareOperationId: string | null;
  /** The published version of the asset that this node holds. Missing without one. */
  published?: PublishedVersionHere;
}

/** The graph's id as its shared-memory metadata graph names it. */
export function contextGraphIdOf({ metaGraph, subGraphName }: GraphScopedSwmRecoveryDescriptor): string {
  const [prefix, suffix] = ['did:dkg:context-graph:', `${subGraphName === undefined ? '' : `/${subGraphName}`}/_shared_memory_meta`];
  if (!metaGraph.startsWith(prefix) || !metaGraph.endsWith(suffix)) throw new Error(`No shared-memory metadata graph: ${metaGraph}`);
  return metaGraph.slice(prefix.length, -suffix.length);
}

/** One query, bounded by one KA: its head rows and its published version. */
export async function readStoredWorkspaceHead(
  store: TripleStore, descriptor: GraphScopedSwmRecoveryDescriptor,
): Promise<StoredWorkspaceHeadState> {
  const [metaGraph, head] = [assertSafeIri(descriptor.metaGraph), `<${assertSafeIri(descriptor.headSubject)}>`];
  const result = await store.query(
    `SELECT ?v ?op ${PUBLISHED_VERSION_VARIABLES} WHERE { `
    + `{ GRAPH <${metaGraph}> { ${head} <${DKG}assertionVersion> ?v ; <${DKG}shareOperationId> ?op } } `
    + `UNION { ${publishedVersionPattern(contextGraphIdOf(descriptor), descriptor.kaUal)} } }`,
    { priority: 'background', source: 'agent.sharedMemorySync.snapshotMaterializer.readStoredHead' },
  );
  const rows = result.type === 'bindings' ? result.bindings : [];
  const valuesOf = (name: string) => [...new Set(rows.map(row => literalValue(row[name])).filter((value): value is string => !!value))];
  const [versions, operations] = [valuesOf('v'), valuesOf('op')];
  const version = versions.reduce<string | null>((newest, next) => (
    newest === null || (/^\d+$/.test(newest) && (!/^\d+$/.test(next) || BigInt(next) > BigInt(newest))) ? next : newest), null);
  const published = publishedVersionFromRows(rows);
  return {
    version,
    needsRepair: versions.length > 1 || operations.length > 1,
    shareOperationId: operations.length === 1 ? operations[0]! : null,
    ...(published === undefined ? {} : { published }),
  };
}

/**
 * Whether the store holds exactly these rows of the asset's head and operation, apart from predicates that they don't
 * have. An operation keeps its earliest `publishedAt`, so an earlier one than theirs is right.
 */
export async function holdsWorkspaceHeadRows(
  store: TripleStore, { metaGraph }: GraphScopedSwmRecoveryDescriptor, rows: readonly Quad[],
): Promise<boolean> {
  const subjects = [...new Set(rows.map(row => `<${assertSafeIri(row.subject)}>`))];
  const result = await store.query(
    // sparql-scan-allow: R4 -- one metadata graph; ?s is VALUES-bound to the head and operations of one asset
    `SELECT ?s ?p ?o WHERE { GRAPH <${assertSafeIri(metaGraph)}> { VALUES ?s { ${subjects.join(' ')} } ?s ?p ?o } }`,
    { priority: 'background', source: 'agent.sharedMemorySync.snapshotMaterializer.holdsHeadRows' },
  );
  const predicates = new Set(rows.map(row => row.predicate));
  const stored = (result.type === 'bindings' ? result.bindings : [])
    .map(row => ({ subject: row['s']!, predicate: row['p']!, object: row['o']!, graph: metaGraph })).filter(row => predicates.has(row.predicate));
  const timesOf = (quads: readonly Quad[]) => quads.filter(row => row.predicate === `${DKG}publishedAt`).map(row => Date.parse(literalValue(row.object) ?? ''));
  const keysOf = (quads: readonly Quad[]) => quads.filter(row => row.predicate !== `${DKG}publishedAt`).map(canonicalQuadKey).sort().join();
  const [times, theirs] = [timesOf(stored), timesOf(rows)];
  return times.length === Math.min(theirs.length, 1) && times.every(time => time <= Math.min(...theirs)) && keysOf(stored) === keysOf(rows);
}
