// SPDX-License-Identifier: Apache-2.0
import { assertSafeIri, contextGraphMetaUri, sparqlString, validateSubGraphName } from '@origintrail-official/dkg-core';
import { resolveGraphScopedOrLegacyMetadata, type TripleStore } from '@origintrail-official/dkg-storage';
import { stripLiteral } from './dkg-agent-utils.js';

const DKG_NS = 'http://dkg.io/ontology/';

/**
 * Resolve the exact graph namespace from canonical graph-scoped metadata.
 * A named assertion stores its namespace in the root metadata graph, so this
 * stays exact and does not enumerate workspace operations or subgraphs.
 *
 * The chain knows no sub-graph names, and the canonical lookup answers only for
 * context graphs that this node has declared. Without its answer, the name that
 * this node itself recorded when it authenticated the copy is used. It only says
 * where to look: identity, graph, root and content are still checked there.
 *
 * `null` means that the metadata is ambiguous, invalid or cannot be read.
 */
export async function resolveExactChainReconcileInput<
  T extends { contextGraphId: string; ual: string; subGraphName?: string },
>(
  store: TripleStore,
  input: T,
  warn: (message: string) => void,
): Promise<T | null> {
  if (input.subGraphName !== undefined) return input;
  try {
    const rootMetaGraph = contextGraphMetaUri(input.contextGraphId);
    const named = await store.query(
      `SELECT ?lifecycle ?subGraphName ?copySubGraphName WHERE { GRAPH <${assertSafeIri(rootMetaGraph)}> {
        { ?lifecycle <${DKG_NS}reservedUal> ${sparqlString(input.ual)} .
          OPTIONAL { ?lifecycle <${DKG_NS}subGraphName> ?subGraphName } }
        UNION { <${assertSafeIri(input.ual)}> <${DKG_NS}authenticatedSubGraphName> ?copySubGraphName }
      } }`,
      { source: 'agent.finalization.resolveExactLifecycleNamespace' },
    );
    if (named.type !== 'bindings') {
      warn(`Chain-reconcile: lifecycle metadata query for ${input.ual} returned no bindings`);
      return null;
    }
    const distinct = (field: string) => new Set(
      named.bindings
        .map((binding) => stripLiteral(binding[field] ?? '').trim())
        .filter((value) => value.length > 0),
    );
    if (named.bindings.some((binding) => binding['lifecycle'] !== undefined)) {
      const lifecycleSubjects = distinct('lifecycle');
      const subGraphNames = distinct('subGraphName');
      if (lifecycleSubjects.size !== 1 || subGraphNames.size > 1) {
        warn(`Chain-reconcile: lifecycle metadata for ${input.ual} is ambiguous`);
        return null;
      }
      const [subGraphName] = subGraphNames;
      if (subGraphName === undefined) return input;
      if (!validateSubGraphName(subGraphName).valid) {
        warn(`Chain-reconcile: lifecycle metadata for ${input.ual} has an invalid sub-graph name`);
        return null;
      }
      return { ...input, subGraphName };
    }

    const resolved = await resolveGraphScopedOrLegacyMetadata(
      store,
      input.ual,
      async () => null,
      { source: 'agent.finalization.resolveExactNamespace' },
    );
    if (resolved.kind !== 'graph') {
      const [copySubGraphName, ...others] = distinct('copySubGraphName');
      return copySubGraphName !== undefined && others.length === 0 && validateSubGraphName(copySubGraphName).valid
        ? { ...input, subGraphName: copySubGraphName }
        : input;
    }
    if (resolved.metadata.contextGraphId !== input.contextGraphId) {
      warn(`Chain-reconcile: graph-scoped metadata for ${input.ual} belongs to a different Context Graph`);
      return null;
    }
    return resolved.metadata.subGraphName === undefined
      ? input
      : { ...input, subGraphName: resolved.metadata.subGraphName };
  } catch (error) {
    warn(`Chain-reconcile: exact metadata for ${input.ual} is invalid: `
      + `${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
