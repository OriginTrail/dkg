import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { keccak256, structuredKARootV10, tripleContentV10 } from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { extractV10KCFromStore, KCDataMissingError, KCNotFoundError } from './ka-extractor.js';
import type { ProverLogger, RandomSamplingRepairMaterial } from './prover.js';
import type { RootReadMode } from './root-read.js';

export interface PublicChallengeInput {
  kaId: bigint;
  cgId: bigint;
  expectedRoot: Uint8Array;
  expectedLeafCount: bigint;
  periodStartBlock: bigint;
}

/** What the local store holds of a challenged public KA, checked against the challenge's commitment. */
export type LocalChallengeMaterial =
  | { kind: 'ready'; material: RandomSamplingRepairMaterial }
  | { kind: 'challenge-mismatch'; material: RandomSamplingRepairMaterial }
  | { kind: 'missing'; error: KCNotFoundError | KCDataMissingError };

/** Reads a challenged public KA from the local store for the prover. */
export class LocalChallengeMaterialReader {
  /** The challenge whose full read did not give the committed leaves. */
  private unhelpfulFullRead?: string;

  constructor(
    private readonly store: TripleStore,
    private readonly chain: ChainAdapter,
    private readonly log: ProverLogger,
  ) {}

  /**
   * The linked read can miss statements of a root-based KA, so such a KA is
   * read in full before the prover gives up on it. On a large graph that read
   * is slow or times out: when it did not help, it is not repeated for the
   * same challenge.
   */
  async read(input: PublicChallengeInput): Promise<LocalChallengeMaterial> {
    const linked = await this.readOnce(input, 'linked');
    const challenge = `${input.periodStartBlock}:${input.kaId}`;
    if (linked.kind === 'ready' || !linked.hasRoots || this.unhelpfulFullRead === challenge) return linked;

    this.log.info('rs.tick.full-root-read', {
      kaId: input.kaId.toString(),
      cgId: input.cgId.toString(),
      periodStart: input.periodStartBlock.toString(),
    });
    this.unhelpfulFullRead = challenge;
    const full = await this.readOnce(input, 'full');
    if (full.kind === 'ready') this.unhelpfulFullRead = undefined;
    return full;
  }

  private async readOnce(
    input: PublicChallengeInput,
    rootRead: RootReadMode,
  ): Promise<LocalChallengeMaterial & { hasRoots: boolean }> {
    try {
      const extracted = await extractV10KCFromStore(
        this.store,
        input.cgId,
        input.kaId,
        undefined,
        () => this.chain.getContextGraphNameHash?.(input.cgId) ?? Promise.resolve(null),
        rootRead,
      );
      const material = {
        contents: extracted.triples.map((triple) => tripleContentV10(
          triple.subject,
          triple.predicate,
          triple.object,
        )),
        privateRoots: extracted.privateRoots,
      };
      return {
        kind: matchesChallenge(material, input) ? 'ready' : 'challenge-mismatch',
        material,
        hasRoots: extracted.rootEntities.length > 0,
      };
    } catch (error) {
      if (!(error instanceof KCNotFoundError) && !(error instanceof KCDataMissingError)) throw error;
      return {
        kind: 'missing',
        error,
        hasRoots: error instanceof KCDataMissingError && error.rootEntities.length > 0,
      };
    }
  }
}

function matchesChallenge(material: RandomSamplingRepairMaterial, expected: PublicChallengeInput): boolean {
  const computed = structuredKARootV10(
    material.contents.map((content) => keccak256(content)),
    material.privateRoots,
  );
  return BigInt(computed.leafCount) === expected.expectedLeafCount
    && uint8ArrayEquals(computed.root, expected.expectedRoot);
}

export function uint8ArrayEquals(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
