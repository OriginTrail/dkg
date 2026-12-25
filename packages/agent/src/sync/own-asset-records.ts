// SPDX-License-Identifier: Apache-2.0
import {
  ASSERTION_SEAL_PREDICATES, MemoryLayer, assertionLifecycleUri, isSafeIri, parseContextGraphAssertionStorageUri, sparqlIri,
} from '@origintrail-official/dkg-core';
import { KA_ID_PRED, RESERVED_UAL_PRED, assertionLifecycleWriteLockKey, withKeyedLocks } from '@origintrail-official/dkg-publisher';
import type { Quad, QueryOptions } from '@origintrail-official/dkg-storage';
import { stripLiteral } from '../dkg-agent-utils.js';
import { ownAuthorCheck, parseOwnLifecycleRecord, type OwnAssetHost, type OwnLifecycleRecord } from '../own-lifecycle-record.js';

const DKG = 'http://dkg.io/ontology/';
const STATE = `${DKG}state`;
const MEMORY_LAYER = `${DKG}memoryLayer`;
const SEAL_ROOT = ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT;
/** What a record says once: which asset it is about, and where that is. */
const SINGLE = [
  STATE, MEMORY_LAYER, `${DKG}assertionGraph`, `${DKG}assertionVersion`, KA_ID_PRED, RESERVED_UAL_PRED,
  `${DKG}wmCurrentAssertion`, `${DKG}swmCurrentAssertion`, `${DKG}vmCurrentAssertion`,
];
const META_GRAPH = /^did:dkg:context-graph:(.+)\/_meta$/;
const NAMES_PER_REQUEST = 128;

type Insert = (quads: Quad[]) => Promise<Quad[]>;
/** Stored values by subject and predicate. */
type Stored = ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
interface ServedAsset extends OwnLifecycleRecord {
  readonly graph: string;
  /** The subject its seal is on, if the page has the seal. */
  sealSubject?: string;
  readonly rows: Quad[];
}

/**
 * Store a synced page without what a member hands back of this node's own
 * assets. Members keep the lifecycle record and the seal of a shared asset and
 * serve them as metadata. An insert only adds rows, so an asset that its author
 * has reopened, discarded or shared again would get a second state and layer,
 * and refuse every change from then on. The author's own record decides.
 *
 * A node that has no record of the name, for example after its store was lost,
 * takes what the member has. The state and the layer go in last: until both are
 * there, the record does not count as held, and the next sync completes it.
 *
 * Returns the rows that were stored.
 */
export async function insertKeepingOwnAssetRecords(
  host: Pick<OwnAssetHost, 'store' | 'writeLocks' | 'ownAuthors'>,
  quads: Quad[],
  insertPage: Insert,
  insertRows: Insert,
  options: QueryOptions = {},
): Promise<Quad[]> {
  const served = ownAssetsIn(quads, host.ownAuthors);
  if (served.length === 0) return insertPage(quads);

  const isMissing = (stored: Stored) => (asset: ServedAsset) => !isHeld(stored, asset);
  const stored = await readStored(host, served, options);
  const missing = served.filter(isMissing(stored));
  const left = new Set(served.flatMap(asset => {
    // A page can end between the record and the seal of an asset that this node is getting back.
    const takesSeal = isHeld(stored, asset) && lacksSharedSeal(stored, asset);
    return takesSeal ? asset.rows.filter(row => row.subject !== asset.sealSubject) : asset.rows;
  }));
  const inserted = [...await insertPage(quads.filter(quad => !left.has(quad)))];
  if (missing.length === 0) return inserted;

  // Its author can use the name at the same time, and a record looks unfinished while it is written.
  const locks = missing.map(asset => assertionLifecycleWriteLockKey(asset.contextGraphId, asset.name, asset.author, asset.subGraphName));
  await withKeyedLocks(host.writeLocks, locks, async () => {
    const now = await readStored(host, missing, options);
    const rows = missing.filter(isMissing(now)).filter(asset => agrees(now, asset)).flatMap(asset => asset.rows);
    const isPlace = ({ predicate }: Quad) => predicate === STATE || predicate === MEMORY_LAYER;
    for (const part of [rows.filter(row => !isPlace(row)), rows.filter(isPlace)]) {
      if (part.length > 0) inserted.push(...await insertRows(part));
    }
  });
  return inserted;
}

/** A discarded asset is in no layer. */
function isHeld(stored: Stored, { lifecycle }: ServedAsset): boolean {
  const states = values(stored, lifecycle, STATE);
  return states.has('discarded') || (states.size > 0 && values(stored, lifecycle, MEMORY_LAYER).size > 0);
}

/** Whether what is left of a record can be of the one the member serves. */
function agrees(stored: Stored, asset: ServedAsset): boolean {
  return SINGLE.every((predicate) => {
    const held = values(stored, asset.lifecycle, predicate);
    const offered = asset.rows.filter(row => row.subject === asset.lifecycle && row.predicate === predicate);
    return held.size === 0 || offered.length === 0 || offered.some(row => held.has(stripLiteral(row.object)));
  });
}

function lacksSharedSeal(stored: Stored, { lifecycle, sealSubject }: ServedAsset): boolean {
  const layers = values(stored, lifecycle, MEMORY_LAYER);
  return sealSubject !== undefined && values(stored, sealSubject, SEAL_ROOT).size === 0
    && (layers.has(MemoryLayer.SharedWorkingMemory) || layers.has(MemoryLayer.VerifiableMemory));
}

const values = (stored: Stored, subject: string, predicate: string): ReadonlySet<string> =>
  stored.get(subject)?.get(predicate) ?? new Set();

async function readStored(
  { store }: Pick<OwnAssetHost, 'store'>, assets: readonly ServedAsset[], options: QueryOptions,
): Promise<Stored> {
  const stored = new Map<string, Map<string, Set<string>>>();
  const subjectsByGraph = new Map<string, string[]>();
  for (const { graph, lifecycle, sealSubject } of assets) {
    const subjects = subjectsByGraph.get(graph) ?? [];
    subjectsByGraph.set(graph, subjects);
    subjects.push(lifecycle, ...(sealSubject ? [sealSubject] : []));
  }
  for (const [graph, subjects] of subjectsByGraph) {
    for (let at = 0; at < subjects.length; at += NAMES_PER_REQUEST) {
      // sparql-scan-allow: R4 -- one metadata graph; ?s is VALUES-bound to at most 128 exact subjects and ?p to ten predicates
      const result = await store.query(
        `SELECT ?s ?p ?o WHERE {
          VALUES ?s { ${subjects.slice(at, at + NAMES_PER_REQUEST).map(sparqlIri).join(' ')} }
          VALUES ?p { ${[...SINGLE, SEAL_ROOT].map(sparqlIri).join(' ')} }
          GRAPH ${sparqlIri(graph)} { ?s ?p ?o }
        }`,
        { ...options, source: 'agent.sync.ownAssetRecords' },
      );
      if (result.type !== 'bindings') throw new Error('Cannot read the records of the own assets in a synced page');
      for (const { s, p, o } of result.bindings) {
        if (!s || !p || !o) continue;
        const rows = stored.get(s) ?? new Map<string, Set<string>>();
        stored.set(s, rows);
        rows.set(p, (rows.get(p) ?? new Set()).add(stripLiteral(o)));
      }
    }
  }
  return stored;
}

function ownAssetsIn(quads: readonly Quad[], ownAuthors: OwnAssetHost['ownAuthors']): ServedAsset[] {
  const isOwnAuthor = ownAuthorCheck(ownAuthors);
  const assets = new Map<string, ServedAsset>();
  for (const quad of quads) {
    const contextGraphId = META_GRAPH.exec(quad.graph)?.[1];
    if (contextGraphId === undefined || !isSafeIri(quad.subject)) continue;
    const record = parseOwnLifecycleRecord(quad.subject, contextGraphId, isOwnAuthor);
    const own = record ?? sealedOwnAsset(quad.subject, contextGraphId, isOwnAuthor);
    if (!own) continue;
    const asset = assets.get(own.lifecycle) ?? { ...own, graph: quad.graph, rows: [] };
    assets.set(own.lifecycle, asset);
    asset.rows.push(quad);
    if (!record) asset.sealSubject = quad.subject;
  }
  return [...assets.values()];
}

/** The seal is on `<context graph>/[<sub-graph>/]assertion/<author>/<name>`. */
function sealedOwnAsset(subject: string, contextGraphId: string, isOwnAuthor: (author: string) => boolean): OwnLifecycleRecord | undefined {
  const sealed = parseContextGraphAssertionStorageUri(subject);
  if (!sealed) return undefined;
  const { scope, agentAddress: author, name } = sealed;
  const subGraphName = scope.startsWith(`${contextGraphId}/`) ? scope.slice(contextGraphId.length + 1) : undefined;
  if ((subGraphName === undefined && scope !== contextGraphId) || !isOwnAuthor(author)) return undefined;
  return { contextGraphId, lifecycle: assertionLifecycleUri(contextGraphId, author, name, subGraphName), author, name, subGraphName };
}
