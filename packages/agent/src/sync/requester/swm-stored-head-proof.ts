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
 *
 * While this node publishes what it stores, even a newer one that a peer serves
 * waits: only the content that the transaction carries can be recorded once it
 * is mined (`publishKeepsStoredHead`). The next sync brings the newer one.
 *
 * Once a version is published here, neither a copy of it nor an older version
 * comes back to shared memory (`contentIsPublished`, `laterVersionIsPublished`).
 * Other content with the same number does: its author can have shared it while
 * the publication waited for the chain.
 */
import { assertSafeIri, createGraphKnowledgeAssetScope, isSafeIri, knowledgeAssetLayerGraphUri, MemoryLayer } from '@origintrail-official/dkg-core';
import {
  earliestWorkspaceOperationTimestamp,
  isKnowledgeAssetWorkspaceHeadCorruptError,
  isPublishedContentHere,
  resolveKnowledgeAssetWorkspaceHead,
  shareContentRoot,
  workspacePublicQuadsDigest,
  type KnowledgeAssetWorkspaceHead,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import type { GraphScopedSwmRecoveryDescriptor } from '../graph-scoped-swm-recovery.js';
import { normalizeHex32 } from './finalized-swm-twin-literals.js';
import { takeOverDigestOfDescriptor, takesOverDigestOf } from './swm-earlier-digest.js';
import { contextGraphIdOf } from './swm-stored-head-read.js';
import type { SharedMemorySnapshotMaterializer, StoredWorkspaceHeadState } from './swm-snapshot-materializer.js';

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
  // Without an operation id the head names several, such as the share and the copy that a Core signed of it.
  return stored.version === descriptor.assertionVersion
    && stored.shareOperationId !== descriptor.shareOperationId && await isNewerHeld();
}

/**
 * True when the stored head already certifies exactly THIS descriptor's
 * version. Anything else — no head at all, or an older one — must be
 * rewritten once `storedHeadOutranksDescriptor` has ruled out every stored
 * version that outranks or fails to parse: a surviving mismatch is a head that
 * under-states what the store holds. That is reachable whenever a pass replaced
 * the graph and stopped before the head swap, and it never self-heals through
 * partial rounds — which is the only kind of round #2050's scenario gets.
 */
export function headCertifiesDescriptor(stored: string | null, descriptorVersion: string): boolean {
  if (stored === null) return false;
  try {
    return BigInt(stored) === BigInt(descriptorVersion);
  } catch {
    return false;
  }
}

/** A later version than the one that the peer serves is published here: the asset is held. */
export const laterVersionIsPublished = (
  { published }: Pick<StoredWorkspaceHeadState, 'published'>, { assertionVersion }: GraphScopedSwmRecoveryDescriptor,
): boolean => published !== undefined && published.version > BigInt(assertionVersion);

/**
 * What the peer serves is the published version that this node holds, and nothing of the asset is left in shared
 * memory but at most a whole head of that version. A head in part, or an older one, is written over as before: the
 * proof after the write then clears it away with the copy. Without `publicQuads` the caller has the peer's digest only,
 * and the content that Verified Memory holds must have it.
 */
export async function contentIsPublished(
  store: TripleStore, { published, version, needsRepair }: StoredWorkspaceHeadState,
  descriptor: GraphScopedSwmRecoveryDescriptor, publicQuads?: readonly Quad[],
): Promise<boolean> {
  if (published === undefined || needsRepair || (version !== null && !headCertifiesDescriptor(version, descriptor.assertionVersion))) return false;
  const { subGraphName, kaUal, assertionVersion, privateMerkleRoot, publicQuadsCount } = descriptor;
  const contextGraphId = contextGraphIdOf(descriptor);
  if (publicQuads === undefined && published.version !== BigInt(assertionVersion)) return false;
  const quads = publicQuads ?? (publicQuadsCount === 0 ? [] : await readContent(store,
    knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(kaUal, assertionVersion), subGraphName),
    { publicTripleCount: publicQuadsCount, publicQuadsDigest: descriptor.publicQuadsDigest }));
  if (quads === null) return false;
  return await isPublishedContentHere(store, published, {
    contextGraphId, subGraphName, kaUal, assertionVersion, publicTriples: quads.length,
    merkleRoot: () => shareContentRoot(quads, privateMerkleRoot === undefined ? undefined : ethers.getBytes(normalizeHex32(privateMerkleRoot))),
    ...(version === null ? { noHead: descriptor } : {}),
  }, 'agent.sharedMemorySync.publishedContent');
}

/** For a descriptor with other content than the stored head. No answer counts as open. */
export async function publishKeepsStoredHead(
  materializer: Pick<SharedMemorySnapshotMaterializer, 'isPublishOpen'>, contextGraphId: string,
  stored: StoredHeadIdentity, { kaUal, shareOperationId }: GraphScopedSwmRecoveryDescriptor,
): Promise<boolean> {
  return stored.version !== null && stored.shareOperationId !== shareOperationId
    && await materializer.isPublishOpen?.(contextGraphId, kaUal).catch(() => true) === true;
}

/** What a share contains, the same on every node and in every copy of it. */
const contentOf = ({ publicQuadsDigest, privateMerkleRoot }: Pick<KnowledgeAssetWorkspaceHead, 'publicQuadsDigest' | 'privateMerkleRoot'>) =>
  `${publicQuadsDigest} ${privateMerkleRoot ?? ''}`.toLowerCase();

/** Cores sign copies of a share, some of them long after it was made, so the earliest stamp dates it. NaN without one. */
export const sharedAtOf = (head: KnowledgeAssetWorkspaceHead): number =>
  Math.min(...head.operationAliases.map(alias => Number(alias.publishedAt ?? Number.NaN)));

/** A newer version, or a later share under the same version. */
function headIsNewer(head: KnowledgeAssetWorkspaceHead, descriptor: GraphScopedSwmRecoveryDescriptor): boolean {
  const [stored, served] = [BigInt(head.assertionVersion), BigInt(descriptor.assertionVersion)];
  if (stored !== served) return stored > served;
  const storedAt = sharedAtOf(head);
  const servedAt = earliestWorkspaceOperationTimestamp(
    descriptor.metadataQuads.filter(row => row.predicate === `${DKG}publishedAt`).map(row => row.object));
  if (servedAt === undefined) return false;
  const [storedContent, servedContent] = [contentOf(head), contentOf(descriptor)];
  // Of two shares made at the same instant, every node keeps the same one.
  if (storedContent !== servedContent) return storedAt > servedAt || (storedAt === servedAt && storedContent > servedContent);
  // The clean-up goes by the time of the share that the head names, so the later one stays for the same content too. A
  // publish needs to know who may read it, though: a head that does not say so is replaced.
  return head.accessPolicyExplicit && storedAt > servedAt;
}

/** The KA's stored head as every reader resolves it, or undefined without one or with a corrupt one, which proves nothing. */
export async function resolveStoredHead(
  store: TripleStore, contextGraphId: string, { kaUal, subGraphName }: Pick<GraphScopedSwmRecoveryDescriptor, 'kaUal' | 'subGraphName'>,
): Promise<KnowledgeAssetWorkspaceHead | undefined> {
  try {
    return await resolveKnowledgeAssetWorkspaceHead({
      store,
      graphManager: new GraphManager(store),
      contextGraphId,
      kaUal,
      subGraphName,
      queryOptions: { priority: 'background', source: 'agent.sharedMemorySync.storedHeadProof.resolveHead' },
    });
  } catch (error) {
    // A failed read is not an answer: it propagates, and the round records a materialization failure.
    if (isKnowledgeAssetWorkspaceHeadCorruptError(error)) return undefined;
    throw error;
  }
}

/**
 * True only when the KA's stored head resolves as every reader resolves it, is
 * newer than the descriptor (`headIsNewer`), and its assertion graph holds exactly
 * the content that head commits to: the same quad count and public-quads
 * digest. The descriptor's own commitment cannot vouch for another version's
 * bytes, and an unparseable or ambiguous head does not resolve at all.
 *
 * A head can name the descriptor's rows by another digest: one that this node
 * wrote under another system language, or that of the text which another store
 * gives for letters such as é. It is compared under the descriptor's digest
 * then. A later share of the same content stays, with its access settings and
 * its time, and takes over that digest. The caller holds the asset's
 * shared-memory write lock.
 */
export async function newerStoredHeadIsMaterialized(
  store: TripleStore,
  contextGraphId: string,
  descriptor: GraphScopedSwmRecoveryDescriptor,
): Promise<boolean> {
  let head = await resolveStoredHead(store, contextGraphId, descriptor);
  const recordedDigest = head?.publicQuadsDigest;
  let held: Quad[] | null | undefined;
  if (head !== undefined && takesOverDigestOf(descriptor) && head.assertionVersion === descriptor.assertionVersion
    && head.publicTripleCount === descriptor.publicQuadsCount && head.publicQuadsDigest !== descriptor.publicQuadsDigest) {
    held = await readContent(store, head.assertionGraph, head);
    if (held !== null && workspacePublicQuadsDigest(held, descriptor.publicQuadsDigest) === descriptor.publicQuadsDigest) {
      head = { ...head, publicQuadsDigest: descriptor.publicQuadsDigest };
    }
  }
  if (head === undefined || !headIsNewer(head, descriptor)) return false;
  // For the same content, a copy that this node could not serve is replaced by the one that the peer serves.
  if (head.assertionVersion === descriptor.assertionVersion && contentOf(head) === contentOf(descriptor)) {
    for (const { snapshotLocator } of head.operationAliases) {
      if (snapshotLocator.kind === 'store' ? snapshotLocator.ref !== recordedDigest
        : !isSafeIri(snapshotLocator.graph) || !await graphHoldsContent(store, snapshotLocator.graph, head)) return false;
    }
    if (held) await takeOverDigestOfDescriptor(store, descriptor, held);
  }
  return held === undefined ? graphHoldsContent(store, head.assertionGraph, head) : held !== null;
}

type ContentIdentity = Pick<KnowledgeAssetWorkspaceHead, 'publicTripleCount' | 'publicQuadsDigest'>;

export const graphHoldsContent = async (store: TripleStore, graph: string, content: ContentIdentity): Promise<boolean> =>
  await readContent(store, graph, content) !== null;

/** The graph's content, or null when it is not the expected one. */
async function readContent(store: TripleStore, graph: string, expected: ContentIdentity): Promise<Quad[] | null> {
  // Bounded by one KA's graph: the same read `isGraphAssetMaterialized` makes.
  const content = await store.query(
    `CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${assertSafeIri(graph)}> { ?s ?p ?o } }`,
    { priority: 'background', source: 'agent.sharedMemorySync.storedHeadProof.readGraph' },
  );
  if (content.type !== 'quads' || content.quads.length !== expected.publicTripleCount) return null;
  const quads = content.quads.map((quad) => ({ ...quad, graph: '' }));
  const digest = expected.publicQuadsDigest.toLowerCase();
  return workspacePublicQuadsDigest(quads, digest) === digest ? quads : null;
}
