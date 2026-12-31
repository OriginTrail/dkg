// SPDX-License-Identifier: Apache-2.0

/** Assertion graphs remembered at once, over all context graphs. */
export const VERIFIED_CONTENT_MAX_GRAPHS = 20_000;
/** After this time a graph is read again, so a change made past this node's store is found, too. */
export const VERIFIED_CONTENT_TTL_MS = 60 * 60_000;

/** What the check of one assertion graph compared: its root, its private root and its number of rows. */
export interface VerifiedContentIdentity {
  readonly claimedRootHex: string;
  readonly privateRootHex?: string;
  readonly publicTripleCount: number;
}

interface VerifiedGraph {
  readonly identity: string;
  readonly publicQuadsDigest: string;
  readonly expiresAt: number;
}

const identityOf = (content: VerifiedContentIdentity): string =>
  `${content.claimedRootHex}|${content.privateRootHex ?? ''}|${content.publicTripleCount}`;
/** A copy of its own: a name cut out of a peer's answer would keep the whole answer in memory. */
const own = (text: string): string => Buffer.from(text, 'utf8').toString('utf8');

/**
 * The assertion graphs whose rows this node has read and found to be exactly
 * what their root says. A check of a large graph that runs out of time goes on
 * from here the next time, and a check of an unchanged graph reads no rows again.
 *
 * The store's content fence owns it: every write takes the graphs it names out
 * before it is sent, and a store that was replaced (`generation`) empties it.
 * It is bounded and local to the process; a restart starts it empty.
 */
export class VerifiedContentMemory {
  /** By context graph, least recently checked first. */
  private readonly groups = new Map<string, Map<string, VerifiedGraph>>();
  /** Graphs whose last read did not end: a check leaves them for last. */
  private readonly unfinished = new Set<string>();
  private generation: number | undefined;
  private size = 0;

  constructor(private readonly options: { readonly maxGraphs?: number; readonly ttlMs?: number } = {}) {}

  /** The digest of the graph's rows, when they were found to match and nothing was written to the graph since. */
  recall(contextGraphId: string, graph: string, content: VerifiedContentIdentity, generation?: number): string | undefined {
    this.follow(generation);
    const group = this.groups.get(contextGraphId);
    const known = group?.get(graph);
    if (!group || !known) return undefined;
    if (known.identity === identityOf(content) && known.expiresAt > Date.now()) return known.publicQuadsDigest;
    this.drop(contextGraphId, group, graph);
    return undefined;
  }

  remember(contextGraphId: string, graph: string, content: VerifiedContentIdentity, publicQuadsDigest: string, generation?: number): void {
    this.follow(generation);
    this.unfinished.delete(graph);
    const group = this.groups.get(contextGraphId) ?? new Map<string, VerifiedGraph>();
    this.groups.delete(contextGraphId);
    this.groups.set(contextGraphId, group);
    if (!group.has(graph)) {
      const max = this.options.maxGraphs ?? VERIFIED_CONTENT_MAX_GRAPHS;
      // Make room with whole context graphs. One that is larger than the memory keeps its first part.
      for (const [id, other] of this.groups) {
        if (this.size < max || other === group) break;
        this.groups.delete(id);
        this.size -= other.size;
      }
      if (this.size >= max) return;
      this.size += 1;
    }
    group.set(own(graph), { identity: own(identityOf(content)), publicQuadsDigest,
      expiresAt: Date.now() + (this.options.ttlMs ?? VERIFIED_CONTENT_TTL_MS) });
  }

  noteUnfinished(graph: string): void {
    if (this.unfinished.size >= 1_000) this.unfinished.clear();
    this.unfinished.add(own(graph));
  }

  wasUnfinished(graph: string): boolean { return this.unfinished.has(graph); }

  forget(graphs: Iterable<string>): void {
    if (this.size === 0) return;
    for (const graph of graphs) for (const [id, group] of this.groups) this.drop(id, group, graph);
  }

  forgetAll(): void {
    this.groups.clear();
    this.size = 0;
  }

  private drop(contextGraphId: string, group: Map<string, VerifiedGraph>, graph: string): void {
    if (!group.delete(graph)) return;
    this.size -= 1;
    if (group.size === 0) this.groups.delete(contextGraphId);
  }

  private follow(generation: number | undefined): void {
    if (generation === this.generation) return;
    this.forgetAll();
    this.generation = generation;
  }
}
