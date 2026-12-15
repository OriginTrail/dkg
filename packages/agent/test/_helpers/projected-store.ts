// SPDX-License-Identifier: Apache-2.0
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { createListContextGraphsCacheInvalidatingStore } from '../../src/dkg-agent-base.js';
import { ContextGraphMetaProjection } from '../../src/context-graph-meta-projection.js';
import { createProjectionMutationObserver } from '../../src/internal/projection-mutation-observer.js';

/** Real mutation routing into the metadata projection; the caller closes innerStore. */
export function projectedStoreFixture() {
  const innerStore = new OxigraphStore();
  let projection!: ContextGraphMetaProjection;
  const store = createListContextGraphsCacheInvalidatingStore(innerStore, () => undefined,
    createProjectionMutationObserver(() => projection));
  projection = new ContextGraphMetaProjection(store);
  return { innerStore, store, projection };
}
