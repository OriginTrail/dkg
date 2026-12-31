import {
  DKG_ONTOLOGY,
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  MemoryLayer,
  assertSafeIri,
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  sparqlString,
  validateSubGraphName,
} from '@origintrail-official/dkg-core';

const DKG = 'http://dkg.io/ontology/';
const DKG_CONTENT_SCOPE_VERSION = `${DKG}contentScopeVersion`;
const DKG_STATUS = `${DKG}status`;
const DKG_MEMORY_LAYER = `${DKG}memoryLayer`;
const DKG_ASSERTION_GRAPH = `${DKG}assertionGraph`;
const DKG_ASSERTION_NAME = `${DKG}assertionName`;
const PROV_GENERATED = 'http://www.w3.org/ns/prov#generated';
const PROV_USED = 'http://www.w3.org/ns/prov#used';
const DKG_JOIN_REQUEST_SUBJECT_PREFIX = 'did:dkg:join-request:';

/**
 * Canonical durable-meta admission rule for signed agent-delegation subjects.
 *
 * Both the normal materialized-row responder and the store-bounded paged
 * responder embed this exact expression. Keeping the active-member test here
 * prevents the two paths from independently reimplementing the allow/revoke
 * semantics as JavaScript sets versus SPARQL EXISTS clauses.
 *
 * `graph` is the metadata graph as a SPARQL term: a variable the embedding
 * query binds (the default), or a constant `<iri>`.
 */
export function durableMetaDelegationSubjectAdmissionExpression(
  contextGraphId: string,
  graph = '?g',
): string {
  const cgEntity = assertSafeIri(contextGraphDataGraphUri(contextGraphId));
  const subjectPrefix = `did:dkg:agent-delegation:${contextGraphId}:`;
  // Bind the delegation again in the MINUS right-hand side: Blazegraph does
  // not correlate its nested FILTER NOT EXISTS like Oxigraph does. Both
  // operands now bind the subject and agent themselves, in this same graph.
  return `(
    STRSTARTS(STR(?s), ${sparqlString(subjectPrefix)})
    && EXISTS {
      GRAPH ${graph} {
        ?s <${DKG_ONTOLOGY.DKG_DELEGATION_AGENT}> ?delegatedAgent .
        <${cgEntity}> (<${DKG_ONTOLOGY.DKG_ALLOWED_AGENT}>|<${DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT}>) ?memberAgent .
        FILTER(LCASE(STR(?delegatedAgent)) = LCASE(STR(?memberAgent)))
        MINUS {
          ?s <${DKG_ONTOLOGY.DKG_DELEGATION_AGENT}> ?delegatedAgent .
          <${cgEntity}> <${DKG_ONTOLOGY.DKG_REVOKED_AGENT}> ?revokedAgent .
          FILTER(LCASE(STR(?delegatedAgent)) = LCASE(STR(?revokedAgent)))
        }
      }
    }
  )`;
}

/**
 * Pending join requests are curator-only moderation records: a subject under
 * their prefix is never durable metadata, whatever else admits it.
 */
export function durableMetaJoinRequestExclusionExpression(): string {
  return `(!isIRI(?s) || !STRSTARTS(STR(?s), ${sparqlString(DKG_JOIN_REQUEST_SUBJECT_PREFIX)}))`;
}

/**
 * Store-side durable-meta admission of the subject `?s` in the context graph's
 * metadata graph. Admission is decided per subject: every row of an admitted
 * subject is durable metadata.
 *
 * The metadata graph is written into every pattern as a constant IRI, never as
 * a variable the embedding query binds. The two spellings mean the same, but a
 * store may plan them differently: with the constant, each rule is evaluated
 * from the pattern that `?s` binds, whatever else the store holds. Measured on
 * Blazegraph 2.1.5 and 2.1.6 and on Oxigraph 0.5.8, on metadata graphs of
 * 200,000 to 400,000 rows of asset descriptors and of promoted named
 * assertions, alone in the store and beside other context graphs.
 * sync-responder-durable-meta-plan.test.ts pins the spelling.
 *
 * Every test here is an exact lookup from `?s`, so its cost follows the number
 * of subjects it is asked about. The three rules that end at a memory layer
 * are one property path from `?s` for that reason: every step of a path is
 * followed from the term the step before it reached. Measured on Blazegraph
 * 2.1.5, on a managed Oxigraph 0.5.8 and on the embedded Oxigraph, on a
 * metadata graph of 200,000 rows of lifecycle, publication and activity
 * records. The one admission rule that is not such a
 * lookup, a subject named by a promoted assertion, is decided in process with
 * {@link createAssertionNameMatcher} from the lifecycle records
 * {@link durableMetaPromotedAssertionsQuery} reads, and asked again per subject
 * by {@link durableMetaNamedSubjectRowsQuery}.
 *
 * INVARIANT: this expression together with the name rule is the twin of the
 * in-process admission applied to a session snapshot
 * (`filterDurableMetaSnapshotRows`). The two MUST admit the same subjects and
 * MUST be edited together; the oversized-fallback suite compares them branch by
 * branch. One deliberate difference: here a name admits a subject only when a
 * lifecycle record with an IRI carries it, because that record is what a page
 * read asks again. Conforming writers emit no other kind.
 */
export function durableMetaSubjectAdmissionExpression(
  contextGraphId: string,
  registeredSubGraphNames: readonly string[],
  keptIdsInside: readonly string[] = [],
): string {
  const cgEntity = contextGraphDataGraphUri(contextGraphId);
  const graph = `<${assertSafeIri(contextGraphMetaGraphUri(contextGraphId))}>`;
  const notWorking = `FILTER(?ml != ${sparqlString(MemoryLayer.WorkingMemory)})`;
  // The memory layers a subject is admitted by: its own, that of the record
  // whose assertion graph it is, and that of a record it generated or used.
  const reachesMemoryLayer = `(<${DKG_MEMORY_LAYER}>`
    + ` | (^<${DKG_ASSERTION_GRAPH}>/<${DKG_MEMORY_LAYER}>)`
    + ` | (<${PROV_GENERATED}>/<${DKG_MEMORY_LAYER}>)`
    + ` | (<${PROV_USED}>/<${DKG_MEMORY_LAYER}>))`;
  const registeredSubGraphSubjects = [...new Set(registeredSubGraphNames)]
    .filter((name) => validateSubGraphName(name).valid)
    .map((name) => `<${assertSafeIri(`${cgEntity}/${name}`)}>`);
  const registeredSubGraphClause = registeredSubGraphSubjects.length
    ? `|| ?s IN (${registeredSubGraphSubjects.join(', ')})`
    : '';
  const foreign = durableMetaForeignRecordExclusionExpression(graph, keptIdsInside);
  return `(${foreign === undefined ? '' : `${foreign} && (`}
        ?s = <${assertSafeIri(cgEntity)}>
        || ${durableMetaDelegationSubjectAdmissionExpression(contextGraphId, graph)}
        ${registeredSubGraphClause}
        || STRSTARTS(STR(?s), "did:dkg:activity:")
        || EXISTS {
             GRAPH ${graph} {
               ?s <${DKG_CONTENT_SCOPE_VERSION}> ?scopeVersion ;
                  <${DKG_STATUS}> ${sparqlString('confirmed')} .
             }
             FILTER(STR(?scopeVersion) = ${sparqlString(String(GRAPH_KA_CONTENT_SCOPE_VERSION))})
             FILTER(REGEX(STR(?s), "^did:dkg:[^/]+/0x[0-9A-Fa-f]{40}/[0-9]+$"))
           }
        || EXISTS { GRAPH ${graph} { ?s ${reachesMemoryLayer} ?ml } ${notWorking} }
      ${foreign === undefined ? '' : ')'})`;
}

/**
 * Refuses the subjects that another kept context graph answers for (`foreignRecordSubjects` in
 * `../owned-graphs.ts`, whose twin this is): the records of the assets in its graphs, and its
 * names. `undefined` when no kept id lies inside this one, so an ordinary graph's queries stay as
 * they are.
 */
export function durableMetaForeignRecordExclusionExpression(
  graph: string,
  keptIdsInside: readonly string[],
): string | undefined {
  if (keptIdsInside.length === 0) return undefined;
  const under = (term: string) => keptIdsInside.map((id) => {
    const uri = assertSafeIri(contextGraphDataGraphUri(id));
    return `STR(${term}) = ${sparqlString(uri)} || STRSTARTS(STR(${term}), ${sparqlString(`${uri}/`)})`;
  }).join(' || ');
  return `!(${under('?s')}) && !EXISTS { GRAPH ${graph} { ?s <${DKG_ASSERTION_GRAPH}> ?recordGraph } FILTER(${under('?recordGraph')}) }`;
}

/** Marks the subjects the assertion-name rule can admit. */
export const DURABLE_META_ASSERTION_SUBJECT_MARKER = '/assertion/';

/**
 * The assertions of `graph` that left working memory: one row per lifecycle
 * record with an IRI and a name (`?lifecycle`, `?name`), at most `limit` rows.
 * One pass over the lifecycle records that carry a name.
 */
export function durableMetaPromotedAssertionsQuery(graph: string, limit: number): string {
  return `
    SELECT ?lifecycle ?name WHERE {
      GRAPH <${assertSafeIri(graph)}> { ?lifecycle <${DKG_ASSERTION_NAME}> ?an ; <${DKG_MEMORY_LAYER}> ?ml }
      FILTER(isIRI(?lifecycle))
      FILTER(?ml != ${sparqlString(MemoryLayer.WorkingMemory)})
      BIND(STR(?an) AS ?name)
      FILTER(?name != "")
    }
    LIMIT ${Math.max(0, Math.floor(limit))}
  `;
}

/**
 * The rows (`?s ?p ?o`) of the subjects, among pairs of a subject and the
 * lifecycle record that named it, that the record still names: it still
 * carries a name the subject's path ends with and has not gone back to working
 * memory.
 *
 * One group on purpose: the pairs, the record's two rows and the subject's
 * rows. With the record test in a sub-select of its own, a store may read the
 * subjects' rows without the pairs; measured on a managed Oxigraph that made
 * this read grow with the graph, while this form stays an exact lookup per
 * pair. DISTINCT, because a record with two names or two layers would
 * otherwise repeat the subject's rows.
 */
export function durableMetaNamedSubjectRowsQuery(
  graph: string,
  pairs: ReadonlyArray<readonly [subject: string, lifecycle: string]>,
): string {
  const values = pairs
    .map(([subject, lifecycle]) => `(<${assertSafeIri(subject)}> <${assertSafeIri(lifecycle)}>)`)
    .join(' ');
  return `
      SELECT DISTINCT ?s ?p ?o WHERE {
        VALUES (?s ?lifecycle) { ${values} }
        GRAPH <${assertSafeIri(graph)}> {
          ?lifecycle <${DKG_ASSERTION_NAME}> ?an ; <${DKG_MEMORY_LAYER}> ?ml .
          ?s ?p ?o
        }
        FILTER(?ml != ${sparqlString(MemoryLayer.WorkingMemory)})
        FILTER(STR(?an) != "")
        FILTER(STRENDS(STR(?s), CONCAT("/", STR(?an))))
      }
    `;
}

/**
 * The assertion-name rule: a subject under an assertion path whose path ends
 * with `/<name>` for the name of an assertion that left working memory; the
 * matcher returns that name. Names are indexed by their last path segment, so
 * a subject is compared with the few names that share its last segment and
 * not with every name.
 */
export function createAssertionNameMatcher(names: Iterable<string>): (subject: string) => string | undefined {
  const namesByTail = new Map<string, string[]>();
  for (const name of names) {
    if (!name) continue;
    const tail = name.slice(name.lastIndexOf('/') + 1);
    const sameTail = namesByTail.get(tail);
    if (sameTail) sameTail.push(name);
    else namesByTail.set(tail, [name]);
  }
  return (subject) => {
    if (!subject.includes(DURABLE_META_ASSERTION_SUBJECT_MARKER)) return undefined;
    const tail = subject.slice(subject.lastIndexOf('/') + 1);
    return namesByTail.get(tail)?.find((name) => subject.endsWith(`/${name}`));
  };
}
