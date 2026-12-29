// SPDX-License-Identifier: Apache-2.0
import { readGraphLayerOf, withReadGraphSnapshotImport, type TripleStore } from '@origintrail-official/dkg-storage';
import { isReadGraphEligibleContextGraphId } from '@origintrail-official/dkg-core';
import type { SwmRecoveryStore } from './swm-recovery-apply.js';
import type { SharedMemorySnapshotMaterializer } from './swm-snapshot-materializer.js';

/** The storage scope owns layered writes; only legacy unlayered stores need an observer. */
export class SnapshotImportRound {
  readonly #fallback: UnlayeredSnapshotObserver | undefined;
  constructor(readonly store: TripleStore, readonly contextGraphId: string) {
    if (!readGraphLayerOf(store) || !isReadGraphEligibleContextGraphId(contextGraphId)) {
      this.#fallback = new UnlayeredSnapshotObserver();
    }
  }
  observe<T>(work: () => Promise<T>): Promise<T> { return this.#fallback ? this.#fallback.observe(work) : work(); }
  materializer(inner: SharedMemorySnapshotMaterializer): SharedMemorySnapshotMaterializer {
    return this.#fallback?.materializer(inner) ?? inner;
  }
  recoveryStore(inner: SwmRecoveryStore): SwmRecoveryStore { return this.#fallback?.recoveryStore(inner) ?? inner; }
  run<T>(work: () => Promise<T>, wake: () => void): Promise<T> {
    return this.#fallback ? this.#fallback.run(work, wake)
      : withReadGraphSnapshotImport(this.store, this.contextGraphId, work, wake);
  }
}

/** Compatibility for stores with no read-graph layer to observe their mutations. */
class UnlayeredSnapshotObserver {
  #attempted = false;
  readonly #note = () => { this.#attempted = true; };

  observe<T>(work: () => Promise<T>): Promise<T> {
    this.#note();
    return work();
  }

  materializer(inner: SharedMemorySnapshotMaterializer): SharedMemorySnapshotMaterializer {
    return {
      ...inner,
      replaceGraph: (...args) => this.observe(() => inner.replaceGraph(...args)),
      replaceGraphWithAtomicCompanion: (...args) => this.observe(() => inner.replaceGraphWithAtomicCompanion(...args)),
    };
  }

  recoveryStore(inner: SwmRecoveryStore): SwmRecoveryStore {
    return {
      insert: quads => quads.length ? this.observe(() => inner.insert(quads)) : inner.insert(quads),
      replaceGraph: (...args) => this.observe(() => inner.replaceGraph(...args)),
      deleteByPattern: (...args) => this.observe(() => inner.deleteByPattern(...args)),
      deleteBySubjectPrefix: (...args) => this.observe(() => inner.deleteBySubjectPrefix(...args)),
      ...(inner.tryToWrite ? { tryToWrite: (literals) => inner.tryToWrite!(literals) } : {}),
    };
  }

  async run<T>(work: () => Promise<T>, wake: () => void): Promise<T> {
    try {
      return await work();
    } finally {
      if (this.#attempted) wake();
    }
  }
}
