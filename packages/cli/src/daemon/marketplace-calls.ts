// SPDX-License-Identifier: Apache-2.0

/**
 * The daemon's call services (OT-RFC-27): saved queries of the node's query
 * catalogs, each sold per call (the marketplace package's calls.ts), run by
 * the node on the graph's Verifiable Memory.
 *
 * - **What can be sold.** A saved query whose IRI its fields compute to, a
 *   SELECT, run on Verifiable Memory, of a graph that the chain says is
 *   public, or that is private and that the chain says the node's own default
 *   identity owns now: both read from one finalized snapshot of the graph its
 *   id is registered as, never as local metadata says, which can lag a
 *   transfer. A graph whose access or owner the chain does not say is not sold.
 * - **Pinned.** The catalog is read when the seller loads and at each tick
 *   (`describe`); a call runs the definition read then, whatever the catalog
 *   holds meanwhile. Whether the graph may be sold is checked again at each
 *   run, a repeat's too: one whose owner or policy changed since runs nothing.
 * - **A call** runs the query with the buyer's values, rendered by type, as
 *   the node itself, on the graph's (and its subgraph's) Verifiable Memory
 *   alone: the engine's view admits no Working or Shared Working Memory, no
 *   private partition and no other graph, and a `GRAPH` naming one is
 *   refused. A read the graph's access refuses is an error, never an empty
 *   answer that would be signed and billed. The store reads no more than the
 *   service's bytes allow, and an output over them is refused as too large,
 *   not taken as a failure to retry.
 */
import { isQueryResultTooLargeError, type DKGAgent } from '@origintrail-official/dkg-agent';
import { analyzeSparqlOperation } from '@origintrail-official/dkg-core';
import { decodeQueryCatalogBindings, prepareQueryCatalogExecution, type QueryCatalogItem } from '@origintrail-official/dkg-core/query-catalog';
import { CallRefused, isCanonicalDefinition, type CallBackend, type CatalogQueryDefinition, type CatalogQueryInputs } from '@origintrail-official/dkg-marketplace';
import { readContextGraphQueryCatalogBindings } from './query-catalog-service.js';

/** A saved query a call service sells: its graph and its IRI. */
export interface CatalogQueryTerms {
  contextGraphId: string;
  query: string;
}

/**
 * A catalog's slug as written, from the form its IRI escapes it in: unescaped once, and only when escaping it again
 * gives that form back, so a slug read already unescaped stays as it is.
 */
function catalogSlugOf(escaped: string): string {
  try {
    const slug = decodeURIComponent(escaped);
    return encodeURIComponent(slug) === escaped ? slug : escaped;
  } catch {
    return escaped;
  }
}

/** A saved query, as the catalog decodes it, as what a call service sells; `null` for one run on another view. */
export function callDefinitionOfItem(contextGraphId: string, item: QueryCatalogItem): CatalogQueryDefinition | null {
  if (item.view !== undefined && item.view !== 'verifiable-memory') return null;
  return {
    kind: 'catalog-query', contextGraphId, queryIri: item.queryIri, subGraph: item.subGraph, catalogSlug: catalogSlugOf(item.catalogSlug), name: item.name,
    ...(item.description !== undefined ? { description: item.description } : {}), sparql: item.sparql,
    ...(item.resultColumn !== undefined ? { resultColumn: item.resultColumn } : {}), rank: item.rank, parameters: item.parameters,
    ...(item.view !== undefined ? { view: 'verifiable-memory' as const } : {}),
  };
}

/** Whether a saved query's SPARQL is a SELECT: its placeholders, which stand for terms, read as terms. */
export function isSelectTemplate(sparql: string): boolean {
  const operation = analyzeSparqlOperation(sparql.replace(/\{\{[A-Za-z][A-Za-z0-9_]*\}\}/g, (placeholder) => '0'.repeat(placeholder.length))).operation;
  return operation.kind === 'read' && operation.form === 'SELECT';
}

/**
 * Whether the node may sell queries of a graph: a public one, or a private one its own default identity owns now, as
 * one finalized snapshot of the graph its id is registered as says. Never as the agent's policy cache says: its keys
 * mix slot numbers with local names, so a local graph named "42" could pass as public slot 42.
 */
export async function graphSellable(node: DKGAgent, contextGraphId: string, signal?: AbortSignal): Promise<boolean> {
  const access = await node.getContextGraphOnChainAccess(contextGraphId, { signal });
  if (access?.accessPolicy === 0) return true;
  const self = node.getDefaultAgentAddress();
  return access?.accessPolicy === 1 && access.owner !== undefined && self !== undefined && access.owner === self.toLowerCase();
}

/** A call service's backend for a saved query of the node's catalog (the module comment). */
export function catalogQueryBackend(node: DKGAgent, terms: CatalogQueryTerms): CallBackend {
  return {
    async describe(signal) {
      if (!(await graphSellable(node, terms.contextGraphId, signal))) return null;
      const rows = await readContextGraphQueryCatalogBindings(node, terms.contextGraphId, {
        callerAgentAddress: node.getDefaultAgentAddress(), priority: 'background', source: 'marketplace.call-service.catalog', signal,
      });
      const item = decodeQueryCatalogBindings(rows, { contextGraphId: terms.contextGraphId }).find((i) => i.queryIri === terms.query);
      const definition = item ? callDefinitionOfItem(terms.contextGraphId, item) : null;
      return definition && isCanonicalDefinition(definition) && isSelectTemplate(definition.sparql) ? definition : null;
    },
    async run(definition, inputs, limits) {
      if (definition.kind !== 'catalog-query') throw new Error('this backend runs saved queries only');
      // The graph may still be sold, as when its definition was read: one whose owner or policy changed since is not.
      // A repeat's too: a saved query's repeat runs the query again, where an operation's reads its record.
      if (!(await graphSellable(node, definition.contextGraphId, limits.signal))) throw new Error(`${definition.contextGraphId} is no longer a graph this node may sell`);
      const execution = prepareQueryCatalogExecution(definition, inputs as CatalogQueryInputs);
      const self = node.getDefaultAgentAddress();
      let result;
      try {
        result = await node.query(execution.sparql, {
          contextGraphId: definition.contextGraphId,
          ...(execution.subGraphName ? { subGraphName: execution.subGraphName } : {}),
          view: 'verifiable-memory',
          semantics: 'per-asset',
          accessDenied: 'error',
          ...(self ? { callerAgentAddress: self } : {}),
          maxResponseBytes: limits.maxResultBytes,
          priority: 'background',
          source: 'marketplace.call-service',
          signal: limits.signal,
        });
      } catch (err) {
        // The agent's public error, or a store's response over the bytes that reached it as it was: retried, it would be again.
        if (isQueryResultTooLargeError(err) || (err as { code?: unknown }).code === 'STORE_RESPONSE_TOO_LARGE') {
          throw new CallRefused('ResultTooLarge', 'the output is over the bytes the service allows');
        }
        throw err;
      }
      return { bindings: result.bindings };
    },
  };
}
