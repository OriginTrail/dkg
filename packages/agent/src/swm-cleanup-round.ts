// SPDX-License-Identifier: Apache-2.0

/**
 * One round of the clean-up of shared memory: which Context Graphs it looks at,
 * in which order, and when it ends. What it removes is in swm-expiry.ts.
 *
 * A graph that fails is noted, and the round goes on with the next one. Several
 * failures in a row mean that the store is busy: the round ends, and the next
 * one begins with the graphs that this one did not get to. Graphs that failed
 * come last, so that they never keep the others from their turn.
 */

import {
  Logger, contextGraphMetaUri, contextGraphWorkspaceMetaGraphUri, createOperationContext, validateSubGraphName, type OperationContext,
} from '@origintrail-official/dkg-core';
import { GraphManager, type TripleStore } from '@origintrail-official/dkg-storage';
import type { DKGAgent } from './dkg-agent.js';
import { hasOnlyEndedPublishes, runningPublishes } from './late-publish-record.js';
import { expiredOperationsInUse, readOpenPublishes, type OpenPublishes } from './open-publish-retention.js';
import { expireListedCopiesV1, rememberRemovedSharesV1 } from './internal/listed-copy-expiry.js';
import { storageAckNotRetainedFilters } from './storage-ack-retention.js';
import { resolveVmReconcilerEnabled } from './sync/sync-switches.js';
import { SWM_CLEANUP_RUN_LIMIT, removeExpiredSwmOperations, type SwmExpiryScope } from './swm-expiry.js';

/** So many graphs that fail one after the other end the round. */
const FAILURES_IN_A_ROW = 3;

/** For what is said at the debug level only. */
const details = new Logger('SwmCleanup');

export interface SwmCleanupInput {
  readonly agent: DKGAgent;
  readonly log: Pick<Logger, 'info' | 'warn'>;
  readonly isCore: boolean;
  /** As configured. A Core without it does not ask the chain about the copies it signed for. */
  readonly vmReconcilerEnabled: boolean | undefined;
  readonly writeLocks: Map<string, Promise<void>>;
  readonly ownedEntities: SwmExpiryScope['ownedEntities'];
  /** How long a share lives. */
  readonly ttlMs: number;
  /** How long a copy this core signed for is kept when nothing can tell that its publish never landed. */
  readonly ackRetentionMs: number;
  /** Operations listed in one request. */
  readonly batchSize: number;
}

interface Round extends SwmCleanupInput {
  readonly ctx: OperationContext;
  readonly cutoff: string;
  readonly retentionCutoffIso: string;
  readonly ledgerReady: boolean;
  /** Read once per round, before the first listing; again while that fails. */
  open?: OpenPublishes;
  removed: number;
  /** By graph, the assets whose copy in the root of the graph was removed. */
  readonly gone: Map<string, Set<string>>;
  /** A node with a long backlog works it off over several runs. */
  budget: number;
  moreWaiting: boolean;
}

/** Per agent, what its last round left: graphs without a turn, the longest wait first, and graphs that failed. */
const leftByAgent = new WeakMap<DKGAgent, { readonly waiting: readonly string[]; readonly failed: ReadonlySet<string> }>();

/** Returns the number of operations removed. Never throws. */
export async function runSwmCleanupRound(input: SwmCleanupInput): Promise<number> {
  const { agent, log } = input;
  const ctx = createOperationContext('share');
  const now = Date.now();
  let round: Round | undefined;
  const failures: Array<{ readonly graph: string; readonly error: unknown }> = [];
  const warnFailed = (error: unknown, more = '') => log.warn(ctx,
    `SWM cleanup failed after removing ${round?.removed ?? 0} expired operation(s): ${error instanceof Error ? error.message : String(error)}${more}`);

  try {
    round = {
      ...input, ctx,
      cutoff: new Date(now - input.ttlMs).toISOString(),
      // StorageACK copies this core signed and still owes to VM outlive the
      // TTL (see storage-ack-retention.ts).
      retentionCutoffIso: new Date(now - Math.max(input.ttlMs, input.ackRetentionMs)).toISOString(),
      // A core grandfathers its pre-ledger ACK copies before anything can
      // expire; until that succeeds every `storage-ack-` copy is kept.
      ledgerReady: !input.isCore || await agent.ensureStorageAckLedgerReady(),
      removed: 0, gone: new Map(), budget: SWM_CLEANUP_RUN_LIMIT, moreWaiting: false,
    };
    // ACK copies can sit in namespaces with no local Context Graph
    // declaration (a remap-flow `swmGraphId`); the ledger names them.
    const contextGraphs = [...new Set([
      ...await new GraphManager(agent.store).listContextGraphs(),
      ...await agent.listStorageAckLedgerNamespaces(),
    ])];

    const left = leftByAgent.get(agent);
    const place = new Map(left?.waiting.map((graph, n) => [graph, n]));
    const turn = (graph: string) => place.get(graph) ?? place.size + (left?.failed.has(graph) ? 1 : 0);
    contextGraphs.sort((a, b) => turn(a) - turn(b));
    const waiting = new Set(contextGraphs);
    let inARow = 0;
    for (const contextGraphId of contextGraphs) {
      if (inARow === FAILURES_IN_A_ROW || round.moreWaiting) break;
      waiting.delete(contextGraphId);
      try {
        await cleanContextGraph(round, contextGraphId);
        inARow = 0;
      } catch (error) {
        failures.push({ graph: contextGraphId, error });
        inARow += 1;
      }
    }
    // Also where the round ended at its bound: a graph that always has more must not keep the others from their turn.
    leftByAgent.set(agent, { waiting: [...waiting], failed: new Set(failures.map(({ graph }) => graph)) });

    // Not on a store that has just refused three graphs in a row.
    if (inARow < FAILURES_IN_A_ROW) await expireListedCopiesV1({ ...input, ctx, now, budget: round.budget, gone: round.gone });
    else rememberRemovedSharesV1(agent, round.gone, now);

    if (round.moreWaiting) {
      log.info(ctx, `SWM cleanup removed ${round.removed} expired operation(s) in this run; more are waiting and the next run goes on`);
    }
    if (failures.length > 0) {
      const open = failures.length + waiting.size;
      warnFailed(failures[0]!.error, contextGraphs.length === 1 ? ''
        : ` (first in "${failures[0]!.graph}"; ${failures.length} graph(s) failed, ${open} of ${contextGraphs.length} are left for the next run)`);
    } else if (round.removed === 0) {
      details.debug(ctx, `SWM cleanup: nothing to remove in ${contextGraphs.length} graph(s)`);
    }
  } catch (error) {
    warnFailed(error);
  }
  return round?.removed ?? 0;
}

async function cleanContextGraph(round: Round, contextGraphId: string): Promise<void> {
  const { agent, log, ctx } = round;
  const before = round.removed;
  round.open ??= await readOpenPublishes(agent.store, kaUal => hasOnlyEndedPublishes(agent, kaUal), message => log.warn(ctx, message));
  // Graph-scoped V2 operations and heads for sub-graph shares live in
  // per-subgraph `…/{subGraph}/_shared_memory_meta` graphs (see
  // GraphManager.sharedMemoryMetaUri), not only in the root
  // `…/_shared_memory_meta` bucket — expire every meta graph.
  for (const metaGraph of await listSharedMemoryMetaGraphs(agent.store, contextGraphId)) {
    await cleanMetaGraph(round, contextGraphId, metaGraph);
    if (round.moreWaiting) return;
  }
  if (round.removed > before) {
    log.info(ctx, `SWM cleanup for "${contextGraphId}": evicted ${round.removed - before} expired operation(s)`);
  }
}

async function cleanMetaGraph(round: Round, contextGraphId: string, metaGraph: string): Promise<void> {
  const { agent, log, ctx, cutoff, retentionCutoffIso, ledgerReady } = round;
  // The per-KA write lock the StorageACK handler and gossip apply
  // take is keyed by namespace, sub-graph and UAL.
  const namespacePrefix = `did:dkg:context-graph:${contextGraphId}/`;
  const metaRest = metaGraph.startsWith(namespacePrefix) ? metaGraph.slice(namespacePrefix.length) : '_shared_memory_meta';
  const subGraphName = metaRest === '_shared_memory_meta' ? undefined : metaRest.slice(0, -'/_shared_memory_meta'.length);
  const running = runningPublishes(agent);
  const storageAckNotRetained: SwmExpiryScope['storageAckNotRetained'] = (binding, opVar, tsVar, suffix) => storageAckNotRetainedFilters({
    // Graph-scoped KAs are confirmed in the root `_meta`, sub-graphs included.
    rootMetaGraph: contextGraphMetaUri(contextGraphId), metaGraph,
    binding, opVar, tsVar, suffix, retentionCutoffIso, ledgerReady,
    asksTheChain: round.isCore && resolveVmReconcilerEnabled(round.vmReconcilerEnabled),
  });
  const scope: SwmExpiryScope = {
    store: agent.store, writeLocks: round.writeLocks, ownedEntities: round.ownedEntities,
    contextGraphId, subGraphName, metaGraph, cutoff, storageAckNotRetained, running, hasOnlyEndedPublishes: kaUal => hasOnlyEndedPublishes(agent, kaUal),
    onCopyRemoved: subGraphName === undefined ? (kaUal) => {
      const gone = round.gone.get(contextGraphId);
      if (gone) gone.add(kaUal); else round.gone.set(contextGraphId, new Set([kaUal]));
    } : undefined,
  };
  // Operations this run has tried to remove here, and those the store listed again.
  const tried = new Set<string>();
  const stuck = new Set<string>();
  // Operations that an open publish needs, once something has expired here.
  let inUse: Set<string> | undefined;
  for (;;) {
    // Retained StorageACK copies are excluded inside the query, not
    // skipped in the loop: skipped rows would come back in every
    // batch and stall the no-progress guard below. Those that an open
    // publish needs come on top of the batch and are skipped: a query that
    // names thousands of them is more than the embedded store can take.
    const limit = round.batchSize + (inUse?.size ?? 0);
    const expiredOps = await agent.store.query(
      `SELECT DISTINCT ?op WHERE {
        GRAPH <${metaGraph}> {
          ?op <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://dkg.io/ontology/WorkspaceOperation> .
          ?op <http://dkg.io/ontology/publishedAt> ?ts .
          FILTER(?ts < "${cutoff}"^^<http://www.w3.org/2001/XMLSchema#dateTime>)
        }
        ${storageAckNotRetained('', '?op', '?ts', 'Expired')}
      } LIMIT ${limit}`,
      { source: 'agent.swmCleanup.expiredOperations' },
    );
    if (expiredOps.type !== 'bindings') throw new Error(`The expired shares of <${metaGraph}> cannot be listed`);
    if (expiredOps.bindings.length === 0) return;
    if (inUse === undefined) {
      const { shareOperationIds, assets } = round.open!;
      inUse = new Set(await expiredOperationsInUse(agent.store, metaGraph, cutoff, { shareOperationIds, assets: [...assets, ...running.keys()] }));
    }
    const needed = inUse;
    const listed = expiredOps.bindings.flatMap(({ op }) => (op && !needed.has(op) ? [op] : []));
    if (listed.length === 0) {
      if (expiredOps.bindings.length < limit) return;
      continue; // the first batch was all in use, and the next one is larger by these
    }
    const again = listed.filter((op) => tried.has(op) && !stuck.has(op));
    for (const op of again) stuck.add(op);
    round.removed -= again.length;
    const untried = listed.filter((op) => !tried.has(op));
    if (untried.length === 0) {
      log.warn(ctx, `SWM cleanup for "${metaGraph}" made no metadata-deletion progress; stopping this batch loop`);
      return;
    }
    if (round.budget <= 0) {
      round.moreWaiting = true;
      return;
    }
    const batch = untried.slice(0, Math.min(round.batchSize, round.budget));
    round.budget -= batch.length;
    for (const op of batch) tried.add(op);
    for (const op of await removeExpiredSwmOperations(scope, batch, (removed) => { round.removed += removed; })) inUse.add(op);
  }
}

async function listGraphsByPrefix(store: TripleStore, prefix: string): Promise<string[]> {
  return store.listGraphsByPrefix
    ? store.listGraphsByPrefix(prefix)
    : (await store.listGraphs()).filter((graph) => graph.startsWith(prefix));
}

/**
 * Enumerate every SWM meta graph of one context graph: the root
 * `…/_shared_memory_meta` bucket plus one `…/{subGraph}/_shared_memory_meta`
 * per sub-graph (graph-scoped V2 sub-graph shares store their operations and
 * heads there — see GraphManager.sharedMemoryMetaUri). Sub-graph names can
 * never start with `_` or contain `/` (validateSubGraphName), so protocol
 * families such as `…/_verifiable_memory/…` or `…/_shared_memory_snapshots/…`
 * can never be misread as a sub-graph meta graph.
 */
async function listSharedMemoryMetaGraphs(store: TripleStore, contextGraphId: string): Promise<string[]> {
  const rootMetaGraph = contextGraphWorkspaceMetaGraphUri(contextGraphId);
  const cgPrefix = `did:dkg:context-graph:${contextGraphId}/`;
  const metaSuffix = '/_shared_memory_meta';
  const metaGraphs = [rootMetaGraph];
  for (const graph of await listGraphsByPrefix(store, cgPrefix)) {
    if (graph === rootMetaGraph || !graph.endsWith(metaSuffix)) continue;
    const subGraphName = graph.slice(cgPrefix.length, graph.length - metaSuffix.length);
    if (!validateSubGraphName(subGraphName).valid) continue;
    metaGraphs.push(graph);
  }
  return metaGraphs;
}
