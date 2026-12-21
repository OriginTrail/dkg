// SPDX-License-Identifier: Apache-2.0
import { contextGraphMetaUri, type GraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { readConfirmedGraphKnowledgeAssetMetadataEnvelope, toHex, withMaterializationLock } from './metadata.js';
import { workspaceHeadIncludesShareOperationId } from './workspace-operation-equivalence.js';
import type { KnowledgeAssetWorkspaceHead } from './workspace-resolution.js';

export interface QueuedPublicationTarget {
  readonly contextGraphId: string;
  readonly name: string;
  readonly agentAddress: string;
  readonly subGraphName?: string;
  readonly targetMetaGraphUri?: string;
  readonly graphScope: GraphKnowledgeAssetScope;
  readonly shareOperationId: string;
}

// A version alone does not identify a share. Accept every equivalent alias.
export function supersedesPublication(
  head: KnowledgeAssetWorkspaceHead, version: bigint, shareOperationId?: string,
): boolean {
  const current = BigInt(head.assertionVersion);
  return current > version || (current === version && shareOperationId !== undefined
    && !workspaceHeadIncludesShareOperationId(head, shareOperationId));
}

/** The clear removes the head that proves two share IDs equivalent.
 * Retain the confirmed alias for the subsequent locked lifecycle checks. */
export function publishedShareState(
  head: KnowledgeAssetWorkspaceHead | undefined, version: bigint, queuedId: string, claimedId?: string,
): { preserve: boolean; alias?: string } {
  if (head && supersedesPublication(head, version, queuedId)) return { preserve: true };
  if (claimedId === undefined || claimedId === queuedId) return { preserve: false };
  if (!head || BigInt(head.assertionVersion) !== version || !workspaceHeadIncludesShareOperationId(head, claimedId)) {
    return { preserve: true };
  }
  return { preserve: false, alias: claimedId };
}

/**
 * A later version can restore an earlier payload, so the named root alone
 * cannot order confirmations. Keep the durable version stable through the stamp.
 */
export function withCurrentConfirmation(
  store: TripleStore, target: QueuedPublicationTarget, root: string, write: (newerRoot?: string) => Promise<void>,
): Promise<void> {
  const { contextGraphId, subGraphName, graphScope: { ual, assertionVersion } } = target;
  const targetMetaGraphUri = target.targetMetaGraphUri ?? contextGraphMetaUri(contextGraphId);
  return withMaterializationLock(targetMetaGraphUri, ual, async () => {
    const result = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId, ual, targetMetaGraphUri });
    if (result.state !== 'confirmed' || result.envelope.subGraphName !== subGraphName) {
      throw new Error('Cannot verify confirmed publication before updating its lifecycle');
    }
    const current = BigInt(result.envelope.assertionVersion);
    if (current > BigInt(assertionVersion)) return write(toHex(result.envelope.merkleRoot));
    if (current !== BigInt(assertionVersion) || toHex(result.envelope.merkleRoot) !== root.replace(/^0x/i, '').toLowerCase()) {
      throw new Error('Confirmed version or content differs from the queued publication');
    }
    await write();
  });
}
