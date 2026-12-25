/**
 * A stored SWM head newer than the descriptor a peer serves answers two
 * separate questions, and this module keeps them apart:
 *
 *   - may catch-up overwrite the KA with the peer's older snapshot? Never:
 *     `storedVersionOutranksDescriptor` keeps the stored head, and fails safe
 *     when the ordering cannot be read;
 *   - does this node hold what the peer served? Only when the newer head's own
 *     committed content is in the store: `newerStoredHeadIsMaterialized`.
 *
 * Keeping a head proves nothing about the content behind it. Metadata alone, a
 * head no reader can resolve, or other bytes under it leave the asset missing
 * here, so a catch-up must not count it as already held (#3296).
 *
 * Two shares can also carry the same version. A name whose share has expired is
 * free again, and before the first publish its next share is version 1 like the
 * old one, which a member with a longer time limit still serves. The later
 * share is the newer one then, as long as its content is in the store.
 */
import { assertSafeIri } from '@origintrail-official/dkg-core';
import {
  earliestWorkspaceOperationTimestamp,
  isKnowledgeAssetWorkspaceHeadCorruptError,
  resolveKnowledgeAssetWorkspaceHead,
  workspacePublicQuadsDigest,
  type KnowledgeAssetWorkspaceHead,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, type TripleStore } from '@origintrail-official/dkg-storage';
import type { GraphScopedSwmRecoveryDescriptor } from '../graph-scoped-swm-recovery.js';
import { stripMetadataLiteral } from '../metadata-literal.js';
import type { StoredWorkspaceHeadState } from './swm-snapshot-materializer.js';

const DKG = 'http://dkg.io/ontology/';

/**
 * True when the locally stored head version outranks the descriptor we are
 * about to materialize. BigInt-compared when both parse; anything unparseable
 * is treated as OUTRANKING — failing safe means never destroying local state
 * whose ordering we cannot establish.
 */
export function storedVersionOutranksDescriptor(stored: string, descriptorVersion: string): boolean {
  try {
    return BigInt(stored) > BigInt(descriptorVersion);
  } catch {
    return true;
  }
}

type StoredHeadIdentity = Pick<StoredWorkspaceHeadState, 'version' | 'shareOperationId'>;

/** `isNewerHeld` is the materializer's `isNewerStoredHeadMaterialized`; only two shares of one version need it. */
export async function storedHeadOutranksDescriptor(
  stored: StoredHeadIdentity, descriptor: GraphScopedSwmRecoveryDescriptor, isNewerHeld: () => Promise<boolean>,
): Promise<boolean> {
  return stored.version !== null && (storedVersionOutranksDescriptor(stored.version, descriptor.assertionVersion)
    || await laterShareOfSameVersionIsHeld(stored, descriptor, isNewerHeld));
}

/** True when the store holds a later share than the peer serves, under the same version number. */
export async function laterShareOfSameVersionIsHeld(
  stored: StoredHeadIdentity, descriptor: GraphScopedSwmRecoveryDescriptor, isNewerHeld: () => Promise<boolean>,
): Promise<boolean> {
  return stored.version === descriptor.assertionVersion && stored.shareOperationId !== null
    && stored.shareOperationId !== descriptor.shareOperationId && await isNewerHeld();
}

/** Whether the head and the descriptor say, each of them itself, that different peers may read the asset. */
function accessDiffers(head: KnowledgeAssetWorkspaceHead, descriptor: GraphScopedSwmRecoveryDescriptor): boolean {
  const served = (field: string) => descriptor.metadataQuads
    .filter(row => row.subject === descriptor.operationSubject && row.predicate === `${DKG}${field}`)
    .map(row => stripMetadataLiteral(row.object)).sort().join();
  return head.accessPolicyExplicit && served('accessPolicy') !== ''
    && (served('accessPolicy') !== head.accessPolicy || served('allowedPeer') !== [...head.allowedPeers].sort().join());
}

/** A newer version, or a later share under the same version, with other content or for other peers. */
function headIsNewer(head: KnowledgeAssetWorkspaceHead, descriptor: GraphScopedSwmRecoveryDescriptor): boolean {
  const [stored, served] = [BigInt(head.assertionVersion), BigInt(descriptor.assertionVersion)];
  if (stored !== served) return stored > served;
  // Operations of the same content, such as the copies that Cores sign, are one share.
  if (head.publicQuadsDigest.toLowerCase() === descriptor.publicQuadsDigest.toLowerCase()
    && head.privateMerkleRoot?.toLowerCase() === descriptor.privateMerkleRoot?.toLowerCase()
    && !accessDiffers(head, descriptor)) return false;
  // Such a copy can be signed long after the share was made, so the earliest stamp dates each side.
  const storedAt = Math.min(...head.operationAliases.map(alias => Number(alias.publishedAt ?? Number.NaN)));
  const servedAt = earliestWorkspaceOperationTimestamp(
    descriptor.metadataQuads.filter(row => row.predicate === `${DKG}publishedAt`).map(row => row.object));
  return servedAt !== undefined && storedAt > servedAt;
}

/**
 * True only when the KA's stored head resolves as every reader resolves it, is
 * newer than the descriptor (`headIsNewer`), and its assertion graph holds exactly
 * the content that head commits to: the same quad count and public-quads
 * digest. The descriptor's own commitment cannot vouch for another version's
 * bytes, and an unparseable or ambiguous head does not resolve at all.
 */
export async function newerStoredHeadIsMaterialized(
  store: TripleStore,
  contextGraphId: string,
  descriptor: GraphScopedSwmRecoveryDescriptor,
): Promise<boolean> {
  let head: Awaited<ReturnType<typeof resolveKnowledgeAssetWorkspaceHead>>;
  try {
    head = await resolveKnowledgeAssetWorkspaceHead({
      store,
      graphManager: new GraphManager(store),
      contextGraphId,
      kaUal: descriptor.kaUal,
      subGraphName: descriptor.subGraphName,
      queryOptions: { priority: 'background', source: 'agent.sharedMemorySync.storedHeadProof.resolveHead' },
    });
  } catch (error) {
    // A corrupt head proves nothing. A failed read is not an answer: it
    // propagates, and the round records a materialization failure.
    if (isKnowledgeAssetWorkspaceHeadCorruptError(error)) return false;
    throw error;
  }
  if (head === undefined || !headIsNewer(head, descriptor)) return false;
  // Bounded by one KA's graph: the same read `isGraphAssetMaterialized` makes.
  const content = await store.query(
    `CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${assertSafeIri(head.assertionGraph)}> { ?s ?p ?o } }`,
    { priority: 'background', source: 'agent.sharedMemorySync.storedHeadProof.readGraph' },
  );
  if (content.type !== 'quads' || content.quads.length !== head.publicTripleCount) return false;
  const digest = workspacePublicQuadsDigest(content.quads.map((quad) => ({ ...quad, graph: '' })));
  return digest === head.publicQuadsDigest.toLowerCase();
}
