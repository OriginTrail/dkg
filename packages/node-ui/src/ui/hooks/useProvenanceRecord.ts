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
 *
 * The published step is never set, because no record holds it. A receipt has
 * the transaction and the asset's author, who need not be the publisher, and
 * `dkg:publishedAt` is each node's own clock when it stored the asset.
 */
import { assertionLifecycleUri, contextGraphMetaUri } from '@origintrail-official/dkg-core/dist/constants.js';
import { ASSERTION_NAMED_GRAPH_PREFIX } from '@origintrail-official/dkg-core/dist/assertion-scoped-graphs.js';
import { MemoryLayer } from '@origintrail-official/dkg-core/dist/memory-model.js';
import { isSafeIri, sparqlIri, sparqlString } from '@origintrail-official/dkg-core/sparql-safe';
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
const LAYERS: readonly string[] = [MemoryLayer.WorkingMemory, MemoryLayer.SharedWorkingMemory, MemoryLayer.VerifiableMemory];
const TRUST_ORDER: readonly TrustLevel[] = ['working', 'shared', 'verified'];
const STEP_OF = new Map<string, 'created' | 'promoted'>([[`${DKG}AssertionCreated`, 'created'], [`${DKG}AssertionPromoted`, 'promoted']]);
/** Enough to see that an entity is in more than one asset. */
const GRAPH_LIMIT = 20;
const EVENT_LIMIT = 100;

const term = (value: unknown): string => bindingLexicalValue(value) ?? '';
const read = async (sparql: string, options: QueryExecutionOptions): Promise<Array<Record<string, unknown>>> =>
  (await executeQuery(sparql, options)).result?.bindings ?? [];

/** An asset's graph below its context graph: `[{sub}/]{layer}/{address}/{number}`,
 *  or `[{sub}/]assertion/{address}/{name}` for a draft that has no number yet. */
const ASSET_GRAPH = /^(?:([^/]+)\/)?(?:_(?:working|shared|verifiable)_memory\/([^/]+)\/(\d+)|assertion\/([^/]+)\/([^/]+))$/;

/** The pattern that binds `?life` to the lifecycle record of the asset stored in `graph`. */
function lifecyclePattern(contextGraphId: string, graph: string): string | undefined {
  const root = `did:dkg:context-graph:${contextGraphId}/`;
  const match = graph.startsWith(root) ? ASSET_GRAPH.exec(graph.slice(root.length)) : null;
  if (!match) return undefined;
  const [, subGraph, author, number, draftAuthor, name] = match;
  if (number === undefined) {
    const addresses = [...new Set([draftAuthor, draftAuthor.toLowerCase()])];
    return `VALUES ?life { ${addresses.map(address => sparqlIri(assertionLifecycleUri(contextGraphId, address, name, subGraph))).join(' ')} }`;
  }
  // A number is unique per author. The graph has the author's address in lower
  // case; the record keeps the case it was created with.
  const owner = assertionLifecycleUri(contextGraphId, author, '', subGraph).toLowerCase();
  return `?life dkg:kaId ${BigInt(number)} . FILTER(STRSTARTS(LCASE(STR(?life)), ${sparqlString(owner)}))`;
}

export async function fetchProvenanceRecord(
  contextGraphId: string, entityUri: string, trustLevel: TrustLevel,
): Promise<ProvenanceRecord> {
  const [layer] = definitionsForLayer(contextGraphId, LAYER_KEY[trustLevel]);
  const holders = await read(
    memoryQuery(layer, { projection: 'DISTINCT ?g', pattern: `${sparqlIri(entityUri)} ?p ?o`, limit: GRAPH_LIMIT }),
    { contextGraphId, includeContextGraphPartitions: true, ...(trustLevel === 'shared' ? { includeSharedMemory: true } : {}) },
  );
  const graphs = new Set(holders.map(row => term(row.g).split(ASSERTION_NAMED_GRAPH_PREFIX)[0]));
  if (graphs.size !== 1 || holders.length === GRAPH_LIMIT) return NO_RECORD;
  const lifecycle = lifecyclePattern(contextGraphId, [...graphs][0]);
  if (!lifecycle) return NO_RECORD;

  // Newer events name no agent of their own: it is the one the asset is attributed to.
  const events = await read(`PREFIX dkg: <${DKG}>
PREFIX prov: <http://www.w3.org/ns/prov#>
SELECT ?life ?layer ?type ?at ?actor ?owner WHERE {
  GRAPH ${sparqlIri(contextGraphMetaUri(contextGraphId))} {
    ${lifecycle}
    ?life dkg:memoryLayer ?layer .
    ?event prov:generated|prov:used ?life ; a ?type ; prov:startedAtTime ?at .
    FILTER(?type IN (dkg:AssertionCreated, dkg:AssertionPromoted))
    OPTIONAL { ?event prov:wasAssociatedWith ?actor }
    OPTIONAL { ?life prov:wasAttributedTo ?owner }
  }
} ORDER BY DESC(?at) LIMIT ${EVENT_LIMIT}`, { contextGraphId });
  if (new Set(events.map(row => term(row.life))).size !== 1) return NO_RECORD;
  if (events.some(row => LAYERS.indexOf(term(row.layer)) < TRUST_ORDER.indexOf(trustLevel))) return NO_RECORD;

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

/** The recorded steps of the asset `entity` is in; empty while loading, and when they can't be read.
 *  Reads again whenever the entity was reloaded, which a change to the graph's memory does. */
export function useProvenanceRecord(contextGraphId: string, entity: MemoryEntity): ProvenanceRecord {
  const uri = canonicalEntityUri(entity.uri);
  const { data } = useFetch(() => fetchProvenanceRecord(contextGraphId, uri, entity.trustLevel), [entity], 0, {
    scope: JSON.stringify([contextGraphId, uri, entity.trustLevel]), retention: 'scope', enabled: isSafeIri(uri),
  });
  return data ?? NO_RECORD;
}
