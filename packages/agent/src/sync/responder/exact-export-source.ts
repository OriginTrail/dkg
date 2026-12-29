import type { GraphWriteRevision, GraphWriteRevisionSource } from '@origintrail-official/dkg-storage';
import { pause } from './abortable-pause.js';

/**
 * A check looks again when something was written meanwhile, each time after one of these pauses.
 * At the end of a publish the writes follow each other for a few tenths of a second.
 */
const CURRENT_CHECK_PAUSES_MS = [10, 20, 40, 80, 160, 320, 640];

/** The store as a request found it after its first look at the metadata, and what a write since then means for its copy. */
export interface ExactExportSource {
  /** Nothing was being written then. Otherwise the request uses no copy that was kept, and leaves none. */
  readonly reusable: boolean;
  /** The write counters in the key of an encoded copy. Null: the copy is also found after a write. */
  readonly encodedRevision: string | null;
  /** Throws when the request's copy is not current any more. */
  assertCurrent(): Promise<void>;
  /**
   * Whether a copy that was kept, in memory or on disk, may go out. Not while something is being written: then the
   * content is read afresh. Throws when the request's metadata is old already.
   */
  admitsKeptCopy(): Promise<boolean>;
  /** Whether the request's copy may be kept for others at this moment. */
  canRetainNow(): boolean;
  /** The counters of this moment, for the key of kept rows. Null: none may be used or kept now. */
  rowSnapshot(): { readonly revision: string; unchanged(): boolean } | null;
}

/**
 * A copy was checked against the root in the asset's metadata. It is current while that
 * metadata is the same, which is read afresh here, and while the graph is public. The
 * write counters cannot decide it: they also move when the node publishes another asset
 * or signs a confirmation. They tell when to ask about the graph again, and whether both
 * answers belong together: after a write between them, both are asked for once more. While
 * a write goes on they can tell neither, so then the graph is asked about, and the metadata
 * is read again after the answer. For an asset without access settings of its own, the graph
 * is asked about every time.
 */
export function captureExactExportSource(revisions: GraphWriteRevisionSource | null, asset: {
  readonly graph: string;
  readonly metaGraph: string;
  /** The counter of `metaGraph` from before the request first read the asset's metadata. */
  readonly metaBefore?: GraphWriteRevision;
  /** The asset has no access settings of its own. */
  readonly onlyGraphSaysPublic: boolean;
  readonly checkGraphPublic?: () => Promise<boolean>;
  /** Reads the asset's metadata afresh. Throws when it is not the same any more. */
  readonly checkMetadata: () => Promise<void>;
  readonly signal?: AbortSignal;
  readonly changed: () => Error;
}): ExactExportSource {
  const { checkGraphPublic, checkMetadata, changed } = asset;
  const now = (): { key: string | null; reusable: boolean } => {
    if (!revisions) return { key: null, reusable: true };
    const meta = revisions.getWriteRevision(asset.metaGraph);
    const body = revisions.getWriteRevision(asset.graph);
    // An indeterminate remote write never proves quiescence. Keep its token
    // as a local-write fence, but only fresh count/root-verified assertion
    // bytes may be served: neither row nor encoded caches may replay it.
    return { key: JSON.stringify([meta.generation, body.generation, meta.stable, body.stable]),
      reusable: meta.stable && body.stable };
  };
  const found = now();
  const written = () => now().key !== found.key;
  // The metadata was read before `found`. What was written in between can have made it old already, and the last answer about the graph, too.
  const overtaken = asset.metaBefore !== undefined
    && revisions?.getWriteRevision(asset.metaGraph).generation !== asset.metaBefore.generation;
  const assertCurrent = async () => {
    if (!checkGraphPublic) {
      // Nobody can say whether the graph is still public, so any write ends the copy.
      await checkMetadata();
      if (written()) throw changed();
      return;
    }
    for (let look = 0; look <= CURRENT_CHECK_PAUSES_MS.length; look += 1) {
      if (look > 0) await pause(CURRENT_CHECK_PAUSES_MS[look - 1]!, asset.signal);
      const start = now();
      await checkMetadata();
      // A write can show in the store before it is reported as finished, and no counter moves then.
      const writing = !start.reusable;
      if (asset.onlyGraphSaysPublic || overtaken || start.key !== found.key || writing) {
        if ((await checkGraphPublic()) !== true) throw changed();
        if (writing) await checkMetadata();
      }
      asset.signal?.throwIfAborted();
      if (now().key === start.key) return;
    }
    throw changed();
  };
  // A request that found a write going on stays by itself, also when that write has ended.
  const mayShare = (at = now()) => found.reusable && at.reusable;
  return {
    reusable: found.reusable,
    encodedRevision: checkGraphPublic ? null : found.key,
    assertCurrent,
    async admitsKeptCopy() {
      if (overtaken || written()) await assertCurrent();
      return mayShare();
    },
    canRetainNow: () => mayShare(),
    rowSnapshot() {
      const at = now(), revision = at.key;
      return mayShare(at) && revision !== null ? { revision, unchanged: () => now().key === revision } : null;
    },
  };
}
