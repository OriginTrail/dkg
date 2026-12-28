import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { PublishMethods } from '../src/evm-adapter-publish.js';

const TX_HASH = `0x${'ab'.repeat(32)}`;
const BLOCK_HASH = `0x${'cd'.repeat(32)}`;
const PUBLISHER = '0x2222222222222222222222222222222222222222';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const KA_ID = (BigInt(AUTHOR) << 96n) | 7n;
const MERKLE_ROOT = Uint8Array.from({ length: 32 }, (_, index) => index);

function adapter(
  overrides: Record<string, unknown> = {},
  useProductionV10Parser = false,
) {
  const chain = Object.assign(Object.create(PublishMethods.prototype), {
    init: vi.fn(async () => undefined),
    contracts: { knowledgeAssetStorage: {} },
    getTransactionReceiptWithFailover: vi.fn(async () => null),
    getTransactionWithFailover: vi.fn(async () => null),
    getBlockTimestamp: vi.fn(async () => 1_234_567),
    getFinalizedBlockTimestamp: vi.fn(async () => 1_234_567),
    decodeV10PublishReceipt: vi.fn(() => null),
    // PR #2300 r1 — `resolvePublishTransaction` gates every mined verdict on receipt-block
    // finality; these rows are about receipt PROJECTION, so the gate defaults to satisfied and
    // the dedicated finality rows live in publish-transaction-finality.unit.test.ts.
    isReceiptBlockFinalAndCanonical: vi.fn(async () => true),
    ...overrides,
  }) as PublishMethods;
  if (useProductionV10Parser) {
    delete (chain as unknown as { decodeV10PublishReceipt?: unknown }).decodeV10PublishReceipt;
  }
  return chain;
}

describe('canonical finalization receipt capability', () => {
  it('retains V9 first-matching update verification without admitting it as canonical creation', async () => {
    const storageInterface = new ethers.Interface(loadAbi('KnowledgeAssetsStorage'));
    const storageAddress = '0x3333333333333333333333333333333333333333';
    const encode = (id: bigint, root: Uint8Array) => {
      const encoded = storageInterface.encodeEventLog(storageInterface.getEvent('KnowledgeBatchUpdated')!,
        [id, ethers.hexlify(root), 1024n, 100n]);
      return { address: storageAddress, topics: encoded.topics, data: encoded.data };
    };
    const receipt = { hash: TX_HASH, status: 1, from: PUBLISHER, blockNumber: 123,
      blockHash: BLOCK_HASH, index: 4,
      logs: [encode(KA_ID + 1n, new Uint8Array(32)), encode(KA_ID, MERKLE_ROOT),
        encode(KA_ID, new Uint8Array(32))] };
    const readReceipt = vi.fn(async () => receipt);
    const chain = adapter({ contracts: { knowledgeAssetsStorage: { interface: storageInterface,
      target: storageAddress, getAddress: async () => storageAddress } },
      getTransactionReceiptWithFailover: readReceipt, readContract: vi.fn(async () => PUBLISHER) });
    await expect(chain.verifyKAUpdate(TX_HASH, KA_ID, PUBLISHER)).resolves.toEqual({
      verified: true, onChainMerkleRoot: MERKLE_ROOT, blockNumber: 123,
      blockHash: BLOCK_HASH, txIndex: 4, merkleRootCount: undefined });
    expect(readReceipt).toHaveBeenCalledOnce();
    await expect(chain.resolveCanonicalFinalizationReceipt(TX_HASH,
      { includeKnowledgeAssetUpdates: true })).resolves.toEqual({ status: 'rejected' });
  });

  it('authenticates V10 updates only with explicit confirmation opt-in', async () => {
    const storageInterface = new ethers.Interface(loadAbi('DKGKnowledgeAssets'));
    const storageAddress = '0x3333333333333333333333333333333333333333';
    const encoded = storageInterface.encodeEventLog(storageInterface.getEvent('KnowledgeAssetUpdated')!,
      [KA_ID, AUTHOR, 'update-operation', ethers.hexlify(MERKLE_ROOT), 1024n, 100n]);
    const receipt = { hash: TX_HASH, status: 1, from: PUBLISHER, blockNumber: 123,
      blockHash: BLOCK_HASH, index: 4,
      logs: [{ address: storageAddress, topics: encoded.topics, data: encoded.data }] };
    const finalizedTimestamp = vi.fn(async () => 1_234_567);
    const roots = [{ publisher: PUBLISHER, merkleRoot: ethers.hexlify(MERKLE_ROOT) }];
    const readReceipt = vi.fn(async () => receipt);
    const history = vi.fn(async (_contract: unknown, _label: string, _method: string, args: readonly unknown[]) =>
      (args[1] as { blockTag: number }).blockTag === 122 ? roots.slice(0, 1) : roots);
    roots.push({ ...roots[0] });
    const chain = adapter({ contracts: { knowledgeAssetStorage: { interface: storageInterface, target: storageAddress,
      getAddress: async () => storageAddress } }, readContractWithOptions: history,
      getTransactionReceiptWithFailover: readReceipt, getFinalizedBlockTimestamp: finalizedTimestamp }, true);
    await expect(chain.resolveCanonicalFinalizationReceipt(TX_HASH)).resolves.toEqual({ status: 'rejected' });
    await expect(chain.resolvePublishByTxHash(TX_HASH)).resolves.toBeNull();
    readReceipt.mockClear();
    const options = { includeKnowledgeAssetUpdates: true, expectedBlockNumber: 123 };
    await expect(chain.resolveCanonicalFinalizationReceipt(TX_HASH, options)).resolves.toEqual({ status: 'confirmed',
      receipt: { txHash: TX_HASH, blockNumber: 123, blockHash: BLOCK_HASH, txIndex: 4,
        merkleRoot: MERKLE_ROOT, publisherAddress: PUBLISHER, authorAddress: AUTHOR,
        batchId: KA_ID, kaId: KA_ID, startKAId: KA_ID, endKAId: KA_ID,
        knowledgeAssetsContract: storageAddress, assertionVersion: 2n } });
    expect(readReceipt).toHaveBeenCalledExactlyOnceWith(TX_HASH, { signal: undefined,
      logLabel: 'canonical finalization receipt' });
    // An identical prior root is excluded, but two matching appends within this block are ambiguous.
    roots.push({ ...roots[0] });
    await expect(chain.resolveCanonicalFinalizationReceipt(TX_HASH, options)).resolves.toEqual({ status: 'rejected' });
    roots.pop();
    expect(finalizedTimestamp).toHaveBeenCalledWith(123, BLOCK_HASH, options);
    receipt.logs[0].address = AUTHOR;
    await expect(chain.resolveCanonicalFinalizationReceipt(TX_HASH, options)).resolves.toEqual({ status: 'rejected' });
    receipt.logs[0].address = storageAddress;
    receipt.logs.push({ ...receipt.logs[0] });
    await expect(chain.verifyKAUpdate(TX_HASH, KA_ID, PUBLISHER)).resolves.toMatchObject({
      verified: true, merkleRootCount: 2n, authorAddress: AUTHOR });
    await expect(chain.resolveCanonicalFinalizationReceipt(TX_HASH, options)).resolves.toEqual({ status: 'rejected' });
    receipt.logs.pop();
    receipt.logs[0].data = '0x';
    await expect(chain.resolveCanonicalFinalizationReceipt(TX_HASH, options)).resolves.toEqual({ status: 'rejected' });
    receipt.logs[0].data = encoded.data;
    const unavailable = new Error('finalized header unavailable');
    finalizedTimestamp.mockRejectedValueOnce(unavailable);
    await expect(chain.resolveCanonicalFinalizationReceipt(TX_HASH, options)).rejects.toBe(unavailable);
    Reflect.set(chain, 'contracts', {});
    await expect(chain.resolveCanonicalFinalizationReceipt(TX_HASH, options)).resolves.toEqual({ status: 'rejected' });
  });

  it('distinguishes pending transactions from unknown hashes', async () => {
    const pending = adapter({
      getTransactionWithFailover: vi.fn(async () => ({ hash: TX_HASH })),
    });
    await expect(pending.resolveCanonicalFinalizationReceipt(TX_HASH))
      .resolves.toEqual({ status: 'pending' });

    const unknown = adapter();
    await expect(unknown.resolveCanonicalFinalizationReceipt(TX_HASH))
      .resolves.toEqual({ status: 'not-found' });
  });

  it('rejects a mined failed transaction instead of retrying it as unknown', async () => {
    const chain = adapter({
      getTransactionReceiptWithFailover: vi.fn(async () => ({
        hash: TX_HASH,
        status: 0,
        blockNumber: 123,
        blockHash: BLOCK_HASH,
        index: 4,
      })),
    });

    await expect(chain.resolveCanonicalFinalizationReceipt(TX_HASH))
      .resolves.toEqual({ status: 'rejected' });
  });

  it('rejects a receipt whose persisted block identity is no longer canonical', async () => {
    const receipt = {
      hash: TX_HASH,
      status: 1,
      blockNumber: 123,
      blockHash: BLOCK_HASH,
      index: 4,
    };
    const chain = adapter({
      getTransactionReceiptWithFailover: vi.fn(async () => receipt),
    });

    await expect(chain.resolveCanonicalFinalizationReceipt(TX_HASH, {
      expectedBlockNumber: 123,
      expectedBlockHash: `0x${'ef'.repeat(32)}`,
    })).resolves.toEqual({ status: 'reorged' });
  });

  it('rejects a successful receipt with logs but no block hash', async () => {
    const storageInterface = new ethers.Interface(loadAbi('DKGKnowledgeAssets'));
    const storageAddress = '0x4444444444444444444444444444444444444444';
    const encodedCreated = storageInterface.encodeEventLog(
      storageInterface.getEvent('KnowledgeAssetCreated')!,
      [
        KA_ID,
        AUTHOR,
        'missing-block-hash',
        ethers.hexlify(MERKLE_ROOT),
        2048n,
        1n,
        2n,
        100n,
        false,
      ],
    );
    const chain = adapter({
      contracts: {
        knowledgeAssetStorage: { interface: storageInterface, target: storageAddress },
      },
      getTransactionReceiptWithFailover: vi.fn(async () => ({
        hash: TX_HASH,
        status: 1,
        blockNumber: 123,
        index: 4,
        from: AUTHOR,
        logs: [{
          address: storageAddress,
          topics: encodedCreated.topics,
          data: encodedCreated.data,
        }],
      })),
    }, true);
    delete (chain as any).getFinalizedBlockTimestamp;

    await expect(chain.resolveCanonicalFinalizationReceipt(TX_HASH))
      .resolves.toEqual({ status: 'rejected' });
  });

  it('resolves canonical V10 evidence through the production receipt parser', async () => {
    const storageInterface = new ethers.Interface(loadAbi('DKGKnowledgeAssets'));
    const storageAddress = '0x4444444444444444444444444444444444444444';
    const unrelatedAddress = '0x5555555555555555555555555555555555555555';
    const encodedCreated = storageInterface.encodeEventLog(
      storageInterface.getEvent('KnowledgeAssetCreated')!,
      [
        KA_ID,
        AUTHOR,
        'canonical-receipt-test',
        ethers.hexlify(MERKLE_ROOT),
        2048n,
        1n,
        2n,
        100n,
        false,
      ],
    );
    const encodedMinted = storageInterface.encodeEventLog(
      storageInterface.getEvent('KnowledgeAssetsMinted')!,
      [KA_ID, PUBLISHER, KA_ID, KA_ID + 1n],
    );
    const unrelatedCreated = storageInterface.encodeEventLog(
      storageInterface.getEvent('KnowledgeAssetCreated')!,
      [
        KA_ID + 1n,
        PUBLISHER,
        'unrelated-contract-log',
        `0x${'ff'.repeat(32)}`,
        4096n,
        1n,
        2n,
        200n,
        false,
      ],
    );
    const receipt = {
      hash: TX_HASH,
      status: 1,
      blockNumber: 123,
      blockHash: BLOCK_HASH,
      index: 4,
      from: AUTHOR,
      logs: [
        {
          address: unrelatedAddress,
          topics: unrelatedCreated.topics,
          data: unrelatedCreated.data,
        },
        {
          address: storageAddress,
          topics: encodedCreated.topics,
          data: encodedCreated.data,
        },
        {
          address: storageAddress,
          topics: encodedMinted.topics,
          data: encodedMinted.data,
        },
      ],
    };
    const chain = adapter({
      contracts: {
        knowledgeAssetStorage: { interface: storageInterface, target: storageAddress },
      },
      getTransactionReceiptWithFailover: vi.fn(async () => receipt),
    }, true);

    await expect(chain.resolveCanonicalFinalizationReceipt(TX_HASH)).resolves.toEqual({
      status: 'confirmed',
      receipt: {
        txHash: TX_HASH,
        blockNumber: 123,
        blockHash: BLOCK_HASH,
        txIndex: 4,
        merkleRoot: MERKLE_ROOT,
        publisherAddress: PUBLISHER,
        authorAddress: AUTHOR,
        batchId: KA_ID,
        kaId: KA_ID,
        startKAId: KA_ID,
        endKAId: KA_ID,
        knowledgeAssetsContract: storageAddress,
      },
    });
    // The parser names the block by the receipt's HASH so the timestamp can come from the
    // header the finality check already fetched instead of a second by-number read.
    expect((chain as any).getFinalizedBlockTimestamp).toHaveBeenCalledWith(123, BLOCK_HASH, {});
  });

  it('resolves canonical V9 evidence through the production receipt parser', async () => {
    const storageInterface = new ethers.Interface(loadAbi('KnowledgeAssetsStorage'));
    const storageAddress = '0x3333333333333333333333333333333333333333';
    const legacyBatchId = 19n;
    const encodedBatch = storageInterface.encodeEventLog(
      storageInterface.getEvent('KnowledgeBatchCreated')!,
      [
        legacyBatchId,
        PUBLISHER,
        ethers.hexlify(MERKLE_ROOT),
        1024n,
        1n,
        legacyBatchId,
        legacyBatchId,
        1n,
        2n,
        100n,
        false,
      ],
    );
    const receipt = {
      hash: TX_HASH,
      status: 1,
      blockNumber: 123,
      blockHash: BLOCK_HASH,
      index: 4,
      logs: [{
        address: storageAddress,
        topics: encodedBatch.topics,
        data: encodedBatch.data,
      }],
    };
    const chain = adapter({
      contracts: {
        knowledgeAssetsStorage: { interface: storageInterface, target: storageAddress },
      },
      getTransactionReceiptWithFailover: vi.fn(async () => receipt),
    });

    await expect(chain.resolveCanonicalFinalizationReceipt(TX_HASH)).resolves.toEqual({
      status: 'confirmed',
      receipt: {
        txHash: TX_HASH,
        blockNumber: 123,
        blockHash: BLOCK_HASH,
        txIndex: 4,
        merkleRoot: MERKLE_ROOT,
        publisherAddress: PUBLISHER,
        batchId: legacyBatchId,
        kaId: legacyBatchId,
        startKAId: legacyBatchId,
        endKAId: legacyBatchId,
      },
    });
    expect((chain as any).decodeV10PublishReceipt).not.toHaveBeenCalled();
    expect((chain as any).getFinalizedBlockTimestamp).toHaveBeenCalledWith(123, BLOCK_HASH, {});
  });

  it('resolvePublishTransaction projects the SAME read, V9 fallback included [GH#2270]', async () => {
    // The three publish-resolution surfaces are projections of one receipt read, and this is the
    // row that holds them to it: `resolveCanonicalFinalizationReceipt` above already proves the V9
    // fallback works, so a `resolvePublishTransaction` that quietly grew its own receipt walk
    // would answer `unrecognized` for the very same receipt this one calls `confirmed`.
    const storageInterface = new ethers.Interface(loadAbi('KnowledgeAssetsStorage'));
    const storageAddress = '0x3333333333333333333333333333333333333333';
    const legacyBatchId = 19n;
    const encodedBatch = storageInterface.encodeEventLog(
      storageInterface.getEvent('KnowledgeBatchCreated')!,
      [legacyBatchId, PUBLISHER, ethers.hexlify(MERKLE_ROOT), 1024n, 1n, legacyBatchId, legacyBatchId, 1n, 2n, 100n, false],
    );
    const receipt = {
      hash: TX_HASH,
      status: 1,
      blockNumber: 123,
      blockHash: BLOCK_HASH,
      index: 4,
      logs: [{ address: storageAddress, topics: encodedBatch.topics, data: encodedBatch.data }],
    };
    const chain = adapter({
      contracts: {
        knowledgeAssetsStorage: { interface: storageInterface, target: storageAddress },
      },
      getTransactionReceiptWithFailover: vi.fn(async () => receipt),
    });

    const resolution = await chain.resolvePublishTransaction(TX_HASH);

    expect(resolution.status).toBe('confirmed');
    expect(resolution.status).not.toBe('unrecognized');
    expect(resolution.status === 'confirmed' ? resolution.publish.batchId : null).toBe(legacyBatchId);
    expect(resolution.status === 'confirmed' ? resolution.canonicalReceipt : null).toEqual({
      txHash: TX_HASH,
      blockNumber: 123,
      blockHash: BLOCK_HASH,
      txIndex: 4,
      merkleRoot: MERKLE_ROOT,
      publisherAddress: PUBLISHER,
      batchId: legacyBatchId,
      kaId: legacyBatchId,
      startKAId: legacyBatchId,
      endKAId: legacyBatchId,
    });
    // And the cheaper legacy surface projects the same read to the same publish.
    expect(await chain.resolvePublishByTxHash(TX_HASH)).toMatchObject({ batchId: legacyBatchId });
  });
});
