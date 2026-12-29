// SPDX-License-Identifier: Apache-2.0

/**
 * An author's list can be older than what this node holds. After the share of a
 * name has expired, the next one has the same asset and version, and until the
 * author has signed a new list, other nodes still hand the old one around, also
 * back to the author. Writing it over the later share would bring the expired
 * content back, and a publish of the later share would fail.
 *
 * A listed row says when the author finished its content: the time is part of
 * the seal. So this node keeps the share that its head names, if the share has
 * a newer version, or other content that was shared after the listed content
 * was finished. The content has to be stored: a head alone holds nothing.
 *
 * Both times come from the author, so the rule is the same on every node: the
 * author's own, a member's, and a second one with the same wallet, which still
 * takes a share that was made on the first.
 *
 * While this node publishes what it holds, not even a later share takes its
 * place ({@link assertPlaceIsFree}).
 */
import {
  computeKaProjectionDigestV1, encodeCanonicalCgSharedPublicRootProjectionV1, unpackDeterministicRootlessKnowledgeAssetId,
  type AuthorCatalogRowV1, type AuthorCatalogScopeV1, type VerifiedCatalogSealBindingSnapshotV1, type VerifiedCatalogSealBindingV1,
} from '@origintrail-official/dkg-core';
import { swmKaWriteLockKey, withKeyedLocks, workspacePublicQuadsDigest } from '@origintrail-official/dkg-publisher';
import { deleteByPatternWithoutCount, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';

import { parseNQuads } from '../dkg-agent-utils.js';
import {
  readExactSealSubjectRowsV1, snapshotRfc64SemanticTransitionV1,
  type Rfc64SemanticTransitionLocationV1, type Rfc64SemanticTransitionPreimageV1,
} from '../rfc64/catalog-semantic-authority-transition-v1.js';
import { failRfc64PublicCatalogNativeV1 as fail } from '../rfc64/public-catalog-native-errors-v1.js';
import { graphHoldsContent, resolveStoredHead, sharedAtOf } from '../sync/requester/swm-stored-head-proof.js';

/** What the store had at a row's place when its turn came, before the list wrote to it. */
type Held = Readonly<Rfc64SemanticTransitionPreimageV1>;
type Scope = Readonly<AuthorCatalogScopeV1>;
type Row = Readonly<AuthorCatalogRowV1>;
/** The places that a list did not write to, each with the write lock of its asset. */
type Kept = Map<Held, string>;

/** The listed content of the rows whose later share this node kept. */
const listedContent = new WeakMap<VerifiedCatalogSealBindingV1, readonly Quad[]>();

/** For the step that copies a published asset into verifiable memory: a kept share is not what was published. */
export const listedContentOfKeptRowV1 = (binding: VerifiedCatalogSealBindingV1): readonly Quad[] | undefined =>
  listedContent.get(binding);

/**
 * What the store has at a place now, for the decision about it. The caller holds the asset's write lock, so no share can
 * arrive before the decision is carried out. The journal takes it, so that a rollback gives back what was there.
 */
export async function readHeldUnderLockV1(
  store: TripleStore, journal: Held[], place: Readonly<Rfc64SemanticTransitionLocationV1>,
): Promise<Held> {
  const [held] = await snapshotRfc64SemanticTransitionV1(store, [place]);
  journal.push(held!);
  return held!;
}

/**
 * How a listed row counts as applied while this node keeps its later share, or
 * undefined if the listed content has to be written. `kept` takes the places
 * that the list did not touch: a rollback leaves them alone, too.
 */
export async function keepLaterShareThanListedV1<Evidence>(
  store: TripleStore, scope: Scope, held: Held, kept: Kept,
  listed: Readonly<{
    row: Row; sealBinding: VerifiedCatalogSealBindingSnapshotV1; sealBindingCapability: VerifiedCatalogSealBindingV1;
    projectionBytes: Uint8Array; expectedEvidence: Evidence;
  }>,
): Promise<Readonly<{ swmGraph: string; publicQuadsDigest: string; evidence: Evidence }> | undefined> {
  const finishedAt = Date.parse(listed.sealBinding.seal.assertionFinalizedAt);
  if (!await holdsOtherShare(store, scope, held, listed.row, finishedAt)) return undefined;
  kept.set(held, writeLockOf(scope, listed.row));
  const quads = parseNQuads(new TextDecoder().decode(listed.projectionBytes));
  listedContent.set(listed.sealBindingCapability, quads);
  return { swmGraph: held.swmGraph, publicQuadsDigest: workspacePublicQuadsDigest(quads), evidence: listed.expectedEvidence };
}

/**
 * True when a row that has left the list ends without the share that this node
 * holds: other content than the row's was written after the row was applied.
 * Only the seal goes then. It came with the row, and a seal that no row names
 * would stop the first list that this node takes after it has lost its place.
 */
export async function endRowBesideLaterShareV1(store: TripleStore, scope: Scope, held: Held, kept: Kept, row: Row): Promise<boolean> {
  if (!await holdsOtherShare(store, scope, held, row, 0)) return false;
  kept.set(held, writeLockOf(scope, row));
  await deleteByPatternWithoutCount(store, { graph: held.sealMetaGraph, subject: held.sealSubject },
    { source: 'rfc64-public-catalog-native-deactivation' });
  return true;
}

/**
 * When a list is taken back, the kept shares stay as they are, and their rows
 * have their seals again. A share that arrived since then may have brought a
 * seal of its own to the same place. That one stays, because the rows of two
 * seals together are not a valid seal.
 */
export async function restoreSealsBesideLaterSharesV1(
  store: TripleStore, writeLocks: Map<string, Promise<void>>, kept: ReadonlyMap<Held, string>,
): Promise<void> {
  const source = 'rfc64-public-catalog-transition-rollback';
  for (const [{ sealMetaGraph, sealSubject, sealQuads }, lock] of kept) {
    if (sealQuads.length === 0) continue;
    await withKeyedLocks(writeLocks, [lock], async () => {
      const now = await readExactSealSubjectRowsV1(store, sealMetaGraph, sealSubject, source);
      // What a removal that was cut short has left of the same seal is completed.
      const isOther = now.some(row => !sealQuads.some(quad => quad.predicate === row.predicate && quad.object === row.object));
      if (!isOther && now.length < sealQuads.length) await store.insert(sealQuads.map(quad => ({ ...quad })), { source });
    });
  }
}

const writeLockOf = (scope: Scope, row: Row): string => swmKaWriteLockKey(scope.contextGraphId, scope.subGraphName ?? undefined,
  unpackDeterministicRootlessKnowledgeAssetId(scope.networkId, BigInt(row.kaId)).ual);

/** Whether a publish of the asset runs on this node, or has sent a transaction whose result is not known. */
export type IsPublishOpen = (contextGraphId: string, kaUal: string) => Promise<boolean>;

/**
 * Before a list puts other content at a place, or takes the content of an ended row away (without `listed`): throws
 * while this node publishes what is there, because only that content can be recorded once the transaction is mined. A
 * list applies as a whole, so all of it waits, and the node takes it with a later round. No answer counts as open.
 */
export async function assertPlaceIsFree(
  isPublishOpen: IsPublishOpen | undefined, scope: Scope, kaUal: string, held: Held, listed?: Row,
): Promise<void> {
  if (isPublishOpen === undefined || held.graphQuads.length === 0) return;
  if (listed !== undefined && contentDigestOf(held) === listed.projectionDigest) return;
  if (!await isPublishOpen(scope.contextGraphId, kaUal).catch(() => true)) return;
  fail('catalog-native-receiver-activation',
    `this node publishes the share of ${kaUal} that it holds, so the list waits until the result is known`);
}

/** Whether the store has a share of the row's asset, with its content, that is newer or was made after `since`. */
async function holdsOtherShare(store: TripleStore, scope: Scope, held: Held, row: Row, since: number): Promise<boolean> {
  if (contentDigestOf(held) === row.projectionDigest) return false;
  const { ual } = unpackDeterministicRootlessKnowledgeAssetId(scope.networkId, BigInt(row.kaId));
  const head = await resolveStoredHead(store, scope.contextGraphId, { kaUal: ual, subGraphName: scope.subGraphName ?? undefined });
  if (head === undefined || BigInt(head.assertionVersion) < BigInt(row.assertionVersion)) return false;
  return (BigInt(head.assertionVersion) > BigInt(row.assertionVersion) || sharedAtOf(head) > since)
    && await graphHoldsContent(store, head.assertionGraph, head);
}

/** In the canonical form of the terms, because a store may spell them its own way. */
function contentDigestOf({ graphQuads }: Held): string | undefined {
  try {
    return computeKaProjectionDigestV1(encodeCanonicalCgSharedPublicRootProjectionV1(graphQuads));
  } catch {
    return undefined;
  }
}
