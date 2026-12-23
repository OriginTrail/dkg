// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import type { ChainAdapter, KnowledgeAssetVersionSnapshot } from '../src/chain-adapter.js';
import {
  resolveKnowledgeAssetVersionCurrency,
  type KnowledgeAssetVersionBlockFloor,
  type KnowledgeAssetVersionCurrencyRequest,
} from '../src/knowledge-asset-version-currency.js';

const KA_ID = 7n;
const ROOT = new Uint8Array(32).fill(0xab);
const OTHER_ROOT = `0x${'5a'.repeat(32)}`;
const PUBLISHER = '0xAbCdEf0123456789aBcDeF0123456789abCDef01';
const HEAD = 500;
const observedHead: KnowledgeAssetVersionBlockFloor = { kind: 'observed-head', blockNumber: HEAD };
const finalizedObservation: KnowledgeAssetVersionBlockFloor = { kind: 'finalized-observation', blockNumber: HEAD };

/** Version 1 with ROOT at the head. The separate count agrees, as a lagging endpoint would. */
function chainWithView(view: Partial<KnowledgeAssetVersionSnapshot> = {}, confirmations: number | null = 1) {
  return {
    getMerkleRootCount: vi.fn(async () => 1n),
    getFinalityConfirmations: confirmations === null ? undefined : () => confirmations,
    readKnowledgeAssetVersionSnapshot: vi.fn<NonNullable<ChainAdapter['readKnowledgeAssetVersionSnapshot']>>(async () => ({
      latestRoot: ethers.hexlify(ROOT), rootCount: 1n, latestAuthor: ethers.ZeroAddress,
      latestPublisher: PUBLISHER, blockNumber: HEAD, ...view,
    })),
  };
}

const ask = (chain: Partial<ChainAdapter> | undefined, request: Partial<KnowledgeAssetVersionCurrencyRequest> = {}) => (
  resolveKnowledgeAssetVersionCurrency(chain as ChainAdapter | undefined, {
    kaId: KA_ID, assertionVersion: 1n, merkleRoot: ROOT, publisherAddress: PUBLISHER, blockFloor: observedHead, ...request,
  })
);

describe('resolveKnowledgeAssetVersionCurrency', () => {
  it('decides from one view of root and version', async () => {
    const chain = chainWithView();
    await expect(ask(chain)).resolves.toBe('current');
    await expect(ask(chainWithView({ latestRoot: ethers.hexlify(ROOT).toUpperCase().replace('0X', '0x') })))
      .resolves.toBe('current');
    expect(chain.readKnowledgeAssetVersionSnapshot).toHaveBeenCalledExactlyOnceWith(KA_ID, { signal: undefined });
    expect(chain.getMerkleRootCount).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<KnowledgeAssetVersionSnapshot>]>([
    ['a newer version of the same root', { rootCount: 3n }],
    ['no version yet', { rootCount: 0n }],
    ['another root at the same version', { latestRoot: OTHER_ROOT }],
  ])('is not current when the chain has %s', async (_name, view) => {
    await expect(ask(chainWithView(view))).resolves.toBe('not-current');
  });

  it('is unknown when the view names another publisher than the caller read beside the root', async () => {
    // An update can keep the root and change the publisher, so one of the two is older.
    const chain = chainWithView();
    await expect(ask(chain, { publisherAddress: `0x${'33'.repeat(20)}` })).resolves.toBe('unknown');
    // An adapter that reads no publisher gives its callers an empty one.
    await expect(ask(chain, { publisherAddress: '' })).resolves.toBe('unknown');
    await expect(ask(chain, { publisherAddress: PUBLISHER.toLowerCase() })).resolves.toBe('current');
  });

  it('never decides from a separate version count', async () => {
    for (const read of [undefined, async () => null, async () => { throw new Error('RPC unavailable'); }]) {
      const chain = { ...chainWithView(), readKnowledgeAssetVersionSnapshot: read };
      await expect(ask(chain)).resolves.toBe('unknown');
      expect(chain.getMerkleRootCount).not.toHaveBeenCalled();
    }
    await expect(ask(undefined)).resolves.toBe('unknown');
  });

  it.each<[string, KnowledgeAssetVersionBlockFloor, number, number]>([
    ['an observed head at one confirmation', observedHead, 1, HEAD],
    ['an observed head less its other confirmations', observedHead, 3, HEAD - 2],
    ['a finalized observation at one confirmation', finalizedObservation, 1, HEAD],
    ['a finalized observation at any depth', finalizedObservation, 3, HEAD],
  ])('needs a view that reaches %s', async (_name, blockFloor, confirmations, oldest) => {
    const at = (blockNumber: number, view: Partial<KnowledgeAssetVersionSnapshot> = {}) => (
      ask(chainWithView({ ...view, blockNumber }, confirmations), { blockFloor })
    );
    await expect(at(oldest)).resolves.toBe('current');
    await expect(at(oldest + 1)).resolves.toBe('current');
    await expect(at(oldest - 1)).resolves.toBe('unknown');
    // An old view cannot tell what the chain is not at, either.
    await expect(at(oldest - 1, { rootCount: 2n })).resolves.toBe('unknown');
  });

  it('is unknown, without a read, when the floor cannot be placed', async () => {
    const chain = chainWithView();
    await expect(ask(chain, { blockFloor: undefined })).resolves.toBe('unknown');
    const silent = chainWithView({}, null);
    await expect(ask(silent)).resolves.toBe('unknown');
    const shallow = chainWithView({}, 3);
    await expect(ask(shallow, { blockFloor: { kind: 'observed-head', blockNumber: 1 } })).resolves.toBe('unknown');
    for (const { readKnowledgeAssetVersionSnapshot } of [chain, silent, shallow]) {
      expect(readKnowledgeAssetVersionSnapshot).not.toHaveBeenCalled();
    }
    // A finalized observation has the depth in it, so none has to be reported.
    await expect(ask(silent, { blockFloor: finalizedObservation })).resolves.toBe('current');
  });

  it('ends with its caller instead of answering', async () => {
    const caller = new AbortController();
    const chain = chainWithView();
    let readCancelled: boolean | undefined;
    // An adapter answers a cancelled read like an unavailable one.
    chain.readKnowledgeAssetVersionSnapshot.mockImplementation(async (_kaId, options) => {
      caller.abort(new Error('caller left'));
      readCancelled = options?.signal?.aborted;
      return null;
    });
    await expect(ask(chain, { signal: caller.signal })).rejects.toThrow('caller left');
    expect(readCancelled).toBe(true);
  });
});
