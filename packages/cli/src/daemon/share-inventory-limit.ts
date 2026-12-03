// SPDX-License-Identifier: Apache-2.0
import { SwmAuthorInventoryCodecErrorV1 } from '@origintrail-official/dkg-core';

/** A node inventory limit is distinct from an individual share's payload cap. */
export const SHARE_INVENTORY_SIZE_DIAGNOSTIC = Object.freeze({
  name: 'SwmAuthorInventoryCodecErrorV1',
  code: 'swm-inventory-too-large',
  stage: 'swm-author-inventory',
} as const);

export function isShareInventorySizeFailure(error: unknown): boolean {
  return error instanceof SwmAuthorInventoryCodecErrorV1
    && error.code === SHARE_INVENTORY_SIZE_DIAGNOSTIC.code;
}
