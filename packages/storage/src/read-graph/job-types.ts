// SPDX-License-Identifier: Apache-2.0

/** What the jobs of `./rebuild.ts` are given, and what they return. */

import type { TripleStore } from '../triple-store.js';
import type { ReadGraphBatching } from './batching.js';
import type { GraphNameTest } from './membership.js';
import type { ReadGraphStateRow, ReadGraphVersions } from './state.js';

/** What a job works with. */
export interface ReadGraphJobContext {
  /** A store object over the backend, as `createTripleStore` builds it. Jobs work below its read-graph layer. */
  readonly store: TripleStore;
  /** The node's data directory, where a job notes that the store may hold read-graph partitions. */
  readonly dataDir?: string;
  readonly signal?: AbortSignal;
  readonly versions?: ReadGraphVersions;
  readonly batching?: Partial<ReadGraphBatching>;
  /** The `source` label of the job's store requests. */
  readonly source?: string;
}

/** The input of a scoped repair. */
export interface ReadGraphRepairInput {
  /** Graphs that joined the read graph, with their contents intact. */
  readonly joined: readonly string[];
  /** Graphs that left the read graph, with their contents still the ones it holds. */
  readonly leaving: readonly string[];
  /** The membership after the change, which holds the joined graphs and none of the leaving ones. */
  readonly membership: GraphNameTest;
}

/** A build, a scoped repair, a removal, or a dirty mark, which reports its row and no result. */
export type ReadGraphJobKind = 'build' | 'repair' | 'remove' | 'mark';

export interface ReadGraphJobResult {
  readonly readGraph: string;
  readonly kind: ReadGraphJobKind;
  /**
   * `done`: the stored row reads back as the job left it. `current`: there was
   * nothing to do. `lost`: a newer change of the row overtook the job, which
   * ended there; plan again from the stored row. `deferred`: it waits for an
   * import of its members, or for its registry to be read; no backoff applies.
   */
  readonly outcome: 'done' | 'current' | 'lost' | 'deferred';
  /** The stored row when the job ended. */
  readonly row: ReadGraphStateRow | undefined;
  readonly batches: number;
  readonly durationMs: number;
  /** For a build that went on from an earlier attempt's progress: the member graphs it found copied. */
  readonly resumed?: number;
}
