// SPDX-License-Identifier: Apache-2.0

/**
 * Which context graph owns a stored graph name.
 *
 * The graphs of a context graph are stored under `did:dkg:context-graph:<id>`, and a sub-graph adds
 * its name as one more path segment. An id may contain "/" too, so `<a>/<b>` can be the id of one
 * context graph and the sub-graph `<b>` of another. One rule decides, for every read and write:
 * **a stored name belongs to the context graph with the longest matching id that this node keeps.**
 *
 * An id with a segment that starts with "_" names a partition of the shorter id (`<id>/_private`), so
 * it owns nothing while a shorter id is kept too. No new id may have such a segment
 * (`validateNewContextGraphId`).
 *
 * Nothing here reads the store: callers pass what the node knows in memory.
 */

const CONTEXT_GRAPH_IRI_PREFIX = 'did:dkg:context-graph:';
const WALLET_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** Whether this node keeps a context graph with exactly this id. Must answer from memory. */
export type KeepsContextGraphId = (contextGraphId: string) => boolean;

/**
 * The id of the kept context graph that owns a stored name (an id, or an id followed by a
 * sub-graph or partition path), or `undefined` when no kept id matches. A graph IRI is accepted too.
 */
export function owningContextGraphId(storedName: string, keeps: KeepsContextGraphId): string | undefined {
  const name = storedName.startsWith(CONTEXT_GRAPH_IRI_PREFIX) && !keeps(storedName)
    ? storedName.slice(CONTEXT_GRAPH_IRI_PREFIX.length) : storedName;
  let owner: string | undefined;
  for (let end = name.indexOf('/'); ; end = name.indexOf('/', end + 1)) {
    const id = end < 0 ? name : name.slice(0, end);
    // Past the first partition segment, a longer id only names a part of the owner found so far.
    if (owner !== undefined && id.startsWith('_', id.lastIndexOf('/') + 1)) return owner;
    if (id.length > 0 && keeps(id)) owner = id;
    if (end < 0) return owner;
  }
}

/**
 * The other context graph that owns `<contextGraphId>/<subGraphName>`, or `undefined` when the name
 * is the context graph's own sub-graph (also when this node keeps neither).
 */
export function foreignSubGraphOwner(
  contextGraphId: string,
  subGraphName: string | null | undefined,
  keeps: KeepsContextGraphId,
): string | undefined {
  if (!subGraphName) return undefined;
  const owner = owningContextGraphId(`${contextGraphId}/${subGraphName}`, keeps);
  // An owner shorter than the context graph itself says nothing about its sub-graph.
  return owner !== undefined && owner.length > contextGraphId.length ? owner : undefined;
}

export interface ContextGraphNameOverlap {
  /** The kept context graph whose stored names the new id would share. */
  readonly keptId: string;
  /** `inside`: the new id lies under the kept one. `around`: the kept id lies under the new one. */
  readonly relation: 'inside' | 'around';
}

/**
 * The kept context graph whose stored names a new id would share, in either direction. An id that is
 * kept already overlaps nothing: it stays what it is.
 */
export function overlappingContextGraph(
  newContextGraphId: string,
  keptIds: Iterable<string>,
  keeps: KeepsContextGraphId,
): ContextGraphNameOverlap | undefined {
  if (keeps(newContextGraphId)) return undefined;
  const owner = owningContextGraphId(newContextGraphId, keeps);
  if (owner !== undefined) return { keptId: owner, relation: 'inside' };
  const prefix = `${newContextGraphId}/`;
  for (const keptId of keptIds) {
    if (keptId.startsWith(prefix) && keeps(keptId)) return { keptId, relation: 'around' };
  }
  return undefined;
}

/** Whether an id is just a wallet address: the namespace that wallet's ids `<address>/<name>` start with. */
export function isWalletNamespaceId(contextGraphId: string): boolean {
  return WALLET_ADDRESS.test(contextGraphId);
}
