/**
 * The prover on an RPC endpoint that is a little behind the chain.
 *
 * A tick can read the challenge that this node has already solved as still
 * unsolved, even when the next one is stored. The contract then compares a
 * second answer with the new challenge and reports a root mismatch.
 */
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  ChallengeNoLongerActiveError,
  MerkleRootMismatchError,
  type NodeChallenge,
} from '@origintrail-official/dkg-chain';
import { V10MerkleTree, keccak256 } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { RandomSamplingProver } from '../src/index.js';
import { SOLVED_PERIOD_MAX_SKIP_MS } from '../src/solved-period-skip.js';
import {
  IDENTITY_ID,
  makeChain,
  makeChallenge,
  seedKC,
  type FakeChainState,
  type KCFixture,
} from './prover-fixtures.js';

const fixture: KCFixture = {
  cgId: 11n, kaId: 7n, ual: 'did:dkg:hardhat:31337/0xpub/7',
  rootEntities: ['urn:e:1', 'urn:e:2', 'urn:e:3'],
  publicTriples: [
    { subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"' },
    { subject: 'urn:e:2', predicate: 'urn:p:k', object: '"b"' },
    { subject: 'urn:e:3', predicate: 'urn:p:k', object: '"c"' },
  ],
};
const DURATION = 50n;
const FIRST = 1000n;
const SECOND = FIRST + DURATION;
const periodOf = (periodStartBlock: bigint) => ({ epoch: 1n, periodStartBlock });

/**
 * One node, the contract's challenge slot for it, and an RPC endpoint in front
 * of the reads. Transactions run on the chain. Reads return `endpoint`, which
 * shows the chain's present only after `catchUp()`. Every challenge is for the
 * same asset, with chunk 0 in the first period and chunk 1 in the second.
 * `endpoint.readBackFails` makes `createChallenge` store the new challenge and
 * reject, as the adapter does when it cannot read it back.
 */
async function nodeOnSlowEndpoint(blockNumber?: number) {
  const store = new OxigraphStore();
  const { root, leafCount } = await seedKC(store, fixture);
  const challengeIn = (periodStartBlock: bigint): NodeChallenge => makeChallenge({
    knowledgeAssetId: fixture.kaId,
    chunkId: periodStartBlock === FIRST ? 0n : 1n,
    activeProofPeriodStartBlock: periodStartBlock,
    proofingPeriodDurationInBlocks: DURATION,
    challengeRoot: root,
    challengeLeafCount: BigInt(leafCount),
  });
  const onChain: { period: bigint; challenge: NodeChallenge | null } = { period: FIRST, challenge: null };
  const statusOf = (activeProofPeriodStartBlock: bigint) => ({
    activeProofPeriodStartBlock, isValid: true, proofingPeriodDurationInBlocks: DURATION,
  });
  const submitProof = vi.fn<FakeChainState['submitProof']>(async (content, proof) => {
    const { challenge, period } = onChain;
    if (challenge === null || challenge.solved) throw new Error('This challenge has already been solved');
    if (challenge.activeProofPeriodStartBlock !== period) throw new ChallengeNoLongerActiveError();
    if (!V10MerkleTree.verify(challenge.challengeRoot, keccak256(content), proof, Number(challenge.chunkId))) {
      throw new MerkleRootMismatchError(`0x${'00'.repeat(32)}`, `0x${Buffer.from(root).toString('hex')}`);
    }
    onChain.challenge = { ...challenge, solved: true };
    return { hash: `0xproof-${period}`, blockNumber: Number(period) + 1, success: true };
  });
  const endpoint: FakeChainState & { readBackFails: boolean } = {
    status: statusOf(FIRST),
    challengeForNode: null,
    readBackFails: false,
    createChallenge: async () => {
      if (onChain.challenge?.activeProofPeriodStartBlock === onChain.period) {
        throw new Error('An unsolved challenge already exists for this node in the current proof period');
      }
      onChain.challenge = challengeIn(onChain.period);
      if (endpoint.readBackFails) throw new Error('the RPC endpoint is behind');
      return {
        challenge: onChain.challenge, contextGraphId: fixture.cgId,
        hash: '0xchallenge', blockNumber: Number(onChain.period), success: true,
      };
    },
    expectedRoot: root,
    expectedLeafCount: leafCount,
    cgIdForKc: fixture.cgId,
    submitProof,
    ...(blockNumber === undefined ? {} : { blockNumber }),
  };
  const catchUp = () => {
    endpoint.status = statusOf(onChain.period);
    endpoint.challengeForNode = onChain.challenge;
    endpoint.readBackFails = false;
  };
  const chain = makeChain(endpoint);
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const newProver = () => {
    const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID, log });
    onTestFinished(() => prover.close());
    return prover;
  };
  return { chain, onChain, endpoint, catchUp, challengeIn, submitProof, log, newProver, prover: newProver() };
}

it('does not answer the last challenge when the next one is stored but not visible yet', async () => {
  const { chain, onChain, endpoint, catchUp, challengeIn, submitProof, log, prover } = await nodeOnSlowEndpoint();
  await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted', period: periodOf(FIRST), chunkId: 0n });

  onChain.period = SECOND;
  catchUp();
  endpoint.readBackFails = true;
  await expect(prover.tick()).rejects.toThrow('the RPC endpoint is behind');

  // The endpoint shows the first period again, before this node's proof.
  endpoint.status = { ...endpoint.status, activeProofPeriodStartBlock: FIRST };
  endpoint.challengeForNode = challengeIn(FIRST);
  await expect(prover.tick()).resolves.toEqual({ kind: 'already-solved', period: periodOf(FIRST) });
  expect(submitProof).toHaveBeenCalledOnce();
  expect(log.error).not.toHaveBeenCalled();
  expect(log.warn.mock.calls).toEqual([['rs.tick.answered-challenge-returned', {
    kaId: '7', chunkId: '0', epoch: '1', periodStart: '1000', reason: 'rpc-endpoint-behind',
  }]]);

  // The next tick proves the new challenge: it is for the same asset, which is not on the skip list.
  catchUp();
  await expect(prover.tick()).resolves.toMatchObject({
    kind: 'submitted', kaId: fixture.kaId, chunkId: 1n, period: periodOf(SECOND),
  });
  expect(chain.createChallenge).toHaveBeenCalledTimes(2);
});

it('does not answer a solved challenge again when a tick still reads it as unsolved', async () => {
  const { chain, onChain, endpoint, catchUp, challengeIn, submitProof, log, prover } = await nodeOnSlowEndpoint();
  await prover.tick();

  onChain.period = SECOND;
  endpoint.challengeForNode = challengeIn(FIRST);
  await expect(prover.tick()).resolves.toEqual({ kind: 'already-solved', period: periodOf(FIRST) });
  expect(submitProof).toHaveBeenCalledOnce();
  expect(chain.getKAContextGraphId).not.toHaveBeenCalled();
  expect(log.error).not.toHaveBeenCalled();
  expect(chain.getNodeChallenge).toHaveBeenCalledTimes(2);

  catchUp();
  await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted', period: periodOf(SECOND) });
});

it('still asks for a new challenge when the head shows that the period is over', async () => {
  const { onChain, endpoint, challengeIn, prover } = await nodeOnSlowEndpoint(Number(FIRST) + 10);
  await prover.tick();

  onChain.period = SECOND;
  endpoint.challengeForNode = challengeIn(FIRST);
  endpoint.blockNumber = Number(SECOND);
  await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted', period: periodOf(SECOND) });
});

it('never answers a challenge again once a later one was asked for, however long the endpoint stays behind', async () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { onChain, endpoint, challengeIn, submitProof, log, prover } = await nodeOnSlowEndpoint();
  await prover.tick();
  onChain.period = SECOND;
  endpoint.challengeForNode = null;
  endpoint.readBackFails = true;
  await expect(prover.tick()).rejects.toThrow('the RPC endpoint is behind');

  endpoint.challengeForNode = challengeIn(FIRST);
  vi.advanceTimersByTime(10 * SOLVED_PERIOD_MAX_SKIP_MS);
  await expect(prover.tick()).resolves.toEqual({ kind: 'already-solved', period: periodOf(FIRST) });
  expect(submitProof).toHaveBeenCalledOnce();
  expect(log.error).not.toHaveBeenCalled();
});

it('answers again after a minute when the chain has dropped the proof', async () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { onChain, catchUp, challengeIn, prover } = await nodeOnSlowEndpoint();
  await prover.tick();

  onChain.challenge = challengeIn(FIRST);
  catchUp();
  vi.advanceTimersByTime(SOLVED_PERIOD_MAX_SKIP_MS - 1);
  await expect(prover.tick()).resolves.toMatchObject({ kind: 'already-solved' });
  vi.advanceTimersByTime(1);
  await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted', period: periodOf(FIRST) });
});

it('answers another challenge for the same asset in the same period', async () => {
  const { onChain, catchUp, challengeIn, submitProof, prover } = await nodeOnSlowEndpoint();
  await prover.tick();

  // The contract owner cleared the slot and the node drew another chunk.
  onChain.challenge = { ...challengeIn(FIRST), chunkId: 2n };
  catchUp();
  await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted', chunkId: 2n, period: periodOf(FIRST) });
  expect(submitProof).toHaveBeenCalledTimes(2);
});

it('sends a proof again when the last attempt ended without a receipt', async () => {
  const { catchUp, submitProof, prover } = await nodeOnSlowEndpoint();
  submitProof.mockRejectedValueOnce(new Error('timed out waiting for the receipt'));

  await expect(prover.tick()).rejects.toThrow('timed out waiting for the receipt');
  catchUp();
  await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted', period: periodOf(FIRST) });
  expect(submitProof).toHaveBeenCalledTimes(2);
});

it('keeps what it has answered per prover', async () => {
  const { onChain, catchUp, challengeIn, submitProof, prover, newProver } = await nodeOnSlowEndpoint();
  await prover.tick();

  // The same challenge, open for a node that has not answered it.
  onChain.challenge = challengeIn(FIRST);
  catchUp();
  await expect(newProver().tick()).resolves.toMatchObject({ kind: 'submitted', period: periodOf(FIRST) });
  expect(submitProof).toHaveBeenCalledTimes(2);
});

it('still reports a real root mismatch on an asset it proved before, and skips the asset', async () => {
  const { onChain, catchUp, submitProof, log, prover } = await nodeOnSlowEndpoint();
  await prover.tick();

  onChain.period = SECOND;
  catchUp();
  submitProof.mockRejectedValueOnce(new MerkleRootMismatchError(`0x${'00'.repeat(32)}`, `0x${'11'.repeat(32)}`));
  await expect(prover.tick()).resolves.toMatchObject({
    kind: 'data-corrupted', reason: 'root-mismatch', kaId: fixture.kaId, period: periodOf(SECOND),
  });
  expect(log.error.mock.calls).toEqual([['rs.tick.chain-root-mismatch', {
    kaId: '7', cgId: '11', periodStart: '1050',
  }]]);
  catchUp();
  await expect(prover.tick()).resolves.toMatchObject({ kind: 'kc-not-synced', kaId: fixture.kaId });
});
