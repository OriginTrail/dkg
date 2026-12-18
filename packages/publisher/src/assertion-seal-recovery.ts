import { isDeepStrictEqual } from 'node:util';
import { ethers } from 'ethers';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, createGraphKnowledgeAssetScope, isSwmMerkleExcludedQuad, knowledgeAssetLayerGraphUri,
  type AssertionSeal, type GraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import { type AtomicWriteGuard, GraphManager, PrivateContentStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { decodeAssertionLifecycleRecord, matchesReservation, sharedLifecycleFacts, type AssertionLifecycleRecord } from './assertion-lifecycle-record.js';
import { isKnowledgeAssetWorkspaceHeadCorruptError, readWorkspaceHeadSnapshot } from './workspace-resolution.js';
import { ASSERTION_NAMED_GRAPH_PREFIX, readAssertionScopedSnapshot } from './assertion-scoped-graphs.js';
import { workspacePublicQuadsDigest } from './workspace-snapshot-store.js';
import { assertNoKnowledgeAssetPayloadNamedGraphs } from './knowledge-asset-graph-policy.js';
import { skolemizeKnowledgeAssetParts } from './auto-partition.js';
import { computePrivateRootV10 as computePrivateRoot, computeFlatKCRootV10 as computeFlatKCRoot } from './merkle.js';

import type { AssertionSealArchive, SealSnapshot } from './assertion-seal-archive.js';
import { SWM_SHARE_COMPLETE_PRED } from './shared-memory-author-seal.js';

interface PullRecoveryProof {
  store: TripleStore;
  graphManager: GraphManager;
  contextGraphId: string;
  subGraphName?: string;
  operationId: string | undefined;
  archived: ResolvedAssertionSource['loadedSeal'] | undefined;
  snapshot: SealSnapshot;
  mode: 'interrupted' | 'mutable' | 'successor';
  readPublicQuads: (graph: string) => Promise<Quad[]>;
  readPrivateQuads: (scope: GraphKnowledgeAssetScope) => Promise<Quad[]>;
}

export function privateSourceGuard(
  store: TripleStore, cg: string, scope: GraphKnowledgeAssetScope, sub: string | undefined, quads: readonly Quad[],
): AtomicWriteGuard {
  const graph = new PrivateContentStore(store, new GraphManager(store)).knowledgeAssetPrivateGraphUri(cg, scope, sub);
  return { kind: 'graph', graph, quads };
}

export interface ResolvedAssertionSource {
  guards?: AtomicWriteGuard[];
  loadedSeal: { seal: AssertionSeal; subject: string; quads: Quad[] };
  scope: GraphKnowledgeAssetScope;
  payload: Awaited<ReturnType<typeof validateGraphScopedPayloadAgainstSeal>>;
}

// Active aliases have priority. Equivalent archives are one proof, but
// distinct archives require the durable shared head after any active attempt.
export function sharedSealOrder(snapshot: SealSnapshot) {
  const active = snapshot.seals.filter(row => snapshot.activeSubjects.includes(row.subject));
  const archived = snapshot.seals.filter(row => !snapshot.activeSubjects.includes(row.subject));
  if (archived.length === 2 && isDeepStrictEqual(archived[0]!.seal, archived[1]!.seal)) archived.pop();
  return { active, archived, candidates: [...active, ...archived], competing: archived.length > 1 };
}

class SealPayloadMismatch extends Error {}

/** Only payload mismatch is candidate-specific. Read failures and malformed
 * durable heads must still abort recovery immediately. */
export async function selectSharedSeal<T, R>(
  candidates: Iterable<T>, verify: (candidate: T) => Promise<R | undefined>,
): Promise<R | undefined> {
  let mismatch: SealPayloadMismatch | undefined;
  for (const candidate of candidates) {
    try {
      const proof = await verify(candidate);
      if (proof) return proof;
    } catch (error) {
      if (!(error instanceof SealPayloadMismatch)) throw error;
      mismatch ??= error;
    }
  }
  if (mismatch) throw mismatch;
  return undefined;
}

/** Pull and offer replacement must prove the same interrupted clear. */
export async function verifyPullRecoverySeal(input: PullRecoveryProof): Promise<ResolvedAssertionSource | undefined> {
  const { archived, snapshot } = input;
  if (!archived) return undefined;
  if (input.mode === 'successor') {
    // Only a complete active seal may explain the surviving WM fields.
    // Never let a torn active clear bypass interrupted-share validation.
    if (!snapshot.seals.some(active => snapshot.activeSubjects.includes(active.subject)
      && activeCoversFields(snapshot, active))) return undefined;
  } else if (!survivingSealMatches(snapshot, archived, input.mode)) return undefined;
  const lifecycle = decodeAssertionLifecycleRecord(snapshot.lifecycle.bindings, 'strict-reservation');
  return verifyDurableSharedSeal({ ...input, lifecycle });
}

/** A mutable draft may have been discarded, removing its completion marker.
 * A torn active seal still requires proof of an interrupted full share. */
export function survivingSealMatches(
  snapshot: SealSnapshot, archived: ResolvedAssertionSource['loadedSeal'], mode: PullRecoveryProof['mode'],
): boolean {
  if ((mode === 'interrupted' || snapshot.activeFields.length > 0)
    && !snapshot.lifecycle.bindings.some(row => row.p === SWM_SHARE_COMPLETE_PRED)) return false;
  return activeCoversFields(snapshot, archived);
}

function activeCoversFields(snapshot: SealSnapshot, archived: ResolvedAssertionSource['loadedSeal']) {
  const terms = new Set(archived.quads.map(quad => JSON.stringify([quad.predicate, quad.object])));
  return snapshot.activeFields.every(row => terms.has(JSON.stringify([row.p, row.o])));
}

// A VM pull may clear the only seal of a newer unpublished promotion.
// Validate that promotion against the live head before archiving it
// alongside the independently selected VM version.
export async function activeSharedCopy(
  input: Omit<PullRecoveryProof, 'mode' | 'archived' | 'operationId'>,
  archive: AssertionSealArchive, selected: ResolvedAssertionSource['loadedSeal'],
) {
  const active = sharedSealOrder(input.snapshot).active.filter(row => row.subject !== selected.subject);
  if (!active.length) return;
  const lifecycle = decodeAssertionLifecycleRecord(input.snapshot.lifecycle.bindings, 'strict-reservation');
  // A re-finalized edit can reuse the live version and row counts with
  // a different root. The SWM slot can still prove the original promotion.
  const shared = input.snapshot.seals.filter(row => archive.role(row.subject) === 'shared'
    && active.some(({ seal }) => seal.kaUal === row.seal.kaUal && seal.assertionVersion === row.seal.assertionVersion));
  try {
    const proof = await selectSharedSeal([...active, ...shared], archived =>
      verifyDurableSharedSeal({ ...input, archived, lifecycle, operationId: undefined }));
    if (!proof) return;
    const copy = archive.plan(proof.loadedSeal, 'swm');
    return copy && { copy, guards: proof.guards };
  } catch (error) {
    // The VM source already verified. Before the dedicated SWM archive
    // existed, a new WM edit could reuse the shared version and counts.
    // Only skip an unlinked edit. Never ignore a disputed promotion, an
    // archived candidate, a private payload mismatch, or a storage error.
    if (error instanceof SealPayloadMismatch && !shared.length && active.length === 1
      && active[0]!.seal.privateTripleCount === 0 && archive.role(selected.subject) === 'original') {
      const { phase, swm } = sharedLifecycleFacts(lifecycle);
      if (phase === 'created' && swm !== JSON.stringify(ethers.hexlify(active[0]!.seal.merkleRoot).slice(2))) return;
    }
    if (!isKnowledgeAssetWorkspaceHeadCorruptError(error)) throw error;
    // A previous promotion's completion marker can survive re-finalization.
    // Only ignore a dangling head if no active seal owns the physical SWM
    // payload. Store failures and a matching live projection still fail closed.
    for (const { seal } of active) {
      if (!seal.kaUal || !seal.assertionVersion) throw error;
      const scope = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
      const graph = knowledgeAssetLayerGraphUri(input.contextGraphId, MemoryLayer.SharedWorkingMemory, scope, input.subGraphName);
      const rows = (await input.readPublicQuads(graph)).filter(row => !isSwmMerkleExcludedQuad(row));
      const privateRows = await input.readPrivateQuads(scope);
      if (!rows.length && !privateRows.length) continue;
      try { await validateGraphScopedPayloadAgainstSeal(seal, rows, privateRows, 'swm-recovery'); }
      catch (failure) {
        if (failure instanceof SealPayloadMismatch) continue;
        throw failure;
      }
      throw error;
    }
    return undefined;
  }
}

export async function verifyDurableSharedSeal(input: Omit<PullRecoveryProof, 'snapshot' | 'mode' | 'readPublicQuads'> & {
  lifecycle: AssertionLifecycleRecord;
  workspace?: Awaited<ReturnType<typeof readWorkspaceHeadSnapshot>>;
  projection?: Awaited<ReturnType<typeof readAssertionScopedSnapshot>> & { graph: string };
}): Promise<(ResolvedAssertionSource & { guards: AtomicWriteGuard[] }) | undefined> {
  const { store, graphManager, contextGraphId, subGraphName, lifecycle, archived, operationId, readPrivateQuads } = input;
  if (!archived || archived.seal.contentScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION) return undefined;
  const { seal } = archived;
  if (!seal.kaUal || !seal.assertionVersion) return undefined;
  const scope = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
  if (!matchesReservation(lifecycle, scope)) return undefined;
  const workspace = input.workspace ?? await readWorkspaceHeadSnapshot({
    store, graphManager, contextGraphId, kaUal: seal.kaUal, subGraphName,
  });
  const { head } = workspace;
  if (!head || head.kaUal !== scope.ual || head.assertionVersion !== String(seal.assertionVersion)
    || (operationId && !head.operationAliases.some((alias) => alias.shareOperationId === operationId))
    || head.publicTripleCount !== seal.publicTripleCount
    || head.privateTripleCount !== seal.privateTripleCount) return undefined;
  if (input.projection && input.projection.graph !== head.assertionGraph)
    throw new Error('Cannot verify a different SWM projection');
  const { quads, stored } = input.projection ?? await readAssertionScopedSnapshot(store, head.assertionGraph);
  const sourcePublic = quads
    .filter((quad) => !isSwmMerkleExcludedQuad(quad));
  if (workspacePublicQuadsDigest(sourcePublic) !== head.publicQuadsDigest) return undefined;
  const sourcePrivate = await readPrivateQuads(scope);
  if (sourcePublic.length === 0 && sourcePrivate.length === 0) return undefined;
  const validated = await validateGraphScopedPayloadAgainstSeal(seal, sourcePublic, sourcePrivate, 'swm-recovery');
  const privateRoot = validated.privateMerkleRoot ? ethers.hexlify(validated.privateMerkleRoot) : undefined;
  if (privateRoot?.replace(/^0x/i, '').toLowerCase()
    !== head.privateMerkleRoot?.replace(/^0x/i, '').toLowerCase()) return undefined;
  return { loadedSeal: archived, scope, payload: validated, guards: [
    ...workspace.guards,
    privateSourceGuard(store, contextGraphId, scope, subGraphName, sourcePrivate),
    { kind: 'graph', graph: head.assertionGraph, quads: stored },
    { kind: 'empty-prefix', prefix: head.assertionGraph + ASSERTION_NAMED_GRAPH_PREFIX },
  ] };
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
      ? new SealPayloadMismatch(`Graph-scoped assertion triple-count mismatch: seal=${seal.publicTripleCount}, ${sourceLabel}=${publicCount}`)
      : new SealPayloadMismatch(`Graph-scoped assertion private triple-count mismatch: seal=${seal.privateTripleCount}, private-store=${privateCount}`),
    privateRootMismatch: root => new SealPayloadMismatch(
      `Graph-scoped assertion private Merkle mismatch: seal=${seal.privateMerkleRoot
        ? ethers.hexlify(seal.privateMerkleRoot)
        : '(none)'}, private-store=${root ? ethers.hexlify(root) : '(none)'}`,
    ),
    rootMismatch: root => new SealPayloadMismatch(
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
