/**
 * RandomSamplingProver orchestrator end-to-end tests.
 *
 * Drives the prover with a stub chain adapter (only the
 * RandomSampling + KC view methods it actually uses) plus a real
 * OxigraphStore seeded with KC quads. Pins:
 *   1. Happy path: tick -> submitted, WAL records each transition.
 *   2. Period closed: tick returns period-closed, no chain writes.
 *   3. No eligible CG / KC: tick returns no-challenge.
 *   4. Already solved: tick returns already-solved.
 *   5. cgId == 0 (KC unregistered): tick returns cg-not-found.
 *   6. KC not synced locally (KCNotFoundError): tick returns kc-not-synced.
 *   7. ChallengeNoLongerActive on submit: tick returns submit-stale.
 *   8. Single-flight: concurrent ticks share one outcome.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ChallengeNoLongerActiveError,
  MerkleRootMismatchError,
  NoEligibleContextGraphError,
  NoEligibleKnowledgeCollectionError,
} from '@origintrail-official/dkg-chain';
import {
  contextGraphDataUri,
  DKG_ONTOLOGY,
  hashTripleV10,
  structuredKARootV10,
  tripleContentV10,
  keccak256Hex,
} from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import {
  createRandomSamplingRepairOperation,
  InMemoryProverWal,
  RandomSamplingProver,
  startProverLoop,
  type RandomSamplingRepairMaterial,
} from '../src/index.js';
import { SOLVED_PERIOD_MAX_SKIP_MS } from '../src/solved-period-skip.js';
import {
  DEFAULT_PERIOD,
  IDENTITY_ID,
  makeChain,
  makeChallenge,
  seedCatalog,
  seedKC,
  seedKCMetadata,
  type FakeChainState,
  type KCFixture,
  type TestChain,
} from './prover-fixtures.js';

describe('RandomSamplingProver — happy path', () => {
  let store: OxigraphStore;
  beforeEach(() => {
    store = new OxigraphStore();
  });

  it('tick: extracts, builds, submits, and WAL records every transition', async () => {
    const fixture: KCFixture = {
      cgId: 11n,
      kaId: 7n,
      ual: 'did:dkg:hardhat:31337/0xpub/7',
      rootEntities: ['urn:e:1', 'urn:e:2', 'urn:e:3'],
      publicTriples: [
        { subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"' },
        { subject: 'urn:e:2', predicate: 'urn:p:k', object: '"b"' },
        { subject: 'urn:e:3', predicate: 'urn:p:k', object: '"c"' },
      ],
    };
    const { root, leafCount } = await seedKC(store, fixture);

    const submitProof = vi.fn(async () => ({ hash: '0xabc123', blockNumber: 1001, success: true }));
    const challenge = makeChallenge({
      knowledgeAssetId: fixture.kaId,
      chunkId: 1n,
    });
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: null,
      createChallenge: async () => ({
        challenge,
        contextGraphId: fixture.cgId,
        hash: '0xchallenge',
        blockNumber: 1000,
        success: true,
      }),
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      submitProof,
    });

    const wal = new InMemoryProverWal();
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID, wal });
    const outcome = await prover.tick();

    expect(outcome).toEqual({
      kind: 'submitted',
      txHash: '0xabc123',
      kaId: fixture.kaId,
      cgId: fixture.cgId,
      chunkId: 1n,
      period: DEFAULT_PERIOD,
    });
    expect(submitProof).toHaveBeenCalledTimes(1);

    const trail = (await wal.readAll()).map((e) => e.status);
    expect(trail).toEqual(['challenge', 'extracted', 'built', 'submitted']);
    await prover.close();
  });

  it('submits proof from the chain-attested graph despite a stale first binding', async () => {
    const fixture: KCFixture = {
      cgId: 14n,
      kaId: 7n,
      ual: 'did:dkg:hardhat:31337/0xpub/7',
      rootEntities: ['urn:e:1'],
      publicTriples: [{ subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"' }],
    };
    await store.insert([{
      subject: 'did:dkg:context-graph:aaa-stale',
      predicate: 'https://dkg.network/ontology#ContextGraphOnChainId',
      object: '"14"',
      graph: 'did:dkg:context-graph:ontology',
    }]);
    const { root, leafCount } = await seedKC(store, fixture);
    const submitProof = vi.fn(async () => ({ hash: '0xproof', blockNumber: 1001, success: true }));
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: null,
      createChallenge: async () => ({
        challenge: makeChallenge({ knowledgeAssetId: fixture.kaId }),
        contextGraphId: fixture.cgId,
        hash: '0xchallenge',
        blockNumber: 1000,
        success: true,
      }),
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      contextGraphNameHash: keccak256Hex(new TextEncoder().encode('cg-14')),
      submitProof,
    });
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });

    await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted', txHash: '0xproof' });
    expect(chain.getContextGraphNameHash).toHaveBeenCalledWith(14n);
    expect(submitProof).toHaveBeenCalledTimes(1);
    await prover.close();
  });
});

describe('RandomSamplingProver — mid-period update (content pinning)', () => {
  let store: OxigraphStore;
  beforeEach(() => {
    store = new OxigraphStore();
  });

  it('reuses the proof it already verified when an update flips the live root before a submit retry', async () => {
    // #1716: the challenge pins root/leaf-count at issuance, but the CONTENT
    // was re-read live on every retry. First tick builds a valid proof against
    // the pinned root, then the submit fails transiently. A mid-period UPDATE
    // then changes the sampled KA's content (new live root). Without the
    // content pin, the retry re-extracts, fails root-mismatch, and misses an
    // honest proof. With it, the retry reuses the already-verified material.
    const fixture: KCFixture = {
      cgId: 11n,
      kaId: 7n,
      ual: 'did:dkg:hardhat:31337/0xpub/7',
      rootEntities: ['urn:e:1', 'urn:e:2', 'urn:e:3'],
      publicTriples: [
        { subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"' },
        { subject: 'urn:e:2', predicate: 'urn:p:k', object: '"b"' },
        { subject: 'urn:e:3', predicate: 'urn:p:k', object: '"c"' },
      ],
    };
    const { root, leafCount } = await seedKC(store, fixture);
    const dataGraph = contextGraphDataUri(`cg-${fixture.cgId}`, fixture.cgId.toString());

    let submitCalls = 0;
    const submitProof = vi.fn(async (
      _content: Uint8Array,
      _proof: Uint8Array[],
    ) => {
      submitCalls += 1;
      if (submitCalls === 1) throw new Error('transient submit failure');
      return { hash: '0xretry', blockNumber: 1002, success: true };
    });
    const challenge = makeChallenge({
      knowledgeAssetId: fixture.kaId,
      chunkId: 1n,
      challengeRoot: root,
      challengeLeafCount: BigInt(leafCount),
      activeProofPeriodStartBlock: 1000n,
      solved: false,
    });
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: challenge,
      createChallenge: async () => ({
        challenge,
        contextGraphId: fixture.cgId,
        hash: '0xchallenge',
        blockNumber: 1000,
        success: true,
      }),
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      submitProof,
    });
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });

    // Tick 1: builds + verifies the proof (pins it), then the submit throws.
    await expect(prover.tick()).rejects.toThrow('transient submit failure');
    expect(submitProof).toHaveBeenCalledTimes(1);

    // A mid-period UPDATE mutates the sampled KA's content → new live root,
    // while the on-chain challenge stays pinned to the original root.
    await store.delete([
      { subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"', graph: dataGraph },
    ]);
    await store.insert([
      { subject: 'urn:e:1', predicate: 'urn:p:k', object: '"MUTATED"', graph: dataGraph },
    ]);

    // Tick 2: a fresh extract no longer matches the pinned root, but the prover
    // submits the material it already verified this period instead of missing.
    const outcome = await prover.tick();
    expect(outcome).toMatchObject({ kind: 'submitted', txHash: '0xretry' });
    expect(submitProof).toHaveBeenCalledTimes(2);
    const [firstContent, firstProof] = submitProof.mock.calls[0]!;
    const [retryContent, retryProof] = submitProof.mock.calls[1]!;
    expect(retryContent).toEqual(firstContent);
    expect(retryProof).toEqual(firstProof);
    expect(new TextDecoder().decode(retryContent)).not.toContain('MUTATED');
    await prover.close();
  });

  it('does not reuse material after the chain deterministically rejects it', async () => {
    const fixture: KCFixture = {
      cgId: 12n,
      kaId: 8n,
      ual: 'did:dkg:hardhat:31337/0xpub/8',
      rootEntities: ['urn:e:1', 'urn:e:2', 'urn:e:3'],
      publicTriples: [
        { subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"' },
        { subject: 'urn:e:2', predicate: 'urn:p:k', object: '"b"' },
        { subject: 'urn:e:3', predicate: 'urn:p:k', object: '"c"' },
      ],
    };
    const { root, leafCount } = await seedKC(store, fixture);
    const dataGraph = contextGraphDataUri(`cg-${fixture.cgId}`, fixture.cgId.toString());
    const submitProof = vi.fn(async (
      _content: Uint8Array,
      _proof: Uint8Array[],
    ) => {
      throw new MerkleRootMismatchError(`0x${'00'.repeat(32)}`, `0x${Buffer.from(root).toString('hex')}`);
    });
    const challenge = makeChallenge({
      knowledgeAssetId: fixture.kaId,
      chunkId: 1n,
      challengeRoot: root,
      challengeLeafCount: BigInt(leafCount),
      activeProofPeriodStartBlock: 1000n,
      solved: false,
    });
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: challenge,
      createChallenge: async () => ({
        challenge,
        contextGraphId: fixture.cgId,
        hash: '0xchallenge',
        blockNumber: 1000,
        success: true,
      }),
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      submitProof,
    });
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });

    await expect(prover.tick()).resolves.toMatchObject({
      kind: 'data-corrupted', period: DEFAULT_PERIOD,
      reason: 'root-mismatch',
    });
    await store.delete([
      { subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"', graph: dataGraph },
    ]);
    await store.insert([
      { subject: 'urn:e:1', predicate: 'urn:p:k', object: '"MUTATED"', graph: dataGraph },
    ]);

    // A chain-rejected root mismatch also enters the bounded corruption
    // cooldown, so the next three ticks give sync a chance to repair the KA
    // without re-extracting it.
    for (let tick = 0; tick < 3; tick += 1) {
      await expect(prover.tick()).resolves.toEqual({
        kind: 'kc-not-synced',
        kaId: fixture.kaId,
        cgId: fixture.cgId,
        period: DEFAULT_PERIOD,
      });
    }

    await expect(prover.tick()).resolves.toMatchObject({
      kind: 'data-corrupted', period: DEFAULT_PERIOD,
      reason: 'root-mismatch',
    });
    expect(submitProof).toHaveBeenCalledTimes(1);
    await prover.close();
  });
});

describe('RandomSamplingProver — data-corruption retry cooldown', () => {
  let store: OxigraphStore;
  beforeEach(() => {
    store = new OxigraphStore();
  });

  it('suppresses repeated full extracts after a leaf-count mismatch, then retries', async () => {
    const fixture: KCFixture = {
      cgId: 11n,
      kaId: 7n,
      ual: 'did:dkg:hardhat:31337/0xpub/7',
      rootEntities: ['urn:e:1', 'urn:e:2', 'urn:e:3'],
      publicTriples: [
        { subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"' },
        { subject: 'urn:e:2', predicate: 'urn:p:k', object: '"b"' },
        { subject: 'urn:e:3', predicate: 'urn:p:k', object: '"c"' },
      ],
    };
    const { root, leafCount } = await seedKC(store, fixture);
    const challenge = makeChallenge({
      knowledgeAssetId: fixture.kaId,
      challengeRoot: root,
      // Deliberately disagree with the locally extracted leaf count so the
      // builder returns the same deterministic mismatch seen in the issue.
      challengeLeafCount: BigInt(leafCount + 1),
      activeProofPeriodStartBlock: 1000n,
      solved: false,
    });
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: challenge,
      createChallenge: async () => ({
        challenge,
        contextGraphId: fixture.cgId,
        hash: '0xchallenge',
        blockNumber: 1000,
        success: true,
      }),
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      submitProof: vi.fn(async () => ({ hash: '0xunused', blockNumber: 1001, success: true })),
    });
    const querySpy = vi.spyOn(store, 'query');
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });

    await expect(prover.tick()).resolves.toMatchObject({
      kind: 'data-corrupted', period: DEFAULT_PERIOD,
      kaId: fixture.kaId,
      cgId: fixture.cgId,
      reason: 'leaf-count-mismatch',
    });
    const firstExtractQueries = querySpy.mock.calls.length;
    expect(firstExtractQueries).toBeGreaterThan(0);

    for (let tick = 0; tick < 3; tick += 1) {
      await expect(prover.tick()).resolves.toEqual({
        kind: 'kc-not-synced',
        kaId: fixture.kaId,
        cgId: fixture.cgId,
        period: DEFAULT_PERIOD,
      });
    }
    expect(querySpy.mock.calls.length).toBe(firstExtractQueries);

    // The cooldown is finite: the next tick attempts extraction again and
    // surfaces the mismatch instead of suppressing it forever.
    await expect(prover.tick()).resolves.toMatchObject({
      kind: 'data-corrupted', period: DEFAULT_PERIOD,
      reason: 'leaf-count-mismatch',
    });
    expect(querySpy.mock.calls.length).toBeGreaterThan(firstExtractQueries);
    await prover.close();
  });

  it('does not read an asset without root entities again on the next tick', async () => {
    const fixture: KCFixture = {
      cgId: 11n, kaId: 7n, ual: 'did:dkg:hardhat:31337/0xpub/7', rootEntities: [], publicTriples: [],
    };
    await seedKCMetadata(store, fixture);
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: makeChallenge({ knowledgeAssetId: fixture.kaId }),
      createChallenge: vi.fn() as never,
      expectedRoot: new Uint8Array(32), expectedLeafCount: 1, cgIdForKc: fixture.cgId,
      submitProof: vi.fn() as never,
    });
    const querySpy = vi.spyOn(store, 'query');
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });

    expect(await prover.tick()).toMatchObject({ kind: 'data-corrupted', kaId: fixture.kaId, reason: 'meta-graph-bug' });
    const reads = querySpy.mock.calls.length;
    expect(reads).toBeGreaterThan(0);
    expect(await prover.tick()).toMatchObject({ kind: 'kc-not-synced', kaId: fixture.kaId });
    expect(querySpy.mock.calls.length).toBe(reads);
    await prover.close();
  });
});

describe('RandomSamplingProver — curated catalog (OT-RFC-49 WS-C)', () => {
  let store: OxigraphStore;
  beforeEach(() => {
    store = new OxigraphStore();
  });

  it('tick: a curated CG proves the PUBLIC _catalog (extracts catalog, builds flat-kc, submits)', async () => {
    const cgId = 11n;
    const kaId = 7n;
    // Plaintext public catalog floor triples; none use DKG_COMMITTED_ROOT, so
    // all survive the catalogCommittedLeaves filter and form the committed set.
    const catalogTriples = [
      { subject: 'did:dkg:context-graph:11', predicate: 'urn:p:floor', object: '"catalog-a"' },
      { subject: 'did:dkg:context-graph:11', predicate: 'urn:p:floor', object: '"catalog-b"' },
      { subject: 'did:dkg:context-graph:11', predicate: 'urn:p:floor', object: '"catalog-c"' },
    ];
    const { root, leafCount } = await seedCatalog(store, cgId, catalogTriples);

    const submitProof = vi.fn(async () => ({
      hash: '0xcat123',
      blockNumber: 1001,
      success: true,
    }));
    // isCurated + the PINNED (challengeRoot, challengeLeafCount) snapshot the
    // curated branch proves against (WS-B Trap 1), set to the catalog commitment.
    const challenge = makeChallenge({
      knowledgeAssetId: kaId,
      chunkId: 1n,
      isCurated: true,
      challengeRoot: root,
      challengeLeafCount: BigInt(leafCount),
    });
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: null,
      createChallenge: async () => ({
        challenge,
        contextGraphId: cgId,
        hash: '0xchallenge',
        blockNumber: 1000,
        success: true,
      }),
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: cgId,
      submitProof,
    });

    const wal = new InMemoryProverWal();
    const prover = new RandomSamplingProver({
      chain,
      store,
      identityId: IDENTITY_ID,
      wal,
    });
    const outcome = await prover.tick();

    expect(outcome).toEqual({
      kind: 'submitted',
      txHash: '0xcat123',
      kaId,
      cgId,
      chunkId: 1n,
      period: DEFAULT_PERIOD,
    });
    expect(submitProof).toHaveBeenCalledTimes(1);
    // Same transition trail as the public flat-kc path — confirms the curated
    // dispatch reaches build + submit, not a short-circuit.
    const trail = (await wal.readAll()).map((e) => e.status);
    expect(trail).toEqual(['challenge', 'extracted', 'built', 'submitted']);
    await prover.close();
  });

  it('tick: a curated CG whose _catalog has not synced returns kc-not-synced (no submit)', async () => {
    const cgId = 12n;
    const kaId = 8n;
    // No catalog seeded → extractCatalogLeavesFromStore throws
    // CatalogLeavesMissingError → mapped to the kc-not-synced skip.
    const submitProof = vi.fn(async () => ({
      hash: '0xno',
      blockNumber: 1,
      success: true,
    }));
    const challenge = makeChallenge({
      knowledgeAssetId: kaId,
      chunkId: 1n,
      isCurated: true,
      challengeRoot: new Uint8Array(32),
      challengeLeafCount: 0n,
    });
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: null,
      createChallenge: async () => ({
        challenge,
        contextGraphId: cgId,
        hash: '0xc',
        blockNumber: 1000,
        success: true,
      }),
      expectedRoot: new Uint8Array(32),
      expectedLeafCount: 0,
      cgIdForKc: cgId,
      submitProof,
    });

    const wal = new InMemoryProverWal();
    const prover = new RandomSamplingProver({
      chain,
      store,
      identityId: IDENTITY_ID,
      wal,
    });
    const outcome = await prover.tick();

    expect(outcome).toEqual({ kind: 'kc-not-synced', kaId, cgId, period: DEFAULT_PERIOD });
    expect(submitProof).not.toHaveBeenCalled();
    await prover.close();
  });

  it('tick: proves a catalog that got its committed root as a statement after publishing', async () => {
    const subject = 'did:dkg:context-graph:11';
    const { root, leafCount } = await seedCatalog(store, 11n, ['a', 'b'].map((value) => (
      { subject, predicate: 'urn:p:floor', object: `"${value}"` })));
    await seedCatalog(store, 11n, [{ subject, predicate: DKG_ONTOLOGY.DKG_COMMITTED_ROOT, object: '"0xabc"' }]);
    const submitProof = vi.fn(async () => ({ hash: '0xcat', blockNumber: 1001, success: true }));
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: makeChallenge({ isCurated: true }),
      createChallenge: vi.fn() as never,
      expectedRoot: root, expectedLeafCount: leafCount, cgIdForKc: 11n, submitProof,
    });
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });
    expect(await prover.tick()).toMatchObject({ kind: 'submitted', cgId: 11n });
    expect(submitProof).toHaveBeenCalledOnce();
    await prover.close();
  });

  it('tick: proves by the catalog with the committed root when the graph was published under two names', async () => {
    const floor = (subject: string) => ['a', 'b', 'c'].map((value) => ({ subject, predicate: 'urn:p:floor', object: `"${value}"` }));
    const names = [floor('did:dkg:context-graph:11'), floor('did:dkg:context-graph:0xowner/graph')];
    const commitments = [];
    for (const triples of names) commitments.push(await seedCatalog(store, 11n, triples));
    for (const { root, leafCount } of commitments) {
      const submitProof = vi.fn(async () => ({ hash: '0xcat', blockNumber: 1001, success: true }));
      const challenge = makeChallenge({ isCurated: true, challengeRoot: root, challengeLeafCount: BigInt(leafCount) });
      const chain = makeChain({
        status: { activeProofPeriodStartBlock: 1000n, isValid: true },
        challengeForNode: null,
        createChallenge: async () => ({ challenge, contextGraphId: 11n, hash: '0xc', blockNumber: 1000, success: true }),
        expectedRoot: root, expectedLeafCount: leafCount, cgIdForKc: 11n, submitProof,
      });
      const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });
      expect(await prover.tick()).toMatchObject({ kind: 'submitted', cgId: 11n });
      expect(submitProof).toHaveBeenCalledOnce();
      await prover.close();
    }
  });
});

describe('RandomSamplingProver — short-circuits', () => {
  let store: OxigraphStore;
  beforeEach(() => { store = new OxigraphStore(); });

  it('does NOT short-circuit when isValid is false — falls through to createChallenge', async () => {
    // View-side `isValid: false` was previously a terminal short-circuit.
    // That stalled single-tenant deployments because no external tx ever
    // rotated the period. The prover now ignores `isValid` and trusts the
    // on-chain auto-rotation that happens inside `createChallenge`.
    const createChallenge = vi.fn(async () => {
      throw new NoEligibleContextGraphError();
    });
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 0n, isValid: false },
      challengeForNode: null,
      createChallenge: createChallenge as never,
      expectedRoot: new Uint8Array(32),
      expectedLeafCount: 0,
      cgIdForKc: 0n,
      submitProof: vi.fn() as never,
    });
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });
    const outcome = await prover.tick();
    // The chain reports no eligible CG, but the prover still tried —
    // that's the contract: `isValid: false` is non-terminal.
    expect(outcome).toEqual({ kind: 'no-challenge', reason: 'no-eligible-cg' });
    expect(createChallenge).toHaveBeenCalledTimes(1);
    await prover.close();
  });

  it('discards a stale existing challenge (different period start block) and creates a fresh one', async () => {
    // Existing challenge is from period 500, status reports current
    // period 1000. The prover must not try to submit against the
    // stale challenge — it'd revert with ChallengeNoLongerActive
    // and burn gas. Instead, force a rotation via createChallenge.
    const fixture: KCFixture = {
      cgId: 11n, kaId: 7n, ual: 'did:dkg:hardhat:31337/0xpub/7',
      rootEntities: ['urn:e:1'],
      publicTriples: [{ subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"' }],
    };
    const { root, leafCount } = await seedKC(store, fixture);

    const submitProof = vi.fn(async () => ({ hash: '0xfresh', blockNumber: 1, success: true }));
    const createChallenge = vi.fn(async () => ({
      challenge: makeChallenge({
        knowledgeAssetId: fixture.kaId,
        chunkId: 0n,
        activeProofPeriodStartBlock: 1000n, // current period
      }),
      contextGraphId: fixture.cgId,
      hash: '0x', blockNumber: 1, success: true,
    }));
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: makeChallenge({
        knowledgeAssetId: fixture.kaId,
        activeProofPeriodStartBlock: 500n, // STALE — previous period
      }),
      createChallenge,
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      submitProof: submitProof as never,
    });
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });
    const outcome = await prover.tick();
    expect(outcome.kind).toBe('submitted');
    expect(createChallenge).toHaveBeenCalledTimes(1); // forced fresh
    expect(submitProof).toHaveBeenCalledTimes(1);
    await prover.close();
  });

  it('forces createChallenge when existing unsolved challenge is past its on-chain period boundary by wall-clock', async () => {
    // Reproduces the Base Sepolia testnet deadlock from 2026-05-01:
    // After an RS-contract Hub rotation, every staked node held an
    // unsolved challenge for proof period P. With no submit/create
    // tx landing post-rotation, the contract's
    // `activeProofPeriodStartBlock` cursor stayed frozen at P, so
    // `existing.activeProofPeriodStartBlock === status.activeProofPeriodStartBlock`
    // remained true forever and the prover happily reused the
    // unsolvable stale challenge on every tick (kc-not-synced loop)
    // — never calling createChallenge to advance the period.
    //
    // Fix: mirror the wall-clock stale check that already protected
    // the solved branch. If wallclock is past the cached period's
    // boundary, force a rotation regardless of solved/unsolved.
    //
    // Codex round 1: the rotated challenge from createChallenge must
    // sit in a DIFFERENT period than the frozen cached one — otherwise
    // the test only proves createChallenge was called, not that the
    // prover actually consumed the rotated challenge downstream.
    //
    // Codex round 2: the fixture must also stay consistent with real
    // contract invariants. With the cached cursor at FROZEN_PERIOD and
    // the wall-clock at CURRENT_BLOCK far past the period boundary:
    //   - getActiveProofPeriodStatus() would report isValid: false
    //     because block.number > FROZEN_PERIOD + duration (the prover
    //     deliberately ignores isValid — see tickImpl L185–191 — so
    //     this is the regime we model)
    //   - createChallenge()'s internal updateAndGetActiveProofPeriodStartBlock
    //     advances by `completePeriodsPassed * duration`, which lands
    //     ROTATED_PERIOD at exactly CURRENT_BLOCK (or earlier), never
    //     after it. So ROTATED_PERIOD = FROZEN + N*duration <= CURRENT_BLOCK.
    //
    // Concrete numbers:
    //   FROZEN_PERIOD = 1000n, DURATION = 50n, CURRENT_BLOCK = 9000n
    //   periodsPassed = (9000-1000)/50 = 160
    //   ROTATED_PERIOD = 1000 + 160*50 = 9000 (lands at CURRENT_BLOCK)
    const fixture: KCFixture = {
      cgId: 11n, kaId: 7n, ual: 'did:dkg:hardhat:31337/0xpub/7',
      rootEntities: ['urn:e:1'],
      publicTriples: [{ subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"' }],
    };
    const { root, leafCount } = await seedKC(store, fixture);

    const FROZEN_PERIOD = 1000n;
    const DURATION = 50n;
    const CURRENT_BLOCK = 9000;
    const ROTATED_PERIOD =
      FROZEN_PERIOD
      + BigInt(Math.floor((CURRENT_BLOCK - Number(FROZEN_PERIOD)) / Number(DURATION)))
        * DURATION;
    // Sanity-pin the on-chain math at fixture authoring time so future
    // edits to FROZEN_PERIOD/DURATION/CURRENT_BLOCK can't silently drift
    // ROTATED_PERIOD into a value the contract could not actually return.
    expect(ROTATED_PERIOD).toBe(9000n);
    const ROTATED_EPOCH = 18n;

    const submitProof = vi.fn(async () => ({ hash: '0xfresh', blockNumber: CURRENT_BLOCK, success: true }));
    const createChallenge = vi.fn(async () => ({
      challenge: makeChallenge({
        knowledgeAssetId: fixture.kaId,
        chunkId: 0n,
        epoch: ROTATED_EPOCH,
        activeProofPeriodStartBlock: ROTATED_PERIOD,
        proofingPeriodDurationInBlocks: DURATION,
      }),
      contextGraphId: fixture.cgId,
      hash: '0x', blockNumber: CURRENT_BLOCK, success: true,
    }));
    const chain = makeChain({
      // The cached challenge's period == the on-chain status cursor
      // (both frozen at FROZEN_PERIOD), so `existingIsCurrent` is true.
      // status.isValid is FALSE because real contract sets it to
      // `block.number < activeProofPeriodStartBlock + duration` — at
      // CURRENT_BLOCK well past the frozen boundary that's necessarily
      // false. The prover ignores isValid and relies on the wall-clock
      // check instead, which is exactly what this regression covers.
      status: {
        activeProofPeriodStartBlock: FROZEN_PERIOD,
        isValid: false,
        proofingPeriodDurationInBlocks: DURATION,
      },
      challengeForNode: makeChallenge({
        knowledgeAssetId: fixture.kaId,
        activeProofPeriodStartBlock: FROZEN_PERIOD,
        proofingPeriodDurationInBlocks: DURATION,
        solved: false,
      }),
      blockNumber: CURRENT_BLOCK,
      createChallenge,
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      submitProof: submitProof as never,
    });
    const wal = new InMemoryProverWal();
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID, wal });
    const outcome = await prover.tick();
    expect(outcome.kind).toBe('submitted');
    expect(createChallenge).toHaveBeenCalledTimes(1);
    expect(submitProof).toHaveBeenCalledTimes(1);

    // Codex round 1 fix — verify the prover actually advanced to the
    // rotated period. WAL entries written after `periodKey.periodStartBlock
    // = challenge.activeProofPeriodStartBlock` (prover.ts) all carry the
    // new period; if the prover had instead reused the frozen cached
    // challenge they'd carry FROZEN_PERIOD's string and this would fail.
    const trail = await wal.readAll();
    const submitted = trail.find((e) => e.status === 'submitted');
    expect(submitted).toBeDefined();
    expect(submitted!.periodStartBlock).toBe(ROTATED_PERIOD.toString());
    expect(submitted!.epoch).toBe(ROTATED_EPOCH.toString());
    expect(trail.map((e) => e.status)).toEqual(['challenge', 'extracted', 'built', 'submitted']);
    await prover.close();
  });

  it('uses live duration from status for staleness when governance shortens proofingPeriodDurationInBlocks mid-flight', async () => {
    // Codex round 2 on PR #369: `updateAndGetActiveProofPeriodStartBlock`
    // rolls forward using `getActiveProofingPeriodDurationInBlocks()`
    // for the current epoch — NOT the duration baked into the cached
    // `NodeChallenge` at creation time. If governance shortens that
    // duration after a challenge is cached, the on-chain expiry boundary
    // is closer than the cached duration would suggest. The prover must
    // prefer the live `status.proofingPeriodDurationInBlocks` over the
    // cached one, otherwise rotation regresses to "fires only once the
    // cached (longer) duration would have expired" — exactly the kind
    // of latent deadlock this fix is meant to prevent.
    const fixture: KCFixture = {
      cgId: 11n, kaId: 7n, ual: 'did:dkg:hardhat:31337/0xpub/7',
      rootEntities: ['urn:e:1'],
      publicTriples: [{ subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"' }],
    };
    const { root, leafCount } = await seedKC(store, fixture);

    const FROZEN_PERIOD = 1000n;
    // Cached duration is the LONG one (10000 blocks) baked into the
    // challenge before the governance change. Wall-clock at block 5000
    // would NOT be stale by this duration (1000 + 10000 = 11000 > 5000),
    // so a regression that uses the cached duration would happily reuse
    // the cached challenge and never call createChallenge → deadlock.
    const CACHED_DURATION = 10000n;
    // Live duration is the SHORT one (50 blocks) installed by governance.
    // Wall-clock at 5000 IS stale by this duration (1000 + 50 = 1050 < 5000),
    // so the prover must force rotation.
    const LIVE_DURATION = 50n;
    const CURRENT_BLOCK = 5000;
    // After rotation, the chain advances by `completePeriodsPassed * LIVE_DURATION`.
    // periodsPassed = (5000 - 1000) / 50 = 80 → ROTATED = 1000 + 80*50 = 5000.
    const ROTATED_PERIOD = 5000n;

    const submitProof = vi.fn(async () => ({ hash: '0xfresh', blockNumber: CURRENT_BLOCK, success: true }));
    const createChallenge = vi.fn(async () => ({
      challenge: makeChallenge({
        knowledgeAssetId: fixture.kaId,
        chunkId: 0n,
        epoch: 19n,
        activeProofPeriodStartBlock: ROTATED_PERIOD,
        proofingPeriodDurationInBlocks: LIVE_DURATION,
      }),
      contextGraphId: fixture.cgId,
      hash: '0x', blockNumber: CURRENT_BLOCK, success: true,
    }));
    const chain = makeChain({
      status: {
        activeProofPeriodStartBlock: FROZEN_PERIOD,
        isValid: false,
        proofingPeriodDurationInBlocks: LIVE_DURATION,
      },
      challengeForNode: makeChallenge({
        knowledgeAssetId: fixture.kaId,
        activeProofPeriodStartBlock: FROZEN_PERIOD,
        proofingPeriodDurationInBlocks: CACHED_DURATION,
        solved: false,
      }),
      blockNumber: CURRENT_BLOCK,
      createChallenge,
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      submitProof: submitProof as never,
    });
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });
    const outcome = await prover.tick();
    expect(outcome.kind).toBe('submitted');
    expect(createChallenge).toHaveBeenCalledTimes(1);
    expect(submitProof).toHaveBeenCalledTimes(1);
    await prover.close();
  });

  it('returns no-challenge / no-eligible-cg when createChallenge throws', async () => {
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: null,
      createChallenge: async () => { throw new NoEligibleContextGraphError(); },
      expectedRoot: new Uint8Array(32),
      expectedLeafCount: 0,
      cgIdForKc: 0n,
      submitProof: vi.fn() as never,
    });
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });
    const outcome = await prover.tick();
    expect(outcome).toEqual({ kind: 'no-challenge', reason: 'no-eligible-cg' });
    await prover.close();
  });

  it('returns no-challenge / no-eligible-kc when createChallenge throws', async () => {
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: null,
      createChallenge: async () => { throw new NoEligibleKnowledgeCollectionError(); },
      expectedRoot: new Uint8Array(32),
      expectedLeafCount: 0,
      cgIdForKc: 0n,
      submitProof: vi.fn() as never,
    });
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });
    const outcome = await prover.tick();
    expect(outcome).toEqual({ kind: 'no-challenge', reason: 'no-eligible-kc' });
    await prover.close();
  });

  it('returns already-solved when getNodeChallenge.solved is true', async () => {
    const submitProof = vi.fn();
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: makeChallenge({ solved: true }),
      createChallenge: async () => { throw new Error('should not run'); },
      expectedRoot: new Uint8Array(32),
      expectedLeafCount: 0,
      cgIdForKc: 0n,
      submitProof: submitProof as never,
    });
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });
    expect(await prover.tick()).toEqual({ kind: 'already-solved', period: DEFAULT_PERIOD });
    expect(submitProof).not.toHaveBeenCalled();
    await prover.close();
  });

  it('forces createChallenge from the SOLVED branch when wallclock is past live duration (Codex round 4)', async () => {
    // Codex round 4 on PR #369 — round 2 made the solved branch
    // consume `status.proofingPeriodDurationInBlocks` for staleness too,
    // but only the unsolved branch had a wall-clock regression test.
    // Without symmetric solved-branch coverage, a regression that
    // reverts `isCachedChallengeStale` to ignoring the live duration
    // would re-introduce the post-submit deadlock (poll-after-success
    // while period actually rotated → short-circuit on `already-solved`
    // → never advance) without failing this suite.
    //
    // Setup: cached challenge is SOLVED at FROZEN_PERIOD with a
    // CACHED_DURATION that would say "still in period" at CURRENT_BLOCK
    // (cached: 1000+10000 > 5000), but the live duration says "expired"
    // (live: 1000+50 < 5000). The prover must consult the live duration
    // and force createChallenge.
    const fixture: KCFixture = {
      cgId: 11n, kaId: 7n, ual: 'did:dkg:hardhat:31337/0xpub/7',
      rootEntities: ['urn:e:1'],
      publicTriples: [{ subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"' }],
    };
    const { root, leafCount } = await seedKC(store, fixture);

    const FROZEN_PERIOD = 1000n;
    const CACHED_DURATION = 10000n;
    const LIVE_DURATION = 50n;
    const CURRENT_BLOCK = 5000;
    const ROTATED_PERIOD = 5000n;

    const submitProof = vi.fn(async () => ({ hash: '0xnext', blockNumber: CURRENT_BLOCK, success: true }));
    const createChallenge = vi.fn(async () => ({
      challenge: makeChallenge({
        knowledgeAssetId: fixture.kaId,
        chunkId: 0n,
        epoch: 19n,
        activeProofPeriodStartBlock: ROTATED_PERIOD,
        proofingPeriodDurationInBlocks: LIVE_DURATION,
        solved: false,
      }),
      contextGraphId: fixture.cgId,
      hash: '0x', blockNumber: CURRENT_BLOCK, success: true,
    }));
    const chain = makeChain({
      status: {
        activeProofPeriodStartBlock: FROZEN_PERIOD,
        isValid: false,
        proofingPeriodDurationInBlocks: LIVE_DURATION,
      },
      challengeForNode: makeChallenge({
        knowledgeAssetId: fixture.kaId,
        activeProofPeriodStartBlock: FROZEN_PERIOD,
        proofingPeriodDurationInBlocks: CACHED_DURATION,
        solved: true,
      }),
      blockNumber: CURRENT_BLOCK,
      createChallenge,
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      submitProof: submitProof as never,
    });
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });
    const outcome = await prover.tick();
    // Did NOT short-circuit on `already-solved`; the live-duration
    // wall-clock check fired and the prover rotated to the new period.
    expect(outcome.kind).toBe('submitted');
    expect(createChallenge).toHaveBeenCalledTimes(1);
    expect(submitProof).toHaveBeenCalledTimes(1);
    await prover.close();
  });

  it('falls back to existing.proofingPeriodDurationInBlocks when legacy adapter omits status.proofingPeriodDurationInBlocks (Codex round 5)', async () => {
    // ProofPeriodStatus.proofingPeriodDurationInBlocks is intentionally
    // optional — older EVM adapters (and any third-party ChainAdapter
    // implementations) MAY omit it. The prover's `live ?? cached`
    // fallback guarantees the wall-clock staleness check still works
    // in that case. Without explicit coverage, a regression that
    // makes `isCachedChallengeStale` *require* the live field would
    // re-deadlock against legacy adapters with no test failure.
    //
    // Setup: live duration is omitted from status; cached challenge
    // duration is short enough to be wall-clock-stale at CURRENT_BLOCK.
    // The prover MUST consult the cached duration, see the staleness,
    // and force createChallenge instead of reusing the unsolved cache.
    const fixture: KCFixture = {
      cgId: 12n, kaId: 8n, ual: 'did:dkg:hardhat:31337/0xpub/8',
      rootEntities: ['urn:e:1'],
      publicTriples: [{ subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"' }],
    };
    const { root, leafCount } = await seedKC(store, fixture);

    const FROZEN_PERIOD = 1000n;
    const CACHED_DURATION = 50n;
    const CURRENT_BLOCK = 5000;
    const ROTATED_PERIOD = 5000n;

    const submitProof = vi.fn(async () => ({ hash: '0xnext', blockNumber: CURRENT_BLOCK, success: true }));
    const createChallenge = vi.fn(async () => ({
      challenge: makeChallenge({
        knowledgeAssetId: fixture.kaId,
        chunkId: 0n,
        epoch: 21n,
        activeProofPeriodStartBlock: ROTATED_PERIOD,
        proofingPeriodDurationInBlocks: CACHED_DURATION,
        solved: false,
      }),
      contextGraphId: fixture.cgId,
      hash: '0x', blockNumber: CURRENT_BLOCK, success: true,
    }));
    const chain = makeChain({
      status: {
        activeProofPeriodStartBlock: FROZEN_PERIOD,
        isValid: false,
        // proofingPeriodDurationInBlocks intentionally omitted —
        // simulating a legacy adapter that hasn't been updated yet.
      },
      challengeForNode: makeChallenge({
        knowledgeAssetId: fixture.kaId,
        activeProofPeriodStartBlock: FROZEN_PERIOD,
        proofingPeriodDurationInBlocks: CACHED_DURATION,
        solved: false,
      }),
      blockNumber: CURRENT_BLOCK,
      createChallenge,
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      submitProof: submitProof as never,
    });
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });
    const outcome = await prover.tick();
    expect(outcome.kind).toBe('submitted');
    expect(createChallenge).toHaveBeenCalledTimes(1);
    expect(submitProof).toHaveBeenCalledTimes(1);
    await prover.close();
  });

  it('returns cg-not-found when getKAContextGraphId returns 0', async () => {
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: null,
      createChallenge: async () => ({
        challenge: makeChallenge(),
        contextGraphId: 0n,
        hash: '0x', blockNumber: 1, success: true,
      }),
      expectedRoot: new Uint8Array(32),
      expectedLeafCount: 0,
      cgIdForKc: 0n,
      submitProof: vi.fn() as never,
    });
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });
    const outcome = await prover.tick();
    expect(outcome).toEqual({ kind: 'cg-not-found', kaId: 7n, period: DEFAULT_PERIOD });
    await prover.close();
  });

  it('returns kc-not-synced when local _meta has no entry for kaId', async () => {
    // No KC seeded in the store; meta + data graphs are empty.
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: null,
      createChallenge: async () => ({
        challenge: makeChallenge({ knowledgeAssetId: 999n }),
        contextGraphId: 11n,
        hash: '0x', blockNumber: 1, success: true,
      }),
      expectedRoot: new Uint8Array(32),
      expectedLeafCount: 0,
      cgIdForKc: 11n,
      submitProof: vi.fn() as never,
    });
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });
    const outcome = await prover.tick();
    expect(outcome).toMatchObject({ kind: 'kc-not-synced', kaId: 999n, cgId: 11n });
    await prover.close();
  });

  it('repairs a missing challenged KA once and submits in the same tick', async () => {
    const fixture: KCFixture = {
      cgId: 11n,
      kaId: 999n,
      ual: 'did:dkg:hardhat:31337/0x0000000000000000000000000000000000000001/999',
      rootEntities: ['urn:e:repair'],
      publicTriples: [
        { subject: 'urn:e:repair', predicate: 'urn:p:k', object: '"recovered"' },
      ],
    };
    const leaves = fixture.publicTriples.map((triple) =>
      hashTripleV10(triple.subject, triple.predicate, triple.object));
    const { root, leafCount } = structuredKARootV10(leaves, []);
    const submitProof = vi.fn(async () => ({
      hash: '0xrepaired', blockNumber: 1001, success: true,
    }));
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: null,
      createChallenge: async () => ({
        challenge: makeChallenge({ knowledgeAssetId: fixture.kaId }),
        contextGraphId: fixture.cgId,
        hash: '0x', blockNumber: 1, success: true,
      }),
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      submitProof,
    });
    const repairMissingKnowledgeAsset = vi.fn(() =>
      createRandomSamplingRepairOperation(async () => ({
        contents: fixture.publicTriples.map((triple) => tripleContentV10(
          triple.subject,
          triple.predicate,
          triple.object,
        )),
        privateRoots: [],
      })));
    const wal = new InMemoryProverWal();
    const prover = new RandomSamplingProver({
      chain,
      store,
      identityId: IDENTITY_ID,
      wal,
      repairMissingKnowledgeAsset,
    });

    const outcome = await prover.tick();

    expect(repairMissingKnowledgeAsset).toHaveBeenCalledOnce();
    expect(repairMissingKnowledgeAsset).toHaveBeenCalledWith({
      kaId: fixture.kaId,
      cgId: fixture.cgId,
      expectedRoot: root,
      expectedLeafCount: BigInt(leafCount),
    });
    expect(outcome).toMatchObject({
      kind: 'submitted',
      txHash: '0xrepaired',
      kaId: fixture.kaId,
      cgId: fixture.cgId,
    });
    expect((await wal.readAll()).map((entry) => entry.status)).toEqual([
      'challenge', 'extracted', 'built', 'submitted',
    ]);
    await prover.close();
  });

  it('aborts and drains a stalled repair before closing prover resources', async () => {
    const fixture = { cgId: 11n, kaId: 999n };
    const submitProof = vi.fn(async () => ({
      hash: '0xshould-not-submit', blockNumber: 1001, success: true,
    }));
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: null,
      createChallenge: async () => ({
        challenge: makeChallenge({ knowledgeAssetId: fixture.kaId }),
        contextGraphId: fixture.cgId,
        hash: '0x', blockNumber: 1, success: true,
      }),
      expectedRoot: new Uint8Array(32),
      expectedLeafCount: 1,
      cgIdForKc: fixture.cgId,
      submitProof,
    });
    let repairStarted!: () => void;
    const started = new Promise<void>((resolve) => { repairStarted = resolve; });
    let repairSignal: AbortSignal | undefined;
    let repairSettled = false;
    const repairMissingKnowledgeAsset = vi.fn(() =>
      createRandomSamplingRepairOperation((signal) => {
        repairSignal = signal;
        repairStarted();
        return new Promise<never>((_resolve, reject) => {
          const rejectOnAbort = () => {
            repairSettled = true;
            reject(signal.reason);
          };
          if (signal.aborted) rejectOnAbort();
          else signal.addEventListener('abort', rejectOnAbort, { once: true });
        });
      }));
    const build = vi.fn();
    const closeBuilder = vi.fn(async () => {
      expect(repairSettled).toBe(true);
    });
    const onTick = vi.fn();
    const prover = new RandomSamplingProver({
      chain,
      store,
      identityId: IDENTITY_ID,
      repairMissingKnowledgeAsset,
      builder: { build, close: closeBuilder },
    });
    const loop = startProverLoop({ prover, intervalMs: 60_000, onTick });
    loop.start();
    await started;

    await loop.stop();

    expect(repairSignal?.aborted).toBe(true);
    expect(onTick).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'error',
      error: expect.objectContaining({ name: 'AbortError' }),
    }));
    expect(build).not.toHaveBeenCalled();
    expect(submitProof).not.toHaveBeenCalled();
    expect(closeBuilder).toHaveBeenCalledOnce();
  });

  it('keeps close pending until an abort-ignoring repair physically settles', async () => {
    const fixture = { cgId: 11n, kaId: 999n };
    const submitProof = vi.fn(async () => ({
      hash: '0xshould-not-submit', blockNumber: 1001, success: true,
    }));
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: null,
      createChallenge: async () => ({
        challenge: makeChallenge({ knowledgeAssetId: fixture.kaId }),
        contextGraphId: fixture.cgId,
        hash: '0x', blockNumber: 1, success: true,
      }),
      expectedRoot: new Uint8Array(32),
      expectedLeafCount: 1,
      cgIdForKc: fixture.cgId,
      submitProof,
    });
    let repairStarted!: () => void;
    const started = new Promise<void>((resolve) => { repairStarted = resolve; });
    let settleRepair!: (material: RandomSamplingRepairMaterial) => void;
    let repairSignal: AbortSignal | undefined;
    const repairMissingKnowledgeAsset = vi.fn(() =>
      createRandomSamplingRepairOperation((signal) => {
        repairSignal = signal;
        repairStarted();
        return new Promise<RandomSamplingRepairMaterial>((resolve) => {
          settleRepair = resolve;
        });
      }));
    const build = vi.fn();
    const closeBuilder = vi.fn(async () => undefined);
    const onTick = vi.fn();
    const prover = new RandomSamplingProver({
      chain,
      store,
      identityId: IDENTITY_ID,
      repairMissingKnowledgeAsset,
      builder: { build, close: closeBuilder },
    });
    const loop = startProverLoop({ prover, intervalMs: 60_000, onTick });
    loop.start();
    await started;

    const stopping = loop.stop();
    await vi.waitFor(() => expect(repairSignal?.aborted).toBe(true));
    await expect(Promise.race([
      stopping.then(() => 'stopped'),
      new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 20)),
    ])).resolves.toBe('pending');
    expect(closeBuilder).not.toHaveBeenCalled();

    settleRepair({ contents: [], privateRoots: [] });
    await expect(stopping).resolves.toBeUndefined();
    expect(onTick).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'error',
      error: expect.objectContaining({ name: 'AbortError' }),
    }));
    expect(build).not.toHaveBeenCalled();
    expect(submitProof).not.toHaveBeenCalled();
    expect(closeBuilder).toHaveBeenCalledOnce();
  });

  it('proves an older pinned challenge ephemerally without downgrading live v2 state', async () => {
    const fixture: KCFixture = {
      cgId: 11n,
      kaId: 999n,
      ual: 'did:dkg:hardhat:31337/0x0000000000000000000000000000000000000001/999',
      rootEntities: ['urn:e:historical'],
      publicTriples: [
        { subject: 'urn:e:historical', predicate: 'urn:p:version', object: '"v2"' },
      ],
    };
    await seedKC(store, fixture);
    const historical = {
      subject: 'urn:e:historical',
      predicate: 'urn:p:version',
      object: '"v1"',
    };
    const historicalContents = [tripleContentV10(
      historical.subject,
      historical.predicate,
      historical.object,
    )];
    const { root, leafCount } = structuredKARootV10(
      [hashTripleV10(historical.subject, historical.predicate, historical.object)],
      [],
    );
    const submitProof = vi.fn(async () => ({
      hash: '0xhistorical', blockNumber: 1001, success: true,
    }));
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: null,
      createChallenge: async () => ({
        challenge: makeChallenge({ knowledgeAssetId: fixture.kaId }),
        contextGraphId: fixture.cgId,
        hash: '0x', blockNumber: 1, success: true,
      }),
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      submitProof,
    });
    const repairMissingKnowledgeAsset = vi.fn(() =>
      createRandomSamplingRepairOperation(async () => ({
        contents: historicalContents,
        privateRoots: [],
      })));
    const prover = new RandomSamplingProver({
      chain,
      store,
      identityId: IDENTITY_ID,
      repairMissingKnowledgeAsset,
    });

    await expect(prover.tick()).resolves.toMatchObject({
      kind: 'submitted',
      txHash: '0xhistorical',
    });
    expect(repairMissingKnowledgeAsset).toHaveBeenCalledOnce();
    const liveGraph = contextGraphDataUri(`cg-${fixture.cgId}`, fixture.cgId.toString());
    await expect(store.query(`ASK { GRAPH <${liveGraph}> {
      <urn:e:historical> <urn:p:version> "v2" .
    } }`)).resolves.toEqual({ type: 'boolean', value: true });
    await expect(store.query(`ASK { GRAPH <${liveGraph}> {
      <urn:e:historical> <urn:p:version> "v1" .
    } }`)).resolves.toEqual({ type: 'boolean', value: false });
    await prover.close();
  });

  it('keeps a missing local asset unsynced when the explicit repair result rejects', async () => {
    const fixture: KCFixture = {
      cgId: 11n,
      kaId: 999n,
      ual: 'did:dkg:hardhat:31337/0x0000000000000000000000000000000000000001/999',
      rootEntities: ['urn:e:repair-progress'],
      publicTriples: [
        { subject: 'urn:e:repair-progress', predicate: 'urn:p:k', object: '"recovered"' },
      ],
    };
    const { root, leafCount } = structuredKARootV10(
      fixture.publicTriples.map((triple) =>
        hashTripleV10(triple.subject, triple.predicate, triple.object)),
      [],
    );
    const submitProof = vi.fn(async () => ({
      hash: '0xpartial-progress', blockNumber: 1001, success: true,
    }));
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: null,
      createChallenge: async () => ({
        challenge: makeChallenge({ knowledgeAssetId: fixture.kaId }),
        contextGraphId: fixture.cgId,
        hash: '0x', blockNumber: 1, success: true,
      }),
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      submitProof,
    });
    const repairMissingKnowledgeAsset = vi.fn(() =>
      createRandomSamplingRepairOperation(async () => {
        throw new Error('terminal response timed out');
      }));
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const prover = new RandomSamplingProver({
      chain,
      store,
      identityId: IDENTITY_ID,
      repairMissingKnowledgeAsset,
      log,
    });

    await expect(prover.tick()).resolves.toMatchObject({
      kind: 'kc-not-synced',
      kaId: fixture.kaId,
      cgId: fixture.cgId,
    });
    expect(repairMissingKnowledgeAsset).toHaveBeenCalledOnce();
    expect(submitProof).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      'rs.tick.kc-repair-failed',
      expect.objectContaining({ err: 'terminal response timed out' }),
    );
    await prover.close();
  });

  it('repairs a partially materialized KA whose metadata exists without payload data', async () => {
    const fixture: KCFixture = {
      cgId: 11n,
      kaId: 999n,
      ual: 'did:dkg:hardhat:31337/0x0000000000000000000000000000000000000001/999',
      rootEntities: ['urn:e:partial'],
      publicTriples: [
        { subject: 'urn:e:partial', predicate: 'urn:p:k', object: '"completed"' },
      ],
    };
    await seedKCMetadata(store, fixture);
    const { root, leafCount } = structuredKARootV10(
      fixture.publicTriples.map((triple) =>
        hashTripleV10(triple.subject, triple.predicate, triple.object)),
      [],
    );
    const submitProof = vi.fn(async () => ({
      hash: '0xpartial-data', blockNumber: 1001, success: true,
    }));
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: null,
      createChallenge: async () => ({
        challenge: makeChallenge({ knowledgeAssetId: fixture.kaId }),
        contextGraphId: fixture.cgId,
        hash: '0x', blockNumber: 1, success: true,
      }),
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      submitProof,
    });
    const repairMissingKnowledgeAsset = vi.fn(() =>
      createRandomSamplingRepairOperation(async () => ({
        contents: fixture.publicTriples.map((triple) => tripleContentV10(
          triple.subject,
          triple.predicate,
          triple.object,
        )),
        privateRoots: [],
      })));
    const prover = new RandomSamplingProver({
      chain,
      store,
      identityId: IDENTITY_ID,
      repairMissingKnowledgeAsset,
    });

    await expect(prover.tick()).resolves.toMatchObject({
      kind: 'submitted',
      txHash: '0xpartial-data',
    });
    expect(repairMissingKnowledgeAsset).toHaveBeenCalledOnce();
    await prover.close();
  });

  it.each(['existing-cg-lookup', 'proof-submit'] as const)(
    'preserves the received period when %s throws', async (stage) => {
      const fixture: KCFixture = {
        cgId: 11n, kaId: 7n, ual: 'did:dkg:hardhat:31337/0xpub/7',
        rootEntities: ['urn:e:1'],
        publicTriples: [{ subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"' }],
      };
      const { root, leafCount } = await seedKC(store, fixture);
      const failure = new Error('unmapped challenge failure');
      const challenge = makeChallenge({ knowledgeAssetId: fixture.kaId, chunkId: 0n });
      const chain = makeChain({
        status: { activeProofPeriodStartBlock: 1000n, isValid: true },
        challengeForNode: stage === 'existing-cg-lookup' ? challenge : null,
        createChallenge: async () => ({ challenge, contextGraphId: fixture.cgId,
          hash: '0x', blockNumber: 1, success: true }),
        expectedRoot: root, expectedLeafCount: leafCount, cgIdForKc: fixture.cgId,
        submitProof: async () => {
          if (stage === 'proof-submit') throw failure;
          return { hash: '0xproof', blockNumber: 1, success: true };
        },
      });
      if (stage === 'existing-cg-lookup') {
        vi.spyOn(chain, 'getKAContextGraphId').mockRejectedValue(failure);
      }
      const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });
      try {
        await expect(prover.tick()).rejects.toMatchObject({
          message: failure.message, cause: failure, period: DEFAULT_PERIOD,
        });
      } finally {
        await prover.close();
      }
    },
  );

  it('returns submit-stale when submitProof throws ChallengeNoLongerActiveError', async () => {
    const fixture: KCFixture = {
      cgId: 11n, kaId: 7n, ual: 'did:dkg:hardhat:31337/0xpub/7',
      rootEntities: ['urn:e:1'],
      publicTriples: [{ subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"' }],
    };
    const { root, leafCount } = await seedKC(store, fixture);

    const submitProof = vi.fn(async () => { throw new ChallengeNoLongerActiveError(); });
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: null,
      createChallenge: async () => ({
        challenge: makeChallenge({ knowledgeAssetId: fixture.kaId, chunkId: 0n }),
        contextGraphId: fixture.cgId,
        hash: '0x', blockNumber: 1, success: true,
      }),
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      submitProof: submitProof as never,
    });
    const wal = new InMemoryProverWal();
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID, wal });
    const outcome = await prover.tick();
    expect(outcome).toEqual({ kind: 'submit-stale', period: DEFAULT_PERIOD });
    expect(submitProof).toHaveBeenCalledTimes(1);
    const trail = (await wal.readAll()).map((e) => e.status);
    expect(trail).toEqual(['challenge', 'extracted', 'built', 'failed']);
    await prover.close();
  });
});

describe('RandomSamplingProver — concurrency', () => {
  it('single-flights: concurrent ticks resolve to the same outcome and run once', async () => {
    const store = new OxigraphStore();
    const fixture: KCFixture = {
      cgId: 1n, kaId: 1n, ual: 'did:dkg:hardhat:31337/0xpub/1',
      rootEntities: ['urn:s'],
      publicTriples: [{ subject: 'urn:s', predicate: 'urn:p:k', object: '"v"' }],
    };
    const { root, leafCount } = await seedKC(store, fixture);

    let createChallengeCalls = 0;
    const submitProof = vi.fn(async () => ({ hash: '0xfeed', blockNumber: 1, success: true }));
    const chain = makeChain({
      status: { activeProofPeriodStartBlock: 1000n, isValid: true },
      challengeForNode: null,
      createChallenge: async () => {
        createChallengeCalls += 1;
        return {
          challenge: makeChallenge({ knowledgeAssetId: fixture.kaId, chunkId: 0n }),
          contextGraphId: fixture.cgId,
          hash: '0x', blockNumber: 1, success: true,
        };
      },
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      submitProof: submitProof as never,
    });

    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });
    const [a, b, c] = await Promise.all([prover.tick(), prover.tick(), prover.tick()]);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
    expect(createChallengeCalls).toBe(1);
    expect(submitProof).toHaveBeenCalledTimes(1);
    await prover.close();
  });
});

describe('RandomSamplingProver — solved-period read skip', () => {
  // Once a chain read shows this identity's challenge SOLVED for the active
  // period, nothing this node can do changes that slot until the head leaves
  // the period — yet every tick re-read status + challenge (3 eth_call + 1
  // eth_blockNumber; ~370 requests per core per devnet cell). These tests pin
  // both halves: the reads ARE skipped inside the period, and every doubt
  // (rollover, chain reset, Hub rotation, missing capability, head failure,
  // a read the record could not be fully built from, the safety re-read,
  // restart) falls back to the full chain read.
  const PERIOD_START = 1000n;
  const LIVE_DURATION = 50n;
  // Default recording head. The half-period bound would land after the period;
  // the late-observation cap therefore forces a safety read at block 1049.
  const RECORD_HEAD = 1030;
  // Every solved-state challenge below is epoch 3 / PERIOD_START. Pinning the
  // period on both the live and the reused-record path proves they report one
  // identity for one challenge, which the loop's health window relies on.
  const CHALLENGE_PERIOD = { epoch: 3n, periodStartBlock: PERIOD_START };
  const ALREADY_SOLVED = { kind: 'already-solved', period: CHALLENGE_PERIOD } as const;

  function makeSolvedState(overrides: Partial<FakeChainState> = {}): FakeChainState {
    return {
      status: {
        activeProofPeriodStartBlock: PERIOD_START,
        isValid: true,
        proofingPeriodDurationInBlocks: LIVE_DURATION,
      },
      challengeForNode: makeChallenge({
        epoch: 3n,
        activeProofPeriodStartBlock: PERIOD_START,
        proofingPeriodDurationInBlocks: LIVE_DURATION,
        solved: true,
      }),
      createChallenge: vi.fn(async () => { throw new NoEligibleContextGraphError(); }),
      expectedRoot: new Uint8Array(32),
      expectedLeafCount: 0,
      cgIdForKc: 0n,
      submitProof: vi.fn() as never,
      blockNumber: RECORD_HEAD,
      randomSamplingReady: true,
      bindingId: 'rs-a:rss-a',
      currentEpoch: 3n,
      ...overrides,
    };
  }

  function chainReads(chain: TestChain): {
    status: number;
    challenge: number;
    head: number;
    epoch: number;
  } {
    return {
      status: vi.mocked(chain.getActiveProofPeriodStatus!).mock.calls.length,
      challenge: vi.mocked(chain.getNodeChallenge!).mock.calls.length,
      head: chain.getBlockNumber ? vi.mocked(chain.getBlockNumber).mock.calls.length : 0,
      epoch: chain.getRandomSamplingReadContextReader?.()?.readRandomSamplingContext
        ? vi.mocked(chain.getRandomSamplingReadContextReader().readRandomSamplingContext).mock.calls.length
        : 0,
    };
  }

  it('skips status + challenge reads until the in-period safety bound', async () => {
    const state = makeSolvedState();
    const chain = makeChain(state);
    const info = vi.fn();
    const prover = new RandomSamplingProver({
      chain,
      store: new OxigraphStore(),
      identityId: IDENTITY_ID,
      log: { info, warn: vi.fn(), error: vi.fn() },
    });

    // Tick 1 learns "solved" from the chain — the full pre-existing read.
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toEqual({ status: 1, challenge: 1, head: 1, epoch: 1 });

    // Ticks inside the safe window spend one head plus one Chronos read each,
    // with no status or challenge read.
    for (const head of [1031, 1040]) {
      state.blockNumber = head;
      expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    }
    expect(chainReads(chain)).toEqual({ status: 1, challenge: 1, head: 3, epoch: 3 });

    // A late observation is always revalidated on the last open-period block.
    state.blockNumber = 1049;
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toEqual({ status: 2, challenge: 2, head: 5, epoch: 5 });
    expect(info.mock.calls).toEqual(
      Array.from({ length: 4 }, () => [
        'rs.tick.already-solved',
        { epoch: '3', periodStart: '1000' },
      ]),
    );
    expect(state.createChallenge).not.toHaveBeenCalled();
    await prover.close();
  });

  it('re-reads a late solved observation before rollover and detects a solved flag clear', async () => {
    const state = makeSolvedState({ blockNumber: 1040 });
    const chain = makeChain(state);
    const prover = new RandomSamplingProver({
      chain,
      store: new OxigraphStore(),
      identityId: IDENTITY_ID,
    });

    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    state.challengeForNode = { ...state.challengeForNode!, solved: false };
    state.blockNumber = 1048;
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toEqual({ status: 1, challenge: 1, head: 2, epoch: 2 });

    state.blockNumber = 1049;
    expect(await prover.tick()).toEqual({ kind: 'cg-not-found', kaId: 7n, period: CHALLENGE_PERIOD });
    // The live reread found an unsolved challenge, so it deliberately skipped
    // the final Chronos epoch RPC.
    expect(chainReads(chain)).toEqual({ status: 2, challenge: 2, head: 4, epoch: 3 });
    await prover.close();
  });

  it('reads the chain again on the first tick whose head reaches the period end', async () => {
    const state = makeSolvedState();
    const chain = makeChain(state);
    const prover = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });

    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    // head == start + duration is the first block of the NEXT period.
    state.blockNumber = 1050;
    expect(await prover.tick()).toEqual({ kind: 'no-challenge', reason: 'no-eligible-cg' });
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });
    expect(state.createChallenge).toHaveBeenCalledTimes(1);

    // The record was dropped, not merely bypassed: a later in-range head
    // (lagging RPC backend) must not resurrect the skip.
    state.blockNumber = 1049;
    state.challengeForNode = null;
    await prover.tick();
    expect(chainReads(chain)).toMatchObject({ status: 3, challenge: 3 });
    await prover.close();
  });

  it('ends the skip at the LIVE duration when it is shorter than the challenge-baked one', async () => {
    // Codex PR #369: the chain rolls the period with the live duration. A
    // skip window built from the (longer) baked duration would sleep through
    // the rollover.
    const state = makeSolvedState({
      challengeForNode: makeChallenge({
        activeProofPeriodStartBlock: PERIOD_START,
        proofingPeriodDurationInBlocks: 10_000n,
        solved: true,
      }),
    });
    const chain = makeChain(state);
    const prover = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });

    expect(await prover.tick()).toEqual({ kind: 'already-solved', period: DEFAULT_PERIOD });
    state.blockNumber = 1060;
    expect(await prover.tick()).toEqual({ kind: 'no-challenge', reason: 'no-eligible-cg' });
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });
    expect(state.createChallenge).toHaveBeenCalledTimes(1);
    await prover.close();
  });

  it('re-reads at an epoch boundary before a shorter duration can move the period end', async () => {
    const state = makeSolvedState({
      blockNumber: 1001,
      status: {
        activeProofPeriodStartBlock: PERIOD_START,
        isValid: true,
        proofingPeriodDurationInBlocks: 200n,
      },
      challengeForNode: makeChallenge({
        epoch: 3n,
        activeProofPeriodStartBlock: PERIOD_START,
        proofingPeriodDurationInBlocks: 200n,
        solved: true,
      }),
    });
    const chain = makeChain(state);
    const prover = new RandomSamplingProver({
      chain,
      store: new OxigraphStore(),
      identityId: IDENTITY_ID,
    });

    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 1, challenge: 1 });

    // Governance duration changes take effect at an epoch boundary. The old
    // record said end=1200; the new schedule says end=1020. The epoch guard
    // must force a full read before the old bound can suppress this period.
    state.currentEpoch = 4n;
    state.status = {
      ...state.status,
      proofingPeriodDurationInBlocks: 20n,
    };
    state.blockNumber = 1021;
    expect(await prover.tick()).toEqual({ kind: 'no-challenge', reason: 'no-eligible-cg' });
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });
    expect(state.createChallenge).toHaveBeenCalledTimes(1);
    await prover.close();
  });

  it('does not record on a tick whose status carries no LIVE duration (probe timeout / legacy adapter)', async () => {
    // The adapter returns `proofingPeriodDurationInBlocks: undefined` when its
    // duration probe times out. Building the skip window from the
    // challenge-baked fallback would pin that guess for the whole period.
    const state = makeSolvedState({
      status: { activeProofPeriodStartBlock: PERIOD_START, isValid: true },
    });
    const chain = makeChain(state);
    const prover = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });

    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });

    // The probe answers on tick 3: that tick records, tick 4 skips.
    state.status = { ...state.status, proofingPeriodDurationInBlocks: LIVE_DURATION };
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 3, challenge: 3 });
    await prover.close();
  });

  it('does not record on a tick that could not read the head', async () => {
    // Without the recording head there is no anchor for the half-period
    // safety re-read; guessing one (e.g. the period start, which would put
    // head 1010 inside a [1000, 1025) window) is not a chain read.
    const state = makeSolvedState({ blockNumber: 1010 });
    const chain = makeChain(state);
    const prover = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });

    vi.mocked(chain.getBlockNumber!).mockRejectedValueOnce(new Error('rpc down'));
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });
    await prover.close();
  });

  it('reads the chain again when the head is BELOW the remembered period (chain reset)', async () => {
    const state = makeSolvedState();
    const chain = makeChain(state);
    const prover = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });

    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    // Devnet redeployed under a live process: fresh chain, empty slot.
    state.blockNumber = 12;
    state.status = { activeProofPeriodStartBlock: 0n, isValid: true, proofingPeriodDurationInBlocks: LIVE_DURATION };
    state.challengeForNode = null;
    expect(await prover.tick()).toEqual({ kind: 'no-challenge', reason: 'no-eligible-cg' });
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });
    expect(state.createChallenge).toHaveBeenCalledTimes(1);
    await prover.close();
  });

  it('reads the chain again once a Hub rotation clears the RandomSampling bindings', async () => {
    const state = makeSolvedState();
    const chain = makeChain(state);
    const prover = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });

    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    state.blockNumber = 1035;
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 1, challenge: 1 });

    // `invalidateRandomSamplingPair()` drops the handles; the rotated
    // RandomSamplingStorage has no challenge for this node yet. (Generation
    // deliberately left alone: a cleared binding is reason enough to read.)
    state.randomSamplingReady = false;
    state.challengeForNode = null;
    state.blockNumber = 1040;
    expect(await prover.tick()).toEqual({ kind: 'no-challenge', reason: 'no-eligible-cg' });
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });
    expect(state.createChallenge).toHaveBeenCalledTimes(1);
    await prover.close();
  });

  it('honours a Hub rotation that lands while the skip tick is reading the head', async () => {
    const state = makeSolvedState();
    const chain = makeChain(state);
    const prover = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });

    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    vi.mocked(chain.getBlockNumber!).mockImplementationOnce(async () => {
      state.randomSamplingReady = false;
      state.challengeForNode = null;
      return 1040;
    });
    expect(await prover.tick()).toEqual({ kind: 'no-challenge', reason: 'no-eligible-cg' });
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });
    await prover.close();
  });

  it('reads the chain again after a Hub rotation that ANOTHER caller already re-bound (lost-signal regression)', async () => {
    // The adapter's handles are re-bound by any `getRandomSampling()` caller,
    // and the agent's 30 s eligibility reconcile is one. So by this prover's
    // next tick a rotation looks like: ready === true again, head still inside
    // the remembered period — only the pair identity says "different contract".
    // Skipping here parks the node until the OLD period end while the rotated
    // RandomSamplingStorage holds an empty slot it could be proving against.
    const state = makeSolvedState();
    const chain = makeChain(state);
    const prover = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });

    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 1, challenge: 1 });

    // Hub poller observes the rotation: invalidateRandomSamplingPair().
    state.randomSamplingReady = false;
    state.bindingId = 'rs-b:rss-b';
    state.challengeForNode = null;
    // Eligibility reconcile → resolveRandomSamplingAvailability() re-binds.
    state.randomSamplingReady = true;

    state.blockNumber = 1040;
    expect(await prover.tick()).toEqual({ kind: 'no-challenge', reason: 'no-eligible-cg' });
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });
    expect(state.createChallenge).toHaveBeenCalledTimes(1);
    await prover.close();
  });

  it('honours a rotation that lands while the SKIP check itself is reading the head', async () => {
    // `solvedPeriodStillOpen` awaits the head. The pair identity must be sampled
    // AFTER that await: sampled before it, a rotation landing during the head
    // read is compared against the pre-rotation binding and the tick skips
    // against a pair that is already gone.
    const state = makeSolvedState();
    const chain = makeChain(state);
    const prover = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });

    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 1, challenge: 1 });

    const readHead = vi.mocked(chain.getBlockNumber!).getMockImplementation()!;
    vi.mocked(chain.getBlockNumber!).mockImplementationOnce(async (...args) => {
      // Rotation + re-bind by another caller, all while this read is in flight:
      // ready stays true, only the derived pair identity moves.
      state.bindingId = 'rs-b:rss-b';
      state.challengeForNode = null;
      return readHead(...args);
    });
    expect(await prover.tick()).toEqual({ kind: 'no-challenge', reason: 'no-eligible-cg' });
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });
    await prover.close();
  });

  it('honours a rotation that lands while the RECORDING tick is reading status + challenge', async () => {
    // Those reads went to the old pair; the binding id the record carries must
    // be the one from before them, so the very next tick sees the mismatch.
    const state = makeSolvedState();
    const chain = makeChain(state);
    const prover = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });

    vi.mocked(chain.getActiveProofPeriodStatus!).mockImplementationOnce(async () => {
      state.bindingId = 'rs-b:rss-b';
      return state.status;
    });
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    state.challengeForNode = null;
    expect(await prover.tick()).toEqual({ kind: 'no-challenge', reason: 'no-eligible-cg' });
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });
    await prover.close();
  });

  it.each([
    ['lacks the bound read-context capability', false],
    ['reports an undefined read context', true],
  ] as const)('never skips for an adapter that %s', async (_label, exposeCapability) => {
    const state = makeSolvedState({ bindingId: undefined });
    const chain = makeChain(state);
    expect(chain.getRandomSamplingReadContextReader).toBeUndefined();
    if (exposeCapability) {
      chain.getRandomSamplingReadContextReader = vi.fn(() => ({
        getRandomSamplingBindingId: vi.fn(() => undefined),
        readRandomSamplingContext: vi.fn(async () => undefined),
        isRandomSamplingBindingCurrent: vi.fn(() => false),
      }));
    }
    const prover = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });

    for (let i = 0; i < 3; i += 1) {
      expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    }
    expect(chainReads(chain)).toMatchObject({ status: 3, challenge: 3 });
    await prover.close();
  });

  it('never skips for an adapter that cannot report its current epoch', async () => {
    const state = makeSolvedState({ currentEpoch: undefined });
    const chain = makeChain(state);
    expect(chain.getRandomSamplingReadContextReader).toBeUndefined();
    const prover = new RandomSamplingProver({
      chain,
      store: new OxigraphStore(),
      identityId: IDENTITY_ID,
    });

    for (let i = 0; i < 3; i += 1) {
      expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    }
    expect(chainReads(chain)).toMatchObject({ status: 3, challenge: 3 });
    await prover.close();
  });

  it('keeps ticking and records no skip when the read-context RPC fails', async () => {
    const state = makeSolvedState();
    const chain = makeChain(state);
    vi.mocked(chain.getRandomSamplingReadContextReader!().readRandomSamplingContext)
      .mockRejectedValueOnce(new Error('Chronos RPC unavailable'));
    const prover = new RandomSamplingProver({
      chain,
      store: new OxigraphStore(),
      identityId: IDENTITY_ID,
    });

    await expect(prover.tick()).resolves.toEqual(ALREADY_SOLVED);
    await expect(prover.tick()).resolves.toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2, epoch: 2 });
    await prover.close();
  });

  it('re-reads the chain half a period after the recording head, then skips again from the fresh read', async () => {
    // Safety re-read (review R8), block bound. Recorded at 1010 → due at 1035,
    // well before the period end (1050).
    const state = makeSolvedState({ blockNumber: 1010 });
    const chain = makeChain(state);
    const prover = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });

    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    state.blockNumber = 1034;
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 1, challenge: 1 });

    state.blockNumber = 1035;
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });

    // Still solved on chain -> re-recorded from head 1035 and skipped again
    // until the in-period late-observation cap.
    state.blockNumber = 1048;
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });

    state.blockNumber = 1049;
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 3, challenge: 3 });
    await prover.close();
  });

  it('detects an in-period challenge clear at the one-minute revalidation bound', async () => {
    // An admin migration sweep or reorg can clear the challenge while the
    // separately earned score survives. The time bound must reveal that reset
    // promptly even on a long period whose block bound is many minutes away.
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      const state = makeSolvedState();
      const chain = makeChain(state);
      const prover = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });

      expect(await prover.tick()).toEqual(ALREADY_SOLVED);
      state.challengeForNode = null;
      vi.advanceTimersByTime(SOLVED_PERIOD_MAX_SKIP_MS - 1);
      expect(await prover.tick()).toEqual(ALREADY_SOLVED);
      expect(chainReads(chain)).toMatchObject({ status: 1, challenge: 1 });

      vi.advanceTimersByTime(1);
      expect(await prover.tick()).toEqual({ kind: 'no-challenge', reason: 'no-eligible-cg' });
      expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });
      expect(state.createChallenge).toHaveBeenCalledTimes(1);
      await prover.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never skips for an adapter that cannot vouch for its RandomSampling bindings', async () => {
    const state = makeSolvedState({ randomSamplingReady: undefined });
    const chain = makeChain(state);
    expect(chain.isRandomSamplingReady).toBeUndefined();
    const prover = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });

    for (let i = 0; i < 3; i += 1) {
      expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    }
    expect(chainReads(chain)).toMatchObject({ status: 3, challenge: 3 });
    await prover.close();
  });

  it('never skips for an adapter without getBlockNumber', async () => {
    const state = makeSolvedState({ blockNumber: undefined });
    const chain = makeChain(state);
    expect(chain.getBlockNumber).toBeUndefined();
    const prover = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });

    for (let i = 0; i < 3; i += 1) {
      expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    }
    expect(chainReads(chain)).toMatchObject({ status: 3, challenge: 3 });
    await prover.close();
  });

  it('reads the chain again when the head read fails', async () => {
    const state = makeSolvedState();
    const chain = makeChain(state);
    const prover = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });

    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    vi.mocked(chain.getBlockNumber!).mockRejectedValueOnce(new Error('rpc down'));
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });
    await prover.close();
  });

  it.each([
    ['', []],
    [' whose submitted WAL entry could not be written', ['submitted']],
  ])('reuses a binding-checked confirmed submission%s without re-reading its challenge', async (_, unwritten) => {
    const store = new OxigraphStore();
    const fixture: KCFixture = {
      cgId: 11n, kaId: 7n, ual: 'did:dkg:hardhat:31337/0xpub/7',
      rootEntities: ['urn:e:1'],
      publicTriples: [{ subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"' }],
    };
    const { root, leafCount } = await seedKC(store, fixture);
    const challenge = makeChallenge({
      knowledgeAssetId: fixture.kaId,
      epoch: 3n,
      activeProofPeriodStartBlock: PERIOD_START,
      proofingPeriodDurationInBlocks: LIVE_DURATION,
    });
    const state = makeSolvedState({
      challengeForNode: null,
      createChallenge: vi.fn(async () => ({
        challenge, contextGraphId: fixture.cgId, hash: '0xc', blockNumber: 1001, success: true,
      })),
      expectedRoot: root,
      expectedLeafCount: leafCount,
      cgIdForKc: fixture.cgId,
      submitProof: vi.fn(async () => ({ hash: '0xs', blockNumber: 1002, success: true })) as never,
    });
    const chain = makeChain(state);
    const wal = new InMemoryProverWal();
    const append = wal.append.bind(wal);
    vi.spyOn(wal, 'append').mockImplementation(async (entry) => {
      if (unwritten.includes(entry.status)) throw new Error('ENOSPC: no space left on device, write');
      await append(entry);
    });
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID, wal });

    expect(await prover.tick()).toMatchObject({ kind: 'submitted', period: CHALLENGE_PERIOD });
    expect((await wal.readAll()).map((entry) => entry.status))
      .toEqual(['challenge', 'extracted', 'built', 'submitted'].filter((status) => !unwritten.includes(status)));
    expect(chainReads(chain)).toEqual({ status: 1, challenge: 1, head: 1, epoch: 1 });

    state.challengeForNode = { ...challenge, solved: true };
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 1, challenge: 1 });

    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 1, challenge: 1 });
    await prover.close();
  });

  it('reads the chain again at the end of the period that the new challenge names, not of the longer one before', async () => {
    const store = new OxigraphStore();
    const { root, leafCount } = await seedKC(store, {
      cgId: 11n, kaId: 7n, ual: 'did:dkg:hardhat:31337/0xpub/7', rootEntities: ['urn:e:1'],
      publicTriples: [{ subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"' }],
    });
    const challenge = makeChallenge({ epoch: 3n, activeProofPeriodStartBlock: PERIOD_START, proofingPeriodDurationInBlocks: LIVE_DURATION });
    const state = makeSolvedState({
      status: { activeProofPeriodStartBlock: PERIOD_START, isValid: true, proofingPeriodDurationInBlocks: 4n * LIVE_DURATION },
      challengeForNode: null,
      createChallenge: vi.fn(async () => ({ challenge, contextGraphId: 11n, hash: '0xc', blockNumber: 1001, success: true })),
      expectedRoot: root, expectedLeafCount: leafCount, cgIdForKc: 11n,
      submitProof: vi.fn(async () => ({ hash: '0xs', blockNumber: 1002, success: true })) as never,
    });
    const chain = makeChain(state);
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID });
    expect(await prover.tick()).toMatchObject({ kind: 'submitted', period: CHALLENGE_PERIOD });

    state.challengeForNode = { ...challenge, solved: true };
    state.blockNumber = Number(PERIOD_START + LIVE_DURATION) - 1;
    expect(await prover.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });
    await prover.close();
  });

  it('a restart mid-period (fresh prover, empty memory) reads the chain exactly as before', async () => {
    const state = makeSolvedState();
    const chain = makeChain(state);
    const first = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });
    expect(await first.tick()).toEqual(ALREADY_SOLVED);
    await first.close();

    const restarted = new RandomSamplingProver({ chain, store: new OxigraphStore(), identityId: IDENTITY_ID });
    expect(await restarted.tick()).toEqual(ALREADY_SOLVED);
    expect(chainReads(chain)).toMatchObject({ status: 2, challenge: 2 });
    await restarted.close();
  });
});
