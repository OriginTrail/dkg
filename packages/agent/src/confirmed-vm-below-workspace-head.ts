// SPDX-License-Identifier: Apache-2.0
import { resolveKnowledgeAssetVersionCurrency, type ChainAdapter } from '@origintrail-official/dkg-chain';
import { readConfirmedGraphKnowledgeAssetMetadataEnvelope } from '@origintrail-official/dkg-publisher';
import { resolveGraphScopedOrLegacyMetadata, type TripleStore } from '@origintrail-official/dkg-storage';
import { readHeldGraphScopedAssets } from './sync/requester/stored-graph-assets.js';
import { knowledgeAssetIdFromUal } from './vm-promotion-audit.js';

export interface ConfirmedVmBelowWorkspaceHeadInput {
  readonly contextGraphId: string;
  readonly ual: string;
  readonly subGraphName?: string;
  readonly kaId: bigint;
  readonly batchId: bigint;
  /** The version asked for, when the caller asked for one. */
  readonly assertionVersion?: bigint;
  /** The version whose copy the workspace head describes; absent when its description fits no stored content. */
  readonly headAssertionVersion?: string;
  readonly merkleRoot: Uint8Array;
  /** The publisher the caller read beside `merkleRoot`. */
  readonly publisherAddress: string;
  /** The oldest finalized block that a view of the chain may show; absent when unknown. */
  readonly minFinalizedBlock?: number;
  readonly signal?: AbortSignal;
}

export type ConfirmedVmBelowWorkspaceHead =
  | { readonly status: 'settled'; readonly assertionVersion: string }
  | { readonly status: 'unsettled'; readonly reason: string };

/**
 * Whether Verified Memory already holds exactly what the chain records for a KA
 * whose workspace head names another version: typically a newer one that is
 * sealed and staged but not published, or an older one left behind. It may also
 * name the copy's own version with content that this store does not give back:
 * the digest of a share covers the text as it was sent, for example a dash as
 * `\u2013`, where a store returns the character. The chain's root covers the values.
 *
 * It has no rules of its own about the copy, because the walk does not come back
 * to a settled KA. The copy settles only if the chain is at exactly its version,
 * the lookup of queries and private access finds this copy and no other, and
 * sync counts it as held. Any other copy, a doubtful one included, stays with
 * the outcome the workspace head gave. A head at the copy's own version whose
 * content is here does describe it, and keeps the caller's stricter comparison of the two. The size
 * limits of a query are no reason to refuse: such a copy is still held in full.
 *
 * The copy's metadata decides whether the chain is asked, and is read again after
 * the answer. The content is read once, last. Nothing is written, so a later
 * publication of the staged version promotes exactly as it would have.
 */
export async function resolveConfirmedVmBelowWorkspaceHead(
  store: TripleStore,
  chain: ChainAdapter | undefined,
  input: ConfirmedVmBelowWorkspaceHeadInput,
): Promise<ConfirmedVmBelowWorkspaceHead> {
  const { contextGraphId, ual, kaId, merkleRoot, publisherAddress, minFinalizedBlock, signal } = input;
  try {
    const stored = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId, ual });
    if (stored.state !== 'confirmed') return unsettled(`metadata ${stored.state}`);
    const { envelope: copy } = stored;
    const assertionVersion = BigInt(copy.assertionVersion);
    const claimedRootHex = hex(merkleRoot);
    if (
      kaId !== knowledgeAssetIdFromUal(ual) || copy.batchId !== input.batchId
      || copy.subGraphName !== input.subGraphName || hex(copy.merkleRoot) !== claimedRootHex
      || (input.assertionVersion ?? assertionVersion) !== assertionVersion
    ) return unsettled('not the asset or version asked for');
    if (input.headAssertionVersion !== undefined && assertionVersion === BigInt(input.headAssertionVersion)) return unsettled('same version as the head');

    const currency = await resolveKnowledgeAssetVersionCurrency(chain, {
      kaId, assertionVersion, merkleRoot, publisherAddress, minFinalizedBlock, signal,
    });
    if (currency !== 'current') return unsettled(`chain version ${currency}`);

    const served = await resolveGraphScopedOrLegacyMetadata(store, ual, async () => null, {
      source: 'agent.finalization.confirmedVmBelowWorkspaceHead', signal,
    });
    if (
      served.kind !== 'graph' || served.metadata.assertionGraph !== copy.assertionGraph
      || BigInt(served.metadata.assertionVersion) !== assertionVersion
    ) return unsettled('not what queries find');

    const held = await readHeldGraphScopedAssets(store, {
      contextGraphId, signal, acceptLocalAttribution: true,
      descriptors: [{
        ual, contextGraphId, subGraphName: copy.subGraphName, claimedRootHex,
        assertionVersion: copy.assertionVersion, assertionGraph: copy.assertionGraph,
        publicTripleCount: copy.publicTripleCount, privateTripleCount: copy.privateTripleCount,
        privateRoot: copy.privateMerkleRoot,
        privateRootHex: copy.privateMerkleRoot && hex(copy.privateMerkleRoot),
      }],
    });
    return held.has(ual) ? { status: 'settled', assertionVersion: copy.assertionVersion } : unsettled('not held');
  } catch (error) {
    // Metadata that a reader refuses, or cannot read, does not settle anything.
    signal?.throwIfAborted();
    return unsettled(error instanceof Error ? error.message : String(error));
  }
}

const unsettled = (reason: string): ConfirmedVmBelowWorkspaceHead => ({ status: 'unsettled', reason });
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
