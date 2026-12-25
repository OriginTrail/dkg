/**
 * What the head this node stores says about the descriptor a peer serves. A
 * newer one answers two separate questions, and this module keeps them apart:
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
 * The same version can also have been shared twice, with other content: the
 * name of an expired share is free again, and its next share has the same
 * version. Nothing orders two copies of one version, except on the node that
 * made both shares: `ownLaterShareIsMaterialized`.
 */
import { assertSafeIri } from '@origintrail-official/dkg-core';
import {
  isKnowledgeAssetWorkspaceHeadCorruptError,
  resolveKnowledgeAssetWorkspaceHead,
  workspacePublicQuadsDigest,
} from '@origintrail-official/dkg-publisher';
import type { KnowledgeAssetWorkspaceHead } from '@origintrail-official/dkg-publisher';
import { GraphManager, type TripleStore } from '@origintrail-official/dkg-storage';
import type { GraphScopedSwmRecoveryDescriptor } from '../graph-scoped-swm-recovery.js';
import { operationPublishedAtMs } from '../swm-operation-timestamp-reader.js';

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

/**
 * True when the stored head already certifies exactly THIS descriptor's
 * version. Anything else, no head at all or an older one, must be rewritten:
 * a stored version that outranks the descriptor or fails to parse is kept
 * before this is asked, so a surviving mismatch is a head that under-states
 * what the store holds. That is reachable whenever a pass replaced the graph
 * and stopped before the head swap, and it never self-heals through partial
 * rounds, which is the only kind of round #2050's scenario gets.
 */
export function storedVersionCertifiesDescriptor(stored: string | null, descriptorVersion: string): boolean {
  if (stored === null) return false;
  try {
    return BigInt(stored) === BigInt(descriptorVersion);
  } catch {
    return false;
  }
}

/**
 * True only when the KA's stored head resolves as every reader resolves it, at
 * a version newer than the descriptor's, and its assertion graph holds exactly
 * the content that head commits to: the same quad count and public-quads
 * digest. The descriptor's own commitment cannot vouch for another version's
 * bytes, and an unparseable or ambiguous head does not resolve at all.
 */
export async function newerStoredHeadIsMaterialized(
  store: TripleStore,
  contextGraphId: string,
  descriptor: GraphScopedSwmRecoveryDescriptor,
): Promise<boolean> {
  const head = await resolveStoredHead(store, contextGraphId, descriptor);
  return head !== undefined && BigInt(head.assertionVersion) > BigInt(descriptor.assertionVersion)
    && await headContentIsStored(store, head);
}

/**
 * True only when this node shared the stored head itself, later than the share
 * of the same version that the descriptor is of, and the content of that head
 * is in the store. A member can still have the earlier share, for example with
 * a longer time limit. It must not replace the later one on the node that made
 * it: that node may be the only one to have it, and its next clean-up would
 * remove the earlier share as expired and leave nothing.
 *
 * `stored` is what the head names. Most rounds end there, without a read: the
 * peer serves the share this node has.
 */
export async function ownLaterShareIsMaterialized(
  store: TripleStore,
  contextGraphId: string,
  descriptor: GraphScopedSwmRecoveryDescriptor,
  stored: { readonly version: string | null; readonly shareOperationId: string | null },
  ownPeerId: string | undefined,
): Promise<boolean> {
  if (ownPeerId === undefined || stored.shareOperationId === null || stored.shareOperationId === descriptor.shareOperationId
    || !storedVersionCertifiesDescriptor(stored.version, descriptor.assertionVersion)) return false;
  const head = await resolveStoredHead(store, contextGraphId, descriptor);
  return head !== undefined && head.publisherPeerId === ownPeerId
    && storedVersionCertifiesDescriptor(head.assertionVersion, descriptor.assertionVersion)
    && head.publishedAt !== undefined
    && Number(head.publishedAt) > operationPublishedAtMs(
      descriptor.metadataQuads.filter(({ subject }) => subject === descriptor.operationSubject), descriptor.operationSubject)
    && await headContentIsStored(store, head);
}

async function resolveStoredHead(
  store: TripleStore, contextGraphId: string, descriptor: GraphScopedSwmRecoveryDescriptor,
): Promise<KnowledgeAssetWorkspaceHead | undefined> {
  try {
    return await resolveKnowledgeAssetWorkspaceHead({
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
    if (isKnowledgeAssetWorkspaceHeadCorruptError(error)) return undefined;
    throw error;
  }
}

async function headContentIsStored(store: TripleStore, head: KnowledgeAssetWorkspaceHead): Promise<boolean> {
  // Bounded by one KA's graph: the same read `isGraphAssetMaterialized` makes.
  const content = await store.query(
    `CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${assertSafeIri(head.assertionGraph)}> { ?s ?p ?o } }`,
    { priority: 'background', source: 'agent.sharedMemorySync.storedHeadProof.readGraph' },
  );
  if (content.type !== 'quads' || content.quads.length !== head.publicTripleCount) return false;
  const digest = workspacePublicQuadsDigest(content.quads.map((quad) => ({ ...quad, graph: '' })));
  return digest === head.publicQuadsDigest.toLowerCase();
}
