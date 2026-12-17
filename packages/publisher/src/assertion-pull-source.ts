import { ethers } from 'ethers';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, LegacyKnowledgeAssetReadOnlyError,
  contextGraphAssertionUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri,
  isSwmMerkleExcludedQuad, type GraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import { validateGraphScopedPayloadAgainstSeal, type ResolvedAssertionSource } from './assertion-seal-recovery.js';
import { draftRecoveryError, type ExactPullSource } from './assertion-draft-recovery.js';

/** Read-only lifecycle inspection; caller policy decides whether recovery is allowed. */
export type AssertionPromoteState = { kind: 'mutable' } | {
  kind: 'blocked';
  error: unknown;
} | { kind: 'swm-seal-unavailable'; error: unknown; operationId: string | undefined };

interface PullSourceInput {
  contextGraphId: string;
  name: string;
  agentAddress: string;
  subGraphName?: string;
  sourceLayer: 'swm' | 'vm';
  recoverExact?: ExactPullSource;
  vmReplacement?: {
    previous?: readonly Quad[];
    matchesHead: (scope: GraphKnowledgeAssetScope, root: Uint8Array) => Promise<boolean>;
  };
  state: AssertionPromoteState;
  loadSeals: () => Promise<ResolvedAssertionSource['loadedSeal'][]>;
  verifyRecovery: (operationId: string | undefined) => Promise<ResolvedAssertionSource | undefined>;
  readPublicQuads: (graph: string) => Promise<Quad[]>;
  readPrivateQuads: (scope: GraphKnowledgeAssetScope) => Promise<Quad[]>;
}

/** Normal and recovered pulls return the same complete, validated source. */
export async function resolveAssertionPullSource(input: PullSourceInput): Promise<ResolvedAssertionSource> {
  const { contextGraphId, name, agentAddress, subGraphName, sourceLayer, state } = input;
  let recovery: ResolvedAssertionSource | undefined;
  if (state.kind === 'blocked') throw state.error;
  if (state.kind === 'swm-seal-unavailable') {
    recovery = await input.verifyRecovery(state.operationId);
    if (!recovery) throw state.error;
    if (sourceLayer === 'swm' && !input.recoverExact) return recovery;
  }
  const sealSubject = contextGraphAssertionUri(contextGraphId, agentAddress, name, subGraphName);
  const candidates = recovery ? [recovery.loadedSeal] : await input.loadSeals();
  // An opt-in retry is pinned to the current candidate. Never fall back to an
  // archived older source merely because a newer active seal has no SWM copy.
  if (input.recoverExact && (candidates[0]?.seal.kaUal !== input.recoverExact.kaUal
    || String(candidates[0]?.seal.assertionVersion) !== input.recoverExact.assertionVersion
    || ethers.hexlify(candidates[0].seal.merkleRoot).toLowerCase() !== input.recoverExact.merkleRoot)) {
    throw draftRecoveryError('WM_RECOVERY_SOURCE_UNAVAILABLE');
  }
  const loadedSeals = input.recoverExact ? candidates.slice(0, 1) : candidates;
  if (loadedSeals.length === 0) {
    throw Object.assign(new Error(
      `Cannot pull "${name}" from ${sourceLayer.toUpperCase()}: rootless mutation requires a finalized v2 assertion seal`,
    ), { code: 'UNSEALED_PULL_FROM_BLOCKED' });
  }
  let selectedSeal: ResolvedAssertionSource['loadedSeal'] | undefined;
  let selectedScope: GraphKnowledgeAssetScope | undefined;
  let validated: ResolvedAssertionSource['payload'] | undefined;
  let candidateError: unknown;
  let sawLegacySeal = false;

  // Active and recovery seals may legitimately coexist while an edit is
  // open. Validate candidates against the requested exact source graph in
  // priority order; a discarded/torn active seal must never shadow the last
  // complete VM/SWM recovery commitment.
  for (const loadedSeal of loadedSeals) {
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
      // Pin replacements before reading even an intact projection. An older
      // archive can share the current Merkle root without being the VM head.
      const replacement = sourceLayer === 'vm' ? input.vmReplacement : undefined;
      if (replacement && !await replacement.matchesHead(scope, seal.merkleRoot)) {
        candidateError ??= new Error('Offer source does not match the confirmed VM version and reservation');
        continue;
      }
      const sourceGraph = knowledgeAssetLayerGraphUri(
        contextGraphId,
        sourceLayer === 'swm'
          ? MemoryLayer.SharedWorkingMemory
          : MemoryLayer.VerifiableMemory,
        scope,
        subGraphName,
      );
      const sourcePublicQuads = (await input.readPublicQuads(sourceGraph)).filter(
        (quad) => !isSwmMerkleExcludedQuad(quad),
      );
      const sourcePrivateQuads = await input.readPrivateQuads(scope);
      const previous = !input.recoverExact && !recovery && seal.privateTripleCount === 0
        && sourcePrivateQuads.length === 0 ? replacement?.previous : undefined;
      const empty = sourcePublicQuads.length === 0 && sourcePrivateQuads.length === 0;
      if (empty && !previous) {
        throw Object.assign(
          new Error(
            `No exact ${sourceLayer.toUpperCase()} content found for sealed KA ${scope.ual} assertion ${scope.assertionVersion}; WM draft was not modified.`,
          ),
          { code: 'PULL_FROM_EMPTY_SOURCE' },
        );
      }
      const candidatePayload = empty && previous
        ? await validateGraphScopedPayloadAgainstSeal(seal, previous, [], 'local-vm-copy')
        : await validateGraphScopedPayloadAgainstSeal(
          seal, sourcePublicQuads, sourcePrivateQuads, `${sourceLayer}-memory`,
        ).catch(error => {
          if (!previous) throw error;
          return validateGraphScopedPayloadAgainstSeal(seal, previous, [], 'local-vm-copy');
        });
      selectedSeal = loadedSeal;
      selectedScope = scope;
      validated = candidatePayload;
      break;
    } catch (error) {
      candidateError = error;
    }
  }

  if (!selectedSeal || !selectedScope || !validated) {
    if (candidateError) throw candidateError;
    if (sawLegacySeal) throw new LegacyKnowledgeAssetReadOnlyError();
    throw Object.assign(
      new Error(
        `Cannot pull "${name}" from ${sourceLayer.toUpperCase()}: no complete v2 assertion seal matches the exact source graph`,
      ),
      { code: 'UNSEALED_PULL_FROM_BLOCKED' },
    );
  }

  return { loadedSeal: selectedSeal, scope: selectedScope, payload: validated };
}
