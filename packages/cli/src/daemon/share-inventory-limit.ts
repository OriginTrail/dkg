// SPDX-License-Identifier: Apache-2.0
import { SwmAuthorInventoryCodecErrorV1 } from '@origintrail-official/dkg-core';

/**
 * A node inventory limit is distinct from an individual share's payload cap.
 * `code` is the public diagnostic code, in the upper snake case of the other
 * job codes. `stage` names the step in the node's attempt log only.
 */
export const SHARE_INVENTORY_SIZE_DIAGNOSTIC = Object.freeze({
  name: 'SwmAuthorInventoryCodecErrorV1',
  code: 'SWM_INVENTORY_TOO_LARGE',
  stage: 'swm-author-inventory',
} as const);

export function isShareInventorySizeFailure(error: unknown): boolean {
  return error instanceof SwmAuthorInventoryCodecErrorV1
    && error.code === 'swm-inventory-too-large';
}
