import { heldGraphDataset, requiresHeldGraphDataset } from './held-graph-dataset.js';
import type { ContextGraphPartitionRead, ContextGraphPartitionReadOptions } from './query-types.js';
import { createScopedContentGraphRoutePolicy, selectScopedRoutePartitions, selectScopedRouteGraphs, selectLegacyScopedRouteGraphs } from './scoped-content-graph-policy.js';
import { normalizeContextGraphPartitionReadOptions, readPartitionStatistics, type NamedGraphStatsBatchGate } from './named-graph-statistics.js';
import { QueryResultTooLargeError } from './query-result-size-error.js';
import { type ContentPartition } from './content-partition-policy.js';
import { classifyScopedContentGraph, isKnownChildContextGraphPartition, queryOptionNamingReadGraphPartition } from './scoped-content-partition.js';
import { stripSparqlLiteralValue } from './query-binding.js';
import { readScopedContentGraphCatalog, readRegisteredViewSubGraphs, readChildContextGraphAuthority } from './scoped-content-graph-catalog.js';
import { resolveLegacyRouteScope } from './legacy-route-scope.js';
import { resolveQueryReadPlan, type QueryReadPlan } from './query-read-plan.js';
import { classifyMeteredQuery, meterQueryScope, reportRoutedGraphs, startRoutedRead } from './query-scope-meters.js';
import { storeOptions } from './query-store-options.js';
import {
  asGraphWriteRevisionSource, asQueryReadAdmissionCapability,
  isQueryDatasetUnrestrictedError, isSparqlHttpResponseError, preparedSparqlNamesReadGraphPartition, sparqlEngineOf,
  StoreResponseTooLargeError, storeDefaultGraphIsGraphUnion, storeMayHoldReadGraphPartitions, storeRestrictsQueryDataset,
} from '@origintrail-official/dkg-storage';
import type {
  SparqlEngineFamily,
  TripleStore,
  Quad,
  QueryResult as StoreQueryResult,
} from '@origintrail-official/dkg-storage';
import {
  ExactGraphReadError,
  GraphManager,
  readExactGraphPaged,
  resolveGraphScopedOrLegacyMetadata,
} from '@origintrail-official/dkg-storage';
import { rdfLiteralBody } from '@origintrail-official/dkg-rdf-utils';
import {
  materializePreparedSparql,
  prepareSparql,
} from '@origintrail-official/dkg-rdf-utils/sparql';
import type {
  QueryResult,
  QueryOptions,
  GraphAwareQueryEngine,
  ResolvedGraphKnowledgeAsset,
  ResolvedKnowledgeAsset,
  ResolvedLegacyKnowledgeAsset,
} from './query-engine.js';
import {
  contextGraphDataUri, contextGraphSharedMemoryUri, contextGraphVerifiableMemoryUri, contextGraphAssertionUri, contextGraphLayerUri, MemoryLayer,
  contextGraphLayerUriCandidates, contextGraphLayerPrefixCandidates,
  contextGraphAssertionPrefixCandidates,
  contextGraphSubGraphUri, contextGraphMetaUri, assertionLifecycleUri,
  contextGraphPrivateUri, contextGraphSubGraphPrivateUri,
  assertSafeIri, escapeSparqlLiteral, validateSubGraphName,
  ASSERTION_NAMED_GRAPH_PREFIX,
  type GetView,
  REMOVED_VIEWS,
  TrustLevel,
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
  buildLegacyKnowledgeAssetMetadataQuery,
  type ParsedGraphKnowledgeAssetMetadata,
} from '@origintrail-official/dkg-core';
import {
  validateReadOnlySparql,
  emptyResultForSparql,
  detectSparqlQueryForm,
} from './sparql-guard.js';
import {
  assertExplicitGraphIrisAllowed,
  assertNoCallerDatasetClauses,
  constrainGraphVariablesToAllowedSet,
  mergeDefaultGraphDataset,
  prepareGraphScope,
  requireGraphScopeRewrite,
  rewriteGraphSet,
  rewriteSingleGraph,
  transitionGraphScope,
  type PreparedGraphScope,
} from './sparql-graph-scope.js';
import { injectMinTrustFilter } from './sparql-min-trust.js';
import { ExplicitGraphMembershipCheck, explicitGraphTargets, laneOverNamedGraphs,
  type ExplicitGraphMembershipCounts } from './explicit-graph-membership.js';
import { needsCallerGraphBinding, prepareCallerGraphAssignments, boundByGraphDataset } from './sparql-graph-dataset.js';
import {
  bindCallerGraphsBeforeRead, callerGraphBranchesFit,
} from './sparql-caller-graph-read.js';
import { CallerSparqlRejectedError } from './caller-sparql-error.js';
import { ScopedContentGraphDiscoveryMemo, type ScopedContentGraphDiscoverySnapshot } from './scoped-content-graph-discovery-memo.js';
import {
  createQueryStoreReadContext,
  createStoreReadLane,
  QUERY_CATALOG_MAX_RESPONSE_BYTES,
  estimateMaterializedBytes,
  requireQueryDataset,
  type QueryStoreReadContext,
  type StoreReadLane,
} from './query-store-read-context.js';
import { callerAbortReason, raceAgainstCallerAbort } from './caller-abort.js';
import {
  assertNoMergedSemanticsWithoutView, assertValidViewMinTrust, isViewDatasetPlanCurrent, mergedViewDatasetPlan, planViewDataset,
  ViewNotReadyError, withMergedViewDataset, type MergedViewDatasetPlan, type ViewReadGraphs,
} from './view-dataset-plan.js';
import {
  VIEW_SEMANTICS_DELTA_SOURCE, type ViewSemanticsDeltaSampler, type ViewSemanticsDeltaSummary,
} from './view-semantics-delta.js';

import { ScopedQueryViolationError } from './scoped-query-error.js';
import { assertWithheldGraphQuery } from './withheld-graph-scope.js';
import { hideReadGraphPartitions } from './unscoped-read-graph-scope.js';
export { ScopedQueryViolationError } from './scoped-query-error.js';

/** Upstream statuses that mean the SUBMITTED query was malformed. */
const MALFORMED_CALLER_QUERY_STATUSES = new Set([400, 422]);

/**
 * Result of resolving a V10 GET view to concrete graph targets.
 */
export interface ViewResolution {
  /** Exact named-graph URIs to query directly. */
  graphs: string[];
  /**
   * Graph URI prefixes — the engine discovers all named graphs matching
   * each prefix and unions the results. Used for working-memory (multiple
   * assertions) and verifiable-memory (multiple quorum graphs).
   */
  graphPrefixes: string[];
}

/**
 * Resolves a V10 GetView + context graph ID to the named-graph URIs (or
 * prefixes) that the query engine should target.
 *
 * Spec reference: §12 GET — Declared State Views.
 *
 * Trust-level semantics for `verifiable-memory`: graph scope is not a trust
 * signal. The root graph and `/_verifiable_memory/*` graphs are candidates;
 * `minTrust` is enforced by explicit writer-side `dkg:trustLevel` metadata.
 */
export function resolveViewGraphs(
  view: GetView,
  contextGraphId: string,
  opts?: {
    agentAddress?: string;
    /** Same-identity WM namespace aliases — see QueryOptions.agentAddressAliases. */
    agentAddressAliases?: string[];
    verifiedGraph?: string;
    assertionName?: string;
    /** Resolved KA number for single-graph by-name reads under the uniform layout. */
    kaNumber?: bigint;
    /** Spec §12/§14 trust-gradient filter. Enforced after graph resolution. */
    minTrust?: TrustLevel;
    /**
     * GH #184 — when set, the view is scoped to this registered sub-graph: the
     * uniform layout stores sub-graph layer data at `…/{sub}/{slug}/…`, so the
     * per-layer prefixes below gain the `/{sub}` segment.
     */
    subGraphName?: string;
  },
): ViewResolution {
  if (REMOVED_VIEWS.includes(view as string)) {
    throw new Error(
      `View '${view}' was removed in V10. Use 'verifiable-memory' for on-chain anchored data. ` +
      `See migration guide for details.`,
    );
  }
  // GH #184 — sub-graph segment threaded into every per-layer prefix/graph.
  const sg = opts?.subGraphName ? `/${opts.subGraphName}` : '';
  switch (view) {
    case 'working-memory': {
      if (!opts?.agentAddress) {
        throw new Error('agentAddress is required for the working-memory view');
      }
      // Uniform layout: WM data is in `…[/{sub}]/_working_memory/{addr}/{number}`. A
      // by-name read STAYS a single-graph read (no sibling-assertion leak); the caller
      // resolves name→number and passes opts.kaNumber, falling back to the legacy
      // name-keyed graph. Both single-graph URIs mirror the writer
      // (`DKGPublisher.wmGraphUri`), including the sub-graph segment — without it a
      // `subGraphName` + `assertionName` read targets the ROOT assertion graph and
      // misses sub-graph assertions (Codex review on PR #1132).
      if (opts.assertionName) {
        if (opts.kaNumber !== undefined) {
          return {
            graphs: contextGraphLayerUriCandidates(
              contextGraphId,
              MemoryLayer.WorkingMemory,
              opts.agentAddress,
              opts.kaNumber,
              opts.subGraphName,
            ),
            graphPrefixes: [],
          };
        }
        return {
          graphs: [contextGraphAssertionUri(
            contextGraphId,
            opts.agentAddress,
            opts.assertionName,
            opts.subGraphName,
          )],
          graphPrefixes: [],
        };
      }
      // PR #1107 review (🟡): span the primary address AND every
      // same-identity alias so a node default agent's legacy peerId-keyed
      // drafts and rc.17+ wallet-keyed drafts are both visible from one
      // unscoped WM read. New full EVM-address writes use the lowercase core
      // identity, while the caller's original casing is retained as a legacy
      // read prefix for graphs written before canonicalization.
      const graphPrefixes: string[] = [];
      const seen = new Set<string>();
      for (const address of [opts.agentAddress, ...(opts.agentAddressAliases ?? [])]) {
        if (!address) continue;
        // Working memory lives in TWO graph families, and an unscoped read has
        // to span both:
        //
        //   1. the uniform per-KA layout `…/_working_memory/{addr}/{number}`,
        //   2. the name-keyed layout `…/assertion/{addr}/{name}`.
        //
        // (2) is not dead legacy. `DKGPublisher.wmGraphUri` falls back to
        // `contextGraphAssertionUri` whenever `resolveKaGraphIdentity` returns
        // null, so drafts still land there today — and this view's OWN
        // by-name branch above reads exactly that shape via
        // `contextGraphAssertionUri`. Scanning only (1) here made the
        // prefix-scan branch strictly narrower than the by-name branch of the
        // same view: `get` by assertion name found a draft that an unscoped
        // working-memory query could not. Both families are keyed by the
        // SAME address, so spanning them widens coverage without ever
        // crossing an agent boundary.
        for (const candidate of [
          ...contextGraphLayerPrefixCandidates(
            contextGraphId,
            MemoryLayer.WorkingMemory,
            address,
            opts.subGraphName,
          ),
          ...contextGraphAssertionPrefixCandidates(
            contextGraphId,
            address,
            opts.subGraphName,
          ),
        ]) {
          if (seen.has(candidate)) continue;
          seen.add(candidate);
          graphPrefixes.push(candidate);
        }
      }
      return {
        graphs: [],
        // Combine main's same-identity alias span (#1107 review 🟡) with
        // #1132's sub-graph scoping (#184/#675): one prefix per alias address,
        // each carrying the optional sub-graph suffix.
        graphPrefixes,
      };
    }
    case 'shared-working-memory':
      // Uniform layout: SWM is per-KA `…/_shared_memory/{addr}/{number}` (the prefix);
      // the bare bucket is kept as a read-both fallback (empty in the pure per-KA flow).
      return {
        graphs: [contextGraphSharedMemoryUri(contextGraphId, opts?.subGraphName)],
        graphPrefixes: [`did:dkg:context-graph:${contextGraphId}${sg}/_shared_memory/`],
      };
    case 'verifiable-memory': {
      // `minTrust` is a verifiable-memory concept. The earlier iterations ran the
      // numeric/enum validation at the top of `resolveViewGraphs`,
      // but that meant a caller who passes a generic options object
      // (e.g. `{ agentAddress, minTrust }`) across views would get
      // a 400 on `working-memory`/`shared-working-memory` too,
      // where the option is documented as ignored. Keep the
      // validation here so only verifiable-memory consumers see it.
      assertValidViewMinTrust(opts?.minTrust);

      if (opts?.verifiedGraph) {
        return {
          graphs: [contextGraphVerifiableMemoryUri(contextGraphId, opts.verifiedGraph)],
          graphPrefixes: [],
        };
      }
      // RC11 / PR-A (Codex review fix on #671, comment 3302058969):
      // re-include the root content graph
      // `did:dkg:context-graph:{id}` alongside the `_verifiable_memory/*`
      // post-`verify` named graphs.
      //
      // The PR2 first cut dropped the root from VM to plug the
      // "tentative VM" leak (failed publishes used to leave triples in
      // the root graph and surfaced via `view: 'verifiable-memory'`).
      // That leak is now fixed at the publisher: the root-graph
      // `store.insert(normalizedQuads)` was moved INSIDE the
      // chain-success branch of `DKGPublisher.publish` (see
      // `packages/publisher/src/dkg-publisher.ts` "RC11 / PR2: write
      // the published public quads into the root data graph ONLY after
      // the chain has confirmed"), so a failed on-chain publish writes
      // nothing to the root graph. The three intentional-local
      // branches (`no on-chain CG id`, `chain not V10-ready`,
      // `private data — no ACKs collectable`) write through
      // `finalizeIntentionalLocalPublish` — these are deliberate
      // local-only publishes, not failed chain publishes, and were
      // already part of VM pre-PR2.
      //
      // Dropping the root graph here was a behavioural break for
      // existing callers (memory-search flows and the daemon's
      // `/api/query?view=verifiable-memory` route after named VM publish):
      // a successful publish would
      // silently disappear from VM until a separate `verify()` wrote
      // into `_verifiable_memory/{vmId}`. Restoring the root graph keeps
      // confirmed publisher-side data immediately queryable via VM
      // while `_verifiable_memory/*` remains the source of truth for
      // cross-node consensus-verified data (still stamped with
      // `dkg:trustLevel` ConsensusVerified by
      // `DKGAgent.promoteToVerifiableMemory`).
      return {
        // Include the content ROOT graph: the bare CG data graph for an
        // unscoped read, or the sub-graph root `…/{cg}/{sub}` when scoped.
        // Codex #1132 review: the publisher's intentional-local / pre-verify
        // sub-graph publishes land in `…/{cg}/{sub}` (not `…/_verifiable_memory/*`),
        // so a sub-graph VM read previously returned `[]` and missed confirmed
        // data — mirror the root-CG branch and include the sub-graph root.
        graphs: [opts?.subGraphName
          ? contextGraphSubGraphUri(contextGraphId, opts.subGraphName)
          : `did:dkg:context-graph:${contextGraphId}`],
        graphPrefixes: [`did:dkg:context-graph:${contextGraphId}${sg}/_verifiable_memory/`],
      };
    }
  }
}

type ScopedQueryReadPlan = Extract<QueryReadPlan, { kind: 'scoped' }>;
interface ViewRoutingFacts {
  readonly fanOut: boolean;
  readonly subGraphs: Iterable<string>;
  readonly kaNumber?: bigint;
}

/** Carries a sample's merged plan into the engine's own read; private to this module, so no caller sets it. */
const SAMPLED_MERGED_PLAN = Symbol('sampled merged plan');
type SampleReadOptions = QueryOptions & { readonly [SAMPLED_MERGED_PLAN]?: MergedViewDatasetPlan };

/** Whether two lists name the same graphs, whatever their order and repeats. */
function sameGraphs(left: readonly string[], right: readonly string[]): boolean {
  const [a, b] = [new Set(left), new Set(right)];
  return a.size === b.size && [...b].every(graph => a.has(graph));
}

/**
 * Local-only query engine that executes SPARQL against this node's own
 * triple store. No remote query capability — by design (Spec §1.6 Store
 * Isolation). All data must arrive via protocol messages (publish, access,
 * sync) before it can be queried here.
 */
export class DKGQueryEngine implements GraphAwareQueryEngine {
  private readonly store: TripleStore;
  private readonly sparqlEngine: SparqlEngineFamily | null;
  private readonly graphManager: GraphManager;
  private readonly scopedContentGraphDiscoveryMemo: ScopedContentGraphDiscoveryMemo;
  private readonly explicitGraphMembership = new ExplicitGraphMembershipCheck();

  /** The node's read graphs, for merged view queries; none when the node keeps none. */
  private readonly readGraphs: ViewReadGraphs | undefined;
  /** Samples view queries that could be answered merged, and runs them both ways. */
  private readonly viewSemanticsDelta: ViewSemanticsDeltaSampler | undefined;

  constructor(store: TripleStore, options: {
    readonly readGraphs?: ViewReadGraphs;
    readonly viewSemanticsDelta?: ViewSemanticsDeltaSampler;
  } = {}) {
    this.store = store;
    this.readGraphs = options.readGraphs;
    this.viewSemanticsDelta = options.viewSemanticsDelta;
    this.sparqlEngine = sparqlEngineOf(store);
    this.graphManager = new GraphManager(store);
    this.scopedContentGraphDiscoveryMemo = new ScopedContentGraphDiscoveryMemo(
      asGraphWriteRevisionSource(store),
    );
  }

  /** Counts of the explicit-graph membership check, which runs beside the enumeration. */
  explicitGraphMembershipCounts(): ExplicitGraphMembershipCounts {
    return this.explicitGraphMembership.snapshot();
  }

  /** Carry admission requirements with the authorized inventory across caller boundaries. */
  async listContextGraphQueryPartitionReads(contextGraphId: string, options?: ContextGraphPartitionReadOptions): Promise<ContextGraphPartitionRead[]> {
    const opts = normalizeContextGraphPartitionReadOptions(options);
    const policy = createScopedContentGraphRoutePolicy(contextGraphId, opts);
    const reads = createQueryStoreReadContext(this.store, opts);
    const discovery = await this.resolveScopedContentGraphDiscovery(contextGraphId, reads);
    const inventory = new Set(discovery.inventory);
    return selectScopedRoutePartitions(policy, discovery.partitions).filter(read => inventory.has(read.graph));
  }

  /** Inventory, bounded aggregates and fresh candidate admission have one owner. */
  async readContextGraphNamedGraphStats(contextGraphId: string, options: ContextGraphPartitionReadOptions = {}, aroundBatch?: NamedGraphStatsBatchGate) {
    const opts = normalizeContextGraphPartitionReadOptions(options);
    const partitions = await this.listContextGraphQueryPartitionReads(contextGraphId, opts);
    return readPartitionStatistics(this.store, contextGraphId, partitions, opts, aroundBatch);
  }

  async query(sparql: string, options?: QueryOptions): Promise<QueryResult> {
    return meterQueryScope(() => this.runQuery(sparql, options));
  }

  private async runQuery(sparql: string, options?: QueryOptions): Promise<QueryResult> {
    const prepared = prepareSparql(sparql);
    if (prepared.status === 'malformed-uchar') {
      throw new Error('SPARQL rejected: malformed Unicode code-point escape');
    }
    const initialGraphScope = prepareGraphScope(prepared);
    if (initialGraphScope.hasServiceClause) {
      throw new Error('SPARQL rejected: SERVICE clauses are not allowed');
    }
    const guard = validateReadOnlySparql(prepared);
    if (!guard.safe) {
      throw new Error(`SPARQL rejected: ${guard.reason}`);
    }
    // Read-graph partitions belong to storage: no caller query may name one, in its text or its options.
    if (preparedSparqlNamesReadGraphPartition(prepared)) {
      throw new ScopedQueryViolationError('the query names a graph in a read-graph partition');
    }
    const partitionOption = queryOptionNamingReadGraphPartition(options);
    if (partitionOption !== undefined) {
      throw new ScopedQueryViolationError(`the query option ${partitionOption} names a read-graph partition`);
    }
    // Policy checks and rewrites retain the prepared source/logical views.
    // Active UCHAR syntax is materialized once, immediately before the final
    // caller query crosses the store boundary.
    if (options?.contextGraphId) assertNoCallerDatasetClauses(initialGraphScope);
    if (options?.subGraphName) {
      const validation = validateSubGraphName(options.subGraphName);
      if (!validation.valid) throw new Error(`Invalid sub-graph name for query: ${validation.reason}`);
    }
    const admission = asQueryReadAdmissionCapability(this.store);
    const plan = resolveQueryReadPlan(initialGraphScope, options,
      this.store.graphEnumerationVisibility ? admission : null);
    classifyMeteredQuery(initialGraphScope, plan, options);
    const reads = createQueryStoreReadContext(this.store, options);
    if (options?.withheldGraphRoots?.length && plan.kind !== 'unscoped') {
      throw new Error('withheldGraphRoots applies only to queries without a contextGraphId');
    }
    if (plan.kind !== 'view') assertNoMergedSemanticsWithoutView(options);
    switch (plan.kind) {
      case 'scoped': return this.queryScoped(initialGraphScope, options, plan, this.requireReadDatasets(reads));
      case 'view': return this.queryView(initialGraphScope, plan.options, this.requireReadDatasets(reads), reads.catalog);
      case 'unscoped': {
        // The store answers over its dataset without the withheld graphs. While
        // it may hold read-graph partitions, every unscoped query runs over its
        // visible dataset where the store can restrict it. Any other store gets
        // a query that leaves the partitions out by itself, or none.
        const withheld = options?.withheldGraphRoots ?? [];
        if (withheld.length) assertWithheldGraphQuery(initialGraphScope);
        const hidesReadGraphs = withheld.length === 0 && storeMayHoldReadGraphPartitions(this.store);
        if (hidesReadGraphs && !storeRestrictsQueryDataset(this.store)) {
          return this.execWithExclusions(hideReadGraphPartitions(initialGraphScope,
            { defaultGraphIsGraphUnion: storeDefaultGraphIsGraphUnion(this.store) }), reads, options?.excludeGraphPrefixes);
        }
        const scopeRequired = () => new ScopedQueryViolationError(
          'this store cannot answer that query without a context graph now; give the query a context graph');
        if (hidesReadGraphs && initialGraphScope.hasDatasetClause) throw scopeRequired();
        return this.execWithExclusions(initialGraphScope, withheld.length > 0 || hidesReadGraphs
          ? reads.withWithheldGraphRoots(withheld) : reads,
        options?.excludeGraphPrefixes).catch((error: unknown) => {
          if (hidesReadGraphs && isQueryDatasetUnrestrictedError(error)) throw scopeRequired();
          throw error;
        });
      }
    }
  }

  /** On Oxigraph a scoped read selects its graphs through its dataset, so a read without one is refused. */
  private requireReadDatasets(reads: QueryStoreReadContext): QueryStoreReadContext {
    return this.sparqlEngine === 'oxigraph' ? requireQueryDataset(reads) : reads;
  }

  private queryScoped(scope: PreparedGraphScope, options: QueryOptions | undefined,
    plan: ScopedQueryReadPlan, reads: QueryStoreReadContext): Promise<QueryResult> {
    const execute = (discovery: ScopedContentGraphDiscoverySnapshot | null) => {
      const lane = discovery ? { query: reads.query,
        listGraphsByPrefix: async (prefix: string) => filterRouteGraphsByPrefix(discovery.inventory, prefix) } : reads;
      const { policy } = plan;
      const variableContentGraphs = discovery ? selectScopedRouteGraphs(policy, discovery.partitions) : [];
      return this.executeScoped(scope, plan, lane, variableContentGraphs, reads.catalog, options);
    };
    switch (plan.discovery.catalog.kind) {
      case 'none': return execute(null);
      case 'shared': return this.resolveScopedContentGraphDiscovery(plan.policy.contextGraphId, reads).then(execute);
      case 'admission-owned': return plan.discovery.catalog.owner.withQueryReadAdmission(async () => {
        // Complete admission needs a store that names its visible graphs, so the discovery reads them
        // with the registry facts in one query; the caller pays for the graph names it returns.
        const discovery = await this.discoverScopedContentGraphDiscovery(plan.policy.contextGraphId, reads.catalog);
        reads.materializationBudget?.consumeBytes(estimateMaterializedBytes(discovery.inventory));
        return execute(discovery);
      }, storeOptions(options));
    }
  }

  private async executeScoped(initialGraphScope: PreparedGraphScope,
    plan: ScopedQueryReadPlan, reads: StoreReadLane, variableContentGraphs: readonly string[], catalogReads: StoreReadLane,
    options: QueryOptions | undefined): Promise<QueryResult> {
    const { subGraphName, staticPrivateAllowList } = plan.policy;
    const allowedGraphs = await this.discoverLegacyRouteGraphs(plan, reads);
    const privateAllowList = plan.discovery.privatePartitions
      ? [...staticPrivateAllowList, ...(await this.discoverGraphScopedPrivateGraphs(plan.policy.contextGraphId, catalogReads, subGraphName))]
      : staticPrivateAllowList;
    const explicitAllowedGraphs = [...allowedGraphs, ...privateAllowList];
    const named = plan.discovery.contentPrefixes.length > 0 ? explicitGraphTargets(initialGraphScope) : null;
    if (named) {
      await this.compareExplicitGraphMembership('legacy route', named, explicitAllowedGraphs, options,
        async listing => [...(await this.discoverLegacyRouteGraphs(plan, listing)), ...privateAllowList]);
    }
    assertExplicitGraphIrisAllowed(initialGraphScope, explicitAllowedGraphs);
    const variableAllowedGraphs = [...new Set([...explicitAllowedGraphs, ...variableContentGraphs])];
    const datasetGraphs = this.sparqlEngine === 'oxigraph' && requiresHeldGraphDataset(initialGraphScope)
      ? await heldGraphDataset(variableAllowedGraphs, new Set([...plan.policy.staticContentGraphs,
        ...plan.policy.metaAllowList, ...staticPrivateAllowList]), catalogReads, options?.signal) : variableAllowedGraphs;
    // Explicit IRIs retain static route authority; only opted-in variables gain
    // classified same-CG content selected for this caller and sub-graph.
    const routedScope = prepareCallerGraphAssignments(this.sparqlEngine, requireGraphScopeRewrite(constrainGraphVariablesToAllowedSet(initialGraphScope,
      datasetGraphs, { boundByDataset: boundByGraphDataset(this.sparqlEngine, initialGraphScope, datasetGraphs) })));
    const resolve = (target: { root: string; family: 'data' | 'shared-memory' }) => resolveLegacyRouteScope(
      routedScope, { ...target, discover: prefix => this.discoverGraphsByPrefix(prefix, reads),
        fallbackPolicy: plan.fallbackPolicy, engine: this.sparqlEngine, authorizedDatasetGraphs: datasetGraphs, heldGraphs: this.sparqlEngine === 'oxigraph' ? new Set(datasetGraphs) : undefined });
    const route = plan.policy.execution;
    if (datasetGraphs.length === 0) return emptyResultForSparql(initialGraphScope.source);
    if (route.kind === 'combined') {
      const dataScope = await resolve(route.data);
      const sharedScope = await resolve(route.sharedMemory);
      const dataResult = await this.execCallerQuery(dataScope, reads);
      const smResult = await this.execCallerQuery(sharedScope, reads);
      return mergeSharedMemoryAndDataResults(dataResult, smResult);
    }
    return this.execWithExclusions(await resolve(route.target), reads, plan.excludedGraphPrefixes);
  }

  /** The legacy route's graphs: its static graphs and the listed graphs under its content prefixes. */
  private async discoverLegacyRouteGraphs(plan: ScopedQueryReadPlan, reads: StoreReadLane): Promise<string[]> {
    const partitions = new Map<string, string[]>();
    for (const { root, prefix } of plan.discovery.contentPrefixes) {
      partitions.set(root, await this.discoverGraphsByPrefix(prefix, reads));
    }
    return selectLegacyScopedRouteGraphs(plan.policy, partitions);
  }

  /**
   * Counting mode: the enumeration decides. Beside it, the route's own graph rule
   * judges the named graphs over a catalog of just those the store holds, which
   * it finds by looking each one up instead of listing a prefix. The check's reads
   * are not charged to the caller's budget, so the check cannot change an answer,
   * and they carry the caller's signal, so its abort ends them.
   */
  private compareExplicitGraphMembership(route: string, named: readonly string[], enumerated: readonly string[],
    options: QueryOptions | undefined, collect: (listing: StoreReadLane, catalog: StoreReadLane) => Promise<readonly string[]>): Promise<void> {
    const visible = this.store.graphEnumerationVisibility?.bind(this.store);
    const reads = createStoreReadLane(this.store, { ...storeOptions(options),
      maxResponseBytes: QUERY_CATALOG_MAX_RESPONSE_BYTES, maxLiteralHydrationBytes: QUERY_CATALOG_MAX_RESPONSE_BYTES });
    const signal = options?.signal;
    return this.explicitGraphMembership.compare(route, named, enumerated, () => signal?.aborted
      // A caller that has already aborted starts no lookup.
      ? Promise.reject(callerAbortReason(signal))
      : raceAgainstCallerAbort(collect(laneOverNamedGraphs(named, reads, visible), reads), signal), signal);
  }

  private async execWithExclusions(scope: PreparedGraphScope, reads: StoreReadLane, excludedGraphPrefixes: readonly string[] = []): Promise<QueryResult> {
    const result = await this.execAndNormalize(scope, reads);
    return excludedGraphPrefixes.length && result.bindings.length > 0
      ? this.filterExcludedGraphs(result, excludedGraphPrefixes) : result;
  }

  /**
   * Remove bindings that contain values matching excluded graph URI prefixes.
   * This prevents private CG data from leaking into unscoped queries.
   */
  private filterExcludedGraphs(result: QueryResult, prefixes: readonly string[]): QueryResult {
    const filtered = result.bindings.filter((binding) => {
      for (const value of Object.values(binding)) {
        if (typeof value !== 'string') continue;
        // Strip surrounding angle brackets or quotes from URIs
        const clean = value.replace(/^[<"]|[>"]$/g, '');
        for (const prefix of prefixes) {
          if (clean.startsWith(prefix)) return false;
        }
      }
      return true;
    });
    return { ...result, bindings: filtered };
  }

  /** A view query: per asset, or merged from its scope's read graph, which is checked again after the read. */
  private async queryView(
    scope: PreparedGraphScope,
    options: QueryOptions & { contextGraphId: string; view: GetView },
    reads: StoreReadLane,
    catalogReads: StoreReadLane,
  ): Promise<QueryResult> {
    const { view, contextGraphId } = options;
    const sampled = (options as SampleReadOptions)[SAMPLED_MERGED_PLAN];
    let plan = sampled ?? planViewDataset(view, contextGraphId, options, this.readGraphs);
    for (let attempt = 1; plan.kind === 'merged'; attempt += 1) {
      const result = await this.queryMergedView(scope, plan, options, reads, catalogReads, attempt > 1);
      if (result && this.readGraphs && isViewDatasetPlanCurrent(plan, this.readGraphs)) {
        this.offerViewSemanticsSample(scope, options);
        return { ...result, semantics: 'merged' };
      }
      // The read graph, or the member graphs its GRAPH portions read, changed while the query ran:
      // its answer is dropped and the query planned once more. A sample's answer is only dropped.
      if (sampled || attempt === 2) throw new ViewNotReadyError();
      plan = planViewDataset(view, contextGraphId, options, this.readGraphs);
    }
    const result = await this.queryWithView(scope, view, contextGraphId, options, reads, catalogReads);
    this.offerViewSemanticsSample(scope, options);
    return result;
  }

  /** Offer an answered view query to the semantic-delta sampler, when it could be answered merged. */
  private offerViewSemanticsSample(scope: PreparedGraphScope, options: QueryOptions & { contextGraphId: string; view: GetView }): void {
    const { viewSemanticsDelta: sampler, readGraphs } = this;
    // The sampler's own reads are not offered again.
    if (!sampler || !readGraphs || options.source === VIEW_SEMANTICS_DELTA_SOURCE) return;
    const plan = mergedViewDatasetPlan(options.view, options.contextGraphId, options, readGraphs);
    if (!plan) return;
    // The caller's request is over: its budget does not carry over, and the sampler gives each read its own signal.
    const sampleOptions: QueryOptions = {
      ...options, materializationBudget: undefined, source: VIEW_SEMANTICS_DELTA_SOURCE, priority: 'background',
    };
    sampler.offer({
      contextGraphId: options.contextGraphId, view: options.view, sparql: scope.source,
      // The merged read keeps the plan the sample was offered with, also where requests are not answered merged yet.
      run: (semantics, signal) => this.query(scope.source, semantics === 'merged'
        ? { ...sampleOptions, semantics, signal, [SAMPLED_MERGED_PLAN]: plan } as SampleReadOptions : { ...sampleOptions, semantics, signal }),
      isCurrent: () => isViewDatasetPlanCurrent(plan, readGraphs),
      withWriteLock: readGraphs.withWriteLock ? work => readGraphs.withWriteLock!(plan.readGraph, work) : undefined,
    });
  }

  /** What sampled view queries of these context graphs (or all) would have answered merged. Shapes only, never values. */
  viewSemanticsDeltaReport(contextGraphIds?: readonly string[]): ViewSemanticsDeltaSummary[] {
    return this.viewSemanticsDelta?.report(contextGraphIds) ?? [];
  }

  /**
   * A merged view query: the read graph is its default graph. GRAPH portions read the graphs
   * the per-asset route would, as named graphs, with explicit graph IRIs checked and graph
   * variables constrained as there; patterns outside GRAPH may stand beside them. `undefined`
   * when its member graphs changed while it ran. A request may keep the first listing of a prefix
   * for its other reads, so the listing after the read, and the one before a retry, go through the
   * catalog lane, which always reads.
   */
  private async queryMergedView(
    scope: PreparedGraphScope,
    plan: MergedViewDatasetPlan,
    options: QueryOptions & { contextGraphId: string; view: GetView },
    reads: StoreReadLane,
    catalogReads: StoreReadLane,
    retry = false,
  ): Promise<QueryResult | undefined> {
    if (!scope.hasGraphClause) return this.execAndNormalize(withMergedViewDataset(scope, plan.readGraph, []), reads);
    // As on the per-asset route, a store other than Oxigraph cannot combine DESCRIBE with a GRAPH clause.
    if (scope.operation === 'DESCRIBE' && this.sparqlEngine !== 'oxigraph') {
      throw new ScopedQueryViolationError('DESCRIBE cannot be combined with a GRAPH clause on this store');
    }
    const { authorized, held: graphs } = await this.resolveViewGraphSet(
      options.view, options.contextGraphId, options, retry ? catalogReads : reads, catalogReads, requiresHeldGraphDataset(scope));
    assertExplicitGraphIrisAllowed(scope, authorized);
    // Preserve native GRAPH rows within the held dataset; isolate caller assignments where needed.
    const constrained = prepareCallerGraphAssignments(this.sparqlEngine, requireGraphScopeRewrite(constrainGraphVariablesToAllowedSet(scope, graphs,
      { boundByDataset: boundByGraphDataset(this.sparqlEngine, scope, graphs), allowDefaultGraphPatterns: true })));
    const bound = needsCallerGraphBinding(constrained, this.sparqlEngine)
      && (this.sparqlEngine !== 'oxigraph' || callerGraphBranchesFit(constrained, graphs))
      ? transitionGraphScope(constrained, bindCallerGraphsBeforeRead(constrained, graphs).source) : constrained;
    const result = await this.execAndNormalize(withMergedViewDataset(bound, plan.readGraph, graphs), reads);
    // A new member graph reaches the read graph as it is written, and the named graphs only when
    // they are listed again: the answer stands while the member graphs are those it read.
    const after = await this.resolveViewGraphSet(options.view, options.contextGraphId, options, catalogReads, catalogReads, requiresHeldGraphDataset(scope));
    return sameGraphs(graphs, after.held) ? result : undefined;
  }

  /** The graphs a view reads per asset: its families, sub-graph fan-out and per-cgId graphs, without child context graphs. */
  private async resolveViewGraphSet(
    view: GetView,
    contextGraphId: string,
    options: QueryOptions,
    reads: StoreReadLane,
    catalogReads: StoreReadLane,
    requireHeld: boolean,
  ): Promise<{ authorized: string[]; held: string[] }> {
    const facts = await this.readViewRoutingFacts(view, contextGraphId, options, catalogReads);
    const fixed = new Set<string>();
    const authorized = await this.collectViewGraphs(view, contextGraphId, options, facts, reads, catalogReads, fixed);
    const held = this.sparqlEngine === 'oxigraph' && requireHeld ? await heldGraphDataset(authorized, fixed, catalogReads, options.signal) : authorized;
    return { authorized, held };
  }

  /**
   * The registry facts a view's graphs depend on, read once per request: whether
   * the view fans out over registered sub-graphs, those sub-graphs, and the KA
   * number of a by-name working-memory read.
   */
  private async readViewRoutingFacts(
    view: GetView,
    contextGraphId: string,
    options: QueryOptions,
    catalogReads: StoreReadLane,
  ): Promise<ViewRoutingFacts> {
    const fanOut = !options.subGraphName && !options.verifiedGraph
      && !(view === 'working-memory' && options.assertionName);
    const subGraphs = fanOut ? await readRegisteredViewSubGraphs(contextGraphId, catalogReads.query) : [];
    // Uniform layout (rc.17): a by-name working-memory read must target the per-KA
    // graph `…/_working_memory/{addr}/{number}` the data was written to. Resolve the
    // KA number from the `dkg:kaId` stamped on the lifecycle URN in `_meta` and pass
    // it to resolveViewGraphs; without it the read falls back to the (empty) legacy
    // name-keyed graph and returns nothing for newly created assertions.
    let kaNumber: bigint | undefined;
    if (view === 'working-memory' && options.assertionName && options.agentAddress) {
      kaNumber = await this.resolveWorkingMemoryKaNumber(
        contextGraphId,
        options.agentAddress,
        options.assertionName,
        catalogReads,
        options.subGraphName,
      );
    }
    return { fanOut, subGraphs, kaNumber };
  }

  /**
   * A view's graphs: its fixed graphs, and the graphs `reads` lists under its
   * prefixes. Graphs of a registered child context graph are left out. That fence
   * is read after the listing, so a child registered meanwhile is left out too.
   */
  private async collectViewGraphs(
    view: GetView,
    contextGraphId: string,
    options: QueryOptions,
    { fanOut, subGraphs, kaNumber }: ViewRoutingFacts,
    reads: StoreReadLane,
    catalogReads: StoreReadLane,
    fixedGraphs?: Set<string>,
  ): Promise<string[]> {
    const resolution = resolveViewGraphs(view, contextGraphId, {
      agentAddress: options.agentAddress,
      agentAddressAliases: options.agentAddressAliases,
      verifiedGraph: options.verifiedGraph,
      assertionName: options.assertionName,
      kaNumber,
      // GH #184 — scope the view to a named sub-graph when requested.
      subGraphName: options.subGraphName,
      // Back-compat: accept the legacy `_minTrust` underscore form for a
      // deprecation window. See QueryOptions._minTrust.
      minTrust: options.minTrust ?? options._minTrust,
    });

    const allGraphs = [...resolution.graphs];
    for (const graph of resolution.graphs) fixedGraphs?.add(graph);

    for (const prefix of resolution.graphPrefixes) {
      const discovered = await this.discoverGraphsByPrefix(prefix, reads);
      allGraphs.push(...discovered);
    }

    // A by-name WM read is pinned to one assertion root to avoid sibling leaks,
    // but named-graph draft content is stored under child graphs of that exact
    // root. Include only the selected assertion's scoped child family.
    if (view === 'working-memory' && options.assertionName) {
      for (const rootGraph of resolution.graphs) {
        allGraphs.push(...(await this.discoverGraphsByPrefix(
          `${rootGraph}${ASSERTION_NAMED_GRAPH_PREFIX}`,
          reads,
        )));
      }
    }

    // GH #675 — a view read WITHOUT an explicit subGraphName must also include
    // data that lives in registered sub-graphs. The uniform layout stores those
    // at `…/{sub}/{slug}/…`, which the context-graph-root prefix never matches,
    // so they were silently excluded. Fan out across registered sub-graphs and
    // add each one's per-layer partitions. (A by-name WM read is already pinned
    // to a single graph, so skip the fan-out there.)
    // Codex #1132 review: also skip the fan-out for a single-graph
    // `verifiedGraph` VM read — it is already pinned to one graph (like a
    // by-name WM read); fanning out would broaden it across every sub-graph's
    // VM partition and return unrelated rows.
    if (fanOut) {
      for (const sub of subGraphs) {
        const subResolution = resolveViewGraphs(view, contextGraphId, {
          agentAddress: options.agentAddress,
          subGraphName: sub,
        });
        allGraphs.push(...subResolution.graphs);
        for (const graph of subResolution.graphs) fixedGraphs?.add(graph);
        for (const prefix of subResolution.graphPrefixes) {
          allGraphs.push(...(await this.discoverGraphsByPrefix(prefix, reads)));
        }
      }
    }

    // GH #1098 — include the per-cgId VM data graph(s) `<cg>/context/<onChainId>`.
    // Chain-driven VM reconcile (and any per-cgId-only materialisation — e.g. a
    // peer that subscribed BEFORE publish and recovered via the reconcile sweep,
    // which writes confirmed data into the per-cgId graph WITHOUT the root-label
    // dual-write copy) lands confirmed data ONLY in `<cg>/context/<id>`. The base
    // `verifiable-memory` resolution above only reads the root content graph +
    // `_verifiable_memory/*`, so that data was invisible to a VM read (the
    // observable symptom of #1098: a pre-subscribed peer never "saw" the
    // published KA even though it had materialised it). Union the per-cgId DATA
    // graphs (resolved from the store, so no subscription state is needed) into
    // the allow-set for an unscoped VM read.
    if (view === 'verifiable-memory' && !options.verifiedGraph && !options.subGraphName) {
      allGraphs.push(...(await this.discoverContextGraphPerCgIdDataGraphs(
        contextGraphId,
        reads,
      )));
    }

    // Parent authorization never grants access to a registered child context graph.
    const children = await readChildContextGraphAuthority(contextGraphId, catalogReads.query);
    return [...new Set(allGraphs)].filter(graph => !isKnownChildContextGraphPartition(graph, children));
  }

  /**
   * Execute a SPARQL query scoped to a declared V10 state view.
   */
  private async queryWithView(
    initialScope: PreparedGraphScope,
    view: GetView,
    contextGraphId: string,
    options: QueryOptions,
    reads: StoreReadLane,
    catalogReads: StoreReadLane,
  ): Promise<QueryResult> {
    const sparql = initialScope.source;
    const facts = await this.readViewRoutingFacts(view, contextGraphId, options, catalogReads);
    const fixedGraphs = new Set<string>();
    const allGraphs = await this.collectViewGraphs(view, contextGraphId, options, facts, reads, catalogReads, fixedGraphs);
    const named = explicitGraphTargets(initialScope);
    if (named) {
      // Both sides share the registry facts; each reads the child fence after its own listing.
      await this.compareExplicitGraphMembership(`${view} view`, named, allGraphs, options,
        (listing, catalog) => this.collectViewGraphs(view, contextGraphId, options, facts, listing, catalog));
    }

    // The scope meter counts the graphs this view routes per asset.
    reportRoutedGraphs(allGraphs);
    if (allGraphs.length === 0) {
      // PR #239 / r17-2: a zero-graph resolution (e.g. a `verifiable-memory`
      // query with `minTrust=Endorsed` on a context graph that has not
      // been populated with any `/_verifiable_memory/*` sub-graphs yet) must
      // still respect the requested query form. Returning `{ bindings: [] }`
      // for an ASK would look like a SELECT result and break clients that
      // rely on ASK's boolean binding; CONSTRUCT/DESCRIBE must carry
      // `quads: []`. Delegate to the shared kind-aware empty-result helper.
      return emptyResultForSparql(sparql);
    }

    assertExplicitGraphIrisAllowed(initialScope, allGraphs);
    const datasetGraphs = this.sparqlEngine === 'oxigraph' && requiresHeldGraphDataset(initialScope) ? await heldGraphDataset(allGraphs, fixedGraphs, catalogReads, options.signal) : allGraphs;
    if (datasetGraphs.length === 0) return emptyResultForSparql(sparql);
    const constrainedScope = requireGraphScopeRewrite(
      constrainGraphVariablesToAllowedSet(initialScope, datasetGraphs, { boundByDataset: boundByGraphDataset(this.sparqlEngine, initialScope, datasetGraphs) }),
    );

    // Spec §14 trust-gradient filter — only enforced on verifiable-memory
    // where on-chain-anchored trust metadata is expected to live.
    // When `minTrust` (or legacy `_minTrust`) is set, rewrite the query so
    // every subject matched by the user's pattern MUST carry an explicit
    // `http://dkg.io/ontology/trustLevel` literal whose integer value is
    // ≥ minTrust. Subjects with no trust metadata are rejected.
    //
    // previously, when `injectMinTrustFilter()` could not
    // safely rewrite the query (e.g. explicit GRAPH, non-BGP first
    // clause, multi-subject WHERE), we silently ran the ORIGINAL
    // unfiltered SPARQL. That turned the trust threshold into a no-op in
    // exactly the shapes most likely to span sensitive data, and a caller
    // had no signal that their threshold was being ignored. Now the
    // rewriter MUST succeed or we fail closed — returning an empty result
    // is the correct behaviour for "no subject meets the trust threshold"
    // when we cannot prove the threshold was applied.
    let effectiveScope = constrainedScope;
    const effectiveMinTrust = options.minTrust ?? options._minTrust;
    // `SelfAttested` (0) is the floor and means no trust filter is needed.
    // Endorsed and above require explicit writer-side trust metadata.
    if (
      view === 'verifiable-memory' &&
      effectiveMinTrust !== undefined &&
      effectiveMinTrust > TrustLevel.SelfAttested
    ) {
      const rewritten = injectMinTrustFilter(constrainedScope, effectiveMinTrust);
      if (rewritten.kind === 'unsupported') {
        console.warn(
          `[DKGQueryEngine] minTrust=${effectiveMinTrust} requested for a query shape ` +
            `injectMinTrustFilter cannot safely rewrite; returning empty result (fail-closed)`,
        );
        // Preserve the query form so CONSTRUCT/DESCRIBE callers see
        // `{ bindings: [], quads: [] }` rather than a shapeless deny, and
        // ASK callers see `{ bindings: [{ result: 'false' }] }`.
        return emptyResultForSparql(constrainedScope.source);
      }
      effectiveScope = transitionGraphScope(constrainedScope, rewritten.value);
    }
    // Normalize caller graph assignments after the trust rewrite.
    effectiveScope = prepareCallerGraphAssignments(this.sparqlEngine, effectiveScope);

    // A catalog can opt into a single WM dataset so joins may span KAs.
    // Resolution above still selects only this Context Graph and agent's WM.
    // Explicit GRAPH queries retain their existing allow-set enforcement.
    if (
      view === 'working-memory' &&
      options.includeContextGraphPartitions === true &&
      !effectiveScope.hasGraphClause
    ) {
      return this.execAndNormalize(
        requireGraphScopeRewrite(mergeDefaultGraphDataset(effectiveScope, datasetGraphs)),
        reads,
      );
    }

    if (datasetGraphs.length === 1) {
      return this.execAndNormalize(
        requireGraphScopeRewrite(rewriteSingleGraph(effectiveScope, datasetGraphs[0], this.sparqlEngine)),
        reads,
      );
    }

    if (view === 'verifiable-memory') {
      const rewritten = rewriteGraphSet(
        effectiveScope,
        datasetGraphs,
        'deduplicated-values-union',
        this.sparqlEngine,
      );
      if (rewritten.kind === 'ready') {
        return this.execAndNormalize(rewritten.value, reads);
      }
    }

    return this.queryMultipleGraphs(effectiveScope, datasetGraphs, reads);
  }

  private async queryMultipleGraphs(
    scope: PreparedGraphScope,
    graphs: string[],
    reads: StoreReadLane,
  ): Promise<QueryResult> {
    const sparql = scope.source;
    if (graphs.length === 0) return { bindings: [] };
    const oneGraph = (graph: string) => requireGraphScopeRewrite(rewriteSingleGraph(scope, graph, this.sparqlEngine));
    if (graphs.length === 1) {
      return this.execAndNormalize(oneGraph(graphs[0]), reads);
    }
    // Prefer a single `VALUES ?g { … } GRAPH ?g { … }` query: it scopes the
    // read to the named-graph set as ONE basic graph pattern iterated over a
    // table, instead of one `{ GRAPH <g> { … } }` UNION branch per graph. A
    // per-graph UNION over the ~1.4k SWM graphs of a large public context
    // graph builds a ~1.4k-branch UnionNode that makes the oxigraph-server
    // planner blow up and drop the socket ("fetch failed", issue #1596); the
    // VALUES form plans in constant depth. LIMIT/ORDER BY/DISTINCT/aggregate
    // semantics are preserved because those modifiers stay in the outer query
    // around the injected block.
    const graphSetRewrite = rewriteGraphSet(scope, graphs, 'values-union', this.sparqlEngine);
    if (graphSetRewrite.kind === 'ready') {
      return this.execAndNormalize(graphSetRewrite.value, reads);
    }
    // Residual shapes the graph-set policy declines (an inner top-level
    // UNION or no locatable WHERE block) keep
    // the original union / per-graph fallback so the #789 form-aware
    // cross-graph merge below is preserved unchanged.
    // Fallback: the inner body contains a UNION so we cannot safely wrap
    // in a single query without either crashing Blazegraph (nested
    // UnionNode) or leaking a helper variable. Run per-graph and merge
    // results in a FORM-AWARE way (Codex review on #789): flattening
    // every form into `bindings` silently corrupts CONSTRUCT/DESCRIBE
    // (drops `quads`), ASK (drops the boolean), and SELECT result sets
    // (concatenation can't honour cross-graph LIMIT/ORDER BY/DISTINCT/
    // aggregates). This path is rare (a user UNION over a multi-graph
    // view), but it must not return the wrong shape.
    const form = detectSparqlQueryForm(sparql);

    if (form === 'CONSTRUCT' || form === 'DESCRIBE') {
      // Graph-shaped results: the correct cross-graph merge is the union
      // of the per-graph triple sets (deduped — the same triple can be
      // constructed from multiple source graphs).
      const merged: Quad[] = [];
      for (const g of graphs) {
        const r = await this.execAndNormalize(oneGraph(g), reads);
        if (r.quads) merged.push(...r.quads);
      }
      return { bindings: [], quads: dedupeQuads(merged) };
    }

    if (form === 'ASK') {
      // Boolean result: true iff the pattern matches in ANY graph.
      // Short-circuit on the first positive graph.
      for (const g of graphs) {
        const r = await this.execAndNormalize(oneGraph(g), reads);
        if (r.bindings[0]?.result === 'true') {
          return { bindings: [{ result: 'true' }] };
        }
      }
      return { bindings: [{ result: 'false' }] };
    }

    // SELECT (and UNKNOWN, which validateReadOnlySparql should already
    // have rejected upstream). Per-graph concatenation is only correct
    // when there are NO solution-set modifiers — DISTINCT/ORDER BY/
    // LIMIT/OFFSET/GROUP BY/HAVING/aggregates all operate over the full
    // solution set and cannot be reconstructed from per-graph slices.
    // Rather than silently return duplicate / mis-ordered / over-limit
    // rows, reject the unsupported shape explicitly so the caller gets a
    // clear error instead of wrong data.
    if (hasCrossGraphUnsafeModifier(scope)) {
      throw new ScopedQueryViolationError(
        'Multi-graph query combines an inner UNION with a solution-set ' +
          'modifier (DISTINCT/ORDER BY/LIMIT/OFFSET/GROUP BY/aggregate). ' +
          'This shape cannot be evaluated across graphs without corrupting ' +
          'the modifier semantics. Scope the query to a single graph (pass ' +
          'contextGraphId) or remove the inner UNION.',
      );
    }
    const all: Record<string, string>[] = [];
    for (const g of graphs) {
      const r = await this.execAndNormalize(oneGraph(g), reads);
      all.push(...r.bindings);
    }
    return { bindings: all };
  }

  private async discoverGraphsByPrefix(
    prefix: string,
    reads: StoreReadLane,
  ): Promise<string[]> {
    const allGraphs = await reads.listGraphsByPrefix(prefix);
    return filterRouteGraphsByPrefix(allGraphs, prefix);
  }

  /**
   * GH #1098 — discover the per-cgId VM DATA graphs `<cg>/context/<onChainId>`
   * for a context graph. Chain-reconciled / per-cgId-only publishes materialise
   * confirmed VM content here rather than in the root content graph. We keep
   * ONLY the bare `<cg>/context/<id>` data graphs: `discoverGraphsByPrefix`
   * already drops `/_meta` + `/staging/`, and the extra `!rest.includes('/')`
   * guard excludes any nested per-cgId sub-partition (`…/context/<id>/_private`,
   * `…/context/<id>/_shared_memory`, …) so a VM content read never pulls
   * private/SWM rows.
   */
  private async discoverContextGraphPerCgIdDataGraphs(
    contextGraphId: string,
    reads: StoreReadLane,
  ): Promise<string[]> {
    const base = `did:dkg:context-graph:${contextGraphId}/context/`;
    const discovered = await this.discoverGraphsByPrefix(base, reads);
    return discovered.filter((g) => {
      const rest = g.slice(base.length);
      return rest.length > 0 && !rest.includes('/');
    });
  }

  /**
   * Resolve only the immutable private graphs referenced by valid current V2
   * metadata in this exact context graph. The broad `/_private/` prefix also
   * contains mutable WM drafts, so prefix-enumerating it would let an
   * `includePrivate` query cross the draft/finalized boundary. Deriving each
   * graph from the canonical UAL + assertion version keeps the allow-list
   * fail-closed and makes GRAPH-variable discovery work for rootless KAs.
   */
  private async discoverGraphScopedPrivateGraphs(
    contextGraphId: string,
    reads: StoreReadLane,
    subGraphName?: string,
  ): Promise<string[]> {
    const metaGraph = contextGraphMetaUri(contextGraphId);
    const subGraphClause = subGraphName
      ? `?ual <http://dkg.io/ontology/subGraphName> "${escapeSparqlLiteral(subGraphName)}" .`
      : `FILTER NOT EXISTS { ?ual <http://dkg.io/ontology/subGraphName> ?_subGraphName . }`;
    const result = await reads.query(
      `SELECT DISTINCT ?ual ?scopeVersion ?kaUal ?assertionVersion ?assertionGraph ?privateCount WHERE {
        GRAPH <${assertSafeIri(metaGraph)}> {
          ?ual <http://dkg.io/ontology/contentScopeVersion> ?scopeVersion ;
               <http://dkg.io/ontology/kaUal> ?kaUal ;
               <http://dkg.io/ontology/assertionVersion> ?assertionVersion ;
               <http://dkg.io/ontology/assertionGraph> ?assertionGraph ;
               <http://dkg.io/ontology/privateTripleCount> ?privateCount ;
               <http://dkg.io/ontology/status> ?status .
          FILTER(?status IN ("confirmed", "tentative"))
          ${subGraphClause}
        }
      }`,
    );
    if (result.type !== 'bindings') return [];

    const privateRoot = subGraphName
      ? contextGraphSubGraphPrivateUri(contextGraphId, subGraphName)
      : contextGraphPrivateUri(contextGraphId);
    const graphs = new Set<string>();
    for (const row of result.bindings) {
      const ual = row['ual'];
      const metadataUal = row['kaUal'];
      const assertionGraph = row['assertionGraph'];
      const scopeVersion = parseCanonicalIntegerBinding(row['scopeVersion']);
      const assertionVersion = parseCanonicalIntegerBinding(row['assertionVersion']);
      const privateCount = parseCanonicalIntegerBinding(row['privateCount']);
      if (
        !ual
        || metadataUal !== ual
        || !assertionGraph
        || scopeVersion !== BigInt(GRAPH_KA_CONTENT_SCOPE_VERSION)
        || assertionVersion === undefined
        || assertionVersion < 1n
        || privateCount === undefined
        || privateCount < 1n
      ) {
        continue;
      }
      try {
        const scope = createGraphKnowledgeAssetScope(ual, assertionVersion);
        const expectedPublicGraph = knowledgeAssetLayerGraphUri(
          contextGraphId,
          MemoryLayer.VerifiableMemory,
          scope,
          subGraphName,
        );
        if (assertionGraph !== expectedPublicGraph) continue;
        graphs.add(assertSafeIri(
          `${privateRoot}/${scope.agentAddress}/${scope.kaNumber}/assertions/${scope.assertionVersion}`,
        ));
      } catch {
        // Invalid or non-canonical metadata never widens the private allow-list.
      }
    }
    return [...graphs];
  }

  /**
   * Resolve a WM assertion's allocated KA number (`dkg:kaId`) off its lifecycle URN
   * in `_meta`, for single-graph by-name reads under the uniform layout. Returns
   * `undefined` for an unallocated draft (legacy name-keyed graph fallback). Mirrors
   * the publisher's `resolveKaNumber`.
   */
  private async resolveWorkingMemoryKaNumber(
    contextGraphId: string,
    agentAddress: string,
    assertionName: string,
    reads: StoreReadLane,
    subGraphName?: string,
  ): Promise<bigint | undefined> {
    // Mirror the writer (`assertionFinalize`): the `dkg:kaId` stamp lives in the
    // ROOT `_meta` graph, but keyed by the SUB-GRAPH-AWARE lifecycle URN
    // (`urn:dkg:assertion:{cg}:{sub}:{addr}:{name}`). Omitting the sub-graph
    // segment here made every sub-graph by-name lookup miss (Codex on PR #1132).
    const urn = assertionLifecycleUri(contextGraphId, agentAddress, assertionName, subGraphName);
    const metaGraph = contextGraphMetaUri(contextGraphId);
    const res = await reads.query(
      `SELECT ?n WHERE { GRAPH <${metaGraph}> { <${urn}> <http://dkg.io/ontology/kaId> ?n } } LIMIT 1`,
    );
    if (res.type === 'bindings' && res.bindings.length > 0) {
      const m = res.bindings[0]['n']?.match(/(\d+)/);
      if (m) return BigInt(m[1]);
    }
    return undefined;
  }

  private async resolveScopedContentGraphDiscovery(
    contextGraphId: string,
    reads: QueryStoreReadContext,
  ): Promise<ScopedContentGraphDiscoverySnapshot> {
    const graphPrefix = `did:dkg:context-graph:${contextGraphId}`;
    const discovery = await this.scopedContentGraphDiscoveryMemo.get({
      contextKey: contextGraphId,
      laneKey: reads.shared.cacheKey,
      graphPrefix,
      signal: reads.signal,
      // The caller pays for the graph names the discovery returns, read by a prefix listing or
      // with the registry facts in one query; the registry and authority answers stay node work.
      load: async () => {
        const { snapshot } = await reads.shared.measure(discoveryReads =>
          this.discoverScopedContentGraphDiscovery(contextGraphId, discoveryReads));
        return { snapshot, byteCount: estimateMaterializedBytes(snapshot.inventory) };
      },
    });
    return reads.shared.replay(discovery);
  }

  private async discoverScopedContentGraphDiscovery(
    contextGraphId: string,
    reads: StoreReadLane,
  ): Promise<ScopedContentGraphDiscoverySnapshot> {
    const visible = this.store.graphEnumerationVisibility;
    // A filtered wrapper enumerates first, so authority fences observe child
    // registrations that occurred during enumeration. Complete visibility uses
    // one catalog query for inventory and authority under the same admission.
    const filteredInventory = visible ? undefined
      : await reads.listGraphsByPrefix(contextGraphDataUri(contextGraphId));
    const catalog = await readScopedContentGraphCatalog(contextGraphId, reads.query, Boolean(visible));
    const inventory = (visible
      ? [...catalog.graphs].filter(graph => visible.call(this.store, graph))
      : filteredInventory!).filter(graph =>
        // Canonical root VM partitions retain the legacy read-both contract.
        graph.startsWith(`${contextGraphDataUri(contextGraphId)}/_verifiable_memory/`)
        || !isKnownChildContextGraphPartition(graph, catalog.childContextGraphs));
    const partitions: ContentPartition[] = [];
    for (const graph of inventory) {
      const partition = classifyScopedContentGraph(graph, contextGraphId,
        catalog.subGraphs, catalog.assertionGraphs, catalog.childContextGraphs);
      if (partition) partitions.push(partition);
    }
    return { inventory, partitions };
  }

  /**
   * Execute CALLER-derived SPARQL and mark a store rejection with provenance.
   *
   * GH#1758 — every caller-derived store execution must go through here.
   * Engine-generated queries (access checks, graph resolution, metadata scans)
   * deliberately do NOT, so the HTTP boundary can answer 400 for a malformed
   * caller query without blaming the caller when the configured backend
   * rejects an internal one.
   *
   * Only 400/422 are translated: 401/403/404/429 and 5xx mean the store
   * rejected US and stay server faults (PR #2330 review).
   */
  private async execCallerQuery(scope: PreparedGraphScope, reads: StoreReadLane) {
    const sparql = materializePreparedSparql(scope.prepared);
    const endRead = startRoutedRead();
    try {
      return await reads.query(sparql, scope.hasDatasetClause);
    } catch (err) {
      if (err instanceof StoreResponseTooLargeError) throw new QueryResultTooLargeError(err);
      if (isSparqlHttpResponseError(err) && MALFORMED_CALLER_QUERY_STATUSES.has(err.status)) {
        throw new CallerSparqlRejectedError(err.message, err.status, { cause: err });
      }
      throw err;
    } finally {
      endRead?.();
    }
  }

  private async execAndNormalize(
    scope: PreparedGraphScope,
    reads: StoreReadLane,
  ): Promise<QueryResult> {
    const result = await this.execCallerQuery(scope, reads);

    if (result.type === 'bindings') {
      if (result.bindings.length === 0) {
        const empty = emptyResultForSparql(scope.source);
        if (empty.quads !== undefined) return empty;
      }
      return { bindings: result.bindings };
    }
    if (result.type === 'quads') {
      return { bindings: [], quads: result.quads };
    }
    if (result.type === 'boolean') {
      return { bindings: [{ result: String(result.value) }] };
    }
    return { bindings: [] };
  }

  async resolveKA(ual: string): Promise<ResolvedLegacyKnowledgeAsset> {
    const resolved = await this.resolveKnowledgeAsset(ual);
    if (resolved.contentScopeVersion === GRAPH_KA_CONTENT_SCOPE_VERSION) {
      throw new Error(
        'Graph-scoped Knowledge Assets do not have root entities; use resolveKnowledgeAsset()',
      );
    }
    return resolved;
  }

  async resolveKnowledgeAsset(ual: string): Promise<ResolvedKnowledgeAsset> {
    const safeUal = assertSafeIri(ual);
    const resolved = await resolveGraphScopedOrLegacyMetadata(
      this.store,
      safeUal,
      () => this.resolveLegacyRootScopedKA(safeUal),
      { source: 'query.resolveKnowledgeAsset.metadata' },
    );
    if (resolved.kind === 'graph') {
      return this.resolveGraphScopedKA(safeUal, resolved.metadata);
    }
    if (resolved.kind === 'legacy') return resolved.metadata;
    throw new Error(`KA not found for UAL: ${safeUal}`);
  }

  private async resolveGraphScopedKA(
    ual: string,
    metadata: ParsedGraphKnowledgeAssetMetadata,
  ): Promise<ResolvedGraphKnowledgeAsset> {
    const expectedGraph = metadata.assertionGraph;

    let quads: Quad[];
    try {
      quads = await readExactGraphPaged(this.store, expectedGraph, {
        expectedQuadCount: metadata.publicTripleCount,
        queryOptions: { source: 'query.resolveKnowledgeAsset' },
      });
    } catch (error) {
      if (error instanceof ExactGraphReadError && error.code === 'QUAD_COUNT_MISMATCH') {
        throw new Error(
          `Graph-scoped KA ${ual} graph integrity mismatch: metadata declares ` +
            `${metadata.publicTripleCount} public triples, found ${error.actual ?? 'an unknown count'}`,
        );
      }
      throw error;
    }
    if (quads.length !== metadata.publicTripleCount) {
      throw new Error(
        `Graph-scoped KA ${ual} graph integrity mismatch: metadata declares ${metadata.publicTripleCount} public triples, found ${quads.length}`,
      );
    }

    return {
      ual: metadata.scope.ual,
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      assertionVersion: metadata.scope.assertionVersion,
      assertionGraph: expectedGraph,
      rootEntities: [],
      contextGraphId: metadata.contextGraphId,
      quads,
    };
  }

  private async resolveLegacyRootScopedKA(
    ual: string,
  ): Promise<ResolvedLegacyKnowledgeAsset> {
    // Existing V10 metadata can use either token-row + partOf membership or
    // the collapsed UAL-subject rootEntity form. This path is read-only.
    const metaResult = await this.store.query(
      buildLegacyKnowledgeAssetMetadataQuery(ual),
    );

    if (metaResult.type !== 'bindings' || metaResult.bindings.length === 0) {
      throw new Error(`KA not found for UAL: ${ual}`);
    }

    const rootEntities = [
      ...new Set(
        metaResult.bindings
          .map((row) => row['rootEntity'])
          .filter((root): root is string => typeof root === 'string' && root.length > 0),
      ),
    ];
    if (rootEntities.length === 0) {
      throw new Error(`KA not found for UAL: ${ual}`);
    }
    const rootEntity = rootEntities[0] as string;
    const contextGraphUris = [
      ...new Set(
        metaResult.bindings
          .map((row) => row['ctxGraph'])
          .filter((value): value is string => typeof value === 'string' && value.length > 0),
      ),
    ];
    if (contextGraphUris.length !== 1) {
      throw new Error(`Legacy KA ${ual} has ambiguous contextGraph metadata`);
    }
    const contextGraphPrefix = 'did:dkg:context-graph:';
    const contextGraphUri = contextGraphUris[0] as string;
    if (!contextGraphUri.startsWith(contextGraphPrefix)) {
      throw new Error(`Legacy KA ${ual} has invalid contextGraph metadata`);
    }
    const contextGraphId = contextGraphUri.slice(contextGraphPrefix.length);
    const sgNameRaw = metaResult.bindings[0]?.['sgName'];
    const subGraphName = sgNameRaw
      ? rdfLiteralBody(sgNameRaw, { anySuffix: true }) ?? sgNameRaw
      : undefined;

    const dataGraph = subGraphName
      ? contextGraphSubGraphUri(contextGraphId, subGraphName)
      : contextGraphDataUri(contextGraphId);

    const rootFilter = rootEntities
      .map(
        (root) =>
          `(?s = <${assertSafeIri(root)}> || STRSTARTS(STR(?s), "${escapeSparqlLiteral(root)}/.well-known/genid/"))`,
      )
      .join(' || ');

    const dataResult = await this.store.query(
      `SELECT ?s ?p ?o WHERE {
        GRAPH <${assertSafeIri(dataGraph)}> {
          ?s ?p ?o .
          FILTER(${rootFilter})
        }
      }`,
    );

    const quads: Quad[] =
      dataResult.type === 'bindings'
        ? dataResult.bindings.map((row) => ({
            subject: row['s'],
            predicate: row['p'],
            object: row['o'],
            graph: dataGraph,
          }))
        : [];

    return {
      ual,
      contentScopeVersion: 1,
      rootEntity,
      rootEntities,
      contextGraphId,
      quads,
    };
  }
  /**
   * Execute a query across all locally-stored context graphs.
   */
  async queryAllContextGraphs(sparql: string): Promise<QueryResult> {
    const contextGraphIds = await this.graphManager.listContextGraphs();
    const allBindings: Array<Record<string, string>> = [];

    for (const contextGraphId of contextGraphIds) {
      const result = await this.query(sparql, { contextGraphId });
      allBindings.push(...result.bindings);
    }

    return { bindings: allBindings };
  }

}

function parseCanonicalIntegerBinding(value: string | undefined): bigint | undefined {
  const lexical = stripSparqlLiteralValue(value);
  if (!/^(?:0|[1-9][0-9]*)$/.test(lexical)) return undefined;
  try {
    return BigInt(lexical);
  } catch {
    return undefined;
  }
}

function mergeSharedMemoryAndDataResults(
  dataResult: StoreQueryResult,
  smResult: StoreQueryResult,
): QueryResult {
  if (dataResult.type === 'quads' || smResult.type === 'quads') {
    const mergedQuads = dedupeQuads([
      ...(dataResult.type === 'quads' ? dataResult.quads : []),
      ...(smResult.type === 'quads' ? smResult.quads : []),
    ]);
    return { bindings: [], quads: mergedQuads };
  }

  if (dataResult.type === 'boolean' || smResult.type === 'boolean') {
    const value = (dataResult.type === 'boolean' ? dataResult.value : false)
      || (smResult.type === 'boolean' ? smResult.value : false);
    return { bindings: [{ result: String(value) }] };
  }

  const mergedBindings = dedupeBindings([
    ...(dataResult.type === 'bindings' ? dataResult.bindings : []),
    ...(smResult.type === 'bindings' ? smResult.bindings : []),
  ]);
  return { bindings: mergedBindings };
}

function dedupeBindings(
  bindings: Array<Record<string, string>>,
): Array<Record<string, string>> {
  const seen = new Set<string>();
  const out: Array<Record<string, string>> = [];
  for (const row of bindings) {
    const key = bindingKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

function bindingKey(row: Record<string, string>): string {
  const entries = Object.entries(row).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

function dedupeQuads(quads: Quad[]): Quad[] {
  const seen = new Set<string>();
  const out: Quad[] = [];
  for (const q of quads) {
    const key = `${q.subject}\u0000${q.predicate}\u0000${q.object}\u0000${q.graph}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(q);
  }
  return out;
}

/**
 * True when a SELECT carries a solution-set modifier whose semantics
 * cannot be reconstructed from per-graph result slices: DISTINCT,
 * ORDER BY, LIMIT, OFFSET, GROUP BY, HAVING, or an aggregate function
 * in the projection. Used by the per-graph multi-graph fallback (the
 * inner-UNION case in `queryMultipleGraphs`) to reject shapes that
 * would otherwise return duplicate / mis-ordered / over-limit rows.
 *
 * Consume the canonical prepared token stream so active UCHAR spellings are
 * decoded exactly as they will be for execution while strings, comments, and
 * IRI bodies remain opaque. The aggregate check is intentionally broad — any
 * standard aggregate invalidates naive concatenation because per-graph
 * partial aggregates cannot be combined post-hoc.
 */
function hasCrossGraphUnsafeModifier(scope: PreparedGraphScope): boolean {
  const tokens = scope.prepared.tokens;
  const singleWordModifiers = new Set(['DISTINCT', 'HAVING', 'LIMIT', 'OFFSET']);
  const aggregates = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'SAMPLE', 'GROUP_CONCAT']);
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token?.kind !== 'word') continue;
    if (singleWordModifiers.has(token.upper)) return true;
    const next = tokens[index + 1];
    if (
      (token.upper === 'ORDER' || token.upper === 'GROUP')
      && next?.kind === 'word'
      && next.upper === 'BY'
    ) return true;
    if (
      aggregates.has(token.upper)
      && next?.kind === 'symbol'
      && next.logicalValue === '('
    ) return true;
  }
  return false;
}

/** Route visibility is derived from inventory, independently of content authority. */
function filterRouteGraphsByPrefix(graphs: readonly string[], prefix: string): string[] {
  return graphs.filter(g => g.startsWith(prefix) && !g.includes('/_meta') && !g.includes('/staging/'));
}
