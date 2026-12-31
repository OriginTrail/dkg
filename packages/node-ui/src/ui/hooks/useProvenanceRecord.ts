/**
 * When, and by which agent, the Knowledge Asset an entity is in was created
 * and promoted, from the lifecycle events the node keeps in the context
 * graph's `_meta` (`packages/publisher/src/metadata.ts`).
 *
 * The events belong to the asset, not to its entities, so this reads the graph
 * that holds the entity first and that asset's events second. It answers only
 * for a step it can be sure of, and leaves the rest out:
 *
 *   - Events can be missing: the node writes none with
 *     `metadata.provenanceEvents: false`, and another node may not have them.
 *   - An entity held by more than one asset in its layer has no single history.
 *   - Reopening an asset replaces its events with those of the new draft, while
 *     the shared or published copy stays. The lifecycle record's layer then
 *     falls behind the entity's, and the events describe the draft, not it.
 *   - A version that came from another node replaces the content here, not the
 *     lifecycle record. The record then names an older version, and so do its
 *     events: the entity may not even have been in it.
 *
 * The published step is never set, because no record holds it. A receipt has
 * the transaction and the asset's author, who need not be the publisher, and
 * `dkg:publishedAt` is each node's own clock when it stored the asset.
 */
import { contextGraphDataUri, contextGraphMetaUri, contextGraphSharedMemoryMetaUri, parseContextGraphAssertionStorageUri } from '@origintrail-official/dkg-core/dist/constants.js';
import { ASSERTION_NAMED_GRAPH_PREFIX } from '@origintrail-official/dkg-core/dist/assertion-scoped-graphs.js';
import { MemoryLayer, memoryLayerSlug } from '@origintrail-official/dkg-core/dist/memory-model.js';
import { isSafeIri, sparqlIri } from '@origintrail-official/dkg-core/sparql-safe';
import { executeQuery, type QueryExecutionOptions } from '../api.js';
import { useFetch } from '../hooks.js';
import { bindingLexicalValue } from '../query-bindings.js';
import { canonicalEntityUri } from './memory-graph-query.js';
import { definitionsForLayer, memoryQuery } from './memory-query-definition.js';
import type { MemoryEntity, TrustLevel } from './useMemoryEntities.js';

const DKG = 'http://dkg.io/ontology/';

export interface RecordedStep { agentUri: string | null; at: string }
export type ProvenanceRecord = Partial<Record<'created' | 'promoted' | 'published', RecordedStep>>;

const NO_RECORD: ProvenanceRecord = {};
const LAYER_KEY = { working: 'wm', shared: 'swm', verified: 'vm' } as const;
const LAYERS = [MemoryLayer.WorkingMemory, MemoryLayer.SharedWorkingMemory, MemoryLayer.VerifiableMemory];
const TRUST_ORDER: readonly TrustLevel[] = ['working', 'shared', 'verified'];
const STEP_OF = new Map<string, 'created' | 'promoted'>([[`${DKG}AssertionCreated`, 'created'], [`${DKG}AssertionPromoted`, 'promoted']]);
/** Enough to see that an entity is in more than one asset. */
const GRAPH_LIMIT = 20;
const EVENT_LIMIT = 100;

const term = (value: unknown): string => bindingLexicalValue(value) ?? '';
const read = async (sparql: string, options: QueryExecutionOptions): Promise<Array<Record<string, unknown>>> =>
  (await executeQuery(sparql, options)).result?.bindings ?? [];

const LAYER_SLUGS = LAYERS.map(memoryLayerSlug);
/** The layer in an asset's graph, `…/{layer}/{address}/{number}`. */
const ASSET_LAYER = new RegExp(`/(?:${LAYER_SLUGS.join('|')})(?=/[^/]+/\\d+$)`);
/** What a named graph adds to the asset's. Only at the end: a context graph id may contain the prefix. */
const NAMED_CHILD = new RegExp(`${ASSERTION_NAMED_GRAPH_PREFIX}[^/]+$`);

/** The graphs that the asset stored in `graph` has in the three layers. A draft without a number has
 *  only its own, `…/assertion/{address}/{name}`. None when `graph` isn't a single asset's. */
function assetGraphs(graph: string): string[] {
  if (parseContextGraphAssertionStorageUri(graph)) return [graph];
  return ASSET_LAYER.test(graph) ? LAYER_SLUGS.map(slug => graph.replace(ASSET_LAYER, `/${slug}`)) : [];
}

/** Holds only when the lifecycle record names the version that `graph` has now: the confirmed root in
 *  Verifiable Memory, the share in Shared Working Memory. A draft is never another node's. */
function sameVersion(trustLevel: TrustLevel, graph: string, contextGraphId: string, subGraphName?: string): string {
  if (trustLevel === 'working') return '';
  const meta = contextGraphMetaUri(contextGraphId);
  const [recorded, current, holder] = trustLevel === 'verified'
    ? ['vmCurrentAssertion', 'merkleRoot', meta]
    : ['shareOperationId', 'shareOperationId', contextGraphSharedMemoryMetaUri(contextGraphId, subGraphName)];
  return `GRAPH ${sparqlIri(meta)} { ?life dkg:${recorded} ?version }
  GRAPH ${sparqlIri(holder)} { ?current dkg:assertionGraph ${sparqlIri(graph)} ; dkg:${current} ?version }`;
}

export async function fetchProvenanceRecord(
  contextGraphId: string, entityUri: string, trustLevel: TrustLevel,
): Promise<ProvenanceRecord> {
  const [layer] = definitionsForLayer(contextGraphId, LAYER_KEY[trustLevel]);
  const holders = await read(
    memoryQuery(layer, { projection: 'DISTINCT ?g', pattern: `${sparqlIri(entityUri)} ?p ?o`, limit: GRAPH_LIMIT }),
    { contextGraphId, includeContextGraphPartitions: true, ...(trustLevel === 'shared' ? { includeSharedMemory: true } : {}) },
  );
  const graphs = new Set(holders.map(row => term(row.g).replace(NAMED_CHILD, '')));
  if (graphs.size !== 1 || holders.length === GRAPH_LIMIT) return NO_RECORD;
  const [graph] = graphs;
  const own = assetGraphs(graph);
  if (own.length === 0) return NO_RECORD;
  // The node lets a query name a sub-graph's share records only when it is told the sub-graph.
  const subGraphName = /^\/([^/]+)(?:\/[^/]+){3}$/.exec(graph.slice(contextGraphDataUri(contextGraphId).length))?.[1];

  // The record is found by the graph it points to, which says exactly whose asset it is. Its URN
  // doesn't: a sub-graph may be named like an address, and a name may contain the separator.
  // Newer events name no agent of their own: it is the one the asset is attributed to.
  const events = await read(`PREFIX dkg: <${DKG}>
PREFIX prov: <http://www.w3.org/ns/prov#>
SELECT ?life ?name ?layer ?type ?at ?actor ?owner WHERE {
  GRAPH ${sparqlIri(contextGraphMetaUri(contextGraphId))} {
    VALUES ?graph { ${own.map(sparqlIri).join(' ')} }
    ?life dkg:assertionGraph ?graph ; dkg:assertionName ?name ; dkg:memoryLayer ?layer .
    ?event prov:generated|prov:used ?life ; a ?type ; prov:startedAtTime ?at .
    FILTER(?type IN (dkg:AssertionCreated, dkg:AssertionPromoted))
    OPTIONAL { ?event prov:wasAssociatedWith ?actor }
    OPTIONAL { ?life prov:wasAttributedTo ?owner }
  }
  ${sameVersion(trustLevel, graph, contextGraphId, subGraphName)}
} ORDER BY DESC(?at) LIMIT ${EVENT_LIMIT}`, { contextGraphId, subGraphName });
  // Two names on one record are two assets with the same URN, and their events can't be told apart.
  if (new Set(events.map(row => `${term(row.life)} ${term(row.name)}`)).size !== 1) return NO_RECORD;
  if (events.some(row => LAYERS.indexOf(term(row.layer) as MemoryLayer) < TRUST_ORDER.indexOf(trustLevel))) return NO_RECORD;

  // Newest first, so an asset shared more than once shows its latest promotion.
  const record: ProvenanceRecord = {};
  for (const row of events) {
    const step = STEP_OF.get(term(row.type));
    const at = Date.parse(term(row.at));
    if (!step || record[step] || !Number.isFinite(at)) continue;
    record[step] = { agentUri: term(row.actor) || term(row.owner) || null, at: new Date(at).toISOString() };
  }
  return record;
}

/** The recorded steps of the asset `entity` is in; empty until they are read, and when the last read failed.
 *  Reads again whenever the entity was reloaded, which a change to the graph's memory does. */
export function useProvenanceRecord(contextGraphId: string, entity: MemoryEntity): ProvenanceRecord {
  const uri = canonicalEntityUri(entity.uri);
  const { data, error } = useFetch(() => fetchProvenanceRecord(contextGraphId, uri, entity.trustLevel), [entity], 0, {
    scope: JSON.stringify([contextGraphId, uri, entity.trustLevel]), retention: 'scope', enabled: isSafeIri(uri),
  });
  return data && !error ? data : NO_RECORD;
}
