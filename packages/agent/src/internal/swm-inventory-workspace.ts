// SPDX-License-Identifier: Apache-2.0
import type { CanonicalGraphScopedAuthorSealV1 } from '@origintrail-official/dkg-core';
import { workspaceHeadIncludesShareOperationId, type PublishedKnowledgeAssetWorkspaceHead } from '@origintrail-official/dkg-publisher';

/** A write-ahead observation can precede the committed head. A strictly newer
 * head is supersession; an absent/older head or an unrecorded operation may still
 * be an interrupted share. Its owner checks the immutable lifecycle intent.
 */
export function inventoryWorkspaceState(head: PublishedKnowledgeAssetWorkspaceHead | undefined,
  seal: CanonicalGraphScopedAuthorSealV1, shareOperationId: string): 'live' | 'uncommitted' | 'workspace-mismatch' {
  if (head === undefined || BigInt(head.assertionVersion) < BigInt(seal.assertionVersion)
    || (head.assertionVersion === seal.assertionVersion && !workspaceHeadIncludesShareOperationId(head, shareOperationId))) {
    return 'uncommitted';
  }
  return head.assertionVersion === seal.assertionVersion
    && head.publicTripleCount === Number(seal.publicTripleCount)
    && head.privateTripleCount === Number(seal.privateTripleCount) ? 'live' : 'workspace-mismatch';
}
