// SPDX-License-Identifier: Apache-2.0
import { isDeepStrictEqual } from 'node:util';
import { MemoryLayer, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { readConfirmedGraphKnowledgeAssetMetadataEnvelope, type KnowledgeAssetWorkspaceHead } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { verifyExactGraphContent } from './exact-graph-content-verifier.js';
import { knowledgeAssetIdFromUal } from './vm-promotion-audit.js';

/**
 * The rows of a public KA that give the Merkle root of the chain, for a KA whose
 * workspace head records another fingerprint than they have.
 *
 * The fingerprint covers the rows as they were shared, letter by letter. A store
 * may give a value back in its own spelling (`…:24Z`, `…:24.000Z`), and then the
 * content of a head from a peer is never found. Every node with such a store
 * refuses the share alike, so these nodes have no confirmed copy for each other.
 *
 * So the rows are compared by count and root, as sync compares a copy from a peer.
 * The root takes spellings of one value (`01`, `1`) as the same, and also dates
 * that differ only below a millisecond. The caller still has to ask the chain
 * whether the KA is public and at this version.
 *
 * None if the share is not public or has private triples, which this node cannot
 * check, or if it is of another version than the one asked for. None either if the
 * confirmed record of this version names its transaction, because the chain's list
 * could only replace it with less. If the record names none, the rows are those of
 * the confirmed copy. Without a record of this version, they are those of the share.
 *
 * The caller asks the chain before it takes the lock of the KA. A publish or a sync can
 * confirm the KA in that time, and its record says more. So the caller has to ask
 * `recordUnchanged` under the lock, and to write nothing unless it is true.
 */
export async function findPublicContentByChainRoot(
  store: TripleStore,
  asked: {
    readonly contextGraphId: string;
    readonly ual: string;
    readonly kaId: bigint;
    readonly assertionVersion?: bigint;
    readonly subGraphName?: string;
    readonly merkleRoot: Uint8Array;
  },
  { assertionVersion, publicTripleCount, privateTripleCount, access }: KnowledgeAssetWorkspaceHead,
) {
  if (
    asked.kaId !== knowledgeAssetIdFromUal(asked.ual)
    || (asked.assertionVersion ?? BigInt(assertionVersion)) !== BigInt(assertionVersion)
    || access.accessPolicy !== 'public' || publicTripleCount === 0 || privateTripleCount !== 0
  ) return undefined;
  const readRecord = () => readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, asked);
  const record = await readRecord();
  if (record.state === 'invalid') return undefined;
  const copy = record.state === 'confirmed' && record.envelope.assertionVersion === assertionVersion ? record.envelope : undefined;
  if (copy?.transactionHash !== undefined) return undefined;

  const scope = createGraphKnowledgeAssetScope(asked.ual, assertionVersion);
  const layer = copy ? MemoryLayer.VerifiableMemory : MemoryLayer.SharedWorkingMemory;
  const verification = await verifyExactGraphContent(store, {
    graphUri: knowledgeAssetLayerGraphUri(asked.contextGraphId, layer, scope, asked.subGraphName),
    publicTripleCount,
    expectedMerkleRoot: asked.merkleRoot,
    source: 'agent.finalization.publicContentByChainRoot',
  });
  if (verification.status !== 'verified') return undefined;
  const recordUnchanged = async () => isDeepStrictEqual(await readRecord(), record);
  return { scope, verifiedLayer: { layer, verification }, recordUnchanged } as const;
}
