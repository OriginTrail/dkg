import { ethers } from 'ethers';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, LegacyKnowledgeAssetReadOnlyError,
  contextGraphAssertionUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri,
  isSwmMerkleExcludedQuad, type GraphKnowledgeAssetScope, type AssertionSeal,
} from '@origintrail-official/dkg-core';
import { ASSERTION_NAMED_GRAPH_PREFIX, readAssertionScopedSnapshot } from './assertion-scoped-graphs.js';
import type { AtomicWriteGuard, Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { privateSourceGuard, sharedSealOrder, validateGraphScopedPayloadAgainstSeal, type ResolvedAssertionSource } from './assertion-seal-recovery.js';
import { assertionSealArchive, type SealSnapshot } from './assertion-seal-archive.js';
import { draftRecoveryError, type ExactPullSource } from './assertion-draft-recovery.js';

import { readVmConfirmationSnapshot } from './materialization-assertion-version.js';
import { matchesReservation, decodeAssertionLifecycleRecord, type AssertionLifecycleRecord } from './assertion-lifecycle-record.js';
import { VM_CURRENT_ASSERTION_PRED } from './metadata.js';

/** Read-only lifecycle inspection; caller policy decides whether recovery is allowed. */
export type AssertionPromoteState = { kind: 'mutable' } | {
  kind: 'blocked';
  error: unknown;
} | { kind: 'swm-seal-unavailable'; error: unknown; operationId: string | undefined };

interface PullSourceInput {
  store: TripleStore;
  contextGraphId: string;
  name: string;
  agentAddress: string;
  subGraphName?: string;
  sourceLayer: 'swm' | 'vm';
  recoverExact?: ExactPullSource;
  state: AssertionPromoteState;
  snapshot: SealSnapshot;
  verifyRecovery: (mode: 'interrupted' | 'mutable' | 'successor', operationId?: string) => Promise<ResolvedAssertionSource | undefined>;
  readPrivateQuads: (scope: GraphKnowledgeAssetScope) => Promise<Quad[]>;
}

export async function readExactAssertionLayer(
  input: Pick<PullSourceInput, 'store' | 'contextGraphId' | 'sourceLayer' | 'subGraphName' | 'readPrivateQuads'>,
  seal: ResolvedAssertionSource['loadedSeal']['seal'], scope: GraphKnowledgeAssetScope,
){
  const { contextGraphId, sourceLayer, subGraphName } = input;
  const sourceGraph = knowledgeAssetLayerGraphUri(contextGraphId,
    sourceLayer === 'swm' ? MemoryLayer.SharedWorkingMemory : MemoryLayer.VerifiableMemory, scope, subGraphName);
  const { quads, stored } = await readAssertionScopedSnapshot(input.store, sourceGraph);
  const guards: AtomicWriteGuard[] = [
    { kind: 'graph', graph: sourceGraph, quads: stored },
    { kind: 'empty-prefix', prefix: sourceGraph + ASSERTION_NAMED_GRAPH_PREFIX },
  ];
  const sourcePublic = quads.filter(q => !isSwmMerkleExcludedQuad(q));
  const sourcePrivate = await input.readPrivateQuads(scope);
  guards.push(privateSourceGuard(input.store, contextGraphId, scope, subGraphName, sourcePrivate));
  return {
    guards, privateCount: sourcePrivate.length,
    validate() {
      if (!sourcePublic.length && !sourcePrivate.length) throw Object.assign(new Error(
        `No exact ${sourceLayer.toUpperCase()} content found for sealed KA ${scope.ual} assertion ${scope.assertionVersion}; WM draft was not modified.`,
      ), { code: 'PULL_FROM_EMPTY_SOURCE' });
      return validateGraphScopedPayloadAgainstSeal(seal, sourcePublic, sourcePrivate, `${sourceLayer}-memory`);
    },
  };
}

// Read once under the lifecycle lock. A root alone does not identify a
// version and a matching payload alone cannot elevate shared evidence to VM.
export async function confirmedVmMatcher(store: TripleStore, contextGraphId: string, lifecycle: AssertionLifecycleRecord) {
  if (!lifecycle.reservedUal) return undefined;
  return matchVmSnapshot(lifecycle, await readVmConfirmationSnapshot(store, contextGraphId, lifecycle.reservedUal));
}

function matchVmSnapshot(lifecycle: AssertionLifecycleRecord, snapshot: Awaited<ReturnType<typeof readVmConfirmationSnapshot>>) {
  const roots = lifecycle.bindings.filter(row => row.p === VM_CURRENT_ASSERTION_PRED);
  // A remote curator can confirm the KA without stamping this node's
  // local lifecycle. A present local pointer must still agree.
  if (!lifecycle.reservedUal || roots.length > 1) return undefined;
  const { confirmed } = snapshot;
  if (!confirmed || (roots.length && roots[0]!.o !== confirmed.root)) return undefined;
  const matches = (seal: AssertionSeal) => seal.kaUal === lifecycle.reservedUal && !!seal.kaUal
    && !!seal.assertionVersion && String(seal.assertionVersion) === confirmed.version
    && confirmed.root === JSON.stringify(ethers.hexlify(seal.merkleRoot).slice(2))
    && matchesReservation(lifecycle, createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion));
  return { matches, guard: snapshot.guard };
}

// Before reusing the shared slot, preserve a confirmed predecessor stranded
// there by a previous SWM pull. Never upgrade an unverified shared-only seal.
export async function displacedVmCopy(
  input: Pick<PullSourceInput, 'store' | 'contextGraphId' | 'subGraphName' | 'readPrivateQuads'>,
  archive: ReturnType<typeof assertionSealArchive>, lifecycle: AssertionLifecycleRecord,
  candidates: ResolvedAssertionSource['loadedSeal'][],
) {
  const shared = candidates.find(row => archive.role(row.subject) === 'shared');
  if (!shared?.seal.kaUal) return;
  const snapshot = await readVmConfirmationSnapshot(input.store, input.contextGraphId, shared.seal.kaUal);
  const confirmation = matchVmSnapshot(lifecycle, snapshot);
  if (!confirmation?.matches(shared.seal) || candidates.some(row => archive.role(row.subject) === 'original' && confirmation.matches(row.seal))) {
    return { copy: undefined, guards: [snapshot.guard] };
  }
  const scope = createGraphKnowledgeAssetScope(shared.seal.kaUal!, shared.seal.assertionVersion!);
  const layer = await readExactAssertionLayer({ ...input, sourceLayer: 'vm' }, shared.seal, scope);
  await layer.validate();
  return { copy: archive.plan(shared, 'vm'), guards: [confirmation.guard, ...layer.guards] };
}

/** Normal and recovered pulls return the same complete, validated source. */
export async function resolveAssertionPullSource(input: PullSourceInput): Promise<ResolvedAssertionSource> {
  const { contextGraphId, name, agentAddress, subGraphName, sourceLayer, state } = input;
  let recovery: ResolvedAssertionSource | undefined;
  if (state.kind === 'blocked') throw state.error;
  if (state.kind === 'swm-seal-unavailable') {
    recovery = await input.verifyRecovery('interrupted', state.operationId);
    if (!recovery) throw state.error;
    if (sourceLayer === 'swm' && !input.recoverExact) return recovery;
  }
  const sealSubject = contextGraphAssertionUri(contextGraphId, agentAddress, name, subGraphName);
  const archive = assertionSealArchive(contextGraphId, name, agentAddress, subGraphName);
  // A valid interrupted-clear proof unlocks recovery. Its shared version
  // need not be the confirmed VM version in the independent archive.
  let candidates = recovery && sourceLayer === 'swm' ? [recovery.loadedSeal] : input.snapshot.seals;
  const shared = (item: ResolvedAssertionSource['loadedSeal']) => archive.role(item.subject) === 'shared';
  let confirmationGuard: AtomicWriteGuard | undefined;
  // An unpromoted successor can have identical RDF even if there is no
  // shared archive. The confirmed version still selects the VM seal.
  if (sourceLayer === 'vm') {
    const lifecycle = decodeAssertionLifecycleRecord(input.snapshot.lifecycle.bindings, 'strict-reservation');
    const confirmation = await confirmedVmMatcher(input.store, contextGraphId, lifecycle);
    confirmationGuard = confirmation?.guard;
    // Pin retries to the same confirmed identity used for an ordinary pull.
    // Without confirmation, only the pre-existing active/VM path is eligible.
    candidates = candidates.filter(item => confirmation ? confirmation.matches(item.seal) : !recovery && !shared(item));
  }
  const sharedOrder = sourceLayer === 'swm' && !recovery ? sharedSealOrder(input.snapshot) : undefined;
  if (sharedOrder?.competing && !sharedOrder.active.length) {
    recovery = await input.verifyRecovery('mutable');
    candidates = recovery ? [recovery.loadedSeal] : [];
  } else if (sharedOrder) candidates = sharedOrder.candidates;
  // An opt-in retry is pinned to the current candidate. Never fall back to an
  // archived older source merely because a newer active seal has no SWM copy.
  if (input.recoverExact && (candidates[0]?.seal.kaUal !== input.recoverExact.kaUal
    || String(candidates[0]?.seal.assertionVersion) !== input.recoverExact.assertionVersion
    || ethers.hexlify(candidates[0].seal.merkleRoot).toLowerCase() !== input.recoverExact.merkleRoot)) {
    throw draftRecoveryError('WM_RECOVERY_SOURCE_UNAVAILABLE');
  }
  // The selected SWM proof already contains the validated payload and
  // the physical head and operation guards. Keep them through commit.
  if (sourceLayer === 'swm' && recovery) return recovery;
  const loadedSeals = input.recoverExact ? candidates.slice(0, 1) : candidates;
  if (loadedSeals.length === 0) {
    throw Object.assign(new Error(
      `Cannot pull "${name}" from ${sourceLayer.toUpperCase()}: rootless mutation requires a finalized v2 assertion seal`,
    ), { code: 'UNSEALED_PULL_FROM_BLOCKED' });
  }
  let guards: AtomicWriteGuard[] | undefined;
  let selectedSeal: ResolvedAssertionSource['loadedSeal'] | undefined;
  let selectedScope: GraphKnowledgeAssetScope | undefined;
  let validated: ResolvedAssertionSource['payload'] | undefined;
  let sharedError: unknown;
  let candidateError: unknown;
  let sawLegacySeal = false;

  // Active and recovery seals may legitimately coexist while an edit is
  // open. Validate candidates against the requested exact source graph in
  // priority order; a discarded/torn active seal must never shadow the last
  // complete VM/SWM recovery commitment.
  const successor = !input.recoverExact && sharedOrder?.competing && sharedOrder.active.length > 0;
  for (const loadedSeal of successor ? sharedOrder.active : loadedSeals) {
    const seal = loadedSeal.seal;
    if (seal.contentScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION) {
      sawLegacySeal = true;
      continue;
    }
    if (
      !seal.kaUal
      || !seal.assertionVersion
      || seal.publicTripleCount === undefined
      || seal.privateTripleCount === undefined
    ) {
      candidateError = new Error(`Graph-scoped assertion seal for <${sealSubject}> is incomplete`);
      continue;
    }

    try {
      const scope = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
      const layer = await readExactAssertionLayer(input, seal, scope);
      const candidatePayload = await layer.validate();
      // The source graph must still match at archival time, including SWM
      // pulls which have no independent VM confirmation guard.
      guards = [...(recovery?.guards ?? []), ...(confirmationGuard ? [confirmationGuard] : []), ...layer.guards];
      selectedSeal = loadedSeal;
      selectedScope = scope;
      validated = candidatePayload;
      break;
    } catch (error) {
      // A VM fallback with no SWM payload must not mask why the actual
      // shared copy failed validation.
      if (sourceLayer === 'swm' && archive.role(loadedSeal.subject) === 'shared') sharedError = error;
      candidateError = error;
    }
  }

  if (!selectedSeal || !selectedScope || !validated) {
    if (successor) {
      const proof = await input.verifyRecovery('successor');
      if (proof) return proof;
    }
    if (sharedError) throw sharedError;
    if (candidateError) throw candidateError;
    if (sawLegacySeal) throw new LegacyKnowledgeAssetReadOnlyError();
    throw Object.assign(
      new Error(
        `Cannot pull "${name}" from ${sourceLayer.toUpperCase()}: no complete v2 assertion seal matches the exact source graph`,
      ),
      { code: 'UNSEALED_PULL_FROM_BLOCKED' },
    );
  }

  return { guards, loadedSeal: selectedSeal, scope: selectedScope, payload: validated };
}
