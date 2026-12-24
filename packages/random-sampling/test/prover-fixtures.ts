/** The stub chain, challenge and knowledge asset fixtures of the prover tests. */
import { vi } from 'vitest';
import type {
  ChainAdapter,
  CreateChallengeResult,
  NodeChallenge,
  ProofPeriodStatus,
  RandomSamplingReadContextReader,
  TxResult,
} from '@origintrail-official/dkg-chain';
import {
  V10MerkleTree,
  contextGraphCatalogUri,
  contextGraphDataUri,
  contextGraphMetaUri,
  hashTripleV10,
  structuredKARootV10,
} from '@origintrail-official/dkg-core';
import type { OxigraphStore, Quad } from '@origintrail-official/dkg-storage';

const DKG = 'http://dkg.io/ontology/';
const XSD = 'http://www.w3.org/2001/XMLSchema#';

export interface FakeChainState {
  status: ProofPeriodStatus;
  challengeForNode: NodeChallenge | null;
  createChallenge: () => Promise<CreateChallengeResult>;
  expectedRoot: Uint8Array;
  expectedLeafCount: number;
  cgIdForKc: bigint;
  submitProof: (leaf: Uint8Array, proof: Uint8Array[]) => Promise<TxResult>;
  /** When set, exposes `chain.getBlockNumber` so the wall-clock stale
   *  check inside the prover engages. Tests that omit this fall back
   *  to "stale check always false" (the production-safe default). */
  blockNumber?: number;
  /** When set, exposes `chain.isRandomSamplingReady` (read live, so a test
   *  can flip it to simulate a Hub rotation clearing the RS bindings). */
  randomSamplingReady?: boolean;
  /** When set, exposes the derived identity of the live RS/RSS pair. */
  bindingId?: string;
  /** When set, exposes the current Chronos epoch. */
  currentEpoch?: bigint;
  contextGraphNameHash?: string;
}

export type TestChain = ChainAdapter;

export function makeChain(state: FakeChainState): TestChain {
  // OT-RFC-49 WS-B proof-race snapshot: the on-chain `createChallenge` PINS the
  // current (root, leafCount) onto the Challenge struct, and `submitProof` (and
  // the prover) verify against THOSE pinned values, not a live re-read. Mirror
  // that here — pin the snapshot from the chain's reported (root, leafCount)
  // onto any surfaced challenge that doesn't already carry it. Without this the
  // prover reads `challenge.challengeRoot`/`challengeLeafCount` as undefined and
  // every build fails `leaf-count-mismatch`.
  const pin = (ch: NodeChallenge | null): NodeChallenge | null =>
    ch === null
      ? null
      : {
          ...ch,
          challengeRoot: ch.challengeRoot ?? state.expectedRoot,
          challengeLeafCount:
            ch.challengeLeafCount ?? BigInt(state.expectedLeafCount),
        };
  // Only the methods the prover touches need to be implemented.
  const partial: Partial<ChainAdapter> = {
    chainType: 'evm',
    chainId: '31337',
    getActiveProofPeriodStatus: vi.fn(async () => state.status),
    getNodeChallenge: vi.fn(async () => pin(state.challengeForNode)),
    createChallenge: vi.fn(async () => {
      const r = await state.createChallenge();
      return { ...r, challenge: pin(r.challenge)! };
    }),
    getLatestMerkleRoot: vi.fn(async () => state.expectedRoot),
    getMerkleLeafCount: vi.fn(async () => state.expectedLeafCount),
    getKAContextGraphId: vi.fn(async () => state.cgIdForKc),
    submitProof: vi.fn(state.submitProof),
  };
  if (state.blockNumber !== undefined) {
    partial.getBlockNumber = vi.fn(async () => state.blockNumber!);
  }
  if (state.contextGraphNameHash !== undefined) {
    partial.getContextGraphNameHash = vi.fn(async () => state.contextGraphNameHash!);
  }
  if (state.randomSamplingReady !== undefined) {
    partial.isRandomSamplingReady = vi.fn(() => state.randomSamplingReady!);
  }
  const chain = partial as TestChain;
  if (
    state.randomSamplingReady !== undefined
    && state.bindingId !== undefined
    && state.currentEpoch !== undefined
  ) {
    const contextReader: RandomSamplingReadContextReader = {
      getRandomSamplingBindingId: vi.fn(() =>
        state.randomSamplingReady ? state.bindingId : undefined),
      readRandomSamplingContext: vi.fn(async () =>
        state.randomSamplingReady && state.bindingId !== undefined && state.currentEpoch !== undefined
          ? Object.freeze({ bindingId: state.bindingId, chronosEpoch: state.currentEpoch })
          : undefined),
      isRandomSamplingBindingCurrent: vi.fn((bindingId) =>
        state.randomSamplingReady === true && state.bindingId === bindingId),
    };
    chain.getRandomSamplingReadContextReader = vi.fn(() => contextReader);
  }
  return chain;
}

export interface KCFixture {
  cgId: bigint;
  kaId: bigint;
  ual: string;
  rootEntities: string[];
  publicTriples: { subject: string; predicate: string; object: string }[];
}

export async function seedKCMetadata(store: OxigraphStore, fixture: KCFixture): Promise<void> {
  const cgIdStr = fixture.cgId.toString();
  // Mirror the agent's CG name → on-chain id mapping the extractor
  // looks up. `cg-<n>` is a synthetic name; in production the name is
  // human-chosen (e.g. "devnet-test"), but the URI shape is identical.
  const cgName = `cg-${cgIdStr}`;
  await store.insert([
    {
      subject: `did:dkg:context-graph:${cgName}`,
      predicate: 'https://dkg.network/ontology#ContextGraphOnChainId',
      object: `"${cgIdStr}"`,
      graph: 'did:dkg:context-graph:ontology',
    },
  ]);
  const metaGraph = contextGraphMetaUri(cgName, cgIdStr);

  const metaQuads: Quad[] = [
    { subject: fixture.ual, predicate: `${DKG}batchId`, object: `"${fixture.kaId}"^^<${XSD}integer>`, graph: metaGraph },
  ];
  for (let i = 0; i < fixture.rootEntities.length; i++) {
    const kaUri = `${fixture.ual}/${i + 1}`;
    metaQuads.push(
      { subject: kaUri, predicate: `${DKG}partOf`, object: fixture.ual, graph: metaGraph },
      { subject: kaUri, predicate: `${DKG}rootEntity`, object: fixture.rootEntities[i], graph: metaGraph },
    );
  }
  await store.insert(metaQuads);
}

export async function seedKC(store: OxigraphStore, fixture: KCFixture): Promise<{ root: Uint8Array; leafCount: number }> {
  await seedKCMetadata(store, fixture);
  const cgIdStr = fixture.cgId.toString();
  const cgName = `cg-${cgIdStr}`;
  const dataGraph = contextGraphDataUri(cgName, cgIdStr);
  await store.insert(fixture.publicTriples.map((t) => ({ ...t, graph: dataGraph })));

  // PUBLIC path is structured: hashPair(publicRoot, privateDataHash). The fixture
  // seeds no private data, so the prover extracts privateRoots=[] -> sentinel sibling.
  const leaves = fixture.publicTriples.map((t) => hashTripleV10(t.subject, t.predicate, t.object));
  const { root, leafCount } = structuredKARootV10(leaves, []);
  return { root, leafCount };
}

/**
 * Seed the PUBLIC `_catalog` named graph for a curated CG (OT-RFC-49 WS-C).
 * The graph URI is keyed by the NUMERIC on-chain id (no name mapping), exactly
 * what `extractCatalogLeavesFromStore` reads back. Returns the committed
 * (root, leafCount) the prover must rebuild to satisfy the builder guard.
 */
export async function seedCatalog(
  store: OxigraphStore,
  cgId: bigint,
  triples: { subject: string; predicate: string; object: string }[],
): Promise<{ root: Uint8Array; leafCount: number }> {
  const catalogGraph = contextGraphCatalogUri(String(cgId));
  await store.insert(triples.map((t) => ({ ...t, graph: catalogGraph })));
  const leaves = triples.map((t) =>
    hashTripleV10(t.subject, t.predicate, t.object),
  );
  const tree = new V10MerkleTree(leaves);
  return { root: tree.root, leafCount: tree.leafCount };
}

export const IDENTITY_ID = 42n;

export function makeChallenge(overrides: Partial<NodeChallenge> = {}): NodeChallenge {
  return {
    knowledgeAssetId: 7n,
    chunkId: 0n,
    knowledgeAssetStorageContract: '0x0',
    epoch: 1n,
    activeProofPeriodStartBlock: 1000n,
    proofingPeriodDurationInBlocks: 50n,
    solved: false,
    isCurated: false,
    ...overrides,
  };
}

/** Proof period (challenge identity) of a default `makeChallenge()`. */
export const DEFAULT_PERIOD = { epoch: 1n, periodStartBlock: 1000n };
