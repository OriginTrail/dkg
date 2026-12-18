import { ethers } from 'ethers';
import {
  ASSERTION_SEAL_PREDICATES, GRAPH_KA_CONTENT_SCOPE_VERSION, assertSafeIri,
  contextGraphMetaUri, createGraphKnowledgeAssetScope, isSwmMerkleExcludedQuad,
  type AssertionSeal, type GraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import type { GraphManager, Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { matchesReservation, readAssertionLifecycleRecord } from './assertion-lifecycle-record.js';
import { resolveKnowledgeAssetWorkspaceHead } from './workspace-resolution.js';
import { workspacePublicQuadsDigest } from './workspace-snapshot-store.js';
import { assertNoKnowledgeAssetPayloadNamedGraphs } from './knowledge-asset-graph-policy.js';
import { skolemizeKnowledgeAssetParts } from './auto-partition.js';
import { computePrivateRootV10 as computePrivateRoot, computeFlatKCRootV10 as computeFlatKCRoot } from './merkle.js';

interface PullRecoveryProof {
  store: TripleStore;
  graphManager: GraphManager;
  contextGraphId: string;
  name: string;
  agentAddress: string;
  subGraphName?: string;
  operationId: string | undefined;
  archived: ResolvedAssertionSource['loadedSeal'] | undefined;
  activeSubjects: string[];
  shareComplete: boolean;
  readPublicQuads: (graph: string) => Promise<Quad[]>;
  readPrivateQuads: (scope: GraphKnowledgeAssetScope) => Promise<Quad[]>;
}

export interface ResolvedAssertionSource {
  loadedSeal: { seal: AssertionSeal; subject: string; quads: Quad[] };
  scope: GraphKnowledgeAssetScope;
  payload: Awaited<ReturnType<typeof validateGraphScopedPayloadAgainstSeal>>;
}

/** Pull and offer replacement must prove the same interrupted clear. */
export async function verifyPullRecoverySeal(input: PullRecoveryProof): Promise<ResolvedAssertionSource | undefined> {
  const { archived, store, contextGraphId, activeSubjects } = input;
  if (!archived || !await survivingSealMatches(store, contextGraphId, activeSubjects, archived, input.shareComplete)) return undefined;
  const lifecycle = await readAssertionLifecycleRecord(
    store, contextGraphId, input.agentAddress, input.name, input.subGraphName, 'strict-reservation',
  );
  return verifyDurableSharedSeal({ ...input, lifecycle });
}

export async function survivingSealMatches(
  store: TripleStore, contextGraphId: string, activeSubjects: readonly string[], archived: ResolvedAssertionSource['loadedSeal'], complete: boolean,
): Promise<boolean> {
  if (!complete) return false;
  // A partial clear can only REMOVE fields. Conflicting surviving fields may
  // belong to a newer finalized draft and must never authorize its replacement.
  const predicates = new Set<string>(Object.values(ASSERTION_SEAL_PREDICATES));
  const archivedTerms = new Set(archived.quads.map((quad) => JSON.stringify([quad.predicate, quad.object])));
  for (const subject of activeSubjects) {
    const result = await store.query(
      `CONSTRUCT { <${assertSafeIri(subject)}> ?p ?o } WHERE {
        GRAPH <${assertSafeIri(contextGraphMetaUri(contextGraphId))}> { <${assertSafeIri(subject)}> ?p ?o }
      }`,
    );
    if (result.type !== 'quads' || result.quads.some((quad) => predicates.has(quad.predicate)
      && !archivedTerms.has(JSON.stringify([quad.predicate, quad.object])))) return false;
  }
  return true;
}

export async function verifyDurableSharedSeal(input: Omit<PullRecoveryProof,
  'name' | 'agentAddress' | 'activeSubjects' | 'shareComplete'> & {
    lifecycle: Awaited<ReturnType<typeof readAssertionLifecycleRecord>>;
  }): Promise<ResolvedAssertionSource | undefined> {
  const { store, graphManager, contextGraphId, subGraphName, lifecycle, archived, operationId, readPublicQuads, readPrivateQuads } = input;
  if (!archived || archived.seal.contentScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION) return undefined;
  const { seal } = archived;
  if (!seal.kaUal || !seal.assertionVersion) return undefined;
  const scope = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
  if (!matchesReservation(lifecycle, scope)) return undefined;
  const head = await resolveKnowledgeAssetWorkspaceHead({
    store, graphManager, contextGraphId, kaUal: seal.kaUal, subGraphName,
  });
  if (!head || head.assertionVersion !== String(seal.assertionVersion)
    || (operationId && !head.operationAliases.some((alias) => alias.shareOperationId === operationId))
    || head.publicTripleCount !== seal.publicTripleCount
    || head.privateTripleCount !== seal.privateTripleCount) return undefined;
  const sourcePublic = (await readPublicQuads(head.assertionGraph))
    .filter((quad) => !isSwmMerkleExcludedQuad(quad));
  if (workspacePublicQuadsDigest(sourcePublic) !== head.publicQuadsDigest) return undefined;
  const sourcePrivate = await readPrivateQuads(scope);
  if (sourcePublic.length === 0 && sourcePrivate.length === 0) return undefined;
  const validated = await validateGraphScopedPayloadAgainstSeal(seal, sourcePublic, sourcePrivate, 'swm-recovery');
  const privateRoot = validated.privateMerkleRoot ? ethers.hexlify(validated.privateMerkleRoot) : undefined;
  if (privateRoot?.replace(/^0x/i, '').toLowerCase()
    !== head.privateMerkleRoot?.replace(/^0x/i, '').toLowerCase()) return undefined;
  return { loadedSeal: archived, scope, payload: validated };
}

export async function validateGraphScopedPayloadAgainstSeal(
  seal: AssertionSeal,
  publicQuads: readonly Quad[],
  privateQuads: readonly Quad[],
  sourceLabel: string,
): Promise<{
  normalizedPublicQuads: Quad[];
  normalizedPrivateQuads: Quad[];
  privateMerkleRoot: Uint8Array | undefined;
}> {
  assertNoKnowledgeAssetPayloadNamedGraphs(publicQuads, privateQuads);
  return validateSealedKnowledgeAssetPayload(seal, publicQuads, privateQuads, {
    countMismatch: (part, publicCount, privateCount) => part === 'public'
      ? new Error(`Graph-scoped assertion triple-count mismatch: seal=${seal.publicTripleCount}, ${sourceLabel}=${publicCount}`)
      : new Error(`Graph-scoped assertion private triple-count mismatch: seal=${seal.privateTripleCount}, private-store=${privateCount}`),
    privateRootMismatch: root => new Error(
      `Graph-scoped assertion private Merkle mismatch: seal=${seal.privateMerkleRoot
        ? ethers.hexlify(seal.privateMerkleRoot)
        : '(none)'}, private-store=${root ? ethers.hexlify(root) : '(none)'}`,
    ),
    rootMismatch: root => new Error(
      `Graph-scoped assertion Merkle mismatch: seal=${ethers.hexlify(seal.merkleRoot)}, `
      + `${sourceLabel}=${ethers.hexlify(root)}`,
    ),
  });
}

/** The caller owns source graph policy and diagnostics. All paths verify the same canonical parts, in order. */
export async function validateSealedKnowledgeAssetPayload(
  seal: AssertionSeal,
  publicQuads: readonly Quad[],
  privateQuads: readonly Quad[],
  errors: {
    emptyPayload?(): Error;
    countMismatch(part: 'public' | 'private', publicCount: number, privateCount: number): Error;
    privateRootMismatch(root: Uint8Array | undefined): Error;
    rootMismatch(root: Uint8Array): Error;
  },
) {
  const normalizedParts = await skolemizeKnowledgeAssetParts(
    [...publicQuads],
    [...privateQuads],
    { allowCanonicalSkolemTerms: true },
  );
  const normalizedPublicQuads = normalizedParts.publicQuads;
  const normalizedPrivateQuads = normalizedParts.privateQuads;
  const publicCount = normalizedPublicQuads.length;
  const privateCount = normalizedPrivateQuads.length;
  if (errors.emptyPayload && publicCount === 0 && privateCount === 0) {
    throw errors.emptyPayload();
  }
  if (publicCount !== seal.publicTripleCount) {
    throw errors.countMismatch('public', publicCount, privateCount);
  }
  if (privateCount !== seal.privateTripleCount) {
    throw errors.countMismatch('private', publicCount, privateCount);
  }
  const privateMerkleRoot = computePrivateRoot(normalizedPrivateQuads);
  const privateRootMatches = seal.privateMerkleRoot === undefined
    ? privateMerkleRoot === undefined
    : privateMerkleRoot !== undefined
      && seal.privateMerkleRoot.length === privateMerkleRoot.length
      && seal.privateMerkleRoot.every((byte, index) => byte === privateMerkleRoot[index]);
  if (!privateRootMatches) throw errors.privateRootMismatch(privateMerkleRoot);
  const merkleRoot = computeFlatKCRoot(
    normalizedPublicQuads,
    privateMerkleRoot ? [privateMerkleRoot] : [],
  );
  if (
    merkleRoot.length !== seal.merkleRoot.length
    || !merkleRoot.every((byte, index) => byte === seal.merkleRoot[index])
  ) {
    throw errors.rootMismatch(merkleRoot);
  }
  return { normalizedPublicQuads, normalizedPrivateQuads, privateMerkleRoot };
}
