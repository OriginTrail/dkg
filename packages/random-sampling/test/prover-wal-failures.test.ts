/**
 * The prover on a node whose WAL cannot be written, for example on a full disk.
 *
 * `createChallenge` has sent its transaction before the first WAL entry, so the
 * proof must still go out, with one warning per period.
 */
import { expect, it, onTestFinished, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { InMemoryProverWal, RandomSamplingProver } from '../src/index.js';
import {
  DEFAULT_PERIOD,
  IDENTITY_ID,
  makeChain,
  makeChallenge,
  seedKC,
  type FakeChainState,
  type KCFixture,
} from './prover-fixtures.js';

const fixture: KCFixture = {
  cgId: 11n, kaId: 7n, ual: 'did:dkg:hardhat:31337/0xpub/7',
  rootEntities: ['urn:e:1'],
  publicTriples: [{ subject: 'urn:e:1', predicate: 'urn:p:k', object: '"a"' }],
};

/** A prover whose every WAL write is rejected, on a chain that remembers the challenge it created. */
async function proverWithUnwritableWal() {
  const store = new OxigraphStore();
  const { root, leafCount } = await seedKC(store, fixture);
  const submitProof = vi.fn<FakeChainState['submitProof']>(
    async () => ({ hash: '0xproof', blockNumber: 2, success: true }),
  );
  const state: FakeChainState = {
    status: { activeProofPeriodStartBlock: 1000n, isValid: true },
    challengeForNode: null,
    createChallenge: async () => {
      state.challengeForNode = makeChallenge({
        knowledgeAssetId: fixture.kaId,
        activeProofPeriodStartBlock: state.status.activeProofPeriodStartBlock,
      });
      return {
        challenge: state.challengeForNode, contextGraphId: fixture.cgId,
        hash: '0xchallenge', blockNumber: 1, success: true,
      };
    },
    expectedRoot: root,
    expectedLeafCount: leafCount,
    cgIdForKc: fixture.cgId,
    submitProof,
  };
  const chain = makeChain(state);
  const wal = new InMemoryProverWal();
  const append = vi.spyOn(wal, 'append').mockRejectedValue(new Error('ENOSPC: no space left on device, write'));
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const prover = new RandomSamplingProver({ chain, store, identityId: IDENTITY_ID, wal, log });
  onTestFinished(() => prover.close());
  return {
    prover, chain, state, submitProof, store,
    attempted: () => append.mock.calls.map(([entry]) => entry.status),
    walWarnings: () => log.warn.mock.calls.filter(([event]) => event === 'rs.wal.append-failed'),
  };
}

it('submits the proof and warns once', async () => {
  const { prover, chain, submitProof, attempted, walWarnings } = await proverWithUnwritableWal();

  await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted', txHash: '0xproof', period: DEFAULT_PERIOD });

  expect(chain.createChallenge).toHaveBeenCalledOnce();
  expect(submitProof).toHaveBeenCalledOnce();
  expect(attempted()).toEqual(['challenge', 'extracted', 'built', 'submitted']);
  expect(walWarnings()).toEqual([['rs.wal.append-failed', {
    status: 'challenge', epoch: '1', periodStart: '1000', err: 'ENOSPC: no space left on device, write',
  }]]);
});

it('retries the paid challenge without another warning, and warns again in the next period', async () => {
  const { prover, chain, state, submitProof, walWarnings } = await proverWithUnwritableWal();
  submitProof.mockRejectedValueOnce(new Error('transient RPC failure'));

  await expect(prover.tick()).rejects.toMatchObject({ message: 'transient RPC failure', period: DEFAULT_PERIOD });
  await expect(prover.tick()).resolves.toMatchObject({ kind: 'submitted', period: DEFAULT_PERIOD });
  expect(chain.createChallenge).toHaveBeenCalledOnce();
  expect(walWarnings()).toHaveLength(1);

  state.status = { activeProofPeriodStartBlock: 1050n, isValid: true };
  await expect(prover.tick()).resolves.toMatchObject({
    kind: 'submitted', period: { epoch: 1n, periodStartBlock: 1050n },
  });
  expect(chain.createChallenge).toHaveBeenCalledTimes(2);
  expect(walWarnings().map(([, fields]) => fields)).toMatchObject([{ periodStart: '1000' }, { periodStart: '1050' }]);
});

it('returns a miss as its outcome when the miss cannot be recorded', async () => {
  const { prover, state, store, attempted } = await proverWithUnwritableWal();
  await store.deleteByPattern({});
  state.expectedRoot = new Uint8Array(32);

  await expect(prover.tick()).resolves.toMatchObject({ kind: 'kc-not-synced', kaId: fixture.kaId, period: DEFAULT_PERIOD });
  expect(attempted()).toEqual(['challenge', 'failed']);
});
