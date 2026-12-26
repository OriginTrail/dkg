// SPDX-License-Identifier: Apache-2.0

/**
 * The author's seal of a share that the signed catalog delivered.
 *
 * The root scope of a catalog-owned graph takes no gossiped shares, so the
 * publisher's `SharedMemoryAuthorSealKeeper` never sees the seal such a share
 * carries. The catalog receiver writes the seal next to the content instead,
 * in the graph's catalog metadata, where VM publish doesn't look. The graph's
 * curator, who publishes its members' shared assets, therefore moves the seal
 * to the author's coordinate in the graph's `_meta` when it publishes the
 * asset. From there on the publish, its records and its clean-up are the same
 * as for a gossiped share.
 *
 * The rules are the keeper's: only a node of the curator does this, an author
 * who lives on this node keeps the seal its own finalize wrote, and a seal
 * counts only when its signature recovers the author and it commits to exactly
 * the content this node holds.
 */

import {
  ASSERTION_SEAL_PREDICATES,
  CanonicalGraphScopedAuthorSealError,
  PUBLISH_NOT_FULL_SHARE_CODE,
  assertSafeIri,
  canonicalGraphScopedAuthorSealFromAssertionSealV1,
  canonicalizeAuthorSealStoreRoundTripRowV1,
  compileRfc64AuthorSealReadOperationV1,
  computeCanonicalGraphScopedAuthorSealDigestV1,
  createGraphKnowledgeAssetScope,
  createOperationContext,
  decodeCanonicalGraphScopedAuthorSealRenderedRowsV1,
  deriveCanonicalGraphScopedAuthorSealPlacementV1,
  escapeSparqlLiteral,
  knowledgeAssetAgentAddressesEqual,
  parseAssertionSealQuads,
  type CanonicalGraphScopedAuthorSealCoordinateV1,
  type ContextGraphIdV1,
  type DecodedCanonicalGraphScopedAuthorSealRowsV1,
  type Logger,
} from '@origintrail-official/dkg-core';
import { GraphManager, PrivateContentStore, type Quad, type SharedMemoryGraphScope, type TripleStore } from '@origintrail-official/dkg-storage';
import {
  assertionLifecycleWriteLockKey,
  keepSharedMemoryAuthorSeal,
  validateSealedKnowledgeAssetPayload,
  verifySharedMemoryAuthorSeal,
  withKeyedLocks,
} from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';

import { resolveDurableGraphScopedAuthorSealCandidateV1 } from './durable-author-seal-resolver-v1.js';

/** One asset name in a graph, or in one of its sub-graphs. */
export interface SharedAssetNameV1 {
  readonly contextGraphId: string;
  readonly name: string;
  readonly subGraphName?: string;
}

/** What this needs of the agent. */
export interface CatalogShareSealHost {
  readonly store: TripleStore;
  readonly writeLocks: Map<string, Promise<void>>;
  readonly log: Pick<Logger, 'info' | 'warn'>;
  isCuratorOf(contextGraphId: string): Promise<boolean>;
  /** The addresses of the agents that live on this node. */
  localAuthors(): readonly string[];
  loadSharedQuads(asset: SharedAssetNameV1, scope: SharedMemoryGraphScope): Promise<Quad[]>;
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function catalogCoordinate(asset: SharedAssetNameV1, author: string): CanonicalGraphScopedAuthorSealCoordinateV1 {
  return {
    contextGraphId: asset.contextGraphId,
    subGraphName: asset.subGraphName ?? null,
    authorAddress: author.toLowerCase(),
    assertionCoordinate: asset.name,
  } as CanonicalGraphScopedAuthorSealCoordinateV1;
}

/** Where the catalog keeps this seal, or undefined for a graph or name that no catalog row can carry. */
function catalogPlacement(asset: SharedAssetNameV1, author: string) {
  try {
    return deriveCanonicalGraphScopedAuthorSealPlacementV1(catalogCoordinate(asset, author));
  } catch (error) {
    if (error instanceof CanonicalGraphScopedAuthorSealError) return undefined;
    throw error;
  }
}

/** The catalog's metadata graph, and what stands before and after the author in the seal subject of this name. */
function catalogSubjectsOfName(asset: SharedAssetNameV1) {
  const one = catalogPlacement(asset, `0x${'11'.repeat(20)}`);
  const two = catalogPlacement(asset, `0x${'22'.repeat(20)}`);
  if (one === undefined || two === undefined) return undefined;
  // The two subjects differ in the author's digits only, so the first difference is right after its `0x`.
  const author = [...one.subject].findIndex((char, at) => char !== two.subject[at]) - 2;
  return { metaGraph: one.metaGraph, prefix: one.subject.slice(0, author), suffix: one.subject.slice(author + 42) };
}

/** The complete seal of `author` that a catalog share brought, or undefined. Its signature is not checked here. */
export async function readCatalogShareAuthorSeal(
  store: TripleStore, asset: SharedAssetNameV1, author: string,
): Promise<DecodedCanonicalGraphScopedAuthorSealRowsV1 | undefined> {
  if (!EVM_ADDRESS.test(author) || catalogPlacement(asset, author) === undefined) return undefined;
  const coordinate = catalogCoordinate(asset, author);
  const read = compileRfc64AuthorSealReadOperationV1({ coordinate });
  const result = await store.query(read.sparql, {
    source: 'agent.vmPublish.catalogShareSeal', maxResponseBytes: read.responseByteCeiling,
  });
  if (result.type !== 'bindings' || result.bindings.length === 0) return undefined;
  try {
    return decodeCanonicalGraphScopedAuthorSealRenderedRowsV1(
      result.bindings.map((row) => canonicalizeAuthorSealStoreRoundTripRowV1({
        subject: read.subjectIri, predicate: row['p']!, object: row['o']!, graph: read.graphIri,
      })),
      coordinate,
    );
  } catch (error) {
    if (error instanceof CanonicalGraphScopedAuthorSealError) return undefined;
    throw error;
  }
}

function isLocalAuthor(host: CatalogShareSealHost, author: string): boolean {
  return host.localAuthors().some((local) => knowledgeAssetAgentAddressesEqual(local, author));
}

/**
 * The other authors whose seal for this name a catalog share brought to this node of the graph's curator;
 * with `only`, that author if they are one of them. Their seal is read by its exact name. All of them can
 * only be found by going through the seals of the graph's catalog metadata.
 */
export async function catalogShareAuthors(
  host: CatalogShareSealHost, asset: SharedAssetNameV1, only?: string,
): Promise<string[]> {
  const authors = only === undefined ? await namesakeAuthors(host.store, asset) : [only];
  const others = authors.filter((author) => EVM_ADDRESS.test(author) && !isLocalAuthor(host, author));
  if (others.length === 0) return [];
  const complete: string[] = [];
  for (const author of others) {
    // `_meta` names authors in EIP-55 form, and so does the seal this node keeps from the catalog's.
    if (await readCatalogShareAuthorSeal(host.store, asset, author)) complete.push(ethers.getAddress(author.toLowerCase()));
  }
  return complete.length > 0 && await host.isCuratorOf(asset.contextGraphId) ? complete : [];
}

async function namesakeAuthors(store: TripleStore, asset: SharedAssetNameV1): Promise<string[]> {
  const subjects = catalogSubjectsOfName(asset);
  if (subjects === undefined) return [];
  const { metaGraph, prefix, suffix } = subjects;
  // sparql-scan-allow: R4 -- exact catalog metadata graph and one bound seal predicate, fenced by the exact subject prefix and suffix of this name
  const found = await store.query(
    `SELECT DISTINCT ?s WHERE {
      GRAPH <${assertSafeIri(metaGraph)}> {
        ?s <${ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT}> ?root .
        FILTER(STRSTARTS(STR(?s), "${escapeSparqlLiteral(prefix)}"))
        FILTER(STRENDS(STR(?s), "${escapeSparqlLiteral(suffix)}"))
      }
    }`, { source: 'agent.assertionAuthor.catalogScan' },
  );
  return (found.type === 'bindings' ? found.bindings : [])
    .map((row) => row['s']!.slice(prefix.length, -suffix.length));
}

/** The held content is not what the seal commits to. */
class SealedContentMismatch extends Error {}

/** Check the seal against the content this node holds, then record it under the author's coordinate in `_meta`. */
async function keepVerifiedSeal(
  host: CatalogShareSealHost, asset: SharedAssetNameV1, decoded: DecodedCanonicalGraphScopedAuthorSealRowsV1,
): Promise<{ readonly author: string } | { readonly refused: string }> {
  const { payload } = decoded;
  const { contextGraphId, name, subGraphName } = asset;
  const scope = createGraphKnowledgeAssetScope(payload.kaUal, payload.assertionVersion);
  const publicQuads = await host.loadSharedQuads(asset, {
    kind: 'named-lifecycle', identity: { agentAddress: scope.agentAddress, kaNumber: BigInt(scope.kaNumber) },
  });
  const privateQuads = await new PrivateContentStore(host.store, new GraphManager(host.store))
    .getKnowledgeAssetPrivateTriples(contextGraphId, scope, subGraphName);
  const mismatch = (what: string) => () => new SealedContentMismatch(what);
  try {
    const seal = parseAssertionSealQuads(decoded.rows, decoded.placement.subject)!;
    await validateSealedKnowledgeAssetPayload(seal, publicQuads, privateQuads, {
      emptyPayload: mismatch('its content is not in shared memory on this node'),
      countMismatch: (part) => new SealedContentMismatch(`this node does not hold the ${part} triples the seal counts`),
      privateRootMismatch: mismatch('the seal does not commit to the private content on this node'),
      rootMismatch: mismatch('the seal does not commit to the content on this node'),
    });
  } catch (error) {
    if (error instanceof SealedContentMismatch) return { refused: error.message };
    throw error;
  }
  const verdict = verifySharedMemoryAuthorSeal({ assertionName: name, authorSeal: decoded.canonicalSealBytes }, {
    contextGraphId, ...(subGraphName ? { subGraphName } : {}),
    kaUal: scope.ual, assertionVersion: scope.assertionVersion,
    publicTripleCount: Number(payload.publicTripleCount), privateTripleCount: Number(payload.privateTripleCount),
    ...(payload.privateMerkleRoot === null ? {} : { privateMerkleRoot: ethers.getBytes(payload.privateMerkleRoot) }),
    merkleRoot: ethers.getBytes(payload.assertionMerkleRoot),
  });
  if (verdict.kind !== 'verified') return { refused: verdict.kind === 'rejected' ? verdict.reason : 'it is empty' };
  const author = verdict.verified.seal.authorAddress;
  const outcome = await withKeyedLocks(
    host.writeLocks,
    [assertionLifecycleWriteLockKey(contextGraphId, name, author, subGraphName)],
    () => keepSharedMemoryAuthorSeal(host.store, verdict.verified),
  );
  return outcome.kind === 'kept' ? { author } : { refused: outcome.reason };
}

/**
 * Before a publish of `author`'s asset reads the seal from `_meta`: keep the
 * seal a catalog share brought when `_meta` holds none, or an older one (the
 * member shared the asset again). Returns the author as
 * `_meta` spells it, whichever way the caller did. Without a usable seal in either place the publish is
 * refused before anything is sent.
 */
export async function keepCatalogShareAuthorSeal(
  host: CatalogShareSealHost, asset: SharedAssetNameV1, author: string,
): Promise<string> {
  if (!EVM_ADDRESS.test(author) || isLocalAuthor(host, author)) return author;
  const shared = await readCatalogShareAuthorSeal(host.store, asset, author);
  const decoded = shared !== undefined && await host.isCuratorOf(asset.contextGraphId) ? shared : undefined;
  if (decoded === undefined && author === ethers.getAddress(author.toLowerCase())) return author;
  const held = await resolveDurableGraphScopedAuthorSealCandidateV1({
    store: host.store, contextGraphId: asset.contextGraphId as ContextGraphIdV1, agentAddress: author.toLowerCase(),
    assertionCoordinate: asset.name, subGraphName: asset.subGraphName, source: 'agent.vmPublish.heldSeal',
  });
  // The caller may spell the address differently from `_meta`. The rest of the publish reads by the
  // exact spelling, so a first attempt and a later one both go on with the one `_meta` holds.
  const heldAs = held?.coordinate.agentAddress ?? author;
  if (decoded === undefined) return heldAs;
  if (held !== undefined && (
    BigInt(held.seal.assertionVersion ?? 0) > BigInt(decoded.payload.assertionVersion)
    || computeCanonicalGraphScopedAuthorSealDigestV1(canonicalGraphScopedAuthorSealFromAssertionSealV1(held.seal)) === decoded.sealDigest
  )) return heldAs;

  const ctx = createOperationContext('publishFromSWM');
  const label = `the author seal of "${asset.name}" (${decoded.payload.kaUal} version ${decoded.payload.assertionVersion})`;
  const kept = await keepVerifiedSeal(host, asset, decoded);
  if ('author' in kept) {
    host.log.info(ctx, `Kept ${label} from its catalog share`);
    return kept.author;
  }
  if (held !== undefined) {
    host.log.warn(ctx, `Did not replace ${label} with the one of its catalog share: ${kept.refused}`);
    return heldAs;
  }
  throw Object.assign(
    new Error(
      `Cannot publish "${asset.name}" in context graph "${asset.contextGraphId}": ` +
        `the seal that came with the share of ${author} cannot be used, ${kept.refused}.`,
    ),
    { code: PUBLISH_NOT_FULL_SHARE_CODE },
  );
}
