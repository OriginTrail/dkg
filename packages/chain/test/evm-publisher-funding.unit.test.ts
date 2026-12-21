import { describe, expect, it, vi } from 'vitest';
import { pcaCoveredCandidatesFirst, reconcilePublisherCandidateFunding, type PublisherFundingSelection, type PublisherPcaPricingEvidence } from '../src/evm-publisher-funding.js';
import { InsufficientPublisherFundsError, PcaFundingUnknownError } from '../src/evm-adapter-errors.js';

type Candidate = { address: string; publishEpochs: number; tokenAmount: bigint; pcaPricing: PublisherPcaPricingEvidence };

describe('EVM publish funding candidate ownership', () => {
  it('assesses explicit repriced snapshots without changing the caller array, with sequential repricing', async () => {
    const pricing: PublisherPcaPricingEvidence = { kind: 'unavailable', error: new Error('pricing temporarily unavailable') };
    const candidates: readonly Candidate[] = Object.freeze([
      Object.freeze({ address: 'first', publishEpochs: 12, tokenAmount: 120n, pcaPricing: pricing }),
      Object.freeze({ address: 'second', publishEpochs: 12, tokenAmount: 120n, pcaPricing: pricing }),
    ]);
    const observed: Array<readonly Candidate[]> = [];
    const order: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const firstReprice = new Promise<void>((resolve) => { entered = resolve; });
    const error = new InsufficientPublisherFundsError('not yet funded', []);
    const assess = vi.fn(async (current: readonly Candidate[] = candidates): Promise<PublisherFundingSelection<Candidate>> => {
      observed.push(current);
      if (observed.length === 1) return { kind: 'unfunded', assessments: current.map((candidate) => ({
        kind: 'unfunded' as const, candidate, funding: { native: 10n, trac: 0n },
        refreshPcaEligibility: async () => true,
      })), error };
      expect(current.map((candidate) => candidate.tokenAmount)).toEqual([240n, 240n]);
      return { kind: 'funded', candidate: current[1] };
    });
    const pending = reconcilePublisherCandidateFunding({
      candidates,
      assess,
      reprice: async (candidate) => {
        order.push(`${candidate.address}:start`);
        if (candidate.address === 'first') { entered(); await hold; }
        order.push(`${candidate.address}:end`);
        return { ...candidate, tokenAmount: 240n, publishEpochs: 24, pcaPricing: { kind: 'available' as const } };
      },
      conviction: () => undefined,
    });
    await firstReprice;
    expect(order).toEqual(['first:start']);
    expect(assess).toHaveBeenCalledTimes(1);
    release();
    await expect(pending).resolves.toMatchObject({ address: 'second', tokenAmount: 240n, publishEpochs: 24 });
    expect(order).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
    expect(observed).toHaveLength(2);
    expect(observed[0]).not.toBe(candidates);
    expect(observed[1]).not.toBe(candidates);
    expect(observed[1]).not.toBe(observed[0]);
    expect(observed[0].map((candidate) => candidate.tokenAmount)).toEqual([120n, 120n]);
    expect(candidates.map((candidate) => candidate.tokenAmount)).toEqual([120n, 120n]);
  });

  it('consumes assessment-owned fresh eligibility without independent funding policy', async () => {
    const candidate: Candidate = { address: 'wallet', publishEpochs: 12, tokenAmount: 120n,
      pcaPricing: { kind: 'unavailable', error: new Error('pricing read failed') } };
    const repriced = { ...candidate, publishEpochs: 24, tokenAmount: 240n, pcaPricing: { kind: 'available' as const } };
    const refreshPcaEligibility = vi.fn(async () => true);
    const error = new InsufficientPublisherFundsError('not funded at fallback lifetime', []);
    const reprice = vi.fn(async () => repriced);
    let calls = 0;
    await expect(reconcilePublisherCandidateFunding({
      candidates: [candidate],
      assess: async (): Promise<PublisherFundingSelection<Candidate>> => ++calls === 1
        ? { kind: 'unfunded', assessments: [{ kind: 'unfunded', candidate, funding: { native: 10n, trac: 0n }, refreshPcaEligibility }], error }
        : { kind: 'funded', candidate: repriced },
      reprice, conviction: () => undefined,
    })).resolves.toBe(repriced);
    expect(refreshPcaEligibility).toHaveBeenCalledTimes(1);
    expect(reprice).toHaveBeenCalledExactlyOnceWith(candidate);
  });

  it('uses ordered owned assessment records in both reconciliation phases', async () => {
    const candidates: readonly Candidate[] = Object.freeze(['first', 'second'].map((address) => Object.freeze({
      address, publishEpochs: 12, tokenAmount: 120n,
      pcaPricing: { kind: 'unavailable' as const, error: Object.assign(new Error('lock read failed'), { code: `LOCK_${address}` }) },
    })));
    const error = new InsufficientPublisherFundsError('not funded at fallback lifetime', []);
    const order: string[] = [];
    const getAccountId = vi.fn(async () => 42n);
    let stage = 0;
    await expect(reconcilePublisherCandidateFunding({
      candidates,
      assess: async (current): Promise<PublisherFundingSelection<Candidate>> => {
        const phase = ++stage;
        return { kind: 'unfunded', error, assessments: current.map((candidate) => ({
          kind: 'unfunded', candidate: { ...candidate }, funding: { native: 10n, trac: 0n },
          refreshPcaEligibility: async () => {
            order.push(`phase${phase}:${candidate.address}`);
            return phase === 1 || candidate.address === 'second';
          },
        })) };
      },
      reprice: async (candidate) => { order.push(`reprice:${candidate.address}`); return { ...candidate, tokenAmount: 240n }; },
      conviction: () => ({ getAccountId, getLockDurationEpochs: async () => 24, canCover: async () => false }),
    })).rejects.toMatchObject({ name: 'PcaFundingUnknownError', readCode: 'LOCK_SECOND' });
    expect(order).toEqual(['phase1:first', 'reprice:first', 'phase1:second', 'reprice:second', 'phase2:first', 'phase2:second']);
    expect(getAccountId).toHaveBeenCalledExactlyOnceWith('second');
    expect(candidates.map((candidate) => candidate.tokenAmount)).toEqual([120n, 120n]);
  });

  it('propagates the assessed unknown error without repricing or extra funding reads', async () => {
    const candidate = { address: 'wallet', publishEpochs: 12, tokenAmount: 120n, pcaPricing: { kind: 'available' as const } };
    const error = new PcaFundingUnknownError('CALL_EXCEPTION');
    const reprice = vi.fn();
    await expect(reconcilePublisherCandidateFunding({
      candidates: [candidate], assess: async () => ({ kind: 'unavailable', assessments: [], error }),
      reprice, conviction: () => undefined,
    })).rejects.toBe(error);
    expect(reprice).not.toHaveBeenCalled();
  });
});

describe('pcaCoveredCandidatesFirst (OT-RFC-76 payer preference)', () => {
  type Priced = { address: string; pricingSource?: 'pca' | 'direct' };

  it('puts PCA-covered wallets first and keeps the rotation order within each group', () => {
    const pool: readonly Priced[] = Object.freeze([
      { address: 'direct-1', pricingSource: 'direct' as const },
      { address: 'pca-1', pricingSource: 'pca' as const },
      { address: 'direct-2', pricingSource: 'direct' as const },
      { address: 'pca-2', pricingSource: 'pca' as const },
    ]);
    expect(pcaCoveredCandidatesFirst(pool).map((c) => c.address)).toEqual(['pca-1', 'pca-2', 'direct-1', 'direct-2']);
    expect(pool.map((c) => c.address)).toEqual(['direct-1', 'pca-1', 'direct-2', 'pca-2']);
  });

  it('leaves a pool with no PCA-covered wallet, or an unpriced one, in its order', () => {
    const pool: Priced[] = [{ address: 'a', pricingSource: 'direct' }, { address: 'b' }, { address: 'c', pricingSource: 'direct' }];
    expect(pcaCoveredCandidatesFirst(pool).map((c) => c.address)).toEqual(['a', 'b', 'c']);
    expect(pcaCoveredCandidatesFirst([])).toEqual([]);
  });
});
