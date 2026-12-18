// SPDX-License-Identifier: Apache-2.0
import { assertCanonicalDigest } from '@origintrail-official/dkg-core';

export type PublicationPin = { readonly expectedAuthorDigest: string; readonly expectedShareOperationId: string };
export type FinalizedPublishPin = PublicationPin
  | { readonly expectedAuthorDigest?: never; readonly expectedShareOperationId?: never };

/** An absent pin is valid on ordinary publishes. An explicitly partial or malformed pin never is. */
export function decodePublishPin(input: object | undefined): PublicationPin | undefined | null {
  if (!input || !('expectedAuthorDigest' in input || 'expectedShareOperationId' in input)) return undefined;
  if (!('expectedAuthorDigest' in input && 'expectedShareOperationId' in input)) return null;
  const { expectedAuthorDigest, expectedShareOperationId } = input;
  if (typeof expectedShareOperationId !== 'string' || !expectedShareOperationId.trim()) return null;
  try { assertCanonicalDigest(expectedAuthorDigest); }
  catch { return null; }
  return { expectedAuthorDigest, expectedShareOperationId };
}
