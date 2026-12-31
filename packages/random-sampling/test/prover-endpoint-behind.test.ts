/**
 * The prover on an RPC endpoint that is behind the chain.
 *
 * The endpoint can show an old challenge of this node as open while the chain
 * already holds the next one. The contract checks a proof against the challenge
 * it holds, so it rejects a correct answer to the old one with a root mismatch.
 */
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  ChallengeNoLongerActiveError,
  EVMChainAdapter,
  MerkleRootMismatchError,
  RpcEndpointBehindError,
  type NodeChallenge,
} from '@origintrail-official/dkg-chain';
import { V10MerkleTree, keccak256 } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { Contract } from 'ethers';
import { RandomSamplingProver } from '../src/index.js';
import {
  IDENTITY_ID,
  makeChain,
  makeChallenge,
  seedKC,
  type FakeChainState,
  type KCFixture,
} from './prover-fixtures.js';

const CG_ID = 11n;
const asset = (kaId: bigint): KCFixture => ({
  cgId: CG_ID, kaId, ual: `did:dkg:hardhat:31337/0xpub/${kaId}`,
  rootEntities: [`urn:e:${kaId}:1`, `urn:e:${kaId}:2`],
  publicTriples: [1, 2].map((n) => ({ subject: `urn:e:${kaId}:${n}`, predicate: 'urn:p:k', object: `"${n}"` })),
});
const DURATION = 50n;
const FIRST = 1000n;
const SECOND = FIRST + DURATION;
const THIRD = SECOND + DURATION;
/** The asset drawn in each period. The first asset comes up again in the third. */
const DRAWN = new Map([[FIRST, 7n], [SECOND, 8n], [THIRD, 7n]]);
const periodOf = (periodStartBlock: bigint) => ({ epoch: 1n, periodStartBlock });

/**
 * One node, the contract's challenge slot for it, and an RPC endpoint in front
 * of the reads. Transactions run on the chain. Reads return `endpoint`, which
 * shows the chain's present only after `catchUp()`.
 */
async function nodeOnSlowEndpoint(extra: Partial<ReturnType<typeof makeChain>> = {}) {
  const store = new OxigraphStore();
  const seeded = new Map([
    [7n, await seedKC(store, asset(7n))],
    [8n, await seedKC(store, asset(8n))],
  ]);
  const challengeIn = (periodStartBlock: bigint): NodeChallenge => {
    const knowledgeAssetId = DRAWN.get(periodStartBlock)!;
    const { root, leafCount } = seeded.get(knowledgeAssetId)!;
    return makeChallenge({
      knowledgeAssetId, challengeRoot: root, challengeLeafCount: BigInt(leafCount),
      activeProofPeriodStartBlock: periodStartBlock, proofingPeriodDurationInBlocks: DURATION,
    });
  };
  const onChain: { period: bigint; challenge: NodeChallenge | null } = { period: FIRST, challenge: null };
  /** Another period begins and the node's new challenge for it is stored. */
  const storeChallengeIn = (period: bigint) => {
    onChain.period = period;
    onChain.challenge = challengeIn(period);
  };
  const statusOf = (activeProofPeriodStartBlock: bigint) => ({
    activeProofPeriodStartBlock, isValid: true, proofingPeriodDurationInBlocks: DURATION,
  });
  const submitProof = vi.fn<FakeChainState['submitProof']>(async (content, proof) => {
    const { challenge, period } = onChain;
    if (challenge === null || challenge.solved) throw new Error('This challenge has already been solved');
    if (challenge.activeProofPeriodStartBlock !== period) throw new ChallengeNoLongerActiveError();
    if (!V10MerkleTree.verify(challenge.challengeRoot, keccak256(content), proof, Number(challenge.chunkId))) {
      throw rootMismatch(challenge);
    }
    onChain.challenge = { ...challenge, solved: true };
    return { hash: `0xproof-${period}`, blockNumber: Number(period) + 1, success: true };
  });
  const endpoint: FakeChainState = {
    status: statusOf(FIRST),
    challengeForNode: null,
    createChallenge: async () => {
      if (onChain.challenge?.activeProofPeriodStartBlock === onChain.period) {
        throw new Error('An unsolved challenge already exists for this node in the current proof period');
      }
      storeChallengeIn(onChain.period);
      return {
        challenge: onChain.challenge!, contextGraphId: CG_ID,
        hash: '0xchallenge', blockNumber: Number(onChain.period), success: true,
      };
    },
    expectedRoot: new Uint8Array(32),
    expectedLeafCount: 0,
    cgIdForKc: CG_ID,
    submitProof,
  };
  const catchUp = () => {
    endpoint.status = statusOf(onChain.period);
    endpoint.challengeForNode = onChain.challenge;
  };
  const chain = Object.assign(makeChain(endpoint), extra);
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const newProver = () => {
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID, log });
    onTestFinished(() => prover.close());
    return prover;
  };
  return { chain, endpoint, catchUp, challengeIn, storeChallengeIn, submitProof, log, newProver, prover: newProver() };
}

/** What the contract reverts with when a proof does not fit `held`, the challenge it holds. */
function rootMismatch(held: NodeChallenge): MerkleRootMismatchError {
  return new MerkleRootMismatchError(`0x${'00'.repeat(32)}`, `0x${Buffer.from(held.challengeRoot).toString('hex')}`);
}

type Node = Awaited<ReturnType<typeof nodeOnSlowEndpoint>>;

it.each<[string, (node: Node) => Promise<RandomSamplingProver>]>([
  ['the node solved', async ({ prover }) => {
    await prover.tick();
    return prover;
  }],
  ['the node solved before a restart', async ({ prover, newProver }) => {
    await prover.tick();
    return newProver();
  }],
  ['the node solved without seeing the receipt', async ({ prover, submitProof }) => {
    const mine = submitProof.getMockImplementation()!;
    submitProof.mockImplementationOnce(async (...proof) => {
      await mine(...proof);
      throw new Error('timed out waiting for the receipt');
    });
    await expect(prover.tick()).rejects.toThrow('timed out waiting for the receipt');
    return prover;
  }],
])('does not blame the asset when the endpoint still shows a challenge %s', async (_, solveFirst) => {
  const node = await nodeOnSlowEndpoint();
  const { endpoint, catchUp, challengeIn, storeChallengeIn, log } = node;
  const prover = await solveFirst(node);

  storeChallengeIn(SECOND);
  endpoint.challengeForNode = challengeIn(FIRST);
  await expect(prover.tick()).resolves.toEqual({ kind: 'submit-stale', period: periodOf(FIRST) });
  expect(log.error).not.toHaveBeenCalled();
  expect(log.warn.mock.calls).toEqual([['rs.tick.rpc-endpoint-behind', {
    kaId: '7', cgId: '11', periodStart: '1000',
    err: 'the contract holds another challenge than the one the RPC endpoint returned',
  }]]);

  // The next tick proves the new challenge, and the first asset is not on the skip list.
  catchUp();
  await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted', kaId: 8n, period: periodOf(SECOND) });
  storeChallengeIn(THIRD);
  catchUp();
  await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted', kaId: 7n, period: periodOf(THIRD) });
});

it('waits for the next tick when the new challenge is stored but cannot be read back yet', async () => {
  const { chain, endpoint, catchUp, storeChallengeIn, submitProof, log, prover } = await nodeOnSlowEndpoint();
  endpoint.createChallenge = async () => {
    storeChallengeIn(FIRST);
    throw new RpcEndpointBehindError('the RPC endpoint is behind');
  };
  await expect(prover.tick()).resolves.toEqual({ kind: 'no-challenge', reason: 'rpc-endpoint-behind' });
  expect(submitProof).not.toHaveBeenCalled();
  expect(log.warn.mock.calls).toEqual([['rs.tick.rpc-endpoint-behind', { err: 'the RPC endpoint is behind' }]]);

  catchUp();
  await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted', kaId: 7n, period: periodOf(FIRST) });
  expect(chain.createChallenge).toHaveBeenCalledOnce();
});

it('still reports a real root mismatch as an error and skips the asset', async () => {
  const { catchUp, storeChallengeIn, challengeIn, submitProof, log, prover } = await nodeOnSlowEndpoint();
  storeChallengeIn(FIRST);
  catchUp();
  submitProof.mockRejectedValueOnce(rootMismatch(challengeIn(FIRST)));

  await expect(prover.tick()).resolves.toMatchObject({
    kind: 'data-corrupted', reason: 'root-mismatch', kaId: 7n, period: periodOf(FIRST),
  });
  expect(log.error.mock.calls).toEqual([['rs.tick.chain-root-mismatch', {
    kaId: '7', cgId: '11', periodStart: '1000',
  }]]);
  await expect(prover.tick()).resolves.toMatchObject({ kind: 'kc-not-synced', kaId: 7n });
  expect(submitProof).toHaveBeenCalledOnce();
});

it('recovers when the EVM adapter lets a solved period be read again near its end', async () => {
  // The reader of a real adapter, over a head that the test sets.
  const head = { number: 1047, timestamp: 1_000 };
  const adapter: any = new EVMChainAdapter({
    rpcUrl: 'http://127.0.0.1:1', privateKey: `0x${'11'.repeat(32)}`,
    hubAddress: '0x0000000000000000000000000000000000000001', chainId: 'evm:31337',
  });
  onTestFinished(() => adapter.destroy());
  adapter.init = async () => undefined;
  adapter.contracts.randomSampling = new Contract('0x0000000000000000000000000000000000000002', []);
  adapter.contracts.randomSamplingStorage = new Contract('0x0000000000000000000000000000000000000003', []);
  adapter.contracts.chronos = new Contract('0x0000000000000000000000000000000000000005', []);
  adapter.readContract = async (_: unknown, label: string) => (label === 'chronos.startTime' ? 1n : 1_000_000n);
  adapter.readTipProvider = async (_: string, read: (provider: unknown) => unknown) => read({ getBlock: async () => head });
  const reader = adapter.getRandomSamplingReadContextReader();
  const { chain, endpoint, catchUp, challengeIn, storeChallengeIn, submitProof, log, prover } = await nodeOnSlowEndpoint({
    getRandomSamplingReadContextReader: () => reader,
  });
  await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted', period: periodOf(FIRST) });

  // The prover knows that it solved this period, so the endpoint's old answer is not even read.
  endpoint.challengeForNode = challengeIn(FIRST);
  head.number = 1048;
  await expect(prover.tick()).resolves.toEqual({ kind: 'already-solved', period: periodOf(FIRST) });
  expect(chain.getNodeChallenge).toHaveBeenCalledOnce();

  // In the last block of the period it reads the challenge again.
  storeChallengeIn(SECOND);
  head.number = 1049;
  await expect(prover.tick()).resolves.toEqual({ kind: 'submit-stale', period: periodOf(FIRST) });
  expect(chain.getNodeChallenge).toHaveBeenCalledTimes(2);
  expect(submitProof).toHaveBeenCalledTimes(2);
  expect(log.error).not.toHaveBeenCalled();

  catchUp();
  head.number = 1051;
  await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted', kaId: 8n, period: periodOf(SECOND) });
});
