// SPDX-License-Identifier: Apache-2.0

import type { WorkspacePublishRequestMsg } from '@origintrail-official/dkg-core';

/** Starts the share operation id of an owner tie offer. */
export const OWNER_TIE_OFFER_OPERATION_PREFIX = 'owner-tie-';

/** What an offer's request sets; every other field of a share request describes content or its scope. */
const OFFER_FIELDS: ReadonlySet<string> = new Set<keyof WorkspacePublishRequestMsg>([
  'contextGraphId', 'publisherPeerId', 'shareOperationId', 'timestampMs',
]);

/**
 * Whether `request` has the form of an owner tie offer: a share request that
 * only names the node publishing it, for a Core to learn the graph owner's
 * node from, and carries nothing to apply. The share path refuses it like any
 * request without a content scope.
 *
 * This only words that refusal in the log. The sender chooses the operation
 * id, so the answer to a request, and whether it is applied, never depend on
 * this; and a request with any content is a share, whatever its id.
 */
export function isOwnerTieOfferRequest(request: WorkspacePublishRequestMsg): boolean {
  return request.shareOperationId?.startsWith(OWNER_TIE_OFFER_OPERATION_PREFIX) === true
    && Object.entries(request).every(([field, value]) => OFFER_FIELDS.has(field) || isUnset(value));
}

/** A field left out, or sent with its empty value. */
function isUnset(value: unknown): boolean {
  return !value || (value as { readonly length?: number }).length === 0;
}
