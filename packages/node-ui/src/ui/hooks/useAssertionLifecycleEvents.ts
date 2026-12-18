/**
 * useAssertionLifecycleEvents — assertion-lifecycle activity source.
 *
 * Queries the project's `_meta` graph for `dkg:AssertionCreated` and
 * `dkg:AssertionPromoted` events emitted by `generateAssertionCreatedMetadata`
 * / `generateAssertionPromotedMetadata` (`packages/publisher/src/metadata.ts`).
 *
 * Why this exists separately from `useSwmAttributions`:
 *
 *   - `useSwmAttributions` is the source-of-truth for the SWM graph's
 *     per-agent attribution coloring + legend. It queries
 *     `dkg:WorkspaceOperation` records in `_shared_memory_meta` which
 *     are keyed on `publisherPeerId` (a libp2p peer id, `12D3…`).
 *
 *   - The assertion-lifecycle events emitted by the daemon are keyed
 *     natively on the DKG agent identity (`did:dkg:agent:0x…`) — the
 *     same identity space the rest of the UI resolves agent profiles
 *     against. Sourcing the activity feed from these events removes
 *     the "raw peer-id in author column" gap that PR #656 testing
 *     surfaced without needing a peer→agent reverse index.
 *
 * Two record classes returned in one stream so the activity feed
 * does a single SPARQL round-trip per project:
 *
 *   - `'created'` — agent created a new WM assertion bundle.
 *   - `'promoted'` — agent promoted an existing assertion WM→SWM.
 *
 * `'published'` (SWM→VM) is intentionally out of scope here — it lives
 * with `dkg:AssertionPublished` (when emitted) and the N6 publishes
 * fold-in tracked in the implementation plan.
 */

import { useEffect, useState } from 'react';
import { useAbortableFetch } from '../hooks.js';
import { authHeaders } from '../api.js';
import { normalizeQueryExecutionResponse } from '../query-api.js';
import { fetchBoundedJson } from '../http.js';
import { subGraphFromAssertionGraphUri } from '../lib/sub-graph-uri.js';

export type AssertionLifecycleKind = 'created' | 'promoted';

export interface AssertionLifecycleEvent {
  /** Stable per-event identifier (`prov:Activity` URI). */
  eventUri: string;
  shareOperationId?: string;
  /** Event class: which lifecycle transition this row represents. */
  kind: AssertionLifecycleKind;
  /** The assertion entity URI the event was generated for. */
  assertionUri: string;
  /** Human-readable assertion name (`dkg:assertionName` literal). */
  assertionName: string;
  /** DKG agent identity URI (`did:dkg:agent:0x…`) — agent-identity-keyed. */
  agentUri: string;
  /** ISO timestamp of the event. */
  publishedAt: string;
  /** Sub-graph slug if the assertion is sub-graph-scoped. */
  subGraph?: string;
  /**
   * Number of root entities included in a `'promoted'` bundle. Read-both
   * (RFC ka-metadata-trim Phase 2): old-store events carry per-event
   * `dkg:rootEntity` rows (counted directly); new events don't — the count
   * falls back to the stable lifecycle-subject member stamp. Undefined for
   * `'created'` (no member entities are known before promote).
   */
  entityCount?: number;
}

export interface AssertionLifecycleEventsResult {
  /** Graph of the last result in this scope, including a failed first read. */
  resultContextGraphId: string | undefined;
  /** Sorted newest-first. Empty when the query hasn't returned yet. */
  events: AssertionLifecycleEvent[];
  loading: boolean;
  error: string | null;
  refresh: () => void;
  invalidate: () => void;
}

const QUERY_TIMEOUT_MS = 10_000;
const DKG = 'http://dkg.io/ontology/';

export function buildLifecycleEventsQuery(cgId: string): string {
  const metaGraph = `did:dkg:context-graph:${cgId}/_meta`;
  // Created events use `prov:generated` (the activity produced the
  // assertion); promoted events use `prov:used` (the activity acted
  // on an existing assertion). Bind both as OPTIONAL and COALESCE
  // into a single `?assertion` — the prior UNION-with-inner-FILTER
  // shape silently returned zero rows in production (the FILTER on
  // `?type` inside the UNION branch did not interact correctly with
  // the outer `?event a ?type` binding once an event carried multiple
  // `rdf:type` triples — every emitted event has both
  // `rdf:type prov:Activity` AND `rdf:type dkg:Assertion{Created,
  // Promoted}`). Pulling the type filter OUT of the UNION (or, as
  // here, using OPTIONAL + COALESCE without UNION at all) restores
  // the row stream. Pinned by `use-assertion-lifecycle-events.test.ts`
  // against the actual `oxigraph` daemon shape.
  //
  // Aggregate the count of `dkg:rootEntity` bindings into
  // `?entityCount` — created events never have any
  // (`generateAssertionCreatedMetadata` does not emit them) so they
  // group to 0 cleanly; the consumer normalises 0 → undefined.
  // Promoted events report one row per bundle.
  //
  // PR #771 (Task #18) — read `dkg:subGraphName` directly from the
  // assertion subject. PR #770 (GH #696) wired the lifecycle
  // metadata writers (`generateAssertionCreatedMetadata` at
  // `metadata.ts:697-699` + `generateAssertionPromotedMetadata` at
  // `:741-743`) to emit `dkg:subGraphName` alongside the existing
  // `dkg:assertionGraph` URI.
  //
  // PR #839 sweep 1 — project BOTH predicates so we can fall back
  // to URI parsing for pre-#770 scoped lifecycle events. Those
  // legacy rows carry `dkg:assertionGraph` but not the new
  // `dkg:subGraphName`; without the parser fallback they collapse
  // to `subGraph === undefined` and render as root-bucket activity
  // (breaks sub-graph filtering on the activity feed for users who
  // created scoped events before #770 shipped). The reader below
  // prefers the literal when present and parses the URI only when
  // it's absent.
  // RFC ka-metadata-trim Phase 2 — read-both event shape:
  //   - `prov:wasAssociatedWith` is no longer written on events. OPTIONAL
  //     here for old-store rows; the fallback is the assertion subject's
  //     `prov:wasAttributedTo` (the lifecycle writer stamps the SAME agent
  //     DID there at create). COALESCE keeps old rows resolving unchanged.
  //   - the event-side `dkg:rootEntity` rows are no longer written for
  //     promote events; count the STABLE subject-side member stamp too
  //     (separate variable — under a cross-product COUNT(DISTINCT …) per
  //     variable stays correct) and let the consumer prefer the event-side
  //     count when present (old rows), else the subject-side one.
  return `PREFIX dkg: <${DKG}>
PREFIX prov: <http://www.w3.org/ns/prov#>
SELECT ?event ?type ?assertion ?name ?agent ?ts ?subGraphName ?assertionGraph (MIN(STR(?share)) AS ?shareOperationId) (COUNT(DISTINCT ?share) AS ?shareCount) (COUNT(DISTINCT ?root) AS ?entityCount) (COUNT(DISTINCT ?subjRoot) AS ?subjectEntityCount) WHERE {
  GRAPH <${metaGraph}> {
    ?event a ?type ;
           prov:startedAtTime ?ts .
    FILTER(?type IN (dkg:AssertionCreated, dkg:AssertionPromoted))
    OPTIONAL { ?event prov:wasAssociatedWith ?agentAssoc }
    OPTIONAL { ?event prov:generated ?gen }
    OPTIONAL { ?event prov:used ?used }
    BIND(COALESCE(?gen, ?used) AS ?assertion)
    ?assertion dkg:assertionName ?name .
    OPTIONAL { ?assertion prov:wasAttributedTo ?agentAttr }
    BIND(COALESCE(?agentAssoc, ?agentAttr) AS ?agent)
    OPTIONAL { ?assertion dkg:subGraphName ?subGraphName }
    OPTIONAL { ?assertion dkg:assertionGraph ?assertionGraph }
    OPTIONAL { ?event dkg:shareOperationId ?share }
    OPTIONAL { ?event dkg:rootEntity ?root }
    OPTIONAL { ?assertion dkg:rootEntity ?subjRoot }
  }
} GROUP BY ?event ?type ?assertion ?name ?agent ?ts ?subGraphName ?assertionGraph
  ORDER BY DESC(?ts) LIMIT 5000`;
}

function bv(v: unknown): string | undefined {
  if (v == null) return undefined;
  if (typeof v === 'string') {
    return v.startsWith('"')
      ? v.replace(/^"/, '').replace(/"(\^\^<[^>]*>)?$/, '')
      : v;
  }
  if (typeof v === 'object' && v !== null && 'value' in (v as any)) {
    return String((v as any).value);
  }
  return String(v);
}

function kindForType(typeUri: string | undefined): AssertionLifecycleKind | null {
  if (typeUri === `${DKG}AssertionCreated`) return 'created';
  if (typeUri === `${DKG}AssertionPromoted`) return 'promoted';
  return null;
}

function parseLifecycleEvents(rows: Record<string, unknown>[], contextGraphId: string) {
  const out: AssertionLifecycleEvent[] = [];
  for (const row of rows) {
    const eventUri = bv(row.event);
    const typeUri = bv(row.type);
    const assertionUri = bv(row.assertion);
    const assertionName = bv(row.name);
    const agentUri = bv(row.agent);
    const ts = bv(row.ts);
    if (!eventUri || !assertionUri || !agentUri || !ts) continue;
    const kind = kindForType(typeUri);
    if (!kind) continue;
    // entityCount is only meaningful on promoted rows. The
    // GROUP BY produces a numeric literal (often typed as
    // xsd:integer); `bv()` strips the type tag, leaving a
    // bare digit string. Missing/zero on created rows.
    let entityCount: number | undefined;
    if (kind === 'promoted') {
      // Read-both (RFC ka-metadata-trim Phase 2): old-store promote
      // events carry event-side `dkg:rootEntity` rows; new ones don't
      // — fall back to the stable subject-side member-stamp count.
      const raw = bv(row.entityCount);
      const n = raw != null ? Number(raw) : NaN;
      if (Number.isFinite(n) && n > 0) {
        entityCount = n;
      } else {
        const subjRaw = bv(row.subjectEntityCount);
        const subjN = subjRaw != null ? Number(subjRaw) : NaN;
        if (Number.isFinite(subjN) && subjN >= 0) entityCount = subjN;
      }
    }
    // PR #771 (Task #18) — read `dkg:subGraphName` directly
    // from the assertion subject for post-#770 rows.
    // PR #839 sweep 1 — fall back to URI parsing for legacy
    // pre-#770 scoped events that carry `dkg:assertionGraph`
    // but not the new predicate. Literal wins when both are
    // present, so a post-#770 row with a stale-shape URI
    // still resolves via the canonical predicate; pre-#770
    // scoped rows recover their slug from the URI segment.
    const subGraphLiteral = bv(row.subGraphName);
    let subGraph = subGraphLiteral;
    if (subGraph === undefined) {
      const assertionGraphUri = bv(row.assertionGraph);
      if (assertionGraphUri) {
        subGraph = subGraphFromAssertionGraphUri(assertionGraphUri, contextGraphId);
      }
    }
    out.push({
      eventUri,
      ...(kind === 'promoted' && bv(row.shareCount) === '1' && { shareOperationId: bv(row.shareOperationId) }),
      kind,
      assertionUri,
      assertionName: assertionName ?? '',
      agentUri,
      publishedAt: ts,
      subGraph,
      entityCount,
    });
  }
  return out;
}

async function readLifecycleEvents(contextGraphId: string, signal: AbortSignal) {
  signal.throwIfAborted();
  try {
    const sparql = buildLifecycleEventsQuery(contextGraphId);
    const { body } = await fetchBoundedJson('/api/query', {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ sparql, literalContextGraphId: true, contextGraphId }),
    }, {
      timeoutMs: QUERY_TIMEOUT_MS, maxResponseBytes: null,
      onResponse: response => {
        if (!response.ok) throw new Error(`SPARQL query failed: ${response.status}`);
      },
    });
    const { result } = normalizeQueryExecutionResponse(body, sparql);
    return parseLifecycleEvents(result.type === 'bindings' ? result.bindings : [], contextGraphId);
  } catch (error) {
    if (!signal.aborted && error instanceof Error && error.message.startsWith('Request timed out after ')) {
      throw new Error(`Assertion-lifecycle query timed out after ${Math.round(QUERY_TIMEOUT_MS / 1000)}s`);
    }
    throw error;
  }
}

export function useAssertionLifecycleEvents(
  contextGraphId: string | undefined, enabled = true,
): AssertionLifecycleEventsResult {
  // Legacy callers pause by clearing the ID. Keep their previous scope until
  // they choose a graph. Overview can pause without changing the scope.
  const [previous, setPrevious] = useState(contextGraphId);
  useEffect(() => { if (contextGraphId) setPrevious(contextGraphId); }, [contextGraphId]);
  const scope = contextGraphId ?? previous;
  const { data, loading, error, refresh, invalidate } = useAbortableFetch(
    signal => readLifecycleEvents(contextGraphId!, signal), [contextGraphId], 0,
    { enabled: enabled && Boolean(contextGraphId), scope, retention: 'scope' },
  );
  return {
    resultContextGraphId: data !== null || error !== null ? scope : undefined,
    events: data ?? [], loading, error, refresh, invalidate,
  };
}
