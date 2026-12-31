// SPDX-License-Identifier: Apache-2.0

import {
  DKG_ONTOLOGY,
  SYSTEM_CONTEXT_GRAPHS,
  assertSafeIri,
  isSafeIri,
  contextGraphCatalogUri,
  contextGraphDataGraphUri,
  contextGraphDataUri,
  contextGraphMetaGraphUri,
} from '@origintrail-official/dkg-core';
import { resolveWorkspaceAgentRecipientKeys, WORKSPACE_RECIPIENT_AUTHORITY_PREDICATES as RECIPIENT_AUTHORITY_PREDICATES } from '@origintrail-official/dkg-publisher';
import { storeLaneInflightLimit, type Quad, type QueryOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import { LEGACY_SCHEMA_NS, agentsGraphMayState, ontologyGraphMayState } from './context-graph-meta-sources.js';
import { strip, stripTerm } from './dkg-agent-utils.js';
import { loadApprovedRequestSignatures, SIGNED_DELEGATION_PREDICATE } from './private-graph-member-proof.js';
import { mapWithConcurrency } from './map-with-concurrency.js';
import { cloneMetaRecord } from './internal/context-graph-meta-record-copy.js';
import { ContextGraphMetaCacheEntry, throwIfMetaReadAborted } from './internal/context-graph-meta-cache-entry.js';
import { RecipientKeyCollect } from './internal/recipient-key-collect.js';
import type { StoreMutation } from './internal/store-mutation.js';
import { PeerGateRevision } from './internal/peer-gate-revision.js';
import { RecipientKeyRouteFence } from './internal/recipient-key-route-fence.js';

import type { ContextGraphMetaRecord, ContextGraphSubGraphMeta, ContextGraphDelegationMeta } from './internal/context-graph-meta-record.js';
export type { ContextGraphMetaRecord, ContextGraphSubGraphMeta, ContextGraphDelegationMeta } from './internal/context-graph-meta-record.js';

export interface ContextGraphReadAuthorityFactsSnapshot {
  /** True only while no projection source has changed since capture began. */
  assertCurrent(): boolean;
  /** Absence in the captured, owned candidate set; meaningful only when current. */
  isAbsent(contextGraphId: string): boolean;
}

const DKG_NS = 'https://dkg.network/ontology#';
const LEGACY_DKG_NS = 'http://dkg.io/ontology/';
const CONTEXT_GRAPH_PREFIX = 'did:dkg:context-graph:';

const SUB_GRAPH_TYPE_URIS = new Set([
  `${DKG_NS}SubGraph`,
  `${LEGACY_DKG_NS}SubGraph`,
]);

const DIRECT_META_PREDICATES = new Set([
  DKG_ONTOLOGY.RDF_TYPE,
  DKG_ONTOLOGY.SCHEMA_NAME,
  `${LEGACY_SCHEMA_NS}name`,
  DKG_ONTOLOGY.SCHEMA_DESCRIPTION,
  `${LEGACY_SCHEMA_NS}description`,
  DKG_ONTOLOGY.DKG_CREATOR,
  DKG_ONTOLOGY.DKG_CURATOR,
  DKG_ONTOLOGY.DKG_CREATED_AT,
  DKG_ONTOLOGY.DKG_ACCESS_POLICY,
  DKG_ONTOLOGY.DCT_ACCESS_RIGHTS,
  DKG_ONTOLOGY.DKG_ALLOWED_PEER,
  DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
  DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT,
  DKG_ONTOLOGY.DKG_PARTICIPANT_IDENTITY_ID,
  DKG_ONTOLOGY.DKG_REVOKED_AGENT,
  DKG_ONTOLOGY.DKG_REGISTRATION_STATUS,
  DKG_ONTOLOGY.DKG_PUBLISH_POLICY,
  DKG_ONTOLOGY.DKG_PUBLISH_AUTHORITY_ACCOUNT_ID,
  `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`,
  `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainHash`,
]);

// Recipient resolution scans these facts across every named graph. They do not
// populate ContextGraphMetaRecord, but they can change a recipient set.
const WORKSPACE_RECIPIENT_AUTHORITY_PREDICATES: ReadonlySet<string> = new Set(RECIPIENT_AUTHORITY_PREDICATES);

const SUB_GRAPH_META_PREDICATES = new Set([
  DKG_ONTOLOGY.RDF_TYPE,
  DKG_ONTOLOGY.SCHEMA_NAME,
  `${LEGACY_SCHEMA_NS}name`,
  DKG_ONTOLOGY.SCHEMA_DESCRIPTION,
  `${LEGACY_SCHEMA_NS}description`,
  `${DKG_NS}parentContextGraph`,
  `${LEGACY_DKG_NS}parentContextGraph`,
  `${DKG_NS}createdBy`,
  `${LEGACY_DKG_NS}createdBy`,
  `${DKG_NS}createdAt`,
  `${LEGACY_DKG_NS}createdAt`,
  `${DKG_NS}authorizedWriter`,
  `${LEGACY_DKG_NS}authorizedWriter`,
]);

const DELEGATION_META_PREDICATES = new Set<string>([
  DKG_ONTOLOGY.DKG_DELEGATION_AGENT,
  DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT,
  DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER,
  DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_KEY,
  DKG_ONTOLOGY.DKG_DELEGATION_EXPIRES_AT,
  SIGNED_DELEGATION_PREDICATE,
]);

// OT-RFC-49 §5.9: the public `_catalog` graph is a CG's discoverable face and may
// be fetched from an UNTRUSTED peer. Only the disclosure-floor predicates that
// have an authz-free home in the record are honoured from it — `rdf:type`
// (existence + the `dkg:PrivateContextGraph` class) and `dct:accessRights`
// (RESTRICTED ⇒ private). The catalog source is filtered to this set before
// `applyFact`, so a hostile catalog can NEVER feed the authorization-bearing
// creator/curator/allowlist fields.
const CATALOG_META_PREDICATES = new Set<string>([
  DKG_ONTOLOGY.RDF_TYPE,
  DKG_ONTOLOGY.DCT_ACCESS_RIGHTS,
]);
const isCatalogFact = (predicate: string): boolean => CATALOG_META_PREDICATES.has(predicate);
const PROJECTION_RECORD_PREDICATES: ReadonlySet<string> = new Set([
  ...DIRECT_META_PREDICATES, ...SUB_GRAPH_META_PREDICATES, ...DELEGATION_META_PREDICATES, ...CATALOG_META_PREDICATES]);
const AGENT_ROSTER_PREDICATES: ReadonlySet<string> = new Set([
  DKG_ONTOLOGY.DKG_ALLOWED_AGENT, DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT, DKG_ONTOLOGY.DKG_REVOKED_AGENT]);

/**
 * A `ContextGraphMetaRecord` with no facts loaded yet.
 *
 * Shared by every reader so a field added to the record cannot be initialized
 * in one loader and forgotten in another.
 */
function emptyContextGraphMetaRecord(
  contextGraphId: string,
  uri: string,
): ContextGraphMetaRecord {
  const isSystem = (Object.values(SYSTEM_CONTEXT_GRAPHS) as string[]).includes(contextGraphId);
  return {
    id: contextGraphId,
    uri,
    declared: isSystem,
    isSystem,
    creators: [],
    curators: [],
    allowedPeers: [],
    allowedAgents: [],
    participantAgents: [],
    participantIdentityIds: [],
    revokedAgents: [],
    ownRegistration: { curators: [] },
    delegations: [],
    subGraphs: [],
    hasAgentGate: false,
    hasPeerGate: false,
    hasLegacyParticipantGate: false,
  };
}

export class ContextGraphMetaProjection {
  private readonly entries = new Map<string, ContextGraphMetaCacheEntry>();
  private authorityFactsRevision = 0;
  private allFactsRevision = 0;
  /** What a recipient resolution depends on: key and route facts, and each graph's peer allowlist (GH#3067). */
  readonly recipientKeyRouteFence: RecipientKeyRouteFence;
  readonly recipientKeyCollect: RecipientKeyCollect;
  readonly peerGateRevision = new PeerGateRevision(PROJECTION_RECORD_PREDICATES);

  /** Called for each write that may change a graph's own facts, also for one that stores the same facts again. */
  onFactsWritten?: (contextGraphId: string) => void;

  /** Historical callbacks remain bound and also notify the recipient fence. */
  readonly markDirtyForGraph = (graph: string, subject?: string, predicate?: string): void => {
    try { this.invalidateGraph(graph, subject, predicate); }
    finally { this.recipientKeyRouteFence.noteRemoval({ graph, subject, predicate }); }
  };
  readonly markAllDirty = (): void => {
    try { this.dirtyAll(); }
    finally { this.recipientKeyRouteFence.noteUnscopedWrite(); }
  };
  readonly markDirtyFromQuads = (quads: readonly Quad[]): string[] => {
    try { return this.invalidateQuads(quads); }
    finally { this.recipientKeyRouteFence.noteQuads(quads); }
  };

  /** Projection-only dispatch: the observed store owns recipient-fence settlement. */
  readonly invalidateStoreMutation = (mutation: StoreMutation): void => {
    if (mutation.everything || mutation.quads?.some((quad) => !isSafeIri(quad.predicate))) {
      this.dirtyAll();
      return;
    }
    for (const { graph, subject, predicate } of mutation.removals ?? []) {
      if (graph === undefined || !isSafeIri(graph)) this.dirtyAll();
      else this.invalidateGraph(graph, subject, predicate);
    }
    if (mutation.quads) this.invalidateQuads(mutation.quads);
  };

  constructor(private readonly store: TripleStore) {
    this.recipientKeyRouteFence = new RecipientKeyRouteFence(store);
    this.recipientKeyCollect = new RecipientKeyCollect(this.recipientKeyRouteFence, (agent) => resolveWorkspaceAgentRecipientKeys(store, agent));
  }

  /** Invalidate request-local absence proofs when projection sources change. */
  get readAuthorityFactsRevision(): number {
    return this.authorityFactsRevision;
  }

  /** Fence a source-qualified proof over one CG's metadata without rejecting
   * it when an unrelated graph or agent profile changes during the read. */
  readContextGraphAuthorityFactsRevision(contextGraphId: string): string {
    return `${this.allFactsRevision}:${this.entries.get(contextGraphId)?.invalidationVersion ?? 0}`;
  }

  /**
   * A conservative presence projection for batched read admission. Every fact
   * about the exact CG subject in a normal projection source requires full
   * authority resolution. This does not interpret policy or authorize a read.
   */
  async findContextGraphIdsWithReadAuthorityFacts(
    contextGraphIds: readonly string[],
    options: QueryOptions = {},
  ): Promise<ReadonlySet<string>> {
    options.signal?.throwIfAborted();
    const ids = [...new Set(contextGraphIds)];
    const present = new Set<string>();
    for (const id of ids) {
      const entry = this.entries.get(id);
      const value = entry?.value;
      if (entry?.hasInflight || (value && (
        value.accessPolicy !== undefined || value.hasAgentGate || value.hasPeerGate
        || value.onChainId !== undefined
      ))) present.add(id);
    }
    const ontologyGraph = contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);
    const agentsGraph = contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.AGENTS);
    const batches = [...chunks(ids, 128)];
    // Ordinary reads should not fill the store queue with their own siblings.
    // A dedicated control queue has its own admission policy, not this lane's.
    const readWidth = options.controlQueue === undefined
      ? Math.min(4, storeLaneInflightLimit(this.store, options.priority) ?? 4)
      : 4;
    await mapWithConcurrency(batches, readWidth, async (batch) => {
      options.signal?.throwIfAborted();
      const idsByUri = new Map(batch.map((id) => [contextGraphDataUri(id), id]));
      const values = batch.map((id) => (
        `(<${assertSafeIri(contextGraphDataUri(id))}> `
        + `<${assertSafeIri(contextGraphMetaGraphUri(id))}> `
        + `<${assertSafeIri(contextGraphCatalogUri(id))}>)`
      )).join(' ');
      const result = await this.store.query(`
        SELECT ?cg WHERE {
          VALUES (?cg ?meta ?catalog) { ${values} }
          FILTER EXISTS {
            { GRAPH ?meta { ?cg ?p ?o } }
            UNION { GRAPH ?catalog { ?cg ?p ?o } }
            UNION { GRAPH <${agentsGraph}> { ?cg ?p ?o } }
            UNION { GRAPH <${ontologyGraph}> { ?cg ?p ?o } }
          }
        }
      `, { ...options, source: options.source ?? 'agent.query.localReadAuthorityFacts' });
      options.signal?.throwIfAborted();
      if (result.type !== 'bindings') {
        throw new Error('Cannot authorize unscoped query: invalid local read-authority discovery result');
      }
      for (const row of result.bindings) {
        const uri = typeof row['cg'] === 'string' ? strip(row['cg']) : '';
        const id = idsByUri.get(uri);
        if (id === undefined) {
          throw new Error('Cannot authorize unscoped query: invalid local read-authority candidate');
        }
        present.add(id);
      }
    });
    options.signal?.throwIfAborted();
    return present;
  }

  /**
   * Capture an owned request-local absence snapshot. Consumers never compare
   * revision counters themselves; they ask this projection whether its proof
   * is still current at the exact point where absence would be used.
   */
  async prepareReadAuthorityFactsSnapshot(
    contextGraphIds: readonly string[],
    options: QueryOptions = {},
  ): Promise<ContextGraphReadAuthorityFactsSnapshot> {
    const revision = this.authorityFactsRevision;
    const present = new Set(
      await this.findContextGraphIdsWithReadAuthorityFacts(contextGraphIds, options),
    );
    options.signal?.throwIfAborted();
    return Object.freeze({
      assertCurrent: () => this.authorityFactsRevision === revision,
      isAbsent: (contextGraphId: string) => !present.has(contextGraphId),
    });
  }

  async get(contextGraphId: string, options: QueryOptions = {}): Promise<ContextGraphMetaRecord> {
    throwIfMetaReadAborted(options.signal);
    let entry = this.entries.get(contextGraphId);
    if (!entry) {
      entry = new ContextGraphMetaCacheEntry();
      this.entries.set(contextGraphId, entry);
    }
    return cloneMetaRecord(await entry.get(options, (readOptions) => this.rebuild(contextGraphId, readOptions)));
  }

  markDirty(contextGraphId: string, changesPeerGate = true): void {
    if (changesPeerGate) this.peerGateRevision.noteFacts(contextGraphId);
    this.authorityFactsRevision += 1;
    const existing = this.entries.get(contextGraphId);
    const entry = existing ?? new ContextGraphMetaCacheEntry();
    entry.invalidate();
    if (!existing) this.entries.set(contextGraphId, entry);
    this.onFactsWritten?.(contextGraphId);
  }

  /**
   * Rebuild this graph's cached record on its next read without reporting a
   * change of authority facts, for a caller that wrote nothing itself: no
   * authority-facts revision advances. Supersedes a rebuild in flight.
   */
  requireFreshRead(contextGraphId: string): void {
    const existing = this.entries.get(contextGraphId);
    if (existing) existing.requireFreshRead();
  }

  /** Destructive graph mutations invalidate their target cache and request-local revisions. */
  private invalidateGraph(graphUri: string, subject?: string, predicate?: string): void {
    const graph = stripTerm(graphUri);
    if (
      graph === contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.AGENTS)
      || graph === contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY)
    ) {
      // Shared metadata sources contain many owners. A subject replacement
      // supplies only its graph here, so every cached/request-local projection
      // must revalidate instead of retaining an absence proof for that owner.
      this.dirtyAll();
      return;
    }
    const contextGraphId =
      contextGraphIdFromMetaGraphUri(graphUri) ?? contextGraphIdFromCatalogGraphUri(graphUri);
    if (contextGraphId) {
      // Lifecycle stamps cannot change this projection. Still fence any fact on the CG
      // subject: read-authority absence proofs inspect all its predicates, not only this set.
      if (subject !== undefined && isSafeIri(subject) && subject !== contextGraphDataUri(contextGraphId)
        && predicate !== undefined && isSafeIri(predicate)
        && !PROJECTION_RECORD_PREDICATES.has(predicate)
        && !WORKSPACE_RECIPIENT_AUTHORITY_PREDICATES.has(predicate)) return;
      this.markDirty(contextGraphId, false);
      // Catalog reads admit only the disclosure floor, never peers or roster.
      // Keep projection/node-wide and recipient-key invalidation independent.
      if (!isSafeIri(graphUri) || contextGraphIdFromCatalogGraphUri(graphUri) === null) {
        this.peerGateRevision.noteRemoval(contextGraphId, { subject, predicate });
      }
      return;
    }
    // Key lookup scans every named graph, and an atomic replacement can delete
    // an old key or route while inserting no authority predicate, so even a
    // non-CG graph advances the request-local fence without dirtying a cache entry.
    this.authorityFactsRevision += 1;
  }

  private dirtyAll(): void {
    this.peerGateRevision.noteEverything();
    this.authorityFactsRevision += 1;
    this.allFactsRevision += 1;
    for (const entry of this.entries.values()) {
      entry.invalidate();
    }
  }

  private invalidateQuads(quads: readonly Quad[]): string[] {
    const touched = new Set<string>();
    let recipientAuthorityTouched = false;
    for (const quad of quads) {
      if (WORKSPACE_RECIPIENT_AUTHORITY_PREDICATES.has(strip(quad.predicate))) {
        recipientAuthorityTouched = true;
      }
      const contextGraphId = this.contextGraphIdTouchedByQuad(quad);
      if (!contextGraphId) continue;
      touched.add(contextGraphId);
      this.markDirty(contextGraphId, !isSafeIri(quad.graph)
        || contextGraphIdFromCatalogGraphUri(quad.graph) !== contextGraphId);
    }
    // Generic update and complete-graph replace paths call markAllDirty(); one
    // conservative bump here closes the recipient-key insertion race.
    if (recipientAuthorityTouched) this.authorityFactsRevision += 1;
    // The loop marks only the context graph a quad names; such a fact may be any graph's.
    if (quads.some(mayChangeUnnamedRoster)) this.dirtyAll();
    return [...touched];
  }

  async listDeclaredContextGraphIds(options: QueryOptions = {}): Promise<string[]> {
    const ontologyGraph = contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);
    const agentsGraph = contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.AGENTS);

    assertSafeIri(ontologyGraph);
    assertSafeIri(agentsGraph);

    const result = await this.store.query(`
      SELECT DISTINCT ?ctxGraph WHERE {
        VALUES ?sourceGraph { <${ontologyGraph}> <${agentsGraph}> }
        GRAPH ?sourceGraph {
          ?ctxGraph <${DKG_ONTOLOGY.RDF_TYPE}> <${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}> .
        }
      }
    `, options);

    const ids = new Set<string>();
    if (result.type === 'bindings') {
      for (const row of result.bindings) {
        const uri = typeof row['ctxGraph'] === 'string' ? stripTerm(row['ctxGraph']) : '';
        const id = contextGraphIdFromContextGraphUri(uri);
        if (id) ids.add(id);
      }
    }

    for (const id of await this.listRootMetaDeclaredContextGraphIds(options)) {
      ids.add(id);
    }

    // OT-RFC-49 §5.9: surface CGs known only through their public `_catalog`
    // entry (e.g. discovered from a peer with no local `_meta`).
    for (const id of await this.listCatalogDeclaredContextGraphIds(options)) {
      ids.add(id);
    }

    return [...ids].sort();
  }

  private async listRootMetaDeclaredContextGraphIds(options: QueryOptions): Promise<string[]> {
    const graphUris = (await this.listGraphsByPrefix(CONTEXT_GRAPH_PREFIX, options))
      .filter((graphUri) => {
        const id = contextGraphIdFromMetaGraphUri(graphUri);
        return id !== null && isRootContextGraphId(id);
      });
    if (graphUris.length === 0) return [];

    const ids = new Set<string>();
    for (const chunk of chunks(graphUris, 128)) {
      for (const graphUri of chunk) assertSafeIri(graphUri);
      const result = await this.store.query(`
        SELECT DISTINCT ?ctxGraph WHERE {
          VALUES ?g { ${chunk.map((graphUri) => `<${graphUri}>`).join(' ')} }
          GRAPH ?g {
            ?ctxGraph <${DKG_ONTOLOGY.RDF_TYPE}> <${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}> .
            FILTER(STRSTARTS(STR(?ctxGraph), "${CONTEXT_GRAPH_PREFIX}"))
            FILTER(STR(?g) = CONCAT(STR(?ctxGraph), "/_meta"))
          }
        }
      `, options);
      if (result.type !== 'bindings') continue;
      for (const row of result.bindings) {
        const uri = typeof row['ctxGraph'] === 'string' ? stripTerm(row['ctxGraph']) : '';
        const id = contextGraphIdFromContextGraphUri(uri);
        if (id && isRootContextGraphId(id)) ids.add(id);
      }
    }
    return [...ids].sort();
  }

  private async listCatalogDeclaredContextGraphIds(options: QueryOptions): Promise<string[]> {
    const graphUris = (await this.listGraphsByPrefix(CONTEXT_GRAPH_PREFIX, options))
      .filter((graphUri) => contextGraphIdFromCatalogGraphUri(graphUri) !== null);
    if (graphUris.length === 0) return [];

    const ids = new Set<string>();
    for (const chunk of chunks(graphUris, 128)) {
      for (const graphUri of chunk) assertSafeIri(graphUri);
      const result = await this.store.query(`
        SELECT DISTINCT ?ctxGraph WHERE {
          VALUES ?g { ${chunk.map((graphUri) => `<${graphUri}>`).join(' ')} }
          GRAPH ?g {
            ?ctxGraph <${DKG_ONTOLOGY.RDF_TYPE}> <${DKG_ONTOLOGY.DKG_PRIVATE_CONTEXT_GRAPH}> .
            FILTER(STRSTARTS(STR(?ctxGraph), "${CONTEXT_GRAPH_PREFIX}"))
            FILTER(STR(?g) = CONCAT(STR(?ctxGraph), "/_catalog"))
          }
        }
      `, options);
      if (result.type !== 'bindings') continue;
      for (const row of result.bindings) {
        const uri = typeof row['ctxGraph'] === 'string' ? stripTerm(row['ctxGraph']) : '';
        const id = contextGraphIdFromContextGraphUri(uri);
        if (id) ids.add(id);
      }
    }
    return [...ids].sort();
  }

  private async listGraphsByPrefix(prefix: string, options: QueryOptions): Promise<string[]> {
    if (this.store.listGraphsByPrefix) return this.store.listGraphsByPrefix(prefix, options);
    return (await this.store.listGraphs(options)).filter((graphUri) => graphUri.startsWith(prefix));
  }

  /**
   * Facts the Context Graph declared about ITSELF in its own `_meta` graph.
   *
   * `get()` deliberately unions `_meta` with what AGENTS, `_catalog` and ONTOLOGY
   * may state under first-wins precedence, which is right for privacy and listing
   * reads — an AGENTS-only declaration can legitimately mark a graph private. It
   * is NOT right for deciding who speaks for the graph: the merged record discards
   * WHICH graph supplied each fact, so a creator contributed by ONTOLOGY (which
   * carries THIRD-PARTY assertions) is indistinguishable from one the Context
   * Graph declared about itself.
   *
   * Only `<cg>/_meta` is read. ONTOLOGY is deliberately NOT included even
   * though a PUBLIC graph writes its definition there
   * (`defGraph = isCurated ? cgMetaGraph : ontologyGraph`): ONTOLOGY is
   * network-replicated, so any node can assert a `DKG_CREATOR` for a subject,
   * and a row being the only one currently visible LOCALLY proves nothing
   * about what the network holds. Requiring local uniqueness there would
   * repeat, one graph over, the same local-cardinality fallacy that makes the
   * Agent Registry route non-authoritative.
   *
   * The consequence is deliberate, and is a real cost: a public graph whose
   * identity facts live only in replicated ONTOLOGY has NO locally trustworthy
   * binding, so it earns no authority and its catch-up degrades to the previous
   * bounded fan-out. That is today's behaviour rather than a regression — the
   * fan-out reduction is earned by graphs that declare their own binding, and
   * settling a graph on an unverifiable claim is the worse trade.
   *
   * Catch-up authority needs this distinction (issue #2006).
   */
  async getOwnMetaFacts(
    contextGraphId: string,
    options: QueryOptions = {},
  ): Promise<ContextGraphMetaRecord> {
    const uri = contextGraphDataUri(contextGraphId);
    const metaGraph = contextGraphMetaGraphUri(contextGraphId);
    assertSafeIri(uri);
    assertSafeIri(metaGraph);

    const record = emptyContextGraphMetaRecord(contextGraphId, uri);
    await this.loadOwnFacts(metaGraph, uri, record, options);
    return record;
  }

  /** Load the graph's own `_meta` into a record that has no facts yet. */
  private async loadOwnFacts(metaGraph: string, uri: string, record: ContextGraphMetaRecord, options: QueryOptions): Promise<void> {
    await this.loadContextGraphFacts(metaGraph, uri, record, options);
    const { declared, accessPolicy, onChainId, curators } = record;
    record.ownRegistration = { declared, accessPolicy, onChainId, curators: [...curators] };
  }

  private async rebuild(contextGraphId: string, options: QueryOptions): Promise<ContextGraphMetaRecord> {
    const uri = contextGraphDataUri(contextGraphId);
    const ontologyGraph = contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);
    const agentsGraph = contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.AGENTS);
    const metaGraph = contextGraphMetaGraphUri(contextGraphId);
    // OT-RFC-49 §5.9: a private CG's public face is its `_catalog` graph (DCAT
    // dataset record, subject = the CG DID = `uri`). Load it (floor-filtered, see
    // CATALOG_META_PREDICATES) so a CG known only through its catalog (e.g. fetched
    // from a peer with no local `_meta`) is still visible to getCgMeta() /
    // listContextGraphsFromProjection().
    const catalogGraph = contextGraphCatalogUri(contextGraphId);

    assertSafeIri(uri);
    assertSafeIri(ontologyGraph);
    assertSafeIri(agentsGraph);
    assertSafeIri(metaGraph);
    assertSafeIri(catalogGraph);

    const record = emptyContextGraphMetaRecord(contextGraphId, uri);

    // The graph's own `_meta` first, so its scalars win via first-wins (`??=`)
    // precedence, and it alone states who may access the graph. The filtered
    // AGENTS and `_catalog` sources can only contribute existence, description and
    // a private access class. The shared ONTOLOGY seed keeps a public graph's
    // definition.
    await this.loadOwnFacts(metaGraph, uri, record, options);
    await this.loadContextGraphFacts(agentsGraph, uri, record, options, agentsGraphMayState);
    await this.loadContextGraphFacts(catalogGraph, uri, record, options, isCatalogFact);
    await this.loadContextGraphFacts(ontologyGraph, uri, record, options, ontologyGraphMayState);
    record.delegations = await this.loadDelegations(contextGraphId, options);
    record.subGraphs = await this.loadSubGraphs(contextGraphId, options);

    record.hasAgentGate = record.allowedAgents.length > 0 || record.participantAgents.length > 0;
    record.hasPeerGate = record.allowedPeers.length > 0;
    record.hasLegacyParticipantGate = record.participantIdentityIds.length > 0;
    return record;
  }

  private async loadDelegations(
    contextGraphId: string,
    options: QueryOptions,
  ): Promise<ContextGraphDelegationMeta[]> {
    const metaGraph = contextGraphMetaGraphUri(contextGraphId);
    // sparql-scan-allow: R4 -- one exact meta graph, only its delegation records (one per member agent and peer key)
    const result = await this.store.query(
      `SELECT ?delegation ?predicate ?object WHERE {
        GRAPH <${metaGraph}> {
          ?delegation <${DKG_ONTOLOGY.DKG_DELEGATION_AGENT}> ?delegatedAgent .
          ?delegation ?predicate ?object .
          VALUES ?predicate {
            <${DKG_ONTOLOGY.DKG_DELEGATION_AGENT}>
            <${DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER}>
            <${DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_KEY}>
            <${DKG_ONTOLOGY.DKG_DELEGATION_EXPIRES_AT}>
            <${SIGNED_DELEGATION_PREDICATE}>
          }
        }
      }`,
      options,
    );
    if (result.type !== 'bindings') return [];

    const byUri = new Map<string, ContextGraphDelegationMeta>();
    for (const row of result.bindings) {
      const delegation = typeof row['delegation'] === 'string' ? stripTerm(row['delegation']) : '';
      const predicate = typeof row['predicate'] === 'string' ? strip(row['predicate']) : '';
      const object = typeof row['object'] === 'string' ? stripTerm(row['object']) : '';
      if (!delegation || !predicate || !object) continue;
      const current = byUri.get(delegation) ?? {
        uri: delegation,
        agents: [],
        allowedPeers: [],
        allowedKeys: [],
        expiresAtValues: [],
        signed: [],
      };
      switch (predicate) {
        case DKG_ONTOLOGY.DKG_DELEGATION_AGENT:
          pushUniqueCaseInsensitive(current.agents, object);
          break;
        case DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER:
          pushUnique(current.allowedPeers, object);
          break;
        case DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_KEY:
          pushUniqueCaseInsensitive(current.allowedKeys, object);
          break;
        case DKG_ONTOLOGY.DKG_DELEGATION_EXPIRES_AT:
          pushUnique(current.expiresAtValues, object);
          break;
        case SIGNED_DELEGATION_PREDICATE:
          pushUnique(current.signed, object);
          break;
        default:
          break;
      }
      byUri.set(delegation, current);
    }
    const delegations = [...byUri.values()];
    await loadApprovedRequestSignatures(this.store, contextGraphId, delegations, options);
    return delegations;
  }

  private async loadContextGraphFacts(
    graphUri: string,
    contextGraphUri: string,
    record: ContextGraphMetaRecord,
    options: QueryOptions,
    admits?: (predicate: string, object: string) => boolean,
  ): Promise<void> {
    const result = await this.store.query(
      `SELECT ?p ?o WHERE {
        GRAPH <${graphUri}> {
          <${contextGraphUri}> ?p ?o .
        }
      }`,
      options,
    );
    if (result.type !== 'bindings') return;

    for (const row of result.bindings) {
      const predicate = typeof row['p'] === 'string' ? strip(row['p']) : undefined;
      const object = typeof row['o'] === 'string' ? stripTerm(row['o']) : undefined;
      if (!predicate || object === undefined) continue;
      // Shared and peer-fetchable sources are restricted to what they may state —
      // never let them feed authz-bearing fields.
      if (admits && !admits(predicate, object)) continue;
      this.applyFact(record, predicate, object);
    }
  }

  private applyFact(record: ContextGraphMetaRecord, predicate: string, object: string): void {
    switch (predicate) {
      case DKG_ONTOLOGY.RDF_TYPE:
        if (object === DKG_ONTOLOGY.DKG_CONTEXT_GRAPH) record.declared = true;
        if (object === DKG_ONTOLOGY.DKG_SYSTEM_CONTEXT_GRAPH) record.isSystem = true;
        // OT-RFC-49 §5.9 catalog floor: the `_catalog` entry's native type marks
        // the CG as an existing, discoverable PRIVATE CG even when no local
        // `_meta`/agents facts are present.
        if (object === DKG_ONTOLOGY.DKG_PRIVATE_CONTEXT_GRAPH) {
          record.declared = true;
          applyAccessPolicy(record, 'private');
        }
        break;
      case DKG_ONTOLOGY.DCT_ACCESS_RIGHTS:
        // Catalog floor: the RESTRICTED authority IRI is the access class of a
        // private CG. Map it onto the private policy (private-wins).
        if (object === DKG_ONTOLOGY.ACCESS_RIGHT_RESTRICTED) applyAccessPolicy(record, 'private');
        break;
      case DKG_ONTOLOGY.SCHEMA_NAME:
      case `${LEGACY_SCHEMA_NS}name`:
        record.name ??= object;
        break;
      case DKG_ONTOLOGY.SCHEMA_DESCRIPTION:
      case `${LEGACY_SCHEMA_NS}description`:
        record.description ??= object;
        break;
      case DKG_ONTOLOGY.DKG_CREATOR:
        pushUnique(record.creators, object);
        record.creator ??= object;
        break;
      case DKG_ONTOLOGY.DKG_CURATOR:
        pushUnique(record.curators, object);
        record.curator ??= object;
        break;
      case DKG_ONTOLOGY.DKG_ACCESS_POLICY:
        applyAccessPolicy(record, object);
        break;
      case DKG_ONTOLOGY.DKG_CREATED_AT:
        record.createdAt ??= object;
        break;
      case DKG_ONTOLOGY.DKG_ALLOWED_PEER:
        pushUnique(record.allowedPeers, object);
        break;
      case DKG_ONTOLOGY.DKG_ALLOWED_AGENT:
        pushUniqueCaseInsensitive(record.allowedAgents, object);
        break;
      case DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT:
        pushUniqueCaseInsensitive(record.participantAgents, object);
        break;
      case DKG_ONTOLOGY.DKG_PARTICIPANT_IDENTITY_ID:
        pushUnique(record.participantIdentityIds, object);
        break;
      case DKG_ONTOLOGY.DKG_REVOKED_AGENT:
        pushUniqueCaseInsensitive(record.revokedAgents, object);
        break;
      case `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`:
        record.onChainId ??= object;
        break;
      case DKG_ONTOLOGY.DKG_REGISTRATION_STATUS:
        // A synced copy can keep the earlier value beside it.
        if (record.registrationStatus !== 'registered') record.registrationStatus = object;
        break;
      default:
        break;
    }
  }

  private async loadSubGraphs(contextGraphId: string, options: QueryOptions): Promise<ContextGraphSubGraphMeta[]> {
    const metaGraph = contextGraphMetaGraphUri(contextGraphId);
    const result = await this.store.query(
      `SELECT ?subGraph ?name ?createdBy ?createdAt ?description WHERE {
        GRAPH <${metaGraph}> {
          ?subGraph ?typePred ?subGraphType ;
                    ?namePred ?name ;
                    ?createdByPred ?createdBy .
          VALUES ?typePred { <${DKG_ONTOLOGY.RDF_TYPE}> }
          VALUES ?subGraphType { <${DKG_NS}SubGraph> <${LEGACY_DKG_NS}SubGraph> }
          VALUES ?namePred { <${DKG_ONTOLOGY.SCHEMA_NAME}> <${LEGACY_SCHEMA_NS}name> }
          VALUES ?createdByPred { <${DKG_NS}createdBy> <${LEGACY_DKG_NS}createdBy> }
          OPTIONAL {
            ?subGraph ?createdAtPred ?createdAt .
            VALUES ?createdAtPred { <${DKG_NS}createdAt> <${LEGACY_DKG_NS}createdAt> }
          }
          OPTIONAL {
            ?subGraph ?descriptionPred ?description .
            VALUES ?descriptionPred { <${DKG_ONTOLOGY.SCHEMA_DESCRIPTION}> <${LEGACY_SCHEMA_NS}description> }
          }
        }
      }`,
      options,
    );
    if (result.type !== 'bindings') return [];

    const byUri = new Map<string, ContextGraphSubGraphMeta>();
    for (const row of result.bindings) {
      const uri = typeof row['subGraph'] === 'string' ? stripTerm(row['subGraph']) : '';
      if (!uri) continue;
      const current = byUri.get(uri) ?? {
        uri,
        name: row['name'] ? stripTerm(String(row['name'])) : '',
        createdBy: row['createdBy'] ? stripTerm(String(row['createdBy'])) : '',
      };
      if (!current.name && row['name']) current.name = stripTerm(String(row['name']));
      if (!current.createdBy && row['createdBy']) current.createdBy = stripTerm(String(row['createdBy']));
      if (!current.createdAt && row['createdAt']) current.createdAt = stripTerm(String(row['createdAt']));
      if (!current.description && row['description']) current.description = stripTerm(String(row['description']));
      byUri.set(uri, current);
    }
    return [...byUri.values()];
  }

  private contextGraphIdTouchedByQuad(quad: Quad): string | null {
    const subject = stripTerm(quad.subject);
    const predicate = strip(quad.predicate);
    const object = stripTerm(quad.object);
    const graph = stripTerm(quad.graph);
    const ontologyGraph = contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);
    const agentsGraph = contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.AGENTS);
    const metaContextGraphId = contextGraphIdFromMetaGraphUri(graph);

    // OT-RFC-49 §5.9: a write into a CG's `_catalog` graph (publish-time partition
    // or a peer-fetched catalog) must dirty the projection so a cached record
    // picks up the new public facts. The catalog subject is the CG DID; only the
    // floor predicates the read side honours are invalidation-relevant.
    const catalogContextGraphId = contextGraphIdFromCatalogGraphUri(graph);
    if (catalogContextGraphId) {
      const contextGraphUri = contextGraphDataUri(catalogContextGraphId);
      if (subject === contextGraphUri && CATALOG_META_PREDICATES.has(predicate)) {
        return catalogContextGraphId;
      }
      return null;
    }

    if (metaContextGraphId) {
      const contextGraphUri = contextGraphDataUri(metaContextGraphId);
      if (subject === contextGraphUri && DIRECT_META_PREDICATES.has(predicate)) {
        return metaContextGraphId;
      }

      if (
        subject.startsWith(`did:dkg:agent-delegation:${metaContextGraphId}:`) &&
        DELEGATION_META_PREDICATES.has(predicate)
      ) {
        return metaContextGraphId;
      }

      if (!subject.startsWith(`${contextGraphUri}/`)) return null;
      if (!SUB_GRAPH_META_PREDICATES.has(predicate)) return null;
      if (predicate === DKG_ONTOLOGY.RDF_TYPE && !SUB_GRAPH_TYPE_URIS.has(object)) return null;
      return metaContextGraphId;
    }

    if ((graph === ontologyGraph || graph === agentsGraph) && DIRECT_META_PREDICATES.has(predicate)) {
      return contextGraphIdFromContextGraphUri(subject);
    }

    return null;
  }
}

function pushUnique(target: string[], value: string): void {
  if (target.includes(value)) return;
  target.push(value);
}

function pushUniqueCaseInsensitive(target: string[], value: string): void {
  const key = value.toLowerCase();
  if (target.some((existing) => existing.toLowerCase() === key)) return;
  target.push(value);
}

function applyAccessPolicy(record: ContextGraphMetaRecord, value: string): void {
  // PRIVACY IS A ONE-WAY RATCHET (product decision 2026-06-16): any `private`
  // declaration — from `_meta`, AGENTS, ONTOLOGY, or the catalog floor — STICKS,
  // and a later `public` declaration can never downgrade it. This deliberately
  // prefers fail-safe over flexibility: a CG cannot be re-declared public via a
  // racing/stale/forged `public` row, at the cost of being unable to declassify a
  // private CG through metadata. (Replaces the prior first-wins `??=`.)
  const normalized = value.trim().toLowerCase();
  if (normalized === 'private') {
    record.accessPolicy = 'private';
    return;
  }
  if (normalized === 'public') {
    if (record.accessPolicy !== 'private') record.accessPolicy = 'public';
    return;
  }
  record.accessPolicy ??= value;
}

/**
 * A roster fact, written or removed by value, whose context graph its terms do
 * not prove. Only a plain IRI is stored as written: an adapter matches a blank
 * node in a delete against any subject, and drops unsafe characters from a
 * graph name. A plainly named graph that is not a metadata source is harmless,
 * because no record reads a roster from it.
 */
function mayChangeUnnamedRoster(quad: Quad): boolean {
  if (!AGENT_ROSTER_PREDICATES.has(strip(quad.predicate))) return false;
  if (!isSafeIri(quad.graph)) return true;
  if (isSafeIri(quad.subject)) return false;
  return contextGraphIdFromMetaGraphUri(quad.graph) !== null
    || quad.graph === contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.AGENTS)
    || quad.graph === contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);
}

function contextGraphIdFromContextGraphUri(uri: string): string | null {
  if (!uri.startsWith(CONTEXT_GRAPH_PREFIX)) return null;
  const tail = uri.slice(CONTEXT_GRAPH_PREFIX.length);
  if (!tail) return null;
  return tail;
}

function isRootContextGraphId(id: string): boolean {
  if (!id.includes('/')) return true;
  return /^0x[0-9a-fA-F]{40}\/[^/]+$/.test(id);
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    result.push([...items.slice(i, i + size)]);
  }
  return result;
}

function contextGraphIdFromMetaGraphUri(uri: string): string | null {
  if (!uri.startsWith(CONTEXT_GRAPH_PREFIX) || !uri.endsWith('/_meta')) return null;
  const tail = uri.slice(CONTEXT_GRAPH_PREFIX.length, -'/_meta'.length);
  if (!tail) return null;
  return tail;
}

function contextGraphIdFromCatalogGraphUri(uri: string): string | null {
  if (!uri.startsWith(CONTEXT_GRAPH_PREFIX) || !uri.endsWith('/_catalog')) return null;
  const tail = uri.slice(CONTEXT_GRAPH_PREFIX.length, -'/_catalog'.length);
  if (!tail) return null;
  return tail;
}
