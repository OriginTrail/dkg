// SPDX-License-Identifier: Apache-2.0
import { withReadGraphSnapshotImport, type TripleStore } from '@origintrail-official/dkg-storage';
import type { SwmRecoveryStore } from './swm-recovery-apply.js';
import type { SharedMemorySnapshotMaterializer } from './swm-snapshot-materializer.js';

/** One mutation observer for public materialization and private recovery, including commit-then-throw. */
export class SnapshotImportRound {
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
    };
  }

  async run<T>(store: TripleStore, contextGraphId: string, work: () => Promise<T>, wake: () => void): Promise<T> {
    try {
      return await withReadGraphSnapshotImport(store, contextGraphId, work, this.#note);
    } finally {
      if (this.#attempted) wake();
    }
  }
}
