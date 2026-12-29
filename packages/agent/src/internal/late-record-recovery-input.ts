// SPDX-License-Identifier: Apache-2.0

/** What the recovery of the queue needs to record a publish that is mined, for one that had no job. */

import type { CanonicalFinalizationReceipt } from '@origintrail-official/dkg-chain';
import type { AsyncKnowledgeAssetVmPublishRecoveryInput, KnowledgeAssetVmPublishRequest } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { WALLET_ID_WITHOUT_JOB } from '../queued-publish-finalization.js';

export function recoveryInput(
  txHash: string, request: KnowledgeAssetVmPublishRequest, receipt: CanonicalFinalizationReceipt, signal?: AbortSignal,
): AsyncKnowledgeAssetVmPublishRecoveryInput {
  // The recovery refuses every value here that does not match the request's seal and reserved asset id.
  const operationKind = request.vmCurrentAssertion === undefined ? 'create' : 'update';
  const evidence = {
    walletId: WALLET_ID_WITHOUT_JOB,
    request,
    job: { jobId: `named-publish-${txHash}`, status: 'broadcast' },
    lookup: { operationKind, txHash },
    recovery: {
      inclusion: { txHash: receipt.txHash, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash },
      finalization: {
        mode: 'published', txHash: receipt.txHash, ual: request.kaUal, batchId: `${receipt.batchId}`,
        startKAId: `${receipt.startKAId}`, endKAId: `${receipt.endKAId}`, publisherAddress: receipt.publisherAddress,
      },
      publishProof: {
        merkleRoot: ethers.hexlify(receipt.merkleRoot), authorAddress: receipt.authorAddress ?? '',
        txIndex: receipt.txIndex, operationKind,
        ...(receipt.assertionVersion === undefined ? {} : { merkleRootCount: `${receipt.assertionVersion}` }),
      },
    },
    signal,
  };
  return evidence as unknown as AsyncKnowledgeAssetVmPublishRecoveryInput;
}
