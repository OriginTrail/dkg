// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import type { ChainAdapter, KnowledgeAssetVersionSnapshot } from '../src/chain-adapter.js';
import {
  resolveKnowledgeAssetVersionCurrency,
  type KnowledgeAssetVersionCurrencyRequest,
} from '../src/knowledge-asset-version-currency.js';

const KA_ID = 7n;
const ROOT = new Uint8Array(32).fill(0xab);
const OTHER_ROOT = `0x${'5a'.repeat(32)}`;
const PUBLISHER = '0xAbCdEf0123456789aBcDeF0123456789abCDef01';
const BLOCK = 500;

/** Version 1 with ROOT at BLOCK. The count at the head agrees, as one that lags behind would. */
function chainWithView(view: Partial<KnowledgeAssetVersionSnapshot> = {}) {
  return {
    getMerkleRootCount: vi.fn(async () => 1n),
    readKnowledgeAssetVersionSnapshot: vi.fn<NonNullable<ChainAdapter['readKnowledgeAssetVersionSnapshot']>>(async () => ({
      latestRoot: ethers.hexlify(ROOT), rootCount: 1n, latestAuthor: ethers.ZeroAddress,
      latestPublisher: PUBLISHER, blockNumber: BLOCK, ...view,
    })),
  };
}

const ask = (chain: Partial<ChainAdapter> | undefined, request: Partial<KnowledgeAssetVersionCurrencyRequest> = {}) => (
  resolveKnowledgeAssetVersionCurrency(chain as ChainAdapter | undefined, {
    kaId: KA_ID, assertionVersion: 1n, merkleRoot: ROOT, publisherAddress: PUBLISHER, minFinalizedBlock: BLOCK, ...request,
  })
);

describe('resolveKnowledgeAssetVersionCurrency', () => {
  it('decides from one view of root and version', async () => {
    const chain = chainWithView();
    await expect(ask(chain)).resolves.toBe('current');
    await expect(ask(chainWithView({ latestRoot: ethers.hexlify(ROOT).toUpperCase().replace('0X', '0x') })))
      .resolves.toBe('current');
    expect(chain.readKnowledgeAssetVersionSnapshot).toHaveBeenCalledExactlyOnceWith(KA_ID, { signal: undefined });
  });

  it.each<[string, Partial<KnowledgeAssetVersionSnapshot>]>([
    ['a newer version of the same root', { rootCount: 3n }],
    ['no version yet', { rootCount: 0n }],
    ['another root at the same version', { latestRoot: OTHER_ROOT }],
  ])('is not current when the chain has %s', async (_name, view) => {
    const chain = chainWithView(view);
    await expect(ask(chain)).resolves.toBe('not-current');
    expect(chain.getMerkleRootCount).not.toHaveBeenCalled();
  });

  it('checks a view that agrees against the version count at the head, which can only refuse', async () => {
    const atHead = (count: () => Promise<bigint>) => ask({ ...chainWithView(), getMerkleRootCount: count });
    // Version 2 kept root and publisher, and landed after the block of the view.
    await expect(atHead(async () => 2n)).resolves.toBe('not-current');
    // A lower count lags behind the view, or a reorg took the version back.
    await expect(atHead(async () => 0n)).resolves.toBe('unknown');
    await expect(atHead(async () => { throw new Error('RPC unavailable'); })).resolves.toBe('unknown');
    await expect(ask({ ...chainWithView(), getMerkleRootCount: undefined })).resolves.toBe('unknown');
  });

  it('is unknown when the view names another publisher than the caller read beside the root', async () => {
    // An update can keep the root and change the publisher, so one of the two is older.
    const chain = chainWithView();
    await expect(ask(chain, { publisherAddress: `0x${'33'.repeat(20)}` })).resolves.toBe('unknown');
    // An adapter that reads no publisher gives its callers an empty one.
    await expect(ask(chain, { publisherAddress: '' })).resolves.toBe('unknown');
    await expect(ask(chain, { publisherAddress: PUBLISHER.toLowerCase() })).resolves.toBe('current');
  });

  it('never decides from the version count alone', async () => {
    for (const read of [undefined, async () => null, async () => { throw new Error('RPC unavailable'); }]) {
      const chain = { ...chainWithView(), readKnowledgeAssetVersionSnapshot: read };
      await expect(ask(chain)).resolves.toBe('unknown');
      expect(chain.getMerkleRootCount).not.toHaveBeenCalled();
    }
    await expect(ask(undefined)).resolves.toBe('unknown');
  });

  it('needs a view at the caller\'s oldest block or later', async () => {
    await expect(ask(chainWithView({ blockNumber: BLOCK + 1 }))).resolves.toBe('current');
    await expect(ask(chainWithView({ blockNumber: BLOCK - 1 }))).resolves.toBe('unknown');
    // An old view cannot tell what the chain is not at, either.
    await expect(ask(chainWithView({ blockNumber: BLOCK - 1, rootCount: 2n }))).resolves.toBe('unknown');
  });

  it('is unknown, without a read, when the caller cannot tell how old the view may be', async () => {
    const chain = chainWithView();
    await expect(ask(chain, { minFinalizedBlock: undefined })).resolves.toBe('unknown');
    expect(chain.readKnowledgeAssetVersionSnapshot).not.toHaveBeenCalled();
    // The first block is an answer, not a missing one.
    await expect(ask(chain, { minFinalizedBlock: 0 })).resolves.toBe('current');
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
