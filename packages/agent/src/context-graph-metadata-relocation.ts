// SPDX-License-Identifier: Apache-2.0

/**
 * Move curated and local-only Context Graph metadata out of the shared
 * `ontology` system graph and into each graph's own `_meta`.
 *
 * `ontology` is the network-wide catalogue of public graphs. A curated or
 * `private: true` graph's metadata belongs in its own `_meta`. Earlier builds
 * also wrote some of it to ontology:
 *
 * - the on-chain id binding of a registered curated graph;
 * - the definition of a `private: true` (local-only) graph;
 * - the new name of a renamed curated graph.
 *
 * This pass removes those rows. For a graph this node holds (it has the
 * graph's own `_meta`), facts that `_meta` lacks are copied there first. A
 * graph counts as private when:
 *
 * - this node's own policy for a graph it holds says so;
 * - ontology carries its private definition, or only its name (a public
 *   graph's definition carries its name);
 * - a bare on-chain id binding names a slot the chain proves curated.
 *
 * A public definition, a held graph whose own policy is public, and a binding
 * to a live public slot are kept. So is a binding whose slot isn't proven
 * either way: a slot that doesn't read live may still be a public one this
 * node's RPC can't see yet, so it is retried on a later pass. Chain reads are
 * bounded per pass; a slot the classifier already knows costs none.
 *
 * A graph with a public definition in ontology is never a candidate, so the
 * common case costs one store query and no chain read.
 *
 * A pass given a `budgetMs` or a `signal` starts no candidate once the budget
 * is spent or the signal has aborted, and leaves the rest to a later pass,
 * which finds them again. The embedded store does its work synchronously, so
 * the pass yields to the event loop between candidates every few
 * milliseconds; otherwise no timer could run until the pass ended, including
 * the one behind an `AbortSignal.timeout()`.
 */

import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  DKG_ONTOLOGY,
  SYSTEM_CONTEXT_GRAPHS,
  CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE,
  assertSafeIri,
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  type OntologyBindingSlotClass,
} from '@origintrail-official/dkg-core';
import {
  deleteByPatternWithoutCount,
  type Quad,
  type TripleStore,
} from '@origintrail-official/dkg-storage';
import { ACCESS_ROW_ROOT_PREDICATES } from './curator-meta-member-list.js';
import { stripLiteral } from './dkg-agent-utils.js';
import { isCanonicalAuthoritativeContextGraphId } from './context-graph-binding-state.js';

const CONTEXT_GRAPH_URI_PREFIX = 'did:dkg:context-graph:';
const ON_CHAIN_HASH = `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainHash`;
const SYSTEM_IDS = new Set<string>(Object.values(SYSTEM_CONTEXT_GRAPHS));

/** Chain classifications one pass may start; the rest wait for the next pass. */
export const METADATA_RELOCATION_MAX_CHAIN_CLASSIFICATIONS = 16;

/**
 * Wall-clock budget (ms) for the pass that runs before the node serves sync
 * and its API opens. Candidates still waiting when it is spent are left to
 * the pass that runs once start completes and to store discovery passes.
 */
export const METADATA_RELOCATION_STARTUP_BUDGET_MS = 30_000;

/** Longest a pass works between candidates before it yields to the event loop. */
export const METADATA_RELOCATION_YIELD_INTERVAL_MS = 10;

export interface ContextGraphMetadataRelocationDependencies {
  readonly store: TripleStore;
  /**
   * This node's own policy for a graph it holds: `private`, `public`, or
   * `null` when no local policy is known. Consulted only for graphs whose
   * `_meta` this node has.
   */
  readonly localAccessPolicy: (contextGraphId: string) => Promise<'private' | 'public' | null>;
  /**
   * Classify a numeric slot named by a bare binding. Omit to leave bindings
   * that need the chain untouched (no chain access).
   */
  readonly classifyOnChainSlot?: (onChainId: string) => Promise<OntologyBindingSlotClass>;
  /**
   * A class the classifier already knows without a chain read, if any. Such
   * slots don't count against {@link maxChainClassifications}.
   */
  readonly knownSlotClass?: (onChainId: string) => OntologyBindingSlotClass | undefined;
  /** Defaults to {@link METADATA_RELOCATION_MAX_CHAIN_CLASSIFICATIONS}. */
  readonly maxChainClassifications?: number;
  /**
   * Time (ms, on a monotonic clock) the pass may take from its start. Once it
   * is spent, no further candidate is started; the one in progress finishes.
   * The rest are counted in `deferred`.
   */
  readonly budgetMs?: number;
  /** Like {@link budgetMs}: once aborted, no further candidate is started. */
  readonly signal?: AbortSignal;
}

export interface ContextGraphMetadataRelocationResult {
  /** Held graphs whose private facts moved from ontology to their `_meta`. */
  readonly movedToMeta: readonly string[];
  /** Graphs not held here whose private rows were deleted from ontology. */
  readonly deletedForeign: number;
  /** Graphs kept because a binding's slot wasn't proven public or curated this pass. */
  readonly unclassified: number;
  /** Candidates not examined because the pass's budget or signal ran out first. */
  readonly deferred: number;
}

export interface OntologyRow {
  readonly predicate: string;
  readonly object: string;
}

/** What happens to a candidate's ontology rows; `unproven` keeps them for a later pass. */
export type RelocationVerdict = 'remove' | 'keep' | 'unproven';

/**
 * The verdict local facts give, or the on-chain ids whose slots decide it. A
 * candidate goes when its own policy is private, when ontology holds its
 * private definition, or when ontology holds only its name.
 */
export function localRelocationVerdict(
  localPolicy: 'private' | 'public' | null,
  ontologyRows: readonly OntologyRow[],
): RelocationVerdict | { readonly onChainIds: readonly string[] } {
  if (localPolicy === 'public') return 'keep';
  if (
    localPolicy === 'private'
    || ontologyRows.some((row) => (
      row.predicate === DKG_ONTOLOGY.DKG_ACCESS_POLICY
      && stripLiteral(row.object).trim().toLowerCase() === 'private'
    ))
    || ontologyRows.every((row) => row.predicate === DKG_ONTOLOGY.SCHEMA_NAME)
  ) {
    return 'remove';
  }
  const onChainIds = ontologyRows
    .filter((row) => row.predicate === CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE)
    .map((row) => stripLiteral(row.object).trim());
  return onChainIds.length === 0 ? 'keep' : { onChainIds };
}

/**
 * A bare binding goes only when a slot it names is proven curated. A slot
 * proven neither way keeps it for a later pass.
 */
export function slotRelocationVerdict(slotClasses: readonly OntologyBindingSlotClass[]): RelocationVerdict {
  if (slotClasses.includes('curated')) return 'remove';
  return slotClasses.every((slotClass) => slotClass === 'public') ? 'keep' : 'unproven';
}

interface Candidate {
  readonly ontologyRows: OntologyRow[];
  /** This node has the graph's own `_meta`, so it holds the graph. */
  held: boolean;
}

// Proven slot policies are immutable, but the general classifier's bounded
// memo can evict them before a large relocation finishes. Retain progress only
// for candidates still present in this store, bound to their exact bindings.
const publicBindingProgress = new WeakMap<TripleStore, Map<string, string>>();

function bindingFingerprint(candidate: Candidate): string {
  return JSON.stringify(candidate.ontologyRows
    .filter((row) => row.predicate === CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE)
    .map((row) => stripLiteral(row.object).trim()).sort());
}

async function candidates(store: TripleStore, ontologyGraph: string): Promise<Map<string, Candidate>> {
  // Every context-graph subject in ontology that carries a binding, a policy or
  // a name but no public definition, with all of its ontology rows and whether
  // this node holds the graph. Public definitions are excluded in the store,
  // and one query serves every candidate, so a pass over a large ontology
  // graph costs no per-subject reads.
  const result = await store.query(`
    SELECT ?contextGraph ?predicate ?object ?held WHERE {
      {
        SELECT DISTINCT ?contextGraph WHERE {
          GRAPH <${ontologyGraph}> {
            { ?contextGraph <${CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE}> ?value }
            UNION { ?contextGraph <${DKG_ONTOLOGY.DKG_ACCESS_POLICY}> ?value }
            UNION { ?contextGraph <${DKG_ONTOLOGY.SCHEMA_NAME}> ?value }
            FILTER NOT EXISTS {
              ?contextGraph <${DKG_ONTOLOGY.RDF_TYPE}> <${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}> .
              FILTER NOT EXISTS {
                ?contextGraph <${DKG_ONTOLOGY.DKG_ACCESS_POLICY}> ?privatePolicy .
                FILTER(isLiteral(?privatePolicy) && LCASE(STR(?privatePolicy)) = "private")
              }
            }
          }
          FILTER(STRSTARTS(STR(?contextGraph), "${CONTEXT_GRAPH_URI_PREFIX}"))
        }
      }
      # sparql-scan-allow: R4 -- ?contextGraph is bound by the candidate subquery; reads only candidate subjects
      GRAPH <${ontologyGraph}> { ?contextGraph ?predicate ?object }
      BIND(IRI(CONCAT(STR(?contextGraph), "/_meta")) AS ?metaGraph)
      # sparql-scan-allow: R2 -- ?metaGraph is one exact IRI per candidate and EXISTS stops at the first row
      BIND(EXISTS { GRAPH ?metaGraph { ?contextGraph ?metaPredicate ?metaObject } } AS ?held)
    }
  `, { source: 'agent.contextGraphMetadataRelocation.candidates' });
  const bySubject = new Map<string, Candidate>();
  if (result.type !== 'bindings') return bySubject;
  for (const row of result.bindings) {
    const subject = row['contextGraph'];
    const predicate = row['predicate'];
    const object = row['object'];
    if (!subject || !predicate || !object) continue;
    const candidate = bySubject.get(subject) ?? { ontologyRows: [], held: false };
    candidate.ontologyRows.push({ predicate, object });
    candidate.held ||= /^"?true"?(?:\^\^<[^>]*>)?$/.test(row['held'] ?? '');
    bySubject.set(subject, candidate);
  }
  return bySubject;
}

async function rowsOf(store: TripleStore, graph: string, subject: string): Promise<OntologyRow[]> {
  const result = await store.query(`
    SELECT ?predicate ?object WHERE {
      GRAPH <${graph}> { <${subject}> ?predicate ?object }
    }
  `, { source: 'agent.contextGraphMetadataRelocation.subjectRows' });
  if (result.type !== 'bindings') return [];
  return result.bindings.flatMap((row) => (
    row['predicate'] && row['object']
      ? [{ predicate: row['predicate'], object: row['object'] }]
      : []
  ));
}

function safeIriOrNull(value: string): string | null {
  try {
    return assertSafeIri(value);
  } catch {
    return null;
  }
}

export async function relocatePrivateContextGraphMetadata(
  deps: ContextGraphMetadataRelocationDependencies,
): Promise<ContextGraphMetadataRelocationResult> {
  const { store } = deps;
  const deadline = deps.budgetMs === undefined ? undefined : performance.now() + deps.budgetMs;
  const outOfTime = (): boolean => (
    deps.signal?.aborted === true || (deadline !== undefined && performance.now() >= deadline)
  );
  const ontologyGraph = assertSafeIri(contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY));
  const maxChainClassifications = deps.maxChainClassifications
    ?? METADATA_RELOCATION_MAX_CHAIN_CLASSIFICATIONS;
  const slotClasses = new Map<string, OntologyBindingSlotClass>();
  let chainClassifications = 0;
  const classifySlot = async (onChainId: string): Promise<OntologyBindingSlotClass> => {
    const seen = slotClasses.get(onChainId);
    if (seen !== undefined) return seen;
    if (!deps.classifyOnChainSlot || !isCanonicalAuthoritativeContextGraphId(onChainId)) return 'unknown';
    const known = deps.knownSlotClass?.(onChainId);
    if (known !== undefined) {
      slotClasses.set(onChainId, known);
      return known;
    }
    if (chainClassifications >= maxChainClassifications) return 'unknown';
    chainClassifications += 1;
    const slotClass = await deps.classifyOnChainSlot(onChainId)
      .catch((): OntologyBindingSlotClass => 'unknown');
    slotClasses.set(onChainId, slotClass);
    return slotClass;
  };

  const movedToMeta: string[] = [];
  let deletedForeign = 0;
  let unclassified = 0;

  const pending = await candidates(store, ontologyGraph);
  const provenPublic = publicBindingProgress.get(store) ?? new Map<string, string>();
  publicBindingProgress.set(store, provenPublic);
  for (const [subject, fingerprint] of provenPublic) {
    const candidate = pending.get(subject);
    if (!candidate || bindingFingerprint(candidate) !== fingerprint) provenPublic.delete(subject);
  }
  let examined = 0;
  let lastYield = performance.now();
  for (const [subject, candidate] of pending) {
    // Only between candidates, so a graph's copy to `_meta` and its ontology
    // deletes are never split by the yield or the budget.
    if (performance.now() - lastYield >= METADATA_RELOCATION_YIELD_INTERVAL_MS) {
      await yieldToEventLoop();
      lastYield = performance.now();
    }
    if (outOfTime()) break;
    examined += 1;
    const contextGraphId = subject.slice(CONTEXT_GRAPH_URI_PREFIX.length);
    if (!contextGraphId || SYSTEM_IDS.has(contextGraphId)) continue;
    const safeSubject = safeIriOrNull(subject);
    const metaGraph = safeIriOrNull(contextGraphMetaGraphUri(contextGraphId));
    if (safeSubject === null || metaGraph === null) continue;
    if (contextGraphDataGraphUri(contextGraphId) !== safeSubject) continue;

    const { ontologyRows, held } = candidate;
    const localPolicy = held ? await deps.localAccessPolicy(contextGraphId) : null;
    const local = localRelocationVerdict(localPolicy, ontologyRows);
    let verdict: RelocationVerdict;
    if (typeof local === 'string') {
      verdict = local;
    } else if (provenPublic.get(subject) === bindingFingerprint(candidate)) {
      verdict = 'keep';
    } else if (deps.classifyOnChainSlot) {
      const slotClasses: OntologyBindingSlotClass[] = [];
      for (const onChainId of local.onChainIds) {
        slotClasses.push(await classifySlot(onChainId));
        if (slotClasses.at(-1) === 'curated') break;
      }
      verdict = slotRelocationVerdict(slotClasses);
      if (verdict === 'keep') provenPublic.set(subject, bindingFingerprint(candidate));
    } else {
      verdict = 'unproven';
    }
    if (verdict === 'unproven') unclassified += 1;
    if (verdict !== 'remove') continue;
    provenPublic.delete(subject);

    const activities = ontologyRows
      .filter((row) => row.predicate === DKG_ONTOLOGY.PROV_GENERATED_BY)
      .map((row) => safeIriOrNull(row.object))
      .filter((activity): activity is string => activity !== null);
    if (held) {
      await copyMissingFactsToMeta(store, ontologyGraph, metaGraph, safeSubject, ontologyRows, activities);
      movedToMeta.push(contextGraphId);
    } else {
      deletedForeign += 1;
    }
    // The subject's own rows go last: they are how a later pass finds its
    // activities if this one stops in between.
    for (const activity of activities) {
      await deleteByPatternWithoutCount(store, { graph: ontologyGraph, subject: activity });
    }
    await deleteByPatternWithoutCount(store, { graph: ontologyGraph, subject: safeSubject });
  }

  if (movedToMeta.length > 0 || deletedForeign > 0) {
    await store.flush?.();
  }
  return { movedToMeta, deletedForeign, unclassified, deferred: pending.size - examined };
}

async function copyMissingFactsToMeta(
  store: TripleStore,
  ontologyGraph: string,
  metaGraph: string,
  subject: string,
  ontologyRows: readonly OntologyRow[],
  activities: readonly string[],
): Promise<void> {
  // `_meta` already holds the authoritative copy of anything it has; only a
  // predicate it lacks is carried over, so a stale ontology value never adds
  // a second name or binding. Who may access the graph is never carried over:
  // only `_meta` states it.
  const metaRows = await rowsOf(store, metaGraph, subject);
  const metaPredicates = new Set(metaRows.map((row) => row.predicate));
  // Any peer can write to ontology. Which registration a graph with a known
  // owner has is said by the owner's wallet on the chain or by its metadata.
  const hasOwner = metaPredicates.has(DKG_ONTOLOGY.DKG_CURATOR)
    || /^0x[0-9a-f]{40}\//iu.test(subject.slice(CONTEXT_GRAPH_URI_PREFIX.length));
  const inserts: Quad[] = ontologyRows
    .filter((row) => !metaPredicates.has(row.predicate) && !ACCESS_ROW_ROOT_PREDICATES.has(row.predicate)
      && !(hasOwner && (row.predicate === CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE || row.predicate === ON_CHAIN_HASH)))
    .map((row) => ({ subject, predicate: row.predicate, object: row.object, graph: metaGraph }));
  // Provenance activity IRIs embed the graph id, so they move with it.
  for (const activity of activities) {
    if ((await rowsOf(store, metaGraph, activity)).length > 0) continue;
    for (const row of await rowsOf(store, ontologyGraph, activity)) {
      inserts.push({ subject: activity, predicate: row.predicate, object: row.object, graph: metaGraph });
    }
  }
  if (inserts.length > 0) {
    await store.insert(inserts, { source: 'agent.contextGraphMetadataRelocation.moveToMeta' });
  }
}
