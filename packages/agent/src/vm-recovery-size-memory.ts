// SPDX-License-Identifier: Apache-2.0
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { BoundedLruCache } from '@origintrail-official/dkg-core';
import { forgetExchangeChainViews } from './sync/requester/exchange-chain-views.js';
import {
  vmRecoveryFootprintFromUpdateContext,
  type VmRecoveryFootprintSizingReader,
  type VmRecoveryUpdateContext,
} from './vm-recovery-footprint.js';

export interface VmRecoverySizeMemoryLimits {
  /**
   * Far more than the assets one node is missing at a time. Recovery walks them
   * in turn, so a memory smaller than that set would forget each before its reuse.
   */
  readonly maxAssets: number;
  readonly maxAgeMs: number;
}

export const VM_RECOVERY_SIZE_MEMORY_LIMITS: VmRecoverySizeMemoryLimits = Object.freeze({
  maxAssets: 16_384,
  maxAgeMs: 24 * 60 * 60_000,
});

interface RememberedSize {
  readonly context: VmRecoveryUpdateContext;
  readonly readAt: number;
}

/**
 * Remembers how large a missing Knowledge Asset is between recovery attempts.
 *
 * Recovery plans nearly every attempt to fetch an asset by its size, and an
 * asset no peer can deliver is attempted for days. The size changes only when
 * the asset gets a new version, so it does not have to be read each time.
 *
 * A size is a planning hint: it decides how many assets travel together and on
 * which wire. It is used only after the public-access check, and every fetched
 * asset is still checked against the chain on its own.
 *
 * A size is dropped by the asset's `KnowledgeAssetUpdated` event, and after a
 * day in any case: an endpoint that lags behind that event can still answer
 * with the version before it.
 */
export class VmRecoverySizeMemory {
  readonly #sizes: BoundedLruCache<bigint, RememberedSize>;
  readonly #maxAgeMs: number;
  readonly #now: () => number;
  /** Counts updates, so a read that was under way during one is not remembered. */
  #updates = 0;

  constructor(
    limits: Partial<VmRecoverySizeMemoryLimits> = {},
    now: () => number = () => performance.now(),
  ) {
    const { maxAssets, maxAgeMs } = { ...VM_RECOVERY_SIZE_MEMORY_LIMITS, ...limits };
    this.#sizes = new BoundedLruCache(maxAssets);
    this.#maxAgeMs = maxAgeMs;
    this.#now = now;
  }

  /** The asset has a new version: read its size again. */
  forget(kaId: bigint): void {
    this.#updates += 1;
    this.#sizes.delete(kaId);
  }

  /** `source`, asked only for sizes that are not remembered. */
  remembering(source: VmRecoveryFootprintSizingReader): VmRecoveryFootprintSizingReader {
    return {
      readUpdateContext: async (kaId, options) => {
        const known = this.#sizes.get(kaId);
        if (known !== undefined && this.#now() - known.readAt < this.#maxAgeMs) return known.context;
        const updatesBefore = this.#updates;
        const readAt = this.#now();
        const { merkleRootsCount, byteSize, merkleLeafCount } = await source.readUpdateContext(kaId, options);
        const context = Object.freeze({ merkleRootsCount, byteSize, merkleLeafCount });
        // An unusable answer may only mean that the endpoint does not know the asset yet.
        if (this.#updates === updatesBefore && vmRecoveryFootprintFromUpdateContext(context)) {
          this.#sizes.set(kaId, { context, readAt });
        }
        return context;
      },
    };
  }
}

const memories = new WeakMap<object, VmRecoverySizeMemory>();

function memoryOf(host: object): VmRecoverySizeMemory {
  let memory = memories.get(host);
  if (memory === undefined) {
    memory = new VmRecoverySizeMemory();
    memories.set(host, memory);
  }
  return memory;
}

/** The size read of `chain`, remembered for `host` across recovery passes; `null` when the adapter has none. */
export function vmRecoverySizingReader(
  host: object,
  chain: Pick<ChainAdapter, 'getKnowledgeAssetUpdateContext'>,
): VmRecoveryFootprintSizingReader | null {
  const read = chain.getKnowledgeAssetUpdateContext;
  return typeof read === 'function'
    ? memoryOf(host).remembering({ readUpdateContext: (kaId, options) => read.call(chain, kaId, options) })
    : null;
}

/** `host` learned of a new version of the asset. What the exchanges under way read about it goes too. */
export function forgetVmRecoverySize(host: object, kaId: bigint): void {
  forgetExchangeChainViews(host, kaId);
  memories.get(host)?.forget(kaId);
}

/** `host` stops, and hears of no new version until it starts again. */
export function forgetVmRecoverySizes(host: object): void {
  memories.delete(host);
}
