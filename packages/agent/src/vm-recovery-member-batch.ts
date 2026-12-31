// SPDX-License-Identifier: Apache-2.0

import { rememberBounded } from './bounded-map.js';
import { MAX_EXACT_SYNC_ASSETS } from './sync/exact-assets.js';
import { EXACT_SYNC_GZIP_MAX_HEAP_BYTES_ESTIMATE, EXACT_SYNC_GZIP_MAX_ROWS } from './sync/wire-compression.js';
import type { VmRecoveryUalDisposition } from './vm-recovery-provider-policy.js';
import type { VmRecoveryRotationTarget, VmRecoveryTurnDecision } from './vm-recovery-rotation-policy.js';

/**
 * How much of a private graph a member asks a peer for in one exchange, once the peer has delivered an asset in the
 * same pass. The leaves are counted so that the rows fit one page of the answer (512). The chain's byte size says
 * nothing here: for a private graph it is that of the public catalog entry.
 */
export const VM_MEMBER_BATCH_LIMITS = Object.freeze({ maxAssets: MAX_EXACT_SYNC_ASSETS, targetLeaves: 450n });

/** What one exchange with several assets may hold in memory: as much as one with a single asset. */
export const VM_MEMBER_BATCH_ACCEPT_LIMITS = Object.freeze({
  maxAcceptedQuads: EXACT_SYNC_GZIP_MAX_ROWS,
  maxAcceptedHeapBytesEstimate: EXACT_SYNC_GZIP_MAX_HEAP_BYTES_ESTIMATE,
});

/**
 * An exchange with several assets ends with the page that brings it to this size. Its answer is not compressed as that
 * for a single asset is, and an owner that writes meanwhile does not serve a second page.
 */
const VM_MEMBER_BATCH_HEAP_BYTES = 2 * 1024 * 1024;

/** How long a peer is asked for a graph's assets one by one after exchanges with several did not suit. */
const ONE_BY_ONE_MS = 10 * 60_000;

/** The peers that are asked for a private graph's assets one by one for now. */
export class VmRecoveryOneByOne {
  readonly #peers = new Map<string, { readonly until: number; readonly cut: boolean }>();
  constructor(private readonly now: () => number) {}

  /**
   * How an exchange for several ended. `refused`: it brought nothing. `cut`: it was larger than it may be. One large asset
   * does that, too, and goes alone from then on, so only the second one in a row says that the graph's assets are large.
   */
  note(localCgId: string, peerId: string, ended: 'served' | 'refused' | 'cut'): void {
    const key = `${localCgId}\0${peerId}`;
    const again = ended === 'refused' || this.#peers.get(key)?.cut === true;
    if (ended === 'served') this.#peers.delete(key);
    else rememberBounded(this.#peers, key, { until: again ? this.now() + ONE_BY_ONE_MS : 0, cut: ended === 'cut' }, 256);
  }

  has(localCgId: string, peerId: string): boolean { return (this.#peers.get(`${localCgId}\0${peerId}`)?.until ?? 0) > this.now(); }
}

/** The part of a member's batch that its exchange needs to know. */
export interface VmMemberBatchExchange {
  readonly acceptAtMost: typeof VM_MEMBER_BATCH_ACCEPT_LIMITS;
  /** The exchange ended at this asset: it was received and could not be stored. */
  readonly stoppedAt: (assetUal: string) => void;
  /** Told of each page of rows that leaves some to ask for: whether the exchange ends with it nevertheless. */
  readonly endsWithPage: (acceptedHeapBytesEstimate: number) => boolean;
}

/** The first candidates that may travel together: up to the first one that goes alone. */
export function candidatesThatTravelTogether<T>(candidates: readonly T[], goesAlone: (candidate: T) => boolean): readonly T[] {
  const end = candidates.findIndex(goesAlone);
  return candidates.slice(0, end < 0 ? candidates.length : end);
}

/** Tells `stoppedAt` which asset `store` failed for. The failure itself goes on as before. */
export function notingWhereItStopped<Request extends { readonly asset: { readonly ual: string } }, Result>(
  store: (request: Request) => Promise<Result>, exchange: VmMemberBatchExchange | undefined,
): (request: Request) => Promise<Result> {
  if (exchange === undefined) return store;
  return async (request) => {
    try {
      return await store(request);
    } catch (error) {
      exchange.stoppedAt(request.asset.ual);
      throw error;
    }
  };
}

/**
 * One exchange of a member for several assets of a private graph. An asset that does not come with it keeps its turn
 * at the peer, and is asked for alone until this node has it. The one that the exchange stopped at goes last, so that
 * the others don't wait for it again.
 */
export class VmRecoveryMemberBatch {
  #stoppedAt: string | undefined;
  #incomplete = false;
  #cut = false;
  readonly exchange: VmMemberBatchExchange = {
    acceptAtMost: VM_MEMBER_BATCH_ACCEPT_LIMITS,
    stoppedAt: (assetUal) => { this.#stoppedAt ??= assetUal; },
    endsWithPage: (heapBytes) => (this.#cut = heapBytes >= VM_MEMBER_BATCH_HEAP_BYTES),
  };

  constructor(private readonly policy: {
    goAlone(target: VmRecoveryRotationTarget, last: boolean): void;
    readonly oneByOne: Pick<VmRecoveryOneByOne, 'note'>;
  }, private readonly localCgId: string, private readonly peerId: string) {}

  /** `turn` as the whole exchange left it, and what becomes of it for an asset that is still missing. */
  turnOf(target: VmRecoveryRotationTarget, disposition: VmRecoveryUalDisposition, turn: VmRecoveryTurnDecision): VmRecoveryTurnDecision {
    if (disposition !== 'incomplete') return turn;
    this.#incomplete = true;
    this.policy.goAlone(target, target.ual === this.#stoppedAt);
    return 'goes-alone-next';
  }

  /**
   * The turn that the pass goes on with. `found`: how many of the assets are here. An exchange that brought none of them,
   * and named none that it stopped at, says nothing about the assets but that this peer does not serve several now.
   */
  passTurn(turn: VmRecoveryTurnDecision, found: number): VmRecoveryTurnDecision {
    const ended = this.#cut ? 'cut' : found > 0 ? 'served' : this.#incomplete && this.#stoppedAt === undefined ? 'refused' : undefined;
    if (ended) this.policy.oneByOne.note(this.localCgId, this.peerId, ended);
    return this.#incomplete ? 'goes-alone-next' : turn;
  }
}
