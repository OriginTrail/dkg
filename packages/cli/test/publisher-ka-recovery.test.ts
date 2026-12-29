import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { DKGAgent } from '@origintrail-official/dkg-agent';
import { GRAPH_KA_CONTENT_SCOPE_VERSION } from '@origintrail-official/dkg-core';
import {
  TripleStoreAsyncLiftPublisher,
  type DKGPublisher,
  type LiftJobBroadcast,
} from '@origintrail-official/dkg-publisher';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { createKnowledgeAssetVmPublishHandler } from '../src/daemon/lifecycle.js';
import { Interface } from 'ethers';
import { startLoopbackRpc } from '../../chain/test/loopback-rpc-harness.js';
import { loadAbi } from '../../chain/src/evm-adapter-abi.js';
import { EVMChainAdapter, activeRpcRequestContext, type ChainAdapter } from '@origintrail-official/dkg-chain';
import { createChainProofResolver, type PublisherChainAdapters } from '../src/publisher-chain-proof.js';
import {
  createKnowledgeAssetVmPublishRecoveryResolver,
  scopeKnowledgeAssetVmPublishHandler,
} from '../src/publisher-runner.js';

describe('named KA publisher recovery wiring', () => {
  it('preserves the queued graph UAL while generic recovery retains the public token UAL', async () => {
    const txHash = `0x${'ab'.repeat(32)}` as `0x${string}`;
    const blockHash = `0x${'bc'.repeat(32)}` as `0x${string}`;
    const walletId = `0x${'ab'.repeat(20)}`;
    const kaNumber = 7n;
    const kaId = (BigInt(walletId) << 96n) | kaNumber;
    const graphUal = `did:dkg:evm:31337/${walletId}/${kaNumber}`;
    const merkleRoot = `0x${'12'.repeat(32)}` as `0x${string}`;
    const resolvePublishTransaction = vi.fn(async (_hash: string) => ({
      status: 'confirmed' as const,
      publish: await resolvePublishByTxHash(),
    }));
    const resolvePublishByTxHash = vi.fn(async () => ({
      batchId: kaId,
      kaId,
      knowledgeAssetsContract: '0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD',
      merkleRoot: Buffer.from(merkleRoot.slice(2), 'hex'),
      authorAddress: walletId,
      startKAId: kaId,
      endKAId: kaId,
      txHash,
      blockNumber: 77,
      txIndex: 4,
      blockTimestamp: 1_700_000_077,
      publisherAddress: walletId,
    }));
    const resolveCanonicalFinalizationReceipt = vi.fn(async (_hash: string) => ({
      status: 'confirmed' as const,
      receipt: {
        txHash,
        blockNumber: 77,
        blockHash,
        txIndex: 4,
        merkleRoot: Buffer.from(merkleRoot.slice(2), 'hex'),
        publisherAddress: walletId,
        authorAddress: walletId,
        batchId: kaId,
        kaId,
        startKAId: kaId,
        endKAId: kaId,
        knowledgeAssetsContract: '0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD',
      },
    }));
    const finalityGate = vi.fn(async () => true);
    // GH#2270 PR-3 r2 — the factories take a wallet→ADAPTER map, so tests supply one directly
    // instead of a publisher whose private `chain` field had to be asserted through.
    const publishers: PublisherChainAdapters = new Map([[walletId.replaceAll('b', 'B'), {
      chainId: 'evm:31337', getEvmChainId: async () => 31337n,
      resolvePublishByTxHash,
      // r17 — a receipt-only adapter is inconclusive in both directions, so a row whose subject is
      // UAL handling uses the tri-state lookup rather than testing through a shape that now holds.
      resolvePublishTransaction,
      resolveCanonicalFinalizationReceipt,
      // r14 — the create branch gates on finality like every other mined verdict.
      isReceiptBlockFinalAndCanonical: finalityGate,
    } as unknown as ChainAdapter]]);
    const resolver = createKnowledgeAssetVmPublishRecoveryResolver(publishers);

    const job = {
      status: 'broadcast',
      request: {
        jobType: 'knowledge-asset-vm-publish',
        knowledgeAssetVmPublish: {
          contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
          kaUal: graphUal, sealChainId: '0x7a69',
        },
      },
      broadcast: { txHash, walletId },
    } as LiftJobBroadcast;
    const lookup = { txHash, walletId, sealChainId: '31337', operationKind: 'create' as const };
    // Compatibility row: this adapter does not transport a canonicalReceipt on its generic
    // verdict. Passing that verdict recovery into the named resolver must keep the established
    // canonical-receipt + finality fallback unchanged.
    const generic = await createChainProofResolver(publishers)(lookup);
    expect(generic.status).toBe('recovered');
    const verdictRecovery = generic.status === 'recovered' ? generic.recovery : undefined;
    expect(verdictRecovery?.canonicalCreate).toBeUndefined();
    expect(await resolver(job, { ...lookup, sealChainId: '31338' }, verdictRecovery)).toBeNull();
    if (job.request?.jobType !== 'knowledge-asset-vm-publish') throw new Error('missing named request');
    const otherJob = { ...job, request: { ...job.request, knowledgeAssetVmPublish: {
      ...job.request.knowledgeAssetVmPublish, sealChainId: '31338' as const,
    } } };
    expect(await resolver(otherJob, lookup, verdictRecovery)).toBeNull();
    const lifecycle = '0x3333333333333333333333333333333333333333';
    const sealed = { ...job, request: { ...job.request, knowledgeAssetVmPublish: {
      ...job.request.knowledgeAssetVmPublish, sealKav10Address: lifecycle as `0x${string}`,
    } } };
    expect(await resolver(sealed, { ...lookup, sealKav10Address: walletId }, verdictRecovery)).toBeNull();
    expect(resolveCanonicalFinalizationReceipt).not.toHaveBeenCalled();
    const resolved = await resolver(sealed, lookup, verdictRecovery);
    expect(resolveCanonicalFinalizationReceipt).toHaveBeenCalledWith(txHash,
      expect.objectContaining({ sealedLifecycleAddress: lifecycle }));

    // r24 (3820376690) — this read now carries the pass deadline as a second argument, so the
    // PAYLOAD is the observable rather than the call's arity.
    expect(resolveCanonicalFinalizationReceipt.mock.calls[0][0]).toBe(txHash);
    expect(resolved).toEqual({
      inclusion: {
        txHash,
        blockNumber: 77,
        blockHash,
      },
      finalization: {
        mode: 'published',
        txHash,
        ual: graphUal,
        batchId: kaId.toString(),
        startKAId: kaId.toString(),
        endKAId: kaId.toString(),
        publisherAddress: walletId,
      },
      publishProof: { merkleRoot, authorAddress: walletId, txIndex: 4, operationKind: 'create',
        knowledgeAssetsContract: '0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD' },
    });

    expect(generic).toMatchObject({
      status: 'recovered',
      recovery: {
        finalization: {
          ual: `did:dkg:evm:31337/0xabcdefabcdefabcdefabcdefabcdefabcdefabcd/${kaId}`,
        },
      },
    });
    // r17 — the receipt-only lookup is no longer consulted at all (it cannot support a durable
    // finalize), so what this row pins is the UAL handling, not which lookup was called.
    expect(resolvePublishTransaction.mock.calls[0][0]).toBe(txHash);
    expect(resolveCanonicalFinalizationReceipt).toHaveBeenCalledOnce();
    expect(finalityGate).toHaveBeenCalledOnce();
  });

  it.each([true, false])('carries CREATE provenance through named finalization without re-reading (emitter=%s)', async emitted => {
    const txHash = `0x${'a1'.repeat(32)}` as `0x${string}`;
    const blockHash = `0x${'b1'.repeat(32)}` as `0x${string}`;
    const walletId = '0x1111111111111111111111111111111111111111';
    const authorAddress = '0x3333333333333333333333333333333333333333';
    const kaId = (BigInt(authorAddress) << 96n) | 7n;
    const merkleRoot = `0x${'12'.repeat(32)}` as `0x${string}`;
    const knowledgeAssetsContract = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
    const publish = {
      batchId: kaId,
      kaId,
      ...(emitted ? { knowledgeAssetsContract } : {}),
      merkleRoot: Buffer.from(merkleRoot.slice(2), 'hex'),
      authorAddress,
      startKAId: kaId,
      endKAId: kaId,
      txHash,
      blockNumber: 77,
      txIndex: 4,
      blockTimestamp: 1_700_000_077,
      publisherAddress: walletId,
    };
    const canonicalReceipt = {
      txHash,
      blockNumber: 77,
      blockHash,
      txIndex: 4,
      merkleRoot: Buffer.from(merkleRoot.slice(2), 'hex'),
      publisherAddress: walletId,
      authorAddress,
      batchId: kaId,
      kaId,
      startKAId: kaId,
      endKAId: kaId,
      ...(emitted ? { knowledgeAssetsContract } : {}),
    };
    const duplicateReceiptRead = vi.fn(async () => {
      throw new Error('carried evidence must make the second receipt read unreachable');
    });
    const duplicateHeaderRead = vi.fn(async () => {
      throw new Error('carried evidence must make the second finality read unreachable');
    });
    const chain = {
      chainId: 'evm:31337',
      resolvePublishTransaction: vi.fn(async () => ({
        status: 'confirmed' as const,
        publish,
        canonicalReceipt,
      })),
      getDKGKnowledgeAssetsAddressAtBlock: async () => knowledgeAssetsContract,
      getDKGKnowledgeAssetsAddress: async () => walletId,
      resolveCanonicalFinalizationReceipt: duplicateReceiptRead,
      isReceiptBlockFinalAndCanonical: duplicateHeaderRead,
    } as unknown as ChainAdapter;
    const publishers: PublisherChainAdapters = new Map([[walletId, chain]]);
    const lookup = {
      txHash,
      walletId,
      operationKind: 'create' as const,
      publishIdentityKaId: kaId.toString(),
    };
    const generic = await createChainProofResolver(publishers)(lookup);
    expect(generic.status).toBe('recovered');
    const verdictRecovery = generic.status === 'recovered' ? generic.recovery : undefined;
    expect(verdictRecovery?.canonicalCreate).toEqual({
      txHash,
      blockNumber: 77,
      blockHash,
      txIndex: 4,
      merkleRoot,
      publisherAddress: walletId,
      authorAddress,
      batchId: kaId.toString(),
      kaId: kaId.toString(),
      startKAId: kaId.toString(),
      endKAId: kaId.toString(),
      knowledgeAssetsContract,
      ...(emitted ? { receiptEmitter: knowledgeAssetsContract } : {}),
      chainId: 'evm:31337',
    });

    const job = {
      status: 'failed',
      request: {
        jobType: 'knowledge-asset-vm-publish',
        knowledgeAssetVmPublish: {
          contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
          kaUal: `did:dkg:evm:31337/${authorAddress}/7`,
          sealMerkleRoot: merkleRoot,
          seal: { merkleRoot, authorAddress, reservedKaId: kaId.toString() },
        },
      },
    } as never;
    const named = await createKnowledgeAssetVmPublishRecoveryResolver(publishers)(
      job,
      lookup,
      verdictRecovery,
    );

    expect(named).toMatchObject({
      inclusion: { txHash, blockNumber: 77, blockHash },
      finalization: {
        txHash,
        batchId: kaId.toString(),
        publisherAddress: walletId,
      },
      publishProof: { merkleRoot, authorAddress, txIndex: 4, operationKind: 'create' },
    });
    expect(named?.publishProof.knowledgeAssetsContract).toBe(emitted ? knowledgeAssetsContract : undefined);
    expect(named?.finalization.ual).toBe(`did:dkg:evm:31337/${authorAddress}/7`);
    expect(verdictRecovery?.finalization.ual).toContain(knowledgeAssetsContract);
    expect(duplicateReceiptRead).not.toHaveBeenCalled();
    expect(duplicateHeaderRead).not.toHaveBeenCalled();

    const wrong = { ...canonicalReceipt, knowledgeAssetsContract: authorAddress,
      ...(emitted ? {} : { txIndex: 99 }) };
    const other = new Map([[walletId, { ...chain, resolvePublishTransaction: async () =>
      ({ status: 'confirmed' as const, publish, canonicalReceipt: wrong }) } as ChainAdapter]]);
    const fallback = await createChainProofResolver(other)(lookup);
    if (fallback.status !== 'recovered') throw new Error('lost the confirmed publish');
    expect(fallback.recovery.canonicalCreate).toBeUndefined();
    expect(fallback.recovery.finalization.ual).toContain(knowledgeAssetsContract);
  });

  it('refuses stale or mismatched transported CREATE evidence without hiding it behind a fresh read', async () => {
    const txHash = `0x${'a1'.repeat(32)}` as `0x${string}`;
    const otherHash = `0x${'a2'.repeat(32)}` as `0x${string}`;
    const blockHash = `0x${'b1'.repeat(32)}` as `0x${string}`;
    const otherBlockHash = `0x${'b2'.repeat(32)}` as `0x${string}`;
    const walletId = '0x1111111111111111111111111111111111111111';
    const authorAddress = '0x3333333333333333333333333333333333333333';
    const kaId = (BigInt(authorAddress) << 96n) | 7n;
    const merkleRoot = `0x${'12'.repeat(32)}` as `0x${string}`;
    const otherRoot = `0x${'13'.repeat(32)}` as `0x${string}`;
    const knowledgeAssetsContract = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
    const liveFallback = vi.fn(async () => ({ status: 'not-found' as const }));
    const publishers: PublisherChainAdapters = new Map([[walletId, {
      chainId: 'evm:31337',
      resolveCanonicalFinalizationReceipt: liveFallback,
      isReceiptBlockFinalAndCanonical: vi.fn(async () => true),
    } as unknown as ChainAdapter]]);
    const lookup = {
      txHash,
      walletId,
      operationKind: 'create' as const,
      publishIdentityKaId: kaId.toString(),
    };
    const job = {
      status: 'failed',
      request: {
        jobType: 'knowledge-asset-vm-publish',
        knowledgeAssetVmPublish: {
          contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
          kaUal: `did:dkg:evm:31337/${authorAddress}/7`,
          sealMerkleRoot: merkleRoot,
          seal: { merkleRoot, authorAddress, reservedKaId: kaId.toString() },
        },
      },
    } as never;
    const base = {
      inclusion: { txHash, blockNumber: 77, blockHash },
      finalization: {
        mode: 'published' as const,
        txHash,
        ual: `did:dkg:evm:31337/${knowledgeAssetsContract}/${kaId}`,
        batchId: kaId.toString(),
        startKAId: kaId.toString(),
        endKAId: kaId.toString(),
        publisherAddress: walletId,
      },
      canonicalCreate: {
        txHash,
        blockNumber: 77,
        blockHash,
        txIndex: 4,
        merkleRoot,
        publisherAddress: walletId,
        authorAddress,
        batchId: kaId.toString(),
        kaId: kaId.toString(),
        startKAId: kaId.toString(),
        endKAId: kaId.toString(),
        knowledgeAssetsContract,
        chainId: 'evm:31337',
      },
    } as const;
    const mutations = [
      { ...base, canonicalCreate: { ...base.canonicalCreate, chainId: 'evm:31338' } },
      { ...base, canonicalCreate: { ...base.canonicalCreate, txHash: otherHash } },
      { ...base, canonicalCreate: { ...base.canonicalCreate, merkleRoot: otherRoot } },
      { ...base, canonicalCreate: { ...base.canonicalCreate, kaId: (kaId + 1n).toString() } },
      { ...base, canonicalCreate: { ...base.canonicalCreate, blockHash: otherBlockHash } },
    ];

    const resolver = createKnowledgeAssetVmPublishRecoveryResolver(publishers);
    await expect(resolver(job, lookup, base as never)).resolves.not.toBeNull();
    for (const mutated of mutations) {
      await expect(resolver(job, lookup, mutated as never)).resolves.toBeNull();
    }
    // Present-but-conflicting evidence is a broken invariant, not a cache miss: do not conceal it
    // with another chain read. A later recovery pass can establish a fresh verdict from scratch.
    expect(liveFallback).not.toHaveBeenCalled();
  });

  it('resolves a queued UPDATE through verifyKAUpdate, bound to the intended root [GH#2270 r4]', async () => {
    const txHash = `0x${'ee'.repeat(32)}` as `0x${string}`;
    const blockHash = `0x${'bd'.repeat(32)}` as `0x${string}`;
    const walletId = `0x${'ab'.repeat(20)}`;
    const recorded = walletId.replace('ab', 'aB');
    const author = '0x3333333333333333333333333333333333333333';
    const kaNumber = 7n;
    const kaId = (BigInt(author) << 96n) | kaNumber;
    const graphUal = `did:dkg:evm:31337/${author}/${kaNumber}`;
    const intendedRoot = `0x${'12'.repeat(32)}` as `0x${string}`;
    const verifyKAUpdate = vi.fn(async () => ({
      verified: true,
      onChainMerkleRoot: Buffer.from('12'.repeat(32), 'hex'),
      blockNumber: 91,
      blockHash,
      txIndex: 3,
    }));
    // No publish-receipt surfaces at all: an update must not need them, and reaching for them
    // would prove the lane fell through to the create path. This drives the resolver with NO
    // verdict recovery — the LIVE-lane path — so it verifies once itself, behind the finality
    // gate (PR #2300 r2).
    const publishers: PublisherChainAdapters = new Map([[walletId.replaceAll('b', 'B'), {
      chainId: 'evm:31337', getEvmChainId: async () => 31337n,
      verifyKAUpdate,
      isReceiptBlockFinalAndCanonical: vi.fn(async () => true),
    } as unknown as ChainAdapter]]);
    const resolver = createKnowledgeAssetVmPublishRecoveryResolver(publishers);

    const job = {
      status: 'failed',
      request: {
        jobType: 'knowledge-asset-vm-publish',
        knowledgeAssetVmPublish: {
          contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
          kaUal: graphUal,
          seal: { authorAddress: author },
        },
      },
      broadcast: { txHash, walletId: recorded },
    } as unknown as LiftJobBroadcast;
    const lookup = {
      txHash,
      walletId: recorded, sealChainId: '31337',
      publishIdentityKaId: kaId.toString(),
      operationKind: 'update' as const,
      intendedUpdateRoot: intendedRoot,
    };

    expect(await resolver(job, lookup)).toEqual({
      inclusion: { txHash, blockNumber: 91, blockHash },
      finalization: {
        mode: 'published',
        txHash,
        ual: graphUal,
        batchId: kaId.toString(),
        startKAId: kaId.toString(),
        endKAId: kaId.toString(),
        publisherAddress: walletId,
      },
      publishProof: { merkleRoot: intendedRoot, authorAddress: author, txIndex: 3, operationKind: 'update' },
    });
    expect(verifyKAUpdate.mock.calls[0].slice(0, 3)).toEqual([txHash, kaId, walletId]);

    expect(lookup.walletId).toBe(recorded);
    expect(job.broadcast.walletId).toBe(recorded);

    // A verified update for the WRONG root is someone else's update: null, and the job stays
    // held. (PR #2300 r1 — each negative sub-case asks about a DISTINCT transaction: the shared
    // verifier memoizes a POSITIVE verification per (txHash, kaId, intendedRoot) — that is the
    // once-only property — so a re-ask about the already-proven transaction above would be
    // served from the cache by design.)
    const wrongRootTx = `0x${'e1'.repeat(32)}` as `0x${string}`;
    verifyKAUpdate.mockResolvedValueOnce({
      verified: true,
      onChainMerkleRoot: Buffer.from('ff'.repeat(32), 'hex'),
      blockNumber: 91,
      blockHash,
      txIndex: 3,
    });
    await expect(resolver(job, { ...lookup, txHash: wrongRootTx })).resolves.toBeNull();

    // No canonical block hash → no durable evidence → null (fail-closed, not fabricated).
    const hashlessTx = `0x${'e2'.repeat(32)}` as `0x${string}`;
    verifyKAUpdate.mockResolvedValueOnce({
      verified: true,
      onChainMerkleRoot: Buffer.from('12'.repeat(32), 'hex'),
      blockNumber: 91,
      txIndex: 3,
    });
    await expect(resolver(job, { ...lookup, txHash: hashlessTx })).resolves.toBeNull();
  });

  it('falls back to the adapter knowledge-assets address when the receipt omits it', async () => {
    const txHash = `0x${'cd'.repeat(32)}` as `0x${string}`;
    const blockHash = `0x${'bc'.repeat(32)}` as `0x${string}`;
    const walletId = '0x1111111111111111111111111111111111111111';
    const kaId = 42n;
    const merkleRoot = `0x${'12'.repeat(32)}` as `0x${string}`;
    const chain = {
      chainId: 'evm:31337',
      isReceiptBlockFinalAndCanonical: vi.fn(async () => true),
      resolveCanonicalFinalizationReceipt: vi.fn(async () => ({
        status: 'confirmed' as const,
        receipt: {
          txHash,
          blockNumber: 9,
          blockHash,
          txIndex: 2,
          merkleRoot: Buffer.from(merkleRoot.slice(2), 'hex'),
          publisherAddress: walletId,
          authorAddress: walletId,
          batchId: kaId,
          kaId,
          startKAId: kaId,
          endKAId: kaId,
        },
      })),
      resolvePublishByTxHash: vi.fn(async () => ({
        batchId: kaId,
        kaId,
        startKAId: kaId,
        endKAId: kaId,
        merkleRoot: Buffer.from(merkleRoot.slice(2), 'hex'),
        authorAddress: walletId,
        txHash,
        blockNumber: 9,
        txIndex: 2,
        blockTimestamp: 1_700_000_009,
        publisherAddress: walletId,
      })),
      getDKGKnowledgeAssetsAddress: vi.fn(async () => walletId),
      getDKGKnowledgeAssetsAddressAtBlock: vi.fn(async (height?: number) => height === 9 ? '0x2222222222222222222222222222222222222222' : walletId),
    };
    const publisher = chain as unknown as ChainAdapter;

    const resolved = await createKnowledgeAssetVmPublishRecoveryResolver(new Map([[walletId, publisher]]))(
      { status: 'broadcast', broadcast: { txHash, walletId } } as LiftJobBroadcast,
      { txHash, walletId },
    );

    expect(chain.getDKGKnowledgeAssetsAddress).not.toHaveBeenCalled();
    expect(chain.getDKGKnowledgeAssetsAddressAtBlock.mock.calls).toEqual([[9]]);
    expect(resolved?.finalization.ual).toBe(
      `did:dkg:evm:31337/0x2222222222222222222222222222222222222222/${kaId}`,
    );
  });

  it('fails closed for named-KA recovery when the receipt lacks a transaction index', async () => {
    const txHash = `0x${'de'.repeat(32)}` as `0x${string}`;
    const walletId = '0x1111111111111111111111111111111111111111';
    const kaId = 42n;
    const publisher = {
      chainId: 'evm:31337',
      resolveCanonicalFinalizationReceipt: vi.fn(async () => ({
        status: 'confirmed' as const,
        receipt: {
          txHash,
          blockNumber: 9,
          blockHash: `0x${'bc'.repeat(32)}`,
          merkleRoot: Buffer.from('12'.repeat(32), 'hex'),
          publisherAddress: walletId,
          authorAddress: walletId,
          batchId: kaId,
          kaId,
          startKAId: kaId,
          endKAId: kaId,
          knowledgeAssetsContract: '0x2222222222222222222222222222222222222222',
        },
      })),
      // r17 — this row's subject is the generic verdict's UAL/contract handling, so the adapter
      // offers the tri-state lookup; a receipt-only adapter is inconclusive by design now.
      resolvePublishTransaction: vi.fn(async () => ({
        status: 'confirmed' as const,
        publish: {
          batchId: kaId,
          kaId,
          knowledgeAssetsContract: '0x2222222222222222222222222222222222222222',
          startKAId: kaId,
          endKAId: kaId,
          merkleRoot: Buffer.from('12'.repeat(32), 'hex'),
          authorAddress: walletId,
          txHash,
          blockNumber: 9,
          blockTimestamp: 1_700_000_009,
          publisherAddress: walletId,
        },
      })),
    } as unknown as ChainAdapter;
    const publishers: PublisherChainAdapters = new Map([[walletId, publisher]]);
    const job = {
      status: 'broadcast',
      broadcast: { txHash, walletId },
    } as LiftJobBroadcast;

    expect((await createChainProofResolver(publishers)({ txHash, walletId })).status).toBe('recovered');
    await expect(createKnowledgeAssetVmPublishRecoveryResolver(publishers)(job, { txHash, walletId }))
      .resolves.toBeNull();
  });

  it('forwards the immutable job and wallet-scoped publisher to the agent repair method', async () => {
    const finalizeRecoveredQueuedKnowledgeAssetVmPublish = vi.fn(async () => undefined);
    const handler = createKnowledgeAssetVmPublishHandler({
      finalizeRecoveredQueuedKnowledgeAssetVmPublish,
    } as unknown as DKGAgent);
    const input = {
      walletId: 'wallet-1',
      request: { name: 'albums' },
      job: { jobId: 'job-1', status: 'broadcast' },
      recovery: { inclusion: { txHash: '0x1' }, finalization: { ual: 'did:dkg:test' } },
      publisher: { marker: 'wallet-scoped' },
    } as any;

    await handler.finalizeRecovered!(input);

    expect(finalizeRecoveredQueuedKnowledgeAssetVmPublish).toHaveBeenCalledOnce();
    expect(finalizeRecoveredQueuedKnowledgeAssetVmPublish).toHaveBeenCalledWith(input);
  });

  it('accepts only the locked spelling for live preflight and execution while the signer is busy', async () => {
    const id = `0x${'Be'.repeat(20)}`;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const execute = vi.fn(async () => { await pending; throw new Error('finished'); });
    const preflight = vi.fn();
    const scoped = scopeKnowledgeAssetVmPublishHandler(new Map([[id, {} as DKGPublisher]]), { execute, preflight })!;
    const active = scoped.execute({ walletId: id } as never);
    try {
      const alias = { walletId: id.toLowerCase() } as never;
      expect(() => scoped.execute(alias)).toThrow(/No publisher/);
      expect(() => scoped.preflight!(alias)).toThrow(/No publisher/);
      expect(execute).toHaveBeenCalledOnce();
      expect(preflight).not.toHaveBeenCalled();
    } finally {
      release();
      await expect(active).rejects.toThrow('finished');
    }
  });

  it.each(['scope', 'backup', 'no eligible view'])(
    'selects the claimed wallet publisher for runtime recovery finalization (%s)', async mode => {
    const walletA = '0x1111111111111111111111111111111111111111';
    const walletB = `0x${'be'.repeat(20)}`;
    const publisherA = { wallet: 'A' } as unknown as DKGPublisher;
    const publisherB = { wallet: 'B' } as unknown as DKGPublisher;
    const storage = '0x5555555555555555555555555555555555555555';
    const viewRead = vi.fn();
    const deferred = vi.fn();
    const localBinding = vi.fn(async () => undefined);
    const primary = await startLoopbackRpc({ results: { eth_chainId: '0x7a6a' } });
    onTestFinished(() => primary.close());
    const abi = new Interface(loadAbi('DKGKnowledgeAssets'));
    const backup = await startLoopbackRpc({ results: {
      eth_chainId: mode === 'backup' ? '0x7a69' : '0x7a6a',
      eth_getBlockByNumber: {
        number: '0xa', hash: '0x' + '77'.repeat(32), parentHash: '0x' + 'bc'.repeat(32),
        timestamp: '0x1', nonce: '0x0000000000000000', gasLimit: '0x5208',
        gasUsed: '0x5208', difficulty: '0x1', extraData: '0x', miner: walletA, transactions: [],
      },
    }, respond: ({ method, params }) => {
      if (method !== 'eth_call') return;
      const tx = params[0] as { to: string; data: string };
      if (tx.to !== storage || params[1] !== '0xa') return '0x';
      const fn = abi.parseTransaction(tx)!.name;
      return abi.encodeFunctionResult(fn, fn === 'getKnowledgeAssetUpdateContext'
        ? [2n, 1n, 10n, 1n, 100n, false, 1n] : [fn === 'getLatestMerkleRoot' ? '0x' + '12'.repeat(32) : walletA]);
    } });
    onTestFinished(() => backup.close());
    const chain = new EVMChainAdapter({
      rpcUrl: primary.url, rpcUrls: [backup.url], chainId: 'evm:31337', staticNetwork: false,
      hubAddress: walletA, allowNoAdminSigner: true, privateKey: '0x' + '01'.repeat(32),
    });
    onTestFinished(() => chain.destroy());
    // Stop at the local graph lookup after the production agent has validated the view.
    const agent = Object.assign(Object.create(DKGAgent.prototype), {
      chain, publisher: publisherB, defaultAgentAddress: walletB, namedKaRecoveryPendingLog: { versionViewRead: viewRead, deferred },
      getContextGraphOnChainId: localBinding,
    }) as DKGAgent;
    const finalizeRecovered = vi.fn(async () => { expect(activeRpcRequestContext().expectedChainId).toBe(31337n); });
    const scoped = scopeKnowledgeAssetVmPublishHandler(
      new Map([[walletA, publisherA], [walletB.replaceAll('b', 'B'), publisherB]]),
      createKnowledgeAssetVmPublishHandler(mode === 'scope'
        ? { finalizeRecoveredQueuedKnowledgeAssetVmPublish: finalizeRecovered } as unknown as DKGAgent
        : agent),
    );
    const txHash = `0x${'ef'.repeat(32)}` as `0x${string}`;
    const authorAddress = '0x3333333333333333333333333333333333333333';
    const kaId = (BigInt(authorAddress) << 96n) | 7n;
    const recoveredUal = `did:dkg:evm:31337/${authorAddress.toLowerCase()}/7`;
    const request = {
      contextGraphId: 'music-social',
      name: 'albums',
      shareOperationId: 'share-op-1',
      roots: [],
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      kaUal: recoveredUal,
      assertionVersion: '1',
      publicTripleCount: 1,
      privateTripleCount: 0,
      seal: {
        merkleRoot: `0x${'12'.repeat(32)}`,
        authorAddress,
        signature: { r: `0x${'34'.repeat(32)}`, vs: `0x${'56'.repeat(32)}` },
        schemeVersion: 1,
        reservedKaId: kaId.toString(),
      },
      sealChainId: '31337',
      sealKav10Address: '0x4444444444444444444444444444444444444444',
      sealFinalizedAtIso: '2026-01-01T00:00:00.000Z',
      sealMerkleRoot: `0x${'12'.repeat(32)}`,
      intentKey: `sha256:${'ab'.repeat(32)}`,
    } as const;
    const runtimePublisher = new TripleStoreAsyncLiftPublisher(new OxigraphStore(), {
      knowledgeAssetVmPublishHandler: scoped,
      knowledgeAssetVmPublishRecoveryResolver: async () => ({
        inclusion: {
          txHash,
          blockNumber: 9,
          blockHash: `0x${'bc'.repeat(32)}`,
        },
        finalization: {
          mode: 'published',
          txHash,
          ual: recoveredUal,
          batchId: kaId.toString(),
          startKAId: kaId.toString(),
          endKAId: kaId.toString(),
          publisherAddress: walletB,
        },
        publishProof: {
          knowledgeAssetsContract: storage, operationKind: 'create',
          merkleRoot: request.sealMerkleRoot,
          authorAddress: request.seal.authorAddress,
          txIndex: 4,
        },
      }),
    });
    const jobId = await runtimePublisher.enqueueKnowledgeAssetVmPublish(request as any);
    await runtimePublisher.claimNext(walletB);
    await runtimePublisher.update(jobId, 'validated', {
      validation: {
        canonicalRoots: [],
        canonicalRootMap: {},
        swmQuadCount: 1,
        authorityProofRef: 'knowledge-asset-lifecycle',
        transitionType: 'CREATE',
      },
    });
    await runtimePublisher.update(jobId, 'broadcast', {
      broadcast: { txHash, walletId: walletB, merkleRoot: request.sealMerkleRoot },
    });

    const recovered = await runtimePublisher.recover();
    expect(activeRpcRequestContext().expectedChainId).toBeUndefined();
    if (mode !== 'scope') {
      expect(primary.hits('eth_call')).toBe(0);
      expect(backup.hits('eth_call')).toBe(mode === 'backup' ? 4 : 0);
      expect(viewRead).toHaveBeenCalledTimes(mode === 'backup' ? 1 : 0);
      expect(localBinding).toHaveBeenCalledTimes(mode === 'backup' ? 1 : 0);
      expect(deferred).toHaveBeenCalledOnce();
      const held = await runtimePublisher.getStatus(jobId);
      expect(held?.status).toBe('broadcast');
      return;
    }
    expect(recovered).toBe(1);
    expect(finalizeRecovered).toHaveBeenCalledWith(expect.objectContaining({
      walletId: walletB,
      publisher: publisherB,
    }));
  });
  it('does not finalize a live CREATE from an unfinalized receipt [r14]', async () => {
    // 3814018304 — the create branch reads a canonical receipt directly rather than going through
    // the gated verdict, so it needed the finality rule stated on its own path: a confirmed receipt
    // whose block is not yet final (or no longer canonical at its height) must not start
    // finalization, because a reorg can still rewrite it.
    const txHash = `0x${'ab'.repeat(32)}` as const;
    const walletId = `0x${'cd'.repeat(20)}`;
    const isReceiptBlockFinalAndCanonical = vi.fn(async () => false);
    const publishers: PublisherChainAdapters = new Map([[walletId, {
      chainId: 'evm:31337',
      isReceiptBlockFinalAndCanonical,
      resolveCanonicalFinalizationReceipt: vi.fn(async () => ({
        status: 'confirmed' as const,
        receipt: {
          txHash,
          blockNumber: 9,
          blockHash: `0x${'ef'.repeat(32)}`,
          txIndex: 2,
          merkleRoot: Buffer.from('12'.repeat(32), 'hex'),
          publisherAddress: walletId,
          authorAddress: walletId,
          batchId: '7',
          knowledgeAssetsContract: `0x${'11'.repeat(20)}`,
        },
      })),
    } as unknown as ChainAdapter]]);

    const resolved = await createKnowledgeAssetVmPublishRecoveryResolver(publishers)(
      {
        status: 'broadcast',
        request: {
          jobType: 'knowledge-asset-vm-publish',
          knowledgeAssetVmPublish: {
            contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
            kaUal: 'did:dkg:31337/0x1111111111111111111111111111111111111111/7',
          },
        },
        broadcast: { txHash, walletId },
      } as never,
      { txHash, walletId, operationKind: 'create' } as never,
    );

    expect(resolved).toBeNull();
    expect(isReceiptBlockFinalAndCanonical).toHaveBeenCalled();
  });


  it('carries the pass DEADLINE through to the adapter on the create finalize path [r24]', async () => {
    // 🟡 3820376690 — r23 bounded how long the dispatcher WAITS on this resolver, which stops
    // `recover()` hanging but left the resolver's own chain reads running after the pass gave up:
    // detachment, not cancellation, once per timed-out pass. The observable that settles it is
    // that the pass's EXACT signal reaches the adapter, so it is asserted on the real
    // `createKnowledgeAssetVmPublishRecoveryResolver` rather than a hand-written double.
    const txHash = `0x${'f1'.repeat(32)}` as `0x${string}`;
    const walletId = '0x1111111111111111111111111111111111111111';
    const seen: Array<AbortSignal | undefined> = [];
    const chain = {
      chainId: 'evm:31337',
      resolveCanonicalFinalizationReceipt: vi.fn(
        async (_txHash: string, opts?: { signal?: AbortSignal }) => {
          seen.push(opts?.signal);
          return { status: 'unresolved' as const };
        },
      ),
    } as unknown as ChainAdapter;
    const publishers: PublisherChainAdapters = new Map([[walletId, chain]]);

    const controller = new AbortController();
    await createKnowledgeAssetVmPublishRecoveryResolver(publishers)(
      { status: 'failed' } as never,
      { txHash, walletId, operationKind: 'create' } as never,
      undefined,
      { signal: controller.signal },
    );

    // Not "some options arrived" — THIS pass's signal, so aborting the pass aborts the read.
    expect(seen).toEqual([controller.signal]);
    controller.abort();
    expect(seen[0]?.aborted).toBe(true);
  });
});
