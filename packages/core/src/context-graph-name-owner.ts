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
 * (`validateNewContextGraphId`). The same holds for an id that reaches into a draft or a numbered part
 * of the shorter id ({@link storedPartStart}).
 *
 * Nothing here reads the store: callers pass what the node knows in memory.
 */

const CONTEXT_GRAPH_IRI_PREFIX = 'did:dkg:context-graph:';
const WALLET_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** The words, beside those that start with "_", that a context graph's own stored names use after its id. */
const STORED_NAME_WORDS: ReadonlySet<string> = new Set(['assertion', 'context', 'draft']);

/** Whether a path segment is one that stored names use for a part of a context graph, never for a sub-graph. */
export function isStoredNameWord(segment: string): boolean {
  return segment.startsWith('_') || STORED_NAME_WORDS.has(segment);
}

const STORED_PART = /\/(?:assertion\/(?:0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{46,})\/.|context\/[0-9]+(?:\/|$))/;

/**
 * Where the draft (`/assertion/<agent>/<name>`) or numbered part (`/context/<n>`) of a context graph
 * begins in a stored name, or -1. The id or sub-graph that it is a part of ends there.
 */
export function storedPartStart(name: string): number {
  return name.search(STORED_PART);
}

/** Whether this node keeps a context graph with exactly this id. Must answer from memory. */
export type KeepsContextGraphId = (contextGraphId: string) => boolean;

/**
 * The id of the kept context graph that owns a stored name (an id, or an id followed by a
 * sub-graph or partition path), or `undefined` when no kept id matches. A graph IRI is accepted too.
 */
export function owningContextGraphId(storedName: string, keeps: KeepsContextGraphId): string | undefined {
  const name = storedName.startsWith(CONTEXT_GRAPH_IRI_PREFIX) && !keeps(storedName)
    ? storedName.slice(CONTEXT_GRAPH_IRI_PREFIX.length) : storedName;
  const part = storedPartStart(name);
  let owner: string | undefined;
  for (let end = name.indexOf('/'); ; end = name.indexOf('/', end + 1)) {
    const id = end < 0 ? name : name.slice(0, end);
    // Past the first partition segment, a longer id only names a part of the owner found so far.
    if (owner !== undefined && ((part >= 0 && id.length > part) || id.startsWith('_', id.lastIndexOf('/') + 1))) return owner;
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

/** Whether an id is just a wallet address: the namespace that wallet's ids `<address>/<name>` start with. */
export function isWalletNamespaceId(contextGraphId: string): boolean {
  return WALLET_ADDRESS.test(contextGraphId);
}
