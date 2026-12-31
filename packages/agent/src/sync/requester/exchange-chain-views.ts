// SPDX-License-Identifier: Apache-2.0

/**
 * The chain views of the assets one exchange asked a peer for, read together.
 *
 * The assets of an exchange arrive one after the other, and each is compared
 * with its latest root, version count and graph on the chain. Read one asset at
 * a time, those views are a request per asset out of the small budget for
 * background work. Here the first asset that arrives reads the views of all
 * that are still to come.
 *
 * A shared answer is only ever a reason to accept an asset. The caller reads
 * an asset that does not match it again before it refuses anything.
 */

import type { ChainAdapter, KnowledgeAssetChainViews, KnowledgeAssetChainViewsReader } from '@origintrail-official/dkg-chain';
import { parseDeterministicKnowledgeAssetUal } from '@origintrail-official/dkg-core';
import { packKnowledgeAssetIdFromIdentity } from '../../ka-identity.js';

/** The oldest shared answer an asset is compared with, counted from when its request was made. */
export const EXCHANGE_CHAIN_VIEWS_MAX_AGE_MS = 30_000;

export interface ExchangeChainViews {
  /** The shared answer for the asset, or `undefined`: read the asset on its own. */
  viewsFor(kaId: bigint, signal?: AbortSignal): Promise<KnowledgeAssetChainViews | undefined>;
  /** The chain has a new version of the asset: nothing read before now counts for it. */
  forget(kaId: bigint): void;
}

/** The open exchanges of each node, so that an update event reaches them. */
const openExchanges = new WeakMap<object, Set<ExchangeChainViews>>();

/** `host` learned of a new version of the asset. */
export function forgetExchangeChainViews(host: object, kaId: bigint): void {
  for (const views of openExchanges.get(host) ?? []) views.forget(kaId);
}

/** Runs `exchange` with the shared views of `assetUals`, and lets update events reach them until it ends. */
export async function withExchangeChainViews<T>(
  host: object, chain: ChainAdapter, assetUals: readonly string[],
  exchange: (views: ExchangeChainViews | undefined) => Promise<T>,
): Promise<T> {
  const views = createExchangeChainViews(chain, assetUals);
  if (views === undefined) return exchange(undefined);
  const open = openExchanges.get(host) ?? new Set();
  openExchanges.set(host, open);
  open.add(views);
  try {
    return await exchange(views);
  } finally {
    open.delete(views);
  }
}

/** `undefined` where there is nothing to share: one asset, or a chain adapter that reads one asset at a time. */
export function createExchangeChainViews(
  chain: ChainAdapter, assetUals: readonly string[], now: () => number = Date.now,
): ExchangeChainViews | undefined {
  const reader = chain as Partial<KnowledgeAssetChainViewsReader>;
  if (assetUals.length < 2 || typeof reader.readKnowledgeAssetChainViews !== 'function') return undefined;
  const expected = new Set<bigint>();
  for (const ual of assetUals) {
    const identity = parseDeterministicKnowledgeAssetUal(ual);
    if (identity.chainId === chain.chainId) expected.add(packKnowledgeAssetIdFromIdentity(identity));
  }
  return new SharedExchangeChainViews(reader as KnowledgeAssetChainViewsReader, expected, now);
}

class SharedExchangeChainViews implements ExchangeChainViews {
  /** Shared reads are unavailable here, or one failed: the rest of the exchange reads each asset on its own. */
  #unavailable = false;
  #answers = new Map<bigint, KnowledgeAssetChainViews>();
  #readAt: number | undefined;
  /** Assets with a new version since the read that is out was made. */
  readonly #changedDuringRead = new Set<bigint>();
  #reading: Promise<void> | undefined;

  constructor(
    private readonly reader: KnowledgeAssetChainViewsReader,
    /** The assets that have not arrived yet. */
    private readonly expected: Set<bigint>,
    private readonly now: () => number,
  ) {}

  async viewsFor(kaId: bigint, signal?: AbortSignal): Promise<KnowledgeAssetChainViews | undefined> {
    // One asset alone gains nothing over its own read. Callers at the same moment share one read.
    if (!this.#reading && !this.#fresh() && !this.#unavailable && this.expected.has(kaId) && this.expected.size > 1) {
      this.#reading = this.#read([kaId, ...[...this.expected].filter((id) => id !== kaId)], signal)
        .finally(() => { this.#reading = undefined; });
    }
    if (this.#reading) {
      await this.#reading;
      signal?.throwIfAborted();
    }
    this.expected.delete(kaId);
    return this.#fresh() ? this.#answers.get(kaId) : undefined;
  }

  forget(kaId: bigint): void {
    this.#answers.delete(kaId);
    if (this.#reading !== undefined) this.#changedDuringRead.add(kaId);
  }

  #fresh(): boolean {
    if (this.#readAt === undefined) return false;
    const age = this.now() - this.#readAt;
    // A clock that was set back says nothing about the age.
    return age >= 0 && age <= EXCHANGE_CHAIN_VIEWS_MAX_AGE_MS;
  }

  /** Never rejects: without an answer each asset is read on its own, and no further shared read is tried. */
  async #read(kaIds: readonly bigint[], signal?: AbortSignal): Promise<void> {
    const readAt = this.now();
    this.#changedDuringRead.clear();
    this.#readAt = undefined;
    this.#answers = new Map();
    let read: ReadonlyMap<bigint, KnowledgeAssetChainViews> | undefined;
    try {
      read = await this.reader.readKnowledgeAssetChainViews(kaIds, { signal });
    } catch {
      // Unavailable, see below.
    }
    if (read === undefined) {
      this.#unavailable = true;
      return;
    }
    this.#answers = new Map([...read].filter(([kaId]) => !this.#changedDuringRead.has(kaId)));
    this.#readAt = readAt;
  }
}
