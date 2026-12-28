// SPDX-License-Identifier: Apache-2.0
import type { ContextGraphAuthorityIndexDeploymentLookup } from './context-graph-authority-index.js';

/** Choose a candidate scan floor; the checkpoint must still pass live hash admission.
 * A later search cannot erase earlier indexed history at the same scoped address.
 * An unpinned genesis fallback may reuse a checkpoint's narrower admitted history.
 */
export function checkpointDeploymentBound(lookup: ContextGraphAuthorityIndexDeploymentLookup, stored: number): number {
  return lookup.pinned ? Math.min(lookup.blockNumber, stored) : Math.max(lookup.blockNumber, stored);
}
