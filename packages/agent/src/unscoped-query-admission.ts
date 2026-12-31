// SPDX-License-Identifier: Apache-2.0

import {
  contextGraphDataGraphUri,
  DKG_ONTOLOGY,
  parseContextGraphUri,
  SYSTEM_CONTEXT_GRAPHS,
  UNSCOPED_QUERY_DENIED_CODE,
  UNSCOPED_QUERY_DENIED_MESSAGE,
  UNSCOPED_QUERY_UNCHECKED_MESSAGE,
} from '@origintrail-official/dkg-core';
import { GraphManager, storeLaneInflightLimit, type TripleStore } from '@origintrail-official/dkg-storage';
import { QUERY_CATALOG_MAX_RESPONSE_BYTES, readWithinCatalogLimit, type QueryResult } from '@origintrail-official/dkg-query';
import { isBoundedOperationTimeoutError, runBoundedOperation } from './bounded-operation.js';
import {
  CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE_CODE,
  type UnavailableContextGraphReadAuthorityDecision,
} from './context-graph-read-authority.js';
import { strip } from './dkg-agent-utils.js';
import { everyWithConcurrency } from './map-with-concurrency.js';

export const UNSCOPED_QUERY_ADMISSION_TIMEOUT_MS = 5_000;

/**
 * No candidate refused the caller, but the read authority of at least one could not answer. It carries
 * the code a query that names the graph fails with. The caller named none, so neither does this error;
 * `unscoped` tells the daemon to answer with the sentence for such a query.
 */
export class UnscopedReadAuthorityUnavailableError extends Error {
  readonly code = CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE_CODE;
  readonly retryable = true;
  readonly unscoped = true;
  readonly source: string;
  readonly reason: string;
  readonly dependency: UnavailableContextGraphReadAuthorityDecision['dependency'];
  readonly detailCode?: UnavailableContextGraphReadAuthorityDecision['detailCode'];

  constructor(
    decision: Pick<UnavailableContextGraphReadAuthorityDecision, 'reason' | 'dependency' | 'detailCode'> & { source: string },
    options?: ErrorOptions,
  ) {
    super(
      `${UNSCOPED_QUERY_UNCHECKED_MESSAGE} (${decision.source}/${decision.reason}/${decision.dependency})`,
      options,
    );
    this.name = 'UnscopedReadAuthorityUnavailableError';
    this.source = decision.source;
    this.reason = decision.reason;
    this.dependency = decision.dependency;
    if (decision.detailCode !== undefined) this.detailCode = decision.detailCode;
  }
}

/** The empty result of a denied unscoped query, with the reason; a query that names a graph never gets one. */
export function withUnscopedDenial(empty: QueryResult): QueryResult {
  return { ...empty, denied: { code: UNSCOPED_QUERY_DENIED_CODE, message: UNSCOPED_QUERY_DENIED_MESSAGE } };
}

export interface UnscopedQueryAdmissionDependencies {
  store: TripleStore;
  knownContextGraphIds: Iterable<string>;
  canReadContextGraph: (id: string, signal: AbortSignal) => Promise<boolean>;
  prepareReadChecks?: (
    ids: readonly string[],
    signal: AbortSignal,
  ) => Promise<UnscopedQueryAdmissionDependencies['canReadContextGraph']>;
}

/**
 * Arbitrary unscoped SPARQL is safe only when every possible stored owner is
 * readable. Discover the complete candidate set before checking the
 * same read authority used for scoped queries; metadata alone grants nothing.
 * These reads are node work: the node's limits bound them, and they are not
 * charged to the caller. Resolves `false` only when a candidate refuses the
 * caller; throws {@link UnscopedReadAuthorityUnavailableError} when none does
 * but one cannot be checked, or the time runs out.
 */
export async function canReadUnscopedQuery(
  deps: UnscopedQueryAdmissionDependencies,
  opts: { signal?: AbortSignal } = {},
): Promise<boolean> {
  return runBoundedOperation(async (signal) => {
    signal.throwIfAborted();
    const ontologyGraph = contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);
    const [result, storedIds] = await Promise.all([
      readWithinCatalogLimit(() => deps.store.query(
        `SELECT ?cg WHERE {
          GRAPH <${ontologyGraph}> {
            ?cg <${DKG_ONTOLOGY.DKG_ACCESS_POLICY}> "private"
          }
        }`,
        {
          source: 'agent.query.privateGraphAccessPolicy',
          signal,
          maxResponseBytes: QUERY_CATALOG_MAX_RESPONSE_BYTES,
        },
      )),
      new GraphManager(deps.store).listStoredContextGraphOwnerCandidates({ signal }),
    ]);
    signal.throwIfAborted();
    if (result.type !== 'bindings') {
      throw new Error('Cannot authorize unscoped query: invalid access-policy discovery result');
    }

    const candidates = new Set<string>();
    const addCandidate = (id: string) => {
      signal.throwIfAborted();
      candidates.add(id);
    };
    for (const row of result.bindings) {
      const cgUri = row['cg'];
      const id = cgUri ? parseContextGraphUri(strip(cgUri)) : undefined;
      if (id === undefined) {
        throw new Error('Cannot authorize unscoped query: unrecognized explicit private Context Graph');
      }
      addCandidate(id);
    }
    for (const id of deps.knownContextGraphIds) addCandidate(id);
    signal.throwIfAborted();
    for (const id of storedIds) {
      addCandidate(id);
    }
    signal.throwIfAborted();

    const ids = [...candidates];
    // Preparation can share a complete fenced registration read and local
    // metadata discovery across ordinary KA partitions. It never truncates
    // owners or caches permission decisions beyond this admission request.
    const canRead = deps.prepareReadChecks
      ? await deps.prepareReadChecks(ids, signal)
      : deps.canReadContextGraph;
    signal.throwIfAborted();
    const readWidth = Math.min(4, storeLaneInflightLimit(deps.store) ?? 4);
    const unavailable: UnscopedReadAuthorityUnavailableError[] = [];
    const readable = await everyWithConcurrency(ids, readWidth, async (id, _index, readSignal) => {
      readSignal.throwIfAborted();
      const allowed = await canRead(id, readSignal).catch((error: unknown) => {
        if (!(error instanceof UnscopedReadAuthorityUnavailableError)) throw error;
        // Keep checking: a candidate that refuses the caller outweighs one that cannot be checked.
        unavailable.push(error);
        return true;
      });
      readSignal.throwIfAborted();
      return allowed;
    }, signal);
    if (readable && unavailable.length > 0) throw unavailable[0];
    return readable;
  }, {
    timeoutMs: UNSCOPED_QUERY_ADMISSION_TIMEOUT_MS,
    label: 'Unscoped query admission; specify contextGraphId to limit the dataset',
    signal: opts.signal,
  }).catch((error: unknown) => {
    if (!isBoundedOperationTimeoutError(error)) throw error;
    throw new UnscopedReadAuthorityUnavailableError(
      { source: 'unscoped-query', reason: 'admission-timeout', dependency: 'unknown' }, { cause: error },
    );
  });
}

